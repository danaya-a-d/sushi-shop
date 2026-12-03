import {
  DeliveryMethod,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentMethod,
  PaymentOperationStatus,
  PaymentOperationType,
  PaymentStatus,
} from '../generated/prisma/enums.js';

/**
 * Правила статусов заказа и онлайн-оплаты — единственное место, где они описаны. Чистые функции без
 * БД: их применяет OrderTransitions внутри транзакции с блокировкой заказа (docs/orders-architecture.md,
 * "Requirements for the payment stage", "Payment status model").
 *
 * Статус оплаты заказа не задаётся напрямую: он выводится из попыток (Payment) и отражает факт денег,
 * даже если заказ уже отменён. Отменённый заказ не восстанавливается.
 */

/** Отказ в переходе: машинный код причины, без персональных данных. */
export type TransitionRejection = { ok: false; reasonCode: string };
export type TransitionCheck = { ok: true } | TransitionRejection;

const ok: TransitionCheck = { ok: true };
const reject = (reasonCode: string): TransitionRejection => ({
  ok: false,
  reasonCode,
});

// --- Заказ -------------------------------------------------------------------------------------------

/** Жизненный цикл заказа. Доставка только у курьерских заказов, самовывоз завершается после готовки. */
export const ORDER_STATUS_TRANSITIONS: Readonly<
  Record<OrderStatus, readonly OrderStatus[]>
> = {
  NEW: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  CONFIRMED: [OrderStatus.PREPARING, OrderStatus.CANCELLED],
  PREPARING: [
    OrderStatus.DELIVERING,
    OrderStatus.COMPLETED,
    OrderStatus.CANCELLED,
  ],
  DELIVERING: [OrderStatus.COMPLETED],
  COMPLETED: [],
  CANCELLED: [],
};

export type OrderStatusContext = {
  status: OrderStatus;
  deliveryMethod: DeliveryMethod;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
};

export function checkOrderStatusTransition(
  order: OrderStatusContext,
  to: OrderStatus,
): TransitionCheck {
  if (order.status === to) return reject('ALREADY_IN_STATUS');
  if (!ORDER_STATUS_TRANSITIONS[order.status].includes(to))
    return reject('ORDER_TRANSITION_NOT_ALLOWED');

  if (
    order.deliveryMethod === DeliveryMethod.PICKUP &&
    to === OrderStatus.DELIVERING
  ) {
    return reject('PICKUP_HAS_NO_DELIVERY');
  }
  if (
    order.deliveryMethod === DeliveryMethod.COURIER &&
    order.status === OrderStatus.PREPARING &&
    to === OrderStatus.COMPLETED
  ) {
    return reject('COURIER_ORDER_MUST_BE_DELIVERED');
  }

  if (order.paymentMethod === PaymentMethod.ONLINE_CARD) {
    // Онлайн-заказ подтверждается только после списания денег
    if (
      to === OrderStatus.CONFIRMED &&
      order.paymentStatus !== PaymentStatus.PAID
    ) {
      return reject('ONLINE_ORDER_NOT_PAID');
    }
    // Отмена заказа с деньгами требует отмены авторизации или возврата (этап 10), её нельзя сделать
    // одной сменой статуса
    if (
      to === OrderStatus.CANCELLED &&
      (order.paymentStatus === PaymentStatus.AUTHORIZED ||
        order.paymentStatus === PaymentStatus.PAID)
    ) {
      return reject('ONLINE_ORDER_HAS_MONEY');
    }
  }
  return ok;
}

// --- Попытка оплаты ----------------------------------------------------------------------------------

/** Попытки, по которым банк ещё может сообщить результат без нового запроса покупателя. */
export const OPEN_ATTEMPT_STATUSES: readonly PaymentAttemptStatus[] = [
  PaymentAttemptStatus.PENDING,
  PaymentAttemptStatus.AUTHORIZED,
];

/** Попытки, по которым банк заблокировал или списал деньги. */
const MONEY_HELD_ATTEMPT_STATUSES: readonly PaymentAttemptStatus[] = [
  PaymentAttemptStatus.AUTHORIZED,
  PaymentAttemptStatus.CHARGED,
];

/**
 * Переходы попытки. Только вперёд по факту денег: отказ или истечение не отменяют уже подтверждённые
 * деньги (REJECT после AUTH не понижает статус). Обратное допускается: после DECLINED покупатель может
 * оплатить другой картой, пока действует токен, а EXPIRED → AUTHORIZED/CHARGED — запоздалое
 * подтверждение, которое нельзя потерять.
 */
export const ATTEMPT_TRANSITIONS: Readonly<
  Record<PaymentAttemptStatus, readonly PaymentAttemptStatus[]>
> = {
  PENDING: [
    PaymentAttemptStatus.AUTHORIZED,
    PaymentAttemptStatus.CHARGED,
    PaymentAttemptStatus.DECLINED,
    PaymentAttemptStatus.EXPIRED,
  ],
  AUTHORIZED: [PaymentAttemptStatus.CHARGED, PaymentAttemptStatus.CANCELLED],
  CHARGED: [PaymentAttemptStatus.REFUNDED],
  DECLINED: [PaymentAttemptStatus.AUTHORIZED, PaymentAttemptStatus.CHARGED],
  EXPIRED: [PaymentAttemptStatus.AUTHORIZED, PaymentAttemptStatus.CHARGED],
  CANCELLED: [],
  REFUNDED: [],
};

/**
 * Состояния, в которые попытка попадает только через банковскую операцию (charge, cancel, refund),
 * а не по сообщению о платеже: так операция и её журнал не обходятся.
 */
const OPERATION_TARGETS: Readonly<
  Record<PaymentOperationType, PaymentAttemptStatus>
> = {
  CHARGE: PaymentAttemptStatus.CHARGED,
  CANCEL: PaymentAttemptStatus.CANCELLED,
  REFUND: PaymentAttemptStatus.REFUNDED,
};

/** Из какого состояния попытки разрешена операция. */
const OPERATION_PRECONDITIONS: Readonly<
  Record<PaymentOperationType, PaymentAttemptStatus>
> = {
  CHARGE: PaymentAttemptStatus.AUTHORIZED,
  CANCEL: PaymentAttemptStatus.AUTHORIZED,
  REFUND: PaymentAttemptStatus.CHARGED,
};

export function operationTarget(
  type: PaymentOperationType,
): PaymentAttemptStatus {
  return OPERATION_TARGETS[type];
}

/**
 * Переход попытки по данным банка (уведомление или сверка). CHARGED допускается и без операции:
 * одностадийный терминал сразу списывает деньги. CANCELLED и REFUNDED — только через операцию.
 */
export function checkAttemptTransition(
  from: PaymentAttemptStatus,
  to: PaymentAttemptStatus,
  via: 'bank-state' | PaymentOperationType,
): TransitionCheck {
  if (from === to) return reject('ALREADY_IN_STATUS');
  if (!ATTEMPT_TRANSITIONS[from].includes(to)) {
    // Понижение уже подтверждённых денег (например, REJECT после AUTH) — отдельная причина для разбора
    return MONEY_HELD_ATTEMPT_STATUSES.includes(from) ||
      from === PaymentAttemptStatus.REFUNDED
      ? reject('MONEY_STATE_DOWNGRADE')
      : reject('ATTEMPT_TRANSITION_NOT_ALLOWED');
  }
  if (via === 'bank-state') {
    if (
      to === PaymentAttemptStatus.CANCELLED ||
      to === PaymentAttemptStatus.REFUNDED
    ) {
      return reject('REQUIRES_OPERATION');
    }
    return ok;
  }
  return OPERATION_TARGETS[via] === to
    ? ok
    : reject('OPERATION_TARGET_MISMATCH');
}

export function checkOperationPrecondition(
  attemptStatus: PaymentAttemptStatus,
  type: PaymentOperationType,
): TransitionCheck {
  return attemptStatus === OPERATION_PRECONDITIONS[type]
    ? ok
    : reject('OPERATION_NOT_ALLOWED_IN_ATTEMPT_STATUS');
}

/** finalizedAt попытки заполнен ровно вне открытых состояний (CHECK Payment_finalizedAt_matches_status). */
export function isOpenAttempt(status: PaymentAttemptStatus): boolean {
  return OPEN_ATTEMPT_STATUSES.includes(status);
}

// --- Банковская операция -----------------------------------------------------------------------------

export const UNFINISHED_OPERATION_STATUSES: readonly PaymentOperationStatus[] =
  [PaymentOperationStatus.REQUESTED, PaymentOperationStatus.UNKNOWN];

export const OPERATION_TRANSITIONS: Readonly<
  Record<PaymentOperationStatus, readonly PaymentOperationStatus[]>
> = {
  REQUESTED: [
    PaymentOperationStatus.SUCCEEDED,
    PaymentOperationStatus.FAILED,
    PaymentOperationStatus.UNKNOWN,
  ],
  UNKNOWN: [PaymentOperationStatus.SUCCEEDED, PaymentOperationStatus.FAILED],
  SUCCEEDED: [],
  FAILED: [],
};

/**
 * Чем подтверждён исход операции.
 * - `bank-response`: прямой ответ банка на сам запрос операции (HTTP 200, code 0 или явный отказ).
 * - `status-api`: сверка с API статуса банка, сопоставленная с этой операцией (транзакция и целевой статус).
 * - `none`: исход не известен (тайм-аут, сетевая ошибка, неоднозначный код).
 */
export type OperationEvidence =
  | { kind: 'bank-response' }
  | {
      kind: 'status-api';
      transactionId: string;
      attemptStatus: PaymentAttemptStatus;
    }
  | { kind: 'none' };

export type OperationContext = {
  status: PaymentOperationStatus;
  type: PaymentOperationType;
  /** Транзакция банка, к которой относится операция (Payment.providerTransactionId) */
  transactionId: string | null;
};

/**
 * Переход операции. Неизвестный исход никогда не признаётся успехом без доказательства:
 * - REQUESTED → SUCCEEDED/FAILED — по прямому ответу банка или по сверке;
 * - UNKNOWN → SUCCEEDED — только по сверке с API статуса, сопоставленной именно с этой операцией
 *   (та же транзакция и целевой статус операции);
 * - UNKNOWN → FAILED — только по сверке (банк подтвердил, что состояние не изменилось);
 * - → UNKNOWN — только без доказательства.
 */
export function checkOperationTransition(
  operation: OperationContext,
  to: PaymentOperationStatus,
  evidence: OperationEvidence,
): TransitionCheck {
  if (operation.status === to) return reject('ALREADY_IN_STATUS');
  if (!OPERATION_TRANSITIONS[operation.status].includes(to))
    return reject('OPERATION_TRANSITION_NOT_ALLOWED');

  if (to === PaymentOperationStatus.UNKNOWN) {
    return evidence.kind === 'none'
      ? ok
      : reject('EVIDENCE_CONTRADICTS_UNKNOWN');
  }
  if (evidence.kind === 'none') return reject('UNVERIFIED_OUTCOME');
  if (
    operation.status === PaymentOperationStatus.UNKNOWN &&
    evidence.kind !== 'status-api'
  ) {
    return reject('UNVERIFIED_OUTCOME');
  }
  if (evidence.kind === 'status-api') {
    if (
      operation.transactionId === null ||
      evidence.transactionId !== operation.transactionId
    ) {
      return reject('EVIDENCE_TRANSACTION_MISMATCH');
    }
    const reachedTarget =
      evidence.attemptStatus === OPERATION_TARGETS[operation.type];
    if (to === PaymentOperationStatus.SUCCEEDED && !reachedTarget)
      return reject('EVIDENCE_STATUS_MISMATCH');
    if (to === PaymentOperationStatus.FAILED && reachedTarget)
      return reject('EVIDENCE_STATUS_MISMATCH');
  }
  return ok;
}

// --- Статус оплаты заказа ----------------------------------------------------------------------------

type AttemptSnapshot = { status: PaymentAttemptStatus };
type OperationSnapshot = { status: PaymentOperationStatus };

/**
 * Статус оплаты заказа из его попыток, по факту денег: списанные деньги важнее заблокированных,
 * те — открытой попытки, затем возврат, отмена авторизации и неудачные попытки.
 */
export function deriveOrderPaymentStatus(
  attempts: readonly AttemptSnapshot[],
): PaymentStatus {
  const has = (status: PaymentAttemptStatus) =>
    attempts.some((attempt) => attempt.status === status);
  if (attempts.length === 0) return PaymentStatus.UNPAID;
  if (has(PaymentAttemptStatus.CHARGED)) return PaymentStatus.PAID;
  if (has(PaymentAttemptStatus.AUTHORIZED)) return PaymentStatus.AUTHORIZED;
  if (has(PaymentAttemptStatus.PENDING)) return PaymentStatus.PENDING;
  if (has(PaymentAttemptStatus.REFUNDED)) return PaymentStatus.REFUNDED;
  if (has(PaymentAttemptStatus.CANCELLED)) return PaymentStatus.CANCELLED;
  return PaymentStatus.FAILED;
}

/** Окончательные статусы оплаты (CHECK Order_paymentFinalizedAt_final_status). */
export const FINAL_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.FAILED,
  PaymentStatus.CANCELLED,
  PaymentStatus.REFUNDED,
];

/**
 * Оплата окончательна: статус окончательный, нет открытых попыток и незавершённых операций (в том
 * числе UNKNOWN). Только тогда у заказа есть paymentFinalizedAt, от которого считается срок хранения.
 */
export function isPaymentFinal(
  paymentStatus: PaymentStatus,
  attempts: readonly AttemptSnapshot[],
  operations: readonly OperationSnapshot[],
): boolean {
  return (
    FINAL_PAYMENT_STATUSES.includes(paymentStatus) &&
    !attempts.some((attempt) => isOpenAttempt(attempt.status)) &&
    !operations.some((operation) =>
      UNFINISHED_OPERATION_STATUSES.includes(operation.status),
    )
  );
}

/**
 * Новое значение paymentFinalizedAt. Отсчёт начинается заново при каждой смене окончательного статуса
 * (например, PAID → возврат → REFUNDED: 90 дней от возврата) и сбрасывается, пока оплата не окончательна.
 */
export function nextPaymentFinalizedAt(params: {
  previous: Date | null;
  previousStatus: PaymentStatus;
  nextStatus: PaymentStatus;
  final: boolean;
  now: Date;
}): Date | null {
  if (!params.final) return null;
  if (params.previous === null || params.previousStatus !== params.nextStatus)
    return params.now;
  return params.previous;
}

// --- Новая попытка -----------------------------------------------------------------------------------

export type StartAttemptContext = {
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentDueAt: Date | null;
  attempts: readonly AttemptSnapshot[];
};

/**
 * Можно ли начать попытку оплаты. Разрешено, пока заказ не отменён и срок оплаты не прошёл, если нет
 * открытой попытки и никакие деньги по заказу не заблокированы, не списаны и не возвращены.
 * Отклонённая попытка с ещё действующим токеном новую попытку не блокирует: если по ней всё же придут
 * деньги, это двойная оплата, которую обнаруживает hasOtherMoneyAttempt (обработка — этап 8b).
 */
export function checkStartAttempt(
  order: StartAttemptContext,
  now: Date,
): TransitionCheck {
  if (order.paymentMethod !== PaymentMethod.ONLINE_CARD)
    return reject('NOT_ONLINE_PAYMENT');
  if (order.status !== OrderStatus.NEW)
    return reject('ORDER_NOT_AWAITING_PAYMENT');
  if (order.paymentDueAt === null || now >= order.paymentDueAt)
    return reject('PAYMENT_DEADLINE_PASSED');
  if (order.attempts.some((attempt) => isOpenAttempt(attempt.status)))
    return reject('ATTEMPT_ALREADY_OPEN');
  const blocking: readonly PaymentAttemptStatus[] = [
    PaymentAttemptStatus.CHARGED,
    PaymentAttemptStatus.CANCELLED,
    PaymentAttemptStatus.REFUNDED,
  ];
  if (order.attempts.some((attempt) => blocking.includes(attempt.status)))
    return reject('ORDER_ALREADY_HAS_PAYMENT');
  return ok;
}

/**
 * Другая попытка того же заказа уже держит или списала деньги: подтверждение по этой попытке — двойная
 * оплата, её авторизацию нужно отменить (или вернуть списание), а не засчитывать.
 */
export function hasOtherMoneyAttempt(
  attempts: readonly (AttemptSnapshot & { id: string })[],
  attemptId: string,
): boolean {
  return attempts.some(
    (attempt) =>
      attempt.id !== attemptId &&
      MONEY_HELD_ATTEMPT_STATUSES.includes(attempt.status),
  );
}
