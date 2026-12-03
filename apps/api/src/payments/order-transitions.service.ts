import { Injectable } from '@nestjs/common';
import {
  OrderEventOutcome,
  OrderEventSource,
  OrderEventSubject,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentOperationStatus,
  PaymentOperationType,
  type PaymentProvider,
} from '../generated/prisma/enums.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  checkAttemptTransition,
  checkOperationPrecondition,
  checkOperationTransition,
  checkOrderStatusTransition,
  checkStartAttempt,
  deriveOrderPaymentStatus,
  hasOtherMoneyAttempt,
  isOpenAttempt,
  isPaymentFinal,
  nextPaymentFinalizedAt,
  type OperationEvidence,
  operationTarget,
  UNFINISHED_OPERATION_STATUSES,
} from './payment-states.js';

/**
 * Пределы транзакций переходов. Транзакция короткая: блокировка заказа, проверка, запись. Сетевые
 * вызовы банка внутри неё запрещены: операция записывается как REQUESTED и транзакция фиксируется
 * до запроса в банк, а исход записывается следующей транзакцией.
 */
export const TRANSITION_TRANSACTION_LIMITS = {
  maxWaitMs: 5_000,
  timeoutMs: 10_000,
  lockTimeoutMs: 3_000,
  statementTimeoutMs: 5_000,
} as const;

/** Кто и когда инициирует переход. */
export type TransitionMeta = {
  source: OrderEventSource;
  now: Date;
  /** Администратор (этап 10); до таблицы пользователей — без внешнего ключа */
  actorUserId?: string | null;
  /** Технические подробности без персональных данных (коды банка, id транзакции) */
  details?: Prisma.InputJsonObject;
};

/**
 * Результат перехода. Отказ — обычный результат, а не исключение: запись REJECTED в OrderEvent уже
 * сделана в той же транзакции и сохраняется, когда вызывающий код фиксирует транзакцию.
 */
export type TransitionResult<T> =
  | { outcome: 'applied'; value: T }
  | { outcome: 'rejected'; reasonCode: string };

const orderWithPaymentsInclude = {
  payments: { include: { operations: true }, orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.OrderInclude;

type LockedOrder = Prisma.OrderGetPayload<{
  include: typeof orderWithPaymentsInclude;
}>;
type LockedPayment = LockedOrder['payments'][number];
type LockedOperation = LockedPayment['operations'][number];

/**
 * Единственный модуль, который меняет статусы заказа, его оплаты, попыток и банковских операций.
 *
 * - Все методы работают внутри транзакции вызывающего кода (transaction()) и первым делом блокируют
 *   строку заказа (SELECT … FOR UPDATE). Это единственная блокировка на заказ, поэтому порядок блокировок
 *   один и взаимоблокировок между переходами нет; webhook, сверка и админка выстраиваются в очередь.
 * - Каждый применённый и каждый отклонённый переход пишет OrderEvent.
 * - Статус оплаты заказа и paymentFinalizedAt пересчитываются из попыток после каждого изменения.
 */
@Injectable()
export class OrderTransitions {
  constructor(private readonly prisma: PrismaService) {}

  /** Короткая транзакция READ COMMITTED с ограничением ожидания блокировок и длительности операторов. */
  transaction<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT set_config('lock_timeout', ${`${TRANSITION_TRANSACTION_LIMITS.lockTimeoutMs}ms`}, true) AS lock_timeout,
                 set_config('statement_timeout', ${`${TRANSITION_TRANSACTION_LIMITS.statementTimeoutMs}ms`}, true) AS statement_timeout`;
        return work(tx);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: TRANSITION_TRANSACTION_LIMITS.maxWaitMs,
        timeout: TRANSITION_TRANSACTION_LIMITS.timeoutMs,
      },
    );
  }

  /** Смена статуса заказа (отмена по сроку оплаты; позже — админка). */
  async changeOrderStatus(
    tx: Prisma.TransactionClient,
    orderId: string,
    to: OrderStatus,
    meta: TransitionMeta,
  ): Promise<TransitionResult<null>> {
    const order = await this.lockOrder(tx, orderId);
    const check = checkOrderStatusTransition(order, to);
    if (!check.ok) {
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.ORDER,
        outcome: OrderEventOutcome.REJECTED,
        fromState: order.status,
        toState: to,
        reasonCode: check.reasonCode,
      });
      return { outcome: 'rejected', reasonCode: check.reasonCode };
    }
    await tx.order.update({ where: { id: order.id }, data: { status: to } });
    await this.writeEvent(tx, order.id, meta, {
      subject: OrderEventSubject.ORDER,
      outcome: OrderEventOutcome.APPLIED,
      fromState: order.status,
      toState: to,
    });
    return { outcome: 'applied', value: null };
  }

  /**
   * Открывает попытку оплаты (Payment в PENDING). Данные счёта готовит вызывающий код (этап 8b);
   * токен банка запрашивается после фиксации этой транзакции, не внутри неё.
   */
  async openAttempt(
    tx: Prisma.TransactionClient,
    orderId: string,
    attempt: {
      provider: PaymentProvider;
      invoiceId: string;
      idempotencyKey: string;
      secretHashDigest: string;
      tokenExpiresAt: Date;
    },
    meta: TransitionMeta,
  ): Promise<TransitionResult<LockedPayment>> {
    const order = await this.lockOrder(tx, orderId);
    const check = checkStartAttempt(
      { ...order, attempts: order.payments },
      meta.now,
    );
    if (!check.ok) {
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.ORDER_PAYMENT,
        outcome: OrderEventOutcome.REJECTED,
        fromState: order.paymentStatus,
        toState: 'PENDING',
        reasonCode: check.reasonCode,
      });
      return { outcome: 'rejected', reasonCode: check.reasonCode };
    }
    const payment = await tx.payment.create({
      data: {
        orderId: order.id,
        ...attempt,
        status: PaymentAttemptStatus.PENDING,
        // Сумма и валюта — только из заказа
        amountMinorUnits: order.totalMinorUnits,
        currency: order.currency,
        createdAt: meta.now,
      },
      include: { operations: true },
    });
    await this.writeEvent(tx, order.id, meta, {
      subject: OrderEventSubject.PAYMENT_ATTEMPT,
      outcome: OrderEventOutcome.APPLIED,
      paymentId: payment.id,
      fromState: null,
      toState: PaymentAttemptStatus.PENDING,
    });
    await this.syncOrderPayment(tx, order.id, meta);
    return { outcome: 'applied', value: payment };
  }

  /**
   * Состояние попытки по данным банка (сверка с API статуса, уведомление). CANCELLED и REFUNDED так не
   * ставятся — только через операцию. Результат сообщает о двойной оплате: деньги пришли по попытке,
   * когда другая попытка заказа уже держит или списала деньги (отмену делает этап 8b).
   */
  async applyBankState(
    tx: Prisma.TransactionClient,
    paymentId: string,
    to: PaymentAttemptStatus,
    meta: TransitionMeta & { providerTransactionId?: string },
  ): Promise<TransitionResult<{ duplicatePayment: boolean }>> {
    const { order, payment } = await this.lockOrderOfPayment(tx, paymentId);
    const reject = async (
      reasonCode: string,
    ): Promise<TransitionResult<never>> => {
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.PAYMENT_ATTEMPT,
        outcome: OrderEventOutcome.REJECTED,
        paymentId: payment.id,
        fromState: payment.status,
        toState: to,
        reasonCode,
      });
      return { outcome: 'rejected', reasonCode };
    };

    // Транзакция банка привязывается к попытке один раз; другая транзакция — не эта оплата
    const transactionId = meta.providerTransactionId ?? null;
    if (
      payment.providerTransactionId !== null &&
      transactionId !== null &&
      transactionId !== payment.providerTransactionId
    ) {
      return reject('TRANSACTION_MISMATCH');
    }
    const check = checkAttemptTransition(payment.status, to, 'bank-state');
    if (!check.ok) return reject(check.reasonCode);
    if (
      !isMoneyFree(to) &&
      payment.providerTransactionId === null &&
      transactionId === null
    ) {
      return reject('TRANSACTION_ID_REQUIRED');
    }

    await this.updateAttempt(tx, payment, to, meta, transactionId);
    const duplicatePayment =
      !isMoneyFree(to) && hasOtherMoneyAttempt(order.payments, payment.id);
    if (duplicatePayment) {
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.PAYMENT_ATTEMPT,
        outcome: OrderEventOutcome.APPLIED,
        paymentId: payment.id,
        fromState: null,
        toState: to,
        reasonCode: 'DUPLICATE_PAYMENT',
      });
    }
    if (order.status === OrderStatus.CANCELLED && !isMoneyFree(to)) {
      // Деньги по отменённому заказу: статус оплаты отражает их, но заказ не восстанавливается
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.ORDER,
        outcome: OrderEventOutcome.REJECTED,
        paymentId: payment.id,
        fromState: OrderStatus.CANCELLED,
        toState: null,
        reasonCode: 'LATE_PAYMENT_ON_CANCELLED_ORDER',
      });
    }
    await this.syncOrderPayment(tx, order.id, meta);
    return { outcome: 'applied', value: { duplicatePayment } };
  }

  /**
   * Записывает банковскую операцию как REQUESTED до запроса в банк. Повторный вызов того же типа
   * возвращает существующую незавершённую или успешную операцию и ничего не создаёт: запрос в банк
   * отправляется только для новой операции (replayed: false). Конфликтующая незавершённая операция
   * другого типа отклоняет запрос.
   */
  async startOperation(
    tx: Prisma.TransactionClient,
    paymentId: string,
    type: PaymentOperationType,
    meta: TransitionMeta,
  ): Promise<
    TransitionResult<{ operation: LockedOperation; replayed: boolean }>
  > {
    const { order, payment } = await this.lockOrderOfPayment(tx, paymentId);
    const reject = async (
      reasonCode: string,
    ): Promise<TransitionResult<never>> => {
      // Операция не создана: отказ записывается в историю попытки
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.PAYMENT_ATTEMPT,
        outcome: OrderEventOutcome.REJECTED,
        paymentId: payment.id,
        fromState: payment.status,
        toState: null,
        reasonCode,
        details: { operationType: type },
      });
      return { outcome: 'rejected', reasonCode };
    };

    const sameType = payment.operations.find(
      (operation) =>
        operation.type === type &&
        (UNFINISHED_OPERATION_STATUSES.includes(operation.status) ||
          operation.status === PaymentOperationStatus.SUCCEEDED),
    );
    if (sameType)
      return {
        outcome: 'applied',
        value: { operation: sameType, replayed: true },
      };

    if (
      payment.operations.some((operation) =>
        UNFINISHED_OPERATION_STATUSES.includes(operation.status),
      )
    ) {
      return reject('OPERATION_IN_PROGRESS');
    }
    const check = checkOperationPrecondition(payment.status, type);
    if (!check.ok) return reject(check.reasonCode);
    if (payment.providerTransactionId === null)
      return reject('TRANSACTION_ID_REQUIRED');

    const operation = await tx.paymentOperation.create({
      data: {
        paymentId: payment.id,
        type,
        status: PaymentOperationStatus.REQUESTED,
        amountMinorUnits: payment.amountMinorUnits,
        requestedAt: meta.now,
      },
    });
    await this.writeEvent(tx, order.id, meta, {
      subject: OrderEventSubject.PAYMENT_OPERATION,
      outcome: OrderEventOutcome.APPLIED,
      paymentId: payment.id,
      operationId: operation.id,
      fromState: null,
      toState: PaymentOperationStatus.REQUESTED,
      details: { operationType: type },
    });
    await this.syncOrderPayment(tx, order.id, meta);
    return { outcome: 'applied', value: { operation, replayed: false } };
  }

  /**
   * Исход операции. SUCCEEDED переводит попытку в целевое состояние операции (CHARGED, CANCELLED,
   * REFUNDED). UNKNOWN не признаётся успехом без сверки, сопоставленной именно с этой операцией
   * (checkOperationTransition); иначе операция остаётся UNKNOWN, а отказ записывается в историю.
   */
  async completeOperation(
    tx: Prisma.TransactionClient,
    operationId: string,
    to: PaymentOperationStatus,
    evidence: OperationEvidence,
    meta: TransitionMeta & { bankCode?: string },
  ): Promise<TransitionResult<null>> {
    const paymentRef = await tx.paymentOperation.findUniqueOrThrow({
      where: { id: operationId },
      select: { paymentId: true },
    });
    const { order, payment } = await this.lockOrderOfPayment(
      tx,
      paymentRef.paymentId,
    );
    const operation = payment.operations.find(
      (item) => item.id === operationId,
    );
    if (!operation) throw new Error('operation not found after lock');

    const reject = async (
      reasonCode: string,
    ): Promise<TransitionResult<never>> => {
      await this.writeEvent(tx, order.id, meta, {
        subject: OrderEventSubject.PAYMENT_OPERATION,
        outcome: OrderEventOutcome.REJECTED,
        paymentId: payment.id,
        operationId: operation.id,
        fromState: operation.status,
        toState: to,
        reasonCode,
        details: { operationType: operation.type, evidence: evidence.kind },
      });
      return { outcome: 'rejected', reasonCode };
    };

    const check = checkOperationTransition(
      {
        status: operation.status,
        type: operation.type,
        transactionId: payment.providerTransactionId,
      },
      to,
      evidence,
    );
    if (!check.ok) return reject(check.reasonCode);

    if (to === PaymentOperationStatus.SUCCEEDED) {
      const target = operationTarget(operation.type);
      const attemptCheck = checkAttemptTransition(
        payment.status,
        target,
        operation.type,
      );
      if (!attemptCheck.ok) return reject(attemptCheck.reasonCode);
    }

    const completed =
      to === PaymentOperationStatus.SUCCEEDED ||
      to === PaymentOperationStatus.FAILED;
    await tx.paymentOperation.update({
      where: { id: operation.id },
      data: {
        status: to,
        bankCode: meta.bankCode ?? operation.bankCode,
        completedAt: completed ? meta.now : null,
        ...(evidence.kind === 'status-api' ? { lastCheckedAt: meta.now } : {}),
      },
    });
    await this.writeEvent(tx, order.id, meta, {
      subject: OrderEventSubject.PAYMENT_OPERATION,
      outcome: OrderEventOutcome.APPLIED,
      paymentId: payment.id,
      operationId: operation.id,
      fromState: operation.status,
      toState: to,
      details: {
        operationType: operation.type,
        evidence: evidence.kind,
        ...(meta.bankCode ? { bankCode: meta.bankCode } : {}),
      },
    });
    if (to === PaymentOperationStatus.SUCCEEDED) {
      await this.updateAttempt(
        tx,
        payment,
        operationTarget(operation.type),
        meta,
        null,
      );
    }
    await this.syncOrderPayment(tx, order.id, meta);
    return { outcome: 'applied', value: null };
  }

  /** Отметка сверки операции с API статуса без изменения её исхода (для правила «после N проверок»). */
  async recordStatusCheck(
    tx: Prisma.TransactionClient,
    operationId: string,
    now: Date,
  ): Promise<number> {
    const paymentRef = await tx.paymentOperation.findUniqueOrThrow({
      where: { id: operationId },
      select: { paymentId: true },
    });
    await this.lockOrderOfPayment(tx, paymentRef.paymentId);
    const updated = await tx.paymentOperation.update({
      where: { id: operationId },
      data: { statusChecks: { increment: 1 }, lastCheckedAt: now },
      select: { statusChecks: true },
    });
    return updated.statusChecks;
  }

  // --- внутреннее ------------------------------------------------------------------------------------

  private async lockOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<LockedOrder> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Order" WHERE id = ${orderId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw new Error('order not found');
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: orderWithPaymentsInclude,
    });
  }

  /** Попытка не переходит к другому заказу, поэтому orderId читается до блокировки. */
  private async lockOrderOfPayment(
    tx: Prisma.TransactionClient,
    paymentId: string,
  ): Promise<{ order: LockedOrder; payment: LockedPayment }> {
    const { orderId } = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { orderId: true },
    });
    const order = await this.lockOrder(tx, orderId);
    const payment = order.payments.find((item) => item.id === paymentId);
    if (!payment) throw new Error('payment not found after lock');
    return { order, payment };
  }

  private async updateAttempt(
    tx: Prisma.TransactionClient,
    payment: LockedPayment,
    to: PaymentAttemptStatus,
    meta: TransitionMeta,
    transactionId: string | null,
  ): Promise<void> {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: to,
        // Заполнен ровно вне открытых состояний (CHECK Payment_finalizedAt_matches_status)
        finalizedAt: isOpenAttempt(to) ? null : meta.now,
        ...(payment.providerTransactionId === null && transactionId !== null
          ? { providerTransactionId: transactionId }
          : {}),
      },
    });
    await this.writeEvent(tx, payment.orderId, meta, {
      subject: OrderEventSubject.PAYMENT_ATTEMPT,
      outcome: OrderEventOutcome.APPLIED,
      paymentId: payment.id,
      fromState: payment.status,
      toState: to,
    });
  }

  /** Пересчёт статуса оплаты заказа и paymentFinalizedAt по текущим попыткам и операциям. */
  private async syncOrderPayment(
    tx: Prisma.TransactionClient,
    orderId: string,
    meta: TransitionMeta,
  ): Promise<void> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: orderWithPaymentsInclude,
    });
    const nextStatus = deriveOrderPaymentStatus(order.payments);
    const operations = order.payments.flatMap((payment) => payment.operations);
    const final = isPaymentFinal(nextStatus, order.payments, operations);
    const finalizedAt = nextPaymentFinalizedAt({
      previous: order.paymentFinalizedAt,
      previousStatus: order.paymentStatus,
      nextStatus,
      final,
      now: meta.now,
    });
    if (
      nextStatus === order.paymentStatus &&
      sameTime(finalizedAt, order.paymentFinalizedAt)
    )
      return;

    await tx.order.update({
      where: { id: orderId },
      data: { paymentStatus: nextStatus, paymentFinalizedAt: finalizedAt },
    });
    if (nextStatus !== order.paymentStatus) {
      await this.writeEvent(tx, orderId, meta, {
        subject: OrderEventSubject.ORDER_PAYMENT,
        outcome: OrderEventOutcome.APPLIED,
        fromState: order.paymentStatus,
        toState: nextStatus,
      });
    }
  }

  private async writeEvent(
    tx: Prisma.TransactionClient,
    orderId: string,
    meta: TransitionMeta,
    event: {
      subject: OrderEventSubject;
      outcome: OrderEventOutcome;
      paymentId?: string;
      operationId?: string;
      fromState: string | null;
      toState: string | null;
      reasonCode?: string;
      details?: Prisma.InputJsonObject;
    },
  ): Promise<void> {
    const details = { ...meta.details, ...event.details };
    await tx.orderEvent.create({
      data: {
        orderId,
        paymentId: event.paymentId ?? null,
        operationId: event.operationId ?? null,
        subject: event.subject,
        outcome: event.outcome,
        fromState: event.fromState,
        toState: event.toState,
        source: meta.source,
        actorUserId: meta.actorUserId ?? null,
        reasonCode: event.reasonCode ?? null,
        details: Object.keys(details).length > 0 ? details : Prisma.DbNull,
        createdAt: meta.now,
      },
    });
  }
}

/** Состояния попытки без движения денег. */
function isMoneyFree(status: PaymentAttemptStatus): boolean {
  return (
    status === PaymentAttemptStatus.PENDING ||
    status === PaymentAttemptStatus.DECLINED ||
    status === PaymentAttemptStatus.EXPIRED
  );
}

function sameTime(a: Date | null, b: Date | null): boolean {
  return a === null || b === null ? a === b : a.getTime() === b.getTime();
}
