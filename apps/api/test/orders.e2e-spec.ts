import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import pg from 'pg';
import { getDeliveryFeeMinorUnits, MAX_ORDER_TOTAL_MINOR_UNITS } from '../src/checkout/checkout-options.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { GUEST_SESSION_TTL_MS, GuestSessionService } from '../src/guest-session/guest-session.service.js';
import { ORDER_RATE_LIMIT, ORDER_TRANSACTION_LIMITS } from '../src/orders/orders.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';
import {
  courierBody,
  createGuestSession,
  expectedTotal,
  guestCookie,
  pickupBody,
  postOrder,
} from './support/orders.js';
import { INACTIVE_PRODUCT } from './support/test-database.js';

describe('POST /orders (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let server: Server;

  beforeAll(async () => {
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService).client;
    server = app.getHttpServer();
  });

  // Заказы удаляются и после файла: сессию с заказами удалить нельзя (onDelete: Restrict),
  // а другие e2e-файлы очищают таблицу сессий
  const cleanUp = async () => {
    // OrderItem удаляются каскадом
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
  };

  beforeEach(cleanUp);

  afterAll(async () => {
    await cleanUp();
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Временно меняет товар и возвращает исходные значения после теста. */
  async function withProductChange(
    id: string,
    data: { priceMinorUnits?: number; name?: string; isActive?: boolean },
    run: () => Promise<void>,
  ): Promise<void> {
    const original = await prisma.product.findUniqueOrThrow({ where: { id } });
    await prisma.product.update({ where: { id }, data });
    try {
      await run();
    } finally {
      await prisma.product.update({
        where: { id },
        data: { priceMinorUnits: original.priceMinorUnits, name: original.name, isActive: original.isActive },
      });
    }
  }

  const expectError = (body: unknown, statusCode: number, code: string) =>
    expect(body).toMatchObject({ statusCode, code, message: expect.any(String) });

  const orderCount = () => prisma.order.count();

  describe('создание заказа', () => {
    it('курьер: 201, расчёт сервера, снимки позиций, статусы, продление сессии и cookie', async () => {
      const session = await createGuestSession(prisma, { expiresInMs: 60 * 60 * 1000 });
      const body = await courierBody(prisma);
      const [p3, p1] = await Promise.all(
        ['3', '1'].map((id) => prisma.product.findUniqueOrThrow({ where: { id } })),
      );
      const before = Date.now();

      const res = await postOrder(server, { token: session.token, body }).expect(201);

      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['idempotent-replayed']).toBeUndefined();
      const subtotal = p3.priceMinorUnits * 2 + p1.priceMinorUnits;
      const fee = getDeliveryFeeMinorUnits('COURIER');
      expect(res.body).toEqual({
        id: expect.any(String),
        number: expect.any(Number),
        status: 'new',
        paymentStatus: 'unpaid',
        createdAt: expect.any(String),
        currency: 'KZT',
        customer: { name: 'Ерлан Нурланов', phone: '87011234567' },
        delivery: {
          method: 'courier',
          address: { street: 'Абая', house: '10', apartment: '5', floor: '2', intercom: null },
        },
        paymentMethod: 'card_on_delivery',
        comment: 'Без васаби',
        items: [
          {
            productId: '3',
            name: p3.name,
            weightGrams: p3.weightGrams,
            unitPriceMinorUnits: p3.priceMinorUnits,
            quantity: 2,
            lineTotalMinorUnits: p3.priceMinorUnits * 2,
          },
          {
            productId: '1',
            name: p1.name,
            weightGrams: p1.weightGrams,
            unitPriceMinorUnits: p1.priceMinorUnits,
            quantity: 1,
            lineTotalMinorUnits: p1.priceMinorUnits,
          },
        ],
        subtotalMinorUnits: subtotal,
        deliveryFeeMinorUnits: fee,
        totalMinorUnits: subtotal + fee,
      });

      const stored = await prisma.order.findUniqueOrThrow({
        where: { id: res.body.id },
        include: { items: { orderBy: { id: 'asc' } } },
      });
      expect(stored).toMatchObject({
        guestSessionId: session.id,
        deliveryMethod: 'COURIER',
        paymentMethod: 'CARD_ON_DELIVERY',
        status: 'NEW',
        paymentStatus: 'UNPAID',
        totalMinorUnits: subtotal + fee,
        requestFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(stored.items.map((item) => [item.productId, item.productName, item.quantity])).toEqual([
        ['3', p3.name, 2],
        ['1', p1.name, 1],
      ]);

      // Сессия продлена на 7 дней от заказа, cookie — тот же токен с новым сроком
      const extended = await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(extended.expiresAt.getTime()).toBeGreaterThanOrEqual(before + GUEST_SESSION_TTL_MS);
      const cookie = guestCookie(res);
      expect(cookie?.value).toBe(session.token);
      expect(cookie?.maxAge).toBeGreaterThan(GUEST_SESSION_TTL_MS / 1000 - 60);
      expect(cookie?.raw).toMatch(/HttpOnly/);
      expect(cookie?.raw).toMatch(/Path=\/api/);
    });

    it('самовывоз: адрес и комментарий null, доставка по тарифу самовывоза', async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      const res = await postOrder(server, { token: session.token, body }).expect(201);
      expect(res.body).toMatchObject({
        delivery: { method: 'pickup', address: null },
        comment: null,
        deliveryFeeMinorUnits: getDeliveryFeeMinorUnits('PICKUP'),
        totalMinorUnits: body.expectedTotalMinorUnits,
      });
      const stored = await prisma.order.findUniqueOrThrow({ where: { id: res.body.id } });
      expect([stored.street, stored.house, stored.comment]).toEqual([null, null, null]);
    });

    it('снимок позиции не меняется при последующей правке товара', async () => {
      const session = await createGuestSession(prisma);
      const res = await postOrder(server, { token: session.token, body: await pickupBody(prisma) }).expect(201);
      const before = await prisma.orderItem.findFirstOrThrow({ where: { orderId: res.body.id } });

      await withProductChange('1', { priceMinorUnits: 1, name: 'Переименован' }, async () => {
        const after = await prisma.orderItem.findFirstOrThrow({ where: { orderId: res.body.id } });
        expect(after).toEqual(before);
      });
    });
  });

  describe('гостевая сессия', () => {
    it('нет cookie, битая или неизвестная cookie — 401, заказ не создаётся', async () => {
      const body = await pickupBody(prisma);
      for (const token of [undefined, 'not-a-token', 'x'.repeat(43)]) {
        const res = await postOrder(server, { token, body }).expect(401);
        expectError(res.body, 401, 'GUEST_SESSION_REQUIRED');
      }
      expect(await orderCount()).toBe(0);
    });

    it('просроченная сессия — 401, строка сессии остаётся', async () => {
      const session = await createGuestSession(prisma, { expiresInMs: -1000 });
      const res = await postOrder(server, { token: session.token, body: await pickupBody(prisma) }).expect(401);
      expectError(res.body, 401, 'GUEST_SESSION_REQUIRED');
      expect(await orderCount()).toBe(0);
      expect(await prisma.guestSession.count({ where: { id: session.id } })).toBe(1);
    });

    it('чужой origin отклоняется до обработки', async () => {
      const session = await createGuestSession(prisma);
      const res = await postOrder(server, { token: session.token, body: await pickupBody(prisma) })
        .set('Origin', 'https://evil.example')
        .expect(403);
      expectError(res.body, 403, 'FORBIDDEN_ORIGIN');
      expect(await orderCount()).toBe(0);
    });
  });

  describe('проверка запроса', () => {
    it('Idempotency-Key отсутствует или не UUID — 400', async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      expectError((await postOrder(server, { token: session.token, key: null, body }).expect(400)).body, 400, 'IDEMPOTENCY_KEY_REQUIRED');
      expectError((await postOrder(server, { token: session.token, key: 'order-1', body }).expect(400)).body, 400, 'INVALID_IDEMPOTENCY_KEY');
      expect(await orderCount()).toBe(0);
    });

    it('некорректное тело — 400 VALIDATION_FAILED с путями полей и без значений', async () => {
      const session = await createGuestSession(prisma);
      const body = {
        ...(await courierBody(prisma)),
        customer: { name: 'SECRETNAME1', phone: 'SECRET-PHONE' },
        status: 'paid',
      };
      if (body.delivery.method === 'courier') body.delivery.address.house = '';
      const res = await postOrder(server, { token: session.token, body }).expect(400);
      expectError(res.body, 400, 'VALIDATION_FAILED');
      expect(res.body.errors.map((error: { path: string }) => error.path).sort()).toEqual([
        '',
        'customer.name',
        'customer.phone',
        'delivery.address.house',
      ]);
      expect(JSON.stringify(res.body)).not.toMatch(/SECRET/);
      expect(await orderCount()).toBe(0);
    });

    it('без тела — 400', async () => {
      const session = await createGuestSession(prisma);
      const res = await postOrder(server, { token: session.token, body: undefined }).expect(400);
      expectError(res.body, 400, 'VALIDATION_FAILED');
    });
  });

  describe('товары и суммы', () => {
    it('неактивный или несуществующий товар — 409 PRODUCTS_UNAVAILABLE; ключ после этого свободен', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const items = [
        { productId: '1', quantity: 1 },
        { productId: INACTIVE_PRODUCT.id, quantity: 1 },
        { productId: 'no-such-product', quantity: 1 },
      ];
      const bad = { ...(await pickupBody(prisma)), items };
      const res = await postOrder(server, { token: session.token, key, body: bad }).expect(409);
      expect(res.body).toEqual({
        statusCode: 409,
        code: 'PRODUCTS_UNAVAILABLE',
        message: expect.any(String),
        details: { productIds: [INACTIVE_PRODUCT.id, 'no-such-product'] },
      });
      expect(await orderCount()).toBe(0);

      // Клиент убрал недоступные товары и повторил с тем же ключом
      await postOrder(server, { token: session.token, key, body: await pickupBody(prisma) }).expect(201);
    });

    it('цена изменилась после расчёта на клиенте — 409 CART_CHANGED с актуальной суммой', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);
      await withProductChange('1', { priceMinorUnits: 123_400 }, async () => {
        const res = await postOrder(server, { token: session.token, key, body }).expect(409);
        const actual = await expectedTotal(prisma, body.items, 'pickup');
        expect(res.body).toEqual({
          statusCode: 409,
          code: 'CART_CHANGED',
          message: expect.any(String),
          details: { totalMinorUnits: actual },
        });
        expect(await orderCount()).toBe(0);

        // Клиент обновил корзину: тот же ключ с новой суммой проходит
        await postOrder(server, {
          token: session.token,
          key,
          body: { ...body, expectedTotalMinorUnits: actual },
        }).expect(201);
      });
    });

    it('клиентская сумма не принимается на веру: заниженная — 409', async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      await postOrder(server, {
        token: session.token,
        body: { ...body, expectedTotalMinorUnits: body.expectedTotalMinorUnits - 1 },
      }).expect(409);
      await postOrder(server, { token: session.token, body: { ...body, expectedTotalMinorUnits: 0 } }).expect(409);
      expect(await orderCount()).toBe(0);
    });

    it('сумма больше лимита — 422 ORDER_TOTAL_LIMIT_EXCEEDED', async () => {
      const session = await createGuestSession(prisma);
      const items = ['1', '2', '3', '4', '5', '6', '7', '8'].map((productId) => ({ productId, quantity: 99 }));
      const body = await pickupBody(prisma, items);
      expect(body.expectedTotalMinorUnits).toBeGreaterThan(MAX_ORDER_TOTAL_MINOR_UNITS);
      const res = await postOrder(server, { token: session.token, body }).expect(422);
      expect(res.body).toMatchObject({
        code: 'ORDER_TOTAL_LIMIT_EXCEEDED',
        details: { maxTotalMinorUnits: MAX_ORDER_TOTAL_MINOR_UNITS },
      });
      expect(await orderCount()).toBe(0);
    });
  });

  describe('идемпотентность', () => {
    it('повтор: тот же заказ, 201 и Idempotent-Replayed; одна строка в БД; срок сессии не продлевается', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await courierBody(prisma);
      const first = await postOrder(server, { token: session.token, key, body }).expect(201);
      const expiresAfterFirst = (await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } })).expiresAt;

      // Другой порядок позиций и пробелы — тот же запрос
      const reordered = { ...body, items: [...body.items].reverse(), customer: { ...body.customer, name: ` ${body.customer.name} ` } };
      const replay = await postOrder(server, { token: session.token, key: key.toUpperCase(), body: reordered }).expect(201);

      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.headers['cache-control']).toBe('no-store');
      expect(replay.body).toEqual(first.body);
      expect(await orderCount()).toBe(1);

      const afterReplay = await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(afterReplay.expiresAt).toEqual(expiresAfterFirst);
      // Cookie выставляется и при повторе — на случай, если ответ на первый запрос потерялся
      const cookie = guestCookie(replay);
      expect(cookie?.value).toBe(session.token);
      const remainingSeconds = (expiresAfterFirst.getTime() - Date.now()) / 1000;
      expect(Math.abs((cookie?.maxAge ?? 0) - remainingSeconds)).toBeLessThan(60);
    });

    it('повтор после изменения цены или отключения товара отдаёт сохранённый заказ, а не 409', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);
      const first = await postOrder(server, { token: session.token, key, body }).expect(201);

      await withProductChange('1', { priceMinorUnits: 1, isActive: false }, async () => {
        const replay = await postOrder(server, { token: session.token, key, body }).expect(201);
        expect(replay.headers['idempotent-replayed']).toBe('true');
        expect(replay.body).toEqual(first.body);
      });
    });

    it('тот же ключ с другим телом — 422, о первом заказе ничего не раскрывается', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const first = await postOrder(server, { token: session.token, key, body: await pickupBody(prisma) }).expect(201);
      const other = await pickupBody(prisma, [{ productId: '2', quantity: 1 }]);

      const res = await postOrder(server, { token: session.token, key, body: other }).expect(422);
      expect(res.body).toEqual({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED', message: expect.any(String) });
      expect(JSON.stringify(res.body)).not.toContain(first.body.id);
      expect(await orderCount()).toBe(1);
    });

    it('тот же ключ и то же тело из другой сессии — 422', async () => {
      const owner = await createGuestSession(prisma);
      const stranger = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);
      await postOrder(server, { token: owner.token, key, body }).expect(201);

      const res = await postOrder(server, { token: stranger.token, key, body }).expect(422);
      expectError(res.body, 422, 'IDEMPOTENCY_KEY_REUSED');
      expect(guestCookie(res)).toBeUndefined();
      expect(await orderCount()).toBe(1);
    });
  });

  describe('лимит заказов сессии', () => {
    it(`${ORDER_RATE_LIMIT.maxOrders} заказов за окно, следующий — 429 с Retry-After; повтор не блокируется`, async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      const firstKey = randomUUID();
      await postOrder(server, { token: session.token, key: firstKey, body }).expect(201);
      for (let index = 1; index < ORDER_RATE_LIMIT.maxOrders; index++) {
        await postOrder(server, { token: session.token, body }).expect(201);
      }

      const limited = await postOrder(server, { token: session.token, body }).expect(429);
      expectError(limited.body, 429, 'ORDER_RATE_LIMITED');
      const retryAfter = Number(limited.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(ORDER_RATE_LIMIT.windowMs / 1000 - 60);
      expect(retryAfter).toBeLessThanOrEqual(ORDER_RATE_LIMIT.windowMs / 1000);

      // Повтор уже созданного заказа отвечает заказом и не считается новым
      const replay = await postOrder(server, { token: session.token, key: firstKey, body }).expect(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(await orderCount()).toBe(ORDER_RATE_LIMIT.maxOrders);

      // Другая сессия не затронута
      const other = await createGuestSession(prisma);
      await postOrder(server, { token: other.token, body }).expect(201);
    });

    it('заказы старше окна не считаются', async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      for (let index = 0; index < ORDER_RATE_LIMIT.maxOrders; index++) {
        await postOrder(server, { token: session.token, body }).expect(201);
      }
      await postOrder(server, { token: session.token, body }).expect(429);

      await prisma.order.updateMany({
        where: { guestSessionId: session.id },
        data: { createdAt: new Date(Date.now() - ORDER_RATE_LIMIT.windowMs - 1000) },
      });
      await postOrder(server, { token: session.token, body }).expect(201);
    });
  });

  describe('сбои транзакции и восстановление с тем же ключом', () => {
    it('сбой БД посреди транзакции: 500 без подробностей, ПДн нет в логе, откат; повтор с тем же ключом — 201', async () => {
      const session = await createGuestSession(prisma, { expiresInMs: 60 * 60 * 1000 });
      const key = randomUUID();
      const body = await courierBody(prisma);
      const guestSessions = app.get(GuestSessionService);
      const logged: string[] = [];
      vi.spyOn(Logger.prototype, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join('\n'));
      });

      // После создания заказа в той же транзакции — реальная ошибка PostgreSQL, в detail которой
      // есть персональные данные (Failing row contains …)
      vi.spyOn(guestSessions, 'extend').mockImplementationOnce(async (tx) => {
        await tx.order.create({
          data: {
            guestSessionId: session.id,
            idempotencyKey: randomUUID(),
            requestFingerprint: 'a'.repeat(64),
            customerName: 'SECRETNAME',
            customerPhone: '+77019998877',
            deliveryMethod: 'COURIER',
            paymentMethod: 'CASH',
            subtotalMinorUnits: 1,
            deliveryFeeMinorUnits: 0,
            totalMinorUnits: 1,
          },
        });
        throw new Error('unreachable');
      });

      const failed = await postOrder(server, { token: session.token, key, body }).expect(500);
      expect(failed.body).toEqual({ statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' });
      expect(guestCookie(failed)).toBeUndefined();

      // Откат: ни заказа, ни позиций, срок сессии прежний
      expect(await orderCount()).toBe(0);
      expect(await prisma.orderItem.count()).toBe(0);
      expect((await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } })).expiresAt).toEqual(
        session.expiresAt,
      );

      // В логе — диагностика без персональных данных
      const log = logged.join('\n');
      expect(log).toContain('POST /orders failed with 500');
      expect(log).toContain('constraint=Order_courier_address_required');
      expect(log).not.toMatch(/SECRETNAME|77019998877|Failing row|Ерлан|87011234567/);

      // Клиент повторяет тот же запрос с тем же ключом
      const retried = await postOrder(server, { token: session.token, key, body }).expect(201);
      expect(retried.headers['idempotent-replayed']).toBeUndefined();
      expect(await orderCount()).toBe(1);
    });

    it('сессия заблокирована дольше lock_timeout: 503 с Retry-After, откат; повтор с тем же ключом — 201', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // Отдельное соединение держит блокировку строки сессии, как зависший параллельный запрос
      const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await blocker.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM "GuestSession" WHERE "id" = $1 FOR UPDATE', [session.id]);

        const startedAt = Date.now();
        const res = await postOrder(server, { token: session.token, key, body }).expect(503);
        const waited = Date.now() - startedAt;

        expect(res.body).toEqual({
          statusCode: 503,
          code: 'SERVICE_UNAVAILABLE',
          message: expect.stringContaining('same Idempotency-Key'),
        });
        expect(res.headers['retry-after']).toBe('1');
        expect(waited).toBeGreaterThanOrEqual(ORDER_TRANSACTION_LIMITS.lockTimeoutMs - 100);
        expect(waited).toBeLessThan(ORDER_TRANSACTION_LIMITS.timeoutMs);
        expect(await orderCount()).toBe(0);
      } finally {
        await blocker.query('ROLLBACK');
        await blocker.end();
      }

      await postOrder(server, { token: session.token, key, body }).expect(201);
      expect(await orderCount()).toBe(1);
    }, 20_000);
  });
});
