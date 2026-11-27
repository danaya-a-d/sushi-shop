import { Injectable } from '@nestjs/common';
import { MAX_ORDER_TOTAL_MINOR_UNITS, CHECKOUT_CURRENCY } from '../checkout/checkout-options.js';
import { isTransientDatabaseError, isUniqueViolation } from '../common/database-errors.js';
import { type GuestSession, Prisma } from '../generated/prisma/client.js';
import { GuestSessionService } from '../guest-session/guest-session.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateOrderInput } from './create-order.schema.js';
import { type OrderViewer, ownedBy } from './order-access.js';
import { orderErrors } from './order-errors.js';
import { priceOrder } from './order-pricing.js';
import { type OrderWithItems, orderWithItemsInclude } from './order.mapper.js';

/** Не больше 5 заказов одной гостевой сессии за скользящие 10 минут. */
export const ORDER_RATE_LIMIT = { maxOrders: 5, windowMs: 10 * 60 * 1000 } as const;

/** Уникальный индекс Order.idempotencyKey: только его нарушение означает гонку одного ключа. */
export const IDEMPOTENCY_KEY_CONSTRAINT = 'Order_idempotencyKey_key';

/**
 * Пределы времени транзакции создания заказа. Ни один запрос не ждёт бесконечно: блокировка
 * сессии (очередь запросов одной сессии) — до lockTimeout, любой оператор — до statementTimeout,
 * транзакция целиком — до timeout. При превышении транзакция откатывается и клиент получает 503;
 * повтор с тем же Idempotency-Key безопасен. Автоматических повторов на сервере нет.
 */
export const ORDER_TRANSACTION_LIMITS = {
  /** Ожидание начала транзакции (свободного соединения) */
  maxWaitMs: 5_000,
  /** Вся транзакция */
  timeoutMs: 10_000,
  /** Ожидание блокировки строки сессии (SET LOCAL lock_timeout) */
  lockTimeoutMs: 3_000,
  /** Один SQL-оператор (SET LOCAL statement_timeout) */
  statementTimeoutMs: 5_000,
} as const;

export type CreateOrderCommand = {
  /** Токен из cookie (формат уже проверен) */
  guestToken: string;
  idempotencyKey: string;
  input: CreateOrderInput;
  fingerprint: string;
  now: Date;
};

export type CreateOrderResult = {
  order: OrderWithItems;
  /** true — заказ создан раньше этим же запросом (повтор с тем же ключом) */
  replayed: boolean;
  /** Срок сессии для cookie: продлённый для нового заказа, текущий для повтора */
  sessionExpiresAt: Date;
};

/** Повтор того же запроса: тот же владелец и тот же отпечаток. */
function isReplayOf(order: OrderWithItems, sessionId: string, fingerprint: string): boolean {
  return order.guestSessionId === sessionId && order.requestFingerprint === fingerprint;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly guestSessions: GuestSessionService,
  ) {}

  /**
   * Создаёт заказ или возвращает уже созданный тем же запросом (идемпотентность по ключу).
   * Порядок и обоснование шагов — в docs/orders-architecture.md.
   */
  async create(command: CreateOrderCommand): Promise<CreateOrderResult> {
    try {
      return await this.prisma.client.$transaction((tx) => this.createInTransaction(tx, command), {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: ORDER_TRANSACTION_LIMITS.maxWaitMs,
        timeout: ORDER_TRANSACTION_LIMITS.timeoutMs,
      });
    } catch (error) {
      // Тот же ключ одновременно из другой сессии: строки сессий разные и друг друга не блокируют,
      // поэтому последней защитой служит уникальный индекс. Другие нарушения уникальности повтором не считаются.
      if (isUniqueViolation(error, IDEMPOTENCY_KEY_CONSTRAINT)) {
        return this.resolveKeyConflict(command, error);
      }
      if (isTransientDatabaseError(error)) throw orderErrors.temporarilyUnavailable(error);
      throw error;
    }
  }

  /**
   * Заказ, принадлежащий владельцу действующей гостевой сессии, или null (заказа нет, он чужой,
   * cookie нет или сессия истекла — причина наружу не различается). Чтение срок сессии не продлевает;
   * при истечении сессии заказ в БД остаётся, просто перестаёт быть доступен по этой cookie.
   */
  async findForGuest(
    orderId: string,
    guestToken: string | undefined,
    now: Date,
  ): Promise<OrderWithItems | null> {
    const session = await this.guestSessions.findActive(guestToken, now);
    if (!session) return null;
    return this.findForViewer(orderId, { guestSessionId: session.id });
  }

  /** Владелец проверяется в самом запросе: чужой заказ не загружается вовсе. */
  private findForViewer(orderId: string, viewer: OrderViewer): Promise<OrderWithItems | null> {
    return this.prisma.client.order.findFirst({
      where: { AND: [{ id: orderId }, ownedBy(viewer)] },
      include: orderWithItemsInclude,
    });
  }

  private async createInTransaction(
    tx: Prisma.TransactionClient,
    { guestToken, idempotencyKey, input, fingerprint, now }: CreateOrderCommand,
  ): Promise<CreateOrderResult> {
    // SET LOCAL: значения действуют только до конца этой транзакции
    await tx.$queryRaw`
      SELECT set_config('lock_timeout', ${`${ORDER_TRANSACTION_LIMITS.lockTimeoutMs}ms`}, true) AS lock_timeout,
             set_config('statement_timeout', ${`${ORDER_TRANSACTION_LIMITS.statementTimeoutMs}ms`}, true) AS statement_timeout`;

    // 1. Блокировка сессии: запросы одной сессии дальше выполняются по очереди. В READ COMMITTED
    //    каждый следующий оператор видит всё, что закоммитил предыдущий владелец блокировки.
    const session = await this.guestSessions.lockActive(tx, guestToken, now);
    if (!session) throw orderErrors.guestSessionRequired();

    // 2. Идемпотентность — до лимита: повтор уже созданного заказа не считается новым заказом
    const existing = await tx.order.findUnique({
      where: { idempotencyKey },
      include: orderWithItemsInclude,
    });
    if (existing) {
      if (!isReplayOf(existing, session.id, fingerprint)) throw orderErrors.idempotencyKeyReused();
      return { order: existing, replayed: true, sessionExpiresAt: session.expiresAt };
    }

    // 3. Строгий лимит заказов сессии (под блокировкой гонок нет)
    await this.assertWithinRateLimit(tx, session, now);

    // 4–5. Актуальные товары и расчёт. Товары не блокируются: цена фиксируется на момент чтения
    const products = await tx.product.findMany({
      where: { id: { in: input.items.map((item) => item.productId) } },
      select: { id: true, name: true, weightGrams: true, priceMinorUnits: true, isActive: true },
    });
    const pricing = priceOrder(input.items, products, input.delivery.method);
    if (!pricing.ok) throw orderErrors.productsUnavailable(pricing.unavailableProductIds);
    if (pricing.totalMinorUnits > MAX_ORDER_TOTAL_MINOR_UNITS) {
      throw orderErrors.totalLimitExceeded(MAX_ORDER_TOTAL_MINOR_UNITS);
    }
    if (pricing.totalMinorUnits !== input.expectedTotalMinorUnits) {
      throw orderErrors.cartChanged(pricing.totalMinorUnits);
    }

    // 6. Заказ со снимками позиций. Статусы задаёт только сервер
    const address = input.delivery.method === 'COURIER' ? input.delivery.address : undefined;
    const order = await tx.order.create({
      data: {
        guestSessionId: session.id,
        idempotencyKey,
        requestFingerprint: fingerprint,
        customerName: input.customer.name,
        customerPhone: input.customer.phone,
        deliveryMethod: input.delivery.method,
        paymentMethod: input.paymentMethod,
        street: address?.street ?? null,
        house: address?.house ?? null,
        apartment: address?.apartment ?? null,
        floor: address?.floor ?? null,
        intercom: address?.intercom ?? null,
        comment: input.comment,
        status: 'NEW',
        paymentStatus: 'UNPAID',
        currency: CHECKOUT_CURRENCY,
        subtotalMinorUnits: pricing.subtotalMinorUnits,
        deliveryFeeMinorUnits: pricing.deliveryFeeMinorUnits,
        totalMinorUnits: pricing.totalMinorUnits,
        // Время приложения, как и у срока сессии: окно лимита считается по одним часам
        createdAt: now,
        items: { create: pricing.lines },
      },
      include: orderWithItemsInclude,
    });

    // 7. Успешный заказ продлевает сессию
    const sessionExpiresAt = await this.guestSessions.extend(tx, session, now);
    return { order, replayed: false, sessionExpiresAt };
  }

  private async assertWithinRateLimit(
    tx: Prisma.TransactionClient,
    session: GuestSession,
    now: Date,
  ): Promise<void> {
    const windowStart = new Date(now.getTime() - ORDER_RATE_LIMIT.windowMs);
    const recent = await tx.order.aggregate({
      where: { guestSessionId: session.id, createdAt: { gt: windowStart } },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    if (recent._count._all < ORDER_RATE_LIMIT.maxOrders) return;

    // Место освободится, когда самый старый заказ окна выйдет из него
    const oldest = recent._min.createdAt ?? now;
    const retryAfterMs = oldest.getTime() + ORDER_RATE_LIMIT.windowMs - now.getTime();
    throw orderErrors.rateLimited(Math.max(1, Math.ceil(retryAfterMs / 1000)));
  }

  /**
   * Транзакция проиграла гонку за ключ (её изменения откачены). Заказ с этим ключом уже
   * закоммичен: повтор того же запроса того же владельца получает его, остальные — 422.
   */
  private async resolveKeyConflict(
    { guestToken, idempotencyKey, fingerprint, now }: CreateOrderCommand,
    conflict: unknown,
  ): Promise<CreateOrderResult> {
    const session = await this.guestSessions.findActive(guestToken, now);
    if (!session) throw orderErrors.guestSessionRequired();
    const order = await this.prisma.client.order.findUnique({
      where: { idempotencyKey },
      include: orderWithItemsInclude,
    });
    // Заказы не удаляются; если строки всё же нет, это не повтор — исходная ошибка уходит как 500
    if (!order) throw conflict;
    if (!isReplayOf(order, session.id, fingerprint)) throw orderErrors.idempotencyKeyReused();
    return { order, replayed: true, sessionExpiresAt: session.expiresAt };
  }
}
