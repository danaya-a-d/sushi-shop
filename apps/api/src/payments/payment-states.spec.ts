import {
  DeliveryMethod,
  OrderStatus,
  PaymentAttemptStatus as A,
  PaymentMethod,
  PaymentOperationStatus as O,
  PaymentOperationType as T,
  PaymentStatus as P,
} from '../generated/prisma/enums.js';
import {
  ATTEMPT_TRANSITIONS,
  checkAttemptTransition,
  checkOperationPrecondition,
  checkOperationTransition,
  checkOrderStatusTransition,
  checkStartAttempt,
  deriveOrderPaymentStatus,
  FINAL_PAYMENT_STATUSES,
  hasOtherMoneyAttempt,
  isPaymentFinal,
  nextPaymentFinalizedAt,
  OPERATION_TRANSITIONS,
  ORDER_STATUS_TRANSITIONS,
  type OperationEvidence,
} from './payment-states.js';

const attempts = (...statuses: A[]) => statuses.map((status) => ({ status }));
const reason = (check: { ok: boolean; reasonCode?: string }) => (check.ok ? 'ok' : check.reasonCode);

describe('payment states', () => {
  describe('таблицы переходов', () => {
    it('описаны для каждого значения enum, без переходов в себя', () => {
      for (const [table, values] of [
        [ORDER_STATUS_TRANSITIONS, Object.values(OrderStatus)],
        [ATTEMPT_TRANSITIONS, Object.values(A)],
        [OPERATION_TRANSITIONS, Object.values(O)],
      ] as const) {
        expect(Object.keys(table).sort()).toEqual([...values].sort());
        for (const [from, targets] of Object.entries(table)) {
          expect(targets).not.toContain(from);
        }
      }
    });

    it('завершённые состояния окончательны', () => {
      expect(ORDER_STATUS_TRANSITIONS.COMPLETED).toEqual([]);
      expect(ORDER_STATUS_TRANSITIONS.CANCELLED).toEqual([]);
      expect(ATTEMPT_TRANSITIONS.CANCELLED).toEqual([]);
      expect(ATTEMPT_TRANSITIONS.REFUNDED).toEqual([]);
      expect(OPERATION_TRANSITIONS.SUCCEEDED).toEqual([]);
      expect(OPERATION_TRANSITIONS.FAILED).toEqual([]);
    });
  });

  describe('статус заказа', () => {
    const order = (overrides: Partial<Parameters<typeof checkOrderStatusTransition>[0]> = {}) => ({
      status: OrderStatus.NEW,
      deliveryMethod: DeliveryMethod.COURIER,
      paymentMethod: PaymentMethod.CASH,
      paymentStatus: P.UNPAID,
      ...overrides,
    });

    it('проверяет каждую пару статусов по таблице', () => {
      for (const from of Object.values(OrderStatus)) {
        for (const to of Object.values(OrderStatus)) {
          const check = checkOrderStatusTransition(order({ status: from }), to);
          const allowed = ORDER_STATUS_TRANSITIONS[from].includes(to) && !(from === 'PREPARING' && to === 'COMPLETED');
          expect({ from, to, ok: check.ok }).toEqual({ from, to, ok: allowed });
        }
      }
    });

    it('самовывоз не доставляется, а курьерский заказ не завершается без доставки', () => {
      const pickup = order({ deliveryMethod: DeliveryMethod.PICKUP, status: OrderStatus.PREPARING });
      expect(reason(checkOrderStatusTransition(pickup, OrderStatus.DELIVERING))).toBe('PICKUP_HAS_NO_DELIVERY');
      expect(checkOrderStatusTransition(pickup, OrderStatus.COMPLETED).ok).toBe(true);
      const courier = order({ status: OrderStatus.PREPARING });
      expect(reason(checkOrderStatusTransition(courier, OrderStatus.COMPLETED))).toBe('COURIER_ORDER_MUST_BE_DELIVERED');
    });

    it('отменённый заказ не восстанавливается', () => {
      for (const to of Object.values(OrderStatus)) {
        expect(checkOrderStatusTransition(order({ status: OrderStatus.CANCELLED }), to).ok).toBe(false);
      }
    });

    it('онлайн-заказ подтверждается только после списания и не отменяется сменой статуса, пока держит деньги', () => {
      const online = (paymentStatus: P) => order({ paymentMethod: PaymentMethod.ONLINE_CARD, paymentStatus });
      for (const status of [P.UNPAID, P.PENDING, P.AUTHORIZED, P.FAILED]) {
        expect(reason(checkOrderStatusTransition(online(status), OrderStatus.CONFIRMED))).toBe('ONLINE_ORDER_NOT_PAID');
      }
      expect(checkOrderStatusTransition(online(P.PAID), OrderStatus.CONFIRMED).ok).toBe(true);
      expect(reason(checkOrderStatusTransition(online(P.AUTHORIZED), OrderStatus.CANCELLED))).toBe('ONLINE_ORDER_HAS_MONEY');
      expect(reason(checkOrderStatusTransition(online(P.PAID), OrderStatus.CANCELLED))).toBe('ONLINE_ORDER_HAS_MONEY');
      // Срок оплаты прошёл, попытка ещё открыта или не удалась: заказ отменяется
      expect(checkOrderStatusTransition(online(P.PENDING), OrderStatus.CANCELLED).ok).toBe(true);
      expect(checkOrderStatusTransition(online(P.FAILED), OrderStatus.CANCELLED).ok).toBe(true);
    });
  });

  describe('попытка оплаты', () => {
    it('по данным банка: деньги не понижаются, отмена и возврат — только операцией', () => {
      expect(checkAttemptTransition(A.PENDING, A.AUTHORIZED, 'bank-state').ok).toBe(true);
      expect(checkAttemptTransition(A.PENDING, A.CHARGED, 'bank-state').ok).toBe(true);
      expect(checkAttemptTransition(A.PENDING, A.DECLINED, 'bank-state').ok).toBe(true);
      expect(reason(checkAttemptTransition(A.AUTHORIZED, A.DECLINED, 'bank-state'))).toBe('MONEY_STATE_DOWNGRADE');
      expect(reason(checkAttemptTransition(A.CHARGED, A.DECLINED, 'bank-state'))).toBe('MONEY_STATE_DOWNGRADE');
      expect(reason(checkAttemptTransition(A.REFUNDED, A.CHARGED, 'bank-state'))).toBe('MONEY_STATE_DOWNGRADE');
      expect(reason(checkAttemptTransition(A.AUTHORIZED, A.CANCELLED, 'bank-state'))).toBe('REQUIRES_OPERATION');
      expect(reason(checkAttemptTransition(A.CHARGED, A.REFUNDED, 'bank-state'))).toBe('REQUIRES_OPERATION');
    });

    it('после отказа или истечения деньги всё равно засчитываются (другая карта, запоздалое подтверждение)', () => {
      for (const from of [A.DECLINED, A.EXPIRED]) {
        expect(checkAttemptTransition(from, A.AUTHORIZED, 'bank-state').ok).toBe(true);
        expect(checkAttemptTransition(from, A.CHARGED, 'bank-state').ok).toBe(true);
        expect(checkAttemptTransition(from, A.PENDING, 'bank-state').ok).toBe(false);
      }
    });

    it('операция переводит попытку только в своё целевое состояние', () => {
      expect(checkAttemptTransition(A.AUTHORIZED, A.CHARGED, T.CHARGE).ok).toBe(true);
      expect(checkAttemptTransition(A.AUTHORIZED, A.CANCELLED, T.CANCEL).ok).toBe(true);
      expect(checkAttemptTransition(A.CHARGED, A.REFUNDED, T.REFUND).ok).toBe(true);
      expect(reason(checkAttemptTransition(A.AUTHORIZED, A.CANCELLED, T.CHARGE))).toBe('OPERATION_TARGET_MISMATCH');
      expect(checkAttemptTransition(A.CANCELLED, A.CHARGED, T.CHARGE).ok).toBe(false);
    });

    it('операции разрешены только из своего состояния попытки', () => {
      const allowed = { CHARGE: A.AUTHORIZED, CANCEL: A.AUTHORIZED, REFUND: A.CHARGED } as const;
      for (const type of Object.values(T)) {
        for (const status of Object.values(A)) {
          expect(checkOperationPrecondition(status, type).ok).toBe(status === allowed[type]);
        }
      }
    });
  });

  describe('банковская операция: неизвестный исход не признаётся успехом', () => {
    const op = (status: O, type: T = T.CHARGE, transactionId: string | null = 'tx-1') => ({ status, type, transactionId });
    const none: OperationEvidence = { kind: 'none' };
    const bank: OperationEvidence = { kind: 'bank-response' };
    const statusApi = (attemptStatus: A, transactionId = 'tx-1'): OperationEvidence => ({
      kind: 'status-api',
      transactionId,
      attemptStatus,
    });

    it('прямой ответ банка завершает только что отправленную операцию', () => {
      expect(checkOperationTransition(op(O.REQUESTED), O.SUCCEEDED, bank).ok).toBe(true);
      expect(checkOperationTransition(op(O.REQUESTED), O.FAILED, bank).ok).toBe(true);
    });

    it('без доказательства — только UNKNOWN', () => {
      expect(checkOperationTransition(op(O.REQUESTED), O.UNKNOWN, none).ok).toBe(true);
      expect(reason(checkOperationTransition(op(O.REQUESTED), O.SUCCEEDED, none))).toBe('UNVERIFIED_OUTCOME');
      expect(reason(checkOperationTransition(op(O.REQUESTED), O.UNKNOWN, bank))).toBe('EVIDENCE_CONTRADICTS_UNKNOWN');
    });

    it('UNKNOWN → SUCCEEDED только по сверке с той же транзакцией и целевым статусом операции', () => {
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.SUCCEEDED, none))).toBe('UNVERIFIED_OUTCOME');
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.SUCCEEDED, bank))).toBe('UNVERIFIED_OUTCOME');
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.SUCCEEDED, statusApi(A.CHARGED, 'tx-2')))).toBe(
        'EVIDENCE_TRANSACTION_MISMATCH',
      );
      expect(reason(checkOperationTransition(op(O.UNKNOWN, T.CHARGE, null), O.SUCCEEDED, statusApi(A.CHARGED)))).toBe(
        'EVIDENCE_TRANSACTION_MISMATCH',
      );
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.SUCCEEDED, statusApi(A.AUTHORIZED)))).toBe(
        'EVIDENCE_STATUS_MISMATCH',
      );
      expect(checkOperationTransition(op(O.UNKNOWN), O.SUCCEEDED, statusApi(A.CHARGED)).ok).toBe(true);
      expect(checkOperationTransition(op(O.UNKNOWN, T.REFUND), O.SUCCEEDED, statusApi(A.REFUNDED)).ok).toBe(true);
    });

    it('UNKNOWN → FAILED только если сверка показала, что целевое состояние не достигнуто', () => {
      expect(checkOperationTransition(op(O.UNKNOWN), O.FAILED, statusApi(A.AUTHORIZED)).ok).toBe(true);
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.FAILED, statusApi(A.CHARGED)))).toBe(
        'EVIDENCE_STATUS_MISMATCH',
      );
      expect(reason(checkOperationTransition(op(O.UNKNOWN), O.FAILED, bank))).toBe('UNVERIFIED_OUTCOME');
    });

    it('завершённая операция не меняется', () => {
      for (const to of Object.values(O)) {
        expect(checkOperationTransition(op(O.SUCCEEDED), to, statusApi(A.CHARGED)).ok).toBe(false);
        expect(checkOperationTransition(op(O.FAILED), to, statusApi(A.CHARGED)).ok).toBe(false);
      }
    });
  });

  describe('статус оплаты заказа выводится из попыток', () => {
    it.each([
      [[], P.UNPAID],
      [[A.PENDING], P.PENDING],
      [[A.DECLINED], P.FAILED],
      [[A.EXPIRED, A.DECLINED], P.FAILED],
      [[A.DECLINED, A.PENDING], P.PENDING],
      [[A.AUTHORIZED], P.AUTHORIZED],
      [[A.CHARGED], P.PAID],
      [[A.CANCELLED], P.CANCELLED],
      [[A.REFUNDED], P.REFUNDED],
      // Двойная оплата: пока одна попытка списана, заказ оплачен
      [[A.CHARGED, A.AUTHORIZED], P.PAID],
      [[A.REFUNDED, A.CHARGED], P.PAID],
      [[A.EXPIRED, A.AUTHORIZED], P.AUTHORIZED],
    ] as [A[], P][])('%j → %s', (statuses, expected) => {
      expect(deriveOrderPaymentStatus(attempts(...statuses))).toBe(expected);
    });
  });

  describe('окончательность оплаты и срок хранения', () => {
    it('окончательна только без открытых попыток и незавершённых операций', () => {
      expect(isPaymentFinal(P.PAID, attempts(A.CHARGED), [])).toBe(true);
      expect(isPaymentFinal(P.PAID, attempts(A.CHARGED), [{ status: O.REQUESTED }])).toBe(false);
      expect(isPaymentFinal(P.PAID, attempts(A.CHARGED), [{ status: O.UNKNOWN }])).toBe(false);
      expect(isPaymentFinal(P.PAID, attempts(A.CHARGED), [{ status: O.SUCCEEDED }, { status: O.FAILED }])).toBe(true);
      expect(isPaymentFinal(P.FAILED, attempts(A.DECLINED, A.PENDING), [])).toBe(false);
      expect(isPaymentFinal(P.AUTHORIZED, attempts(A.AUTHORIZED), [])).toBe(false);
      expect(isPaymentFinal(P.UNPAID, [], [])).toBe(false);
      expect(FINAL_PAYMENT_STATUSES).toEqual([P.PAID, P.FAILED, P.CANCELLED, P.REFUNDED]);
    });

    it('отсчёт срока хранения начинается заново при смене окончательного статуса и сбрасывается вне его', () => {
      const t0 = new Date('2026-12-01T00:00:00Z');
      const t1 = new Date('2026-12-05T00:00:00Z');
      // Впервые окончательна
      expect(nextPaymentFinalizedAt({ previous: null, previousStatus: P.AUTHORIZED, nextStatus: P.PAID, final: true, now: t0 })).toEqual(t0);
      // Без изменений — прежнее значение
      expect(nextPaymentFinalizedAt({ previous: t0, previousStatus: P.PAID, nextStatus: P.PAID, final: true, now: t1 })).toEqual(t0);
      // Идёт возврат: не окончательна, в очистку не попадает
      expect(nextPaymentFinalizedAt({ previous: t0, previousStatus: P.PAID, nextStatus: P.PAID, final: false, now: t1 })).toBeNull();
      // Возврат завершён: 90 дней считаются от него
      expect(nextPaymentFinalizedAt({ previous: null, previousStatus: P.PAID, nextStatus: P.REFUNDED, final: true, now: t1 })).toEqual(t1);
      expect(nextPaymentFinalizedAt({ previous: t0, previousStatus: P.FAILED, nextStatus: P.PAID, final: true, now: t1 })).toEqual(t1);
    });
  });

  describe('новая попытка оплаты', () => {
    const now = new Date('2026-12-04T10:00:00Z');
    const order = (overrides: Partial<Parameters<typeof checkStartAttempt>[0]> = {}) => ({
      status: OrderStatus.NEW,
      paymentMethod: PaymentMethod.ONLINE_CARD,
      paymentDueAt: new Date(now.getTime() + 60_000),
      attempts: [] as { status: A }[],
      ...overrides,
    });

    it('разрешена для нового онлайн-заказа до срока оплаты', () => {
      expect(checkStartAttempt(order(), now).ok).toBe(true);
      expect(checkStartAttempt(order({ attempts: attempts(A.DECLINED, A.EXPIRED) }), now).ok).toBe(true);
    });

    it.each([
      [{ paymentMethod: PaymentMethod.CASH, paymentDueAt: null }, 'NOT_ONLINE_PAYMENT'],
      [{ status: OrderStatus.CANCELLED }, 'ORDER_NOT_AWAITING_PAYMENT'],
      [{ paymentDueAt: now }, 'PAYMENT_DEADLINE_PASSED'],
      [{ attempts: attempts(A.PENDING) }, 'ATTEMPT_ALREADY_OPEN'],
      [{ attempts: attempts(A.AUTHORIZED) }, 'ATTEMPT_ALREADY_OPEN'],
      [{ attempts: attempts(A.CHARGED) }, 'ORDER_ALREADY_HAS_PAYMENT'],
      [{ attempts: attempts(A.REFUNDED) }, 'ORDER_ALREADY_HAS_PAYMENT'],
      [{ attempts: attempts(A.CANCELLED) }, 'ORDER_ALREADY_HAS_PAYMENT'],
    ] as const)('отклоняется: %j → %s', (overrides, expected) => {
      expect(reason(checkStartAttempt(order(overrides as never), now))).toBe(expected);
    });

    it('двойная оплата обнаруживается по другой попытке с деньгами', () => {
      const list = [
        { id: 'a', status: A.CHARGED },
        { id: 'b', status: A.DECLINED },
      ];
      expect(hasOtherMoneyAttempt(list, 'b')).toBe(true);
      expect(hasOtherMoneyAttempt(list, 'a')).toBe(false);
    });
  });
});
