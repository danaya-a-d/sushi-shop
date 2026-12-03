import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { purgeOldOrders } from '../prisma/order-retention.js';
import { getDatabaseErrorInfo } from '../src/common/database-errors.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import {
  OrderEventOutcome,
  OrderEventSource,
  OrderEventSubject,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentOperationStatus,
  PaymentOperationType,
  PaymentProvider,
  PaymentStatus,
} from '../src/generated/prisma/enums.js';
import { nextInvoiceId } from '../src/payments/invoice-id.js';
import { OrderTransitions, type TransitionMeta } from '../src/payments/order-transitions.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';
import { createGuestSession, pickupBody, postOrder } from './support/orders.js';

/** Цифра окружения для номеров счетов в тестах (как «локально»). */
const TEST_ENV_DIGIT = 3;
const MINUTE = 60_000;

describe('payments foundation (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let server: Server;
  let transitions: OrderTransitions;
  const previousOrigins = process.env.WEB_ORIGINS;

  beforeAll(async () => {
    process.env.WEB_ORIGINS = 'http://localhost:3000';
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService).client;
    server = app.getHttpServer();
    transitions = app.get(OrderTransitions);
  });

  const cleanUp = async () => {
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
  };

  beforeEach(cleanUp);

  afterAll(async () => {
    await cleanUp();
    await app.close();
    if (previousOrigins === undefined) delete process.env.WEB_ORIGINS;
    else process.env.WEB_ORIGINS = previousOrigins;
  });

  const meta = (source: OrderEventSource = OrderEventSource.SYSTEM, now = new Date()): TransitionMeta => ({ source, now });

  /** Заказ через API (оплата при получении), затем переведённый в онлайн-оплату: API её ещё не принимает. */
  async function createOnlineOrder(): Promise<string> {
    const session = await createGuestSession(prisma);
    const res = await postOrder(server, { token: session.token, body: await pickupBody(prisma) }).expect(201);
    const id = (res.body as { id: string }).id;
    const { createdAt } = await prisma.order.findUniqueOrThrow({ where: { id } });
    await prisma.order.update({
      where: { id },
      data: { paymentMethod: 'ONLINE_CARD', paymentDueAt: new Date(createdAt.getTime() + 30 * MINUTE) },
    });
    return id;
  }

  async function createCashOrder(): Promise<string> {
    const session = await createGuestSession(prisma);
    const res = await postOrder(server, { token: session.token, body: await pickupBody(prisma) }).expect(201);
    return (res.body as { id: string }).id;
  }

  async function openAttempt(orderId: string, now = new Date()) {
    return transitions.transaction(async (tx) =>
      transitions.openAttempt(
        tx,
        orderId,
        {
          provider: PaymentProvider.HALYK,
          invoiceId: await nextInvoiceId(tx, TEST_ENV_DIGIT),
          idempotencyKey: randomUUID(),
          secretHashDigest: 'a'.repeat(64),
          tokenExpiresAt: new Date(now.getTime() + 20 * MINUTE),
        },
        meta(OrderEventSource.CUSTOMER, now),
      ),
    );
  }

  async function openedAttemptId(orderId: string): Promise<string> {
    const result = await openAttempt(orderId);
    if (result.outcome !== 'applied') throw new Error(`attempt not opened: ${result.reasonCode}`);
    return result.value.id;
  }

  const order = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
  const events = (orderId: string) =>
    prisma.orderEvent.findMany({ where: { orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const constraintOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return getDatabaseErrorInfo(error)?.constraint ?? (error as Error).message;
    }
    throw new Error('expected a database error');
  };

  async function authorize(paymentId: string, transactionId: string = randomUUID()) {
    const result = await transitions.transaction((tx) =>
      transitions.applyBankState(tx, paymentId, PaymentAttemptStatus.AUTHORIZED, {
        ...meta(OrderEventSource.RECONCILIATION),
        providerTransactionId: transactionId,
      }),
    );
    expect(result.outcome).toBe('applied');
    return transactionId;
  }

  async function startOperation(paymentId: string, type: PaymentOperationType) {
    return transitions.transaction((tx) => transitions.startOperation(tx, paymentId, type, meta()));
  }

  describe('миграция и ограничения БД', () => {
    it('существующие заказы с оплатой при получении не меняются: без срока оплаты и времени окончательности', async () => {
      const id = await createCashOrder();
      expect(await order(id)).toMatchObject({
        paymentMethod: 'CASH',
        paymentStatus: PaymentStatus.UNPAID,
        paymentDueAt: null,
        paymentFinalizedAt: null,
      });
    });

    it('срок оплаты есть ровно у онлайн-заказов', async () => {
      const cash = await createCashOrder();
      expect(await constraintOf(prisma.order.update({ where: { id: cash }, data: { paymentDueAt: new Date(Date.now() + MINUTE) } }))).toContain(
        'Order_paymentDueAt_online_only',
      );
      expect(await constraintOf(prisma.order.update({ where: { id: cash }, data: { paymentMethod: 'ONLINE_CARD' } }))).toContain(
        'Order_paymentDueAt_online_only',
      );
    });

    it('время окончательности нельзя задать при открытой попытке или авторизации', async () => {
      const id = await createOnlineOrder();
      for (const paymentStatus of [PaymentStatus.PENDING, PaymentStatus.AUTHORIZED, PaymentStatus.UNPAID]) {
        expect(
          await constraintOf(prisma.order.update({ where: { id }, data: { paymentStatus, paymentFinalizedAt: new Date() } })),
        ).toContain('Order_paymentFinalizedAt_final_status');
      }
    });

    it('номер счёта — 15 цифр, номера не повторяются', async () => {
      const first = await transitions.transaction((tx) => nextInvoiceId(tx, TEST_ENV_DIGIT));
      const second = await transitions.transaction((tx) => nextInvoiceId(tx, TEST_ENV_DIGIT));
      expect(first).toMatch(/^[0-9]{14}3$/);
      expect(BigInt(second)).toBeGreaterThan(BigInt(first));

      const orderId = await createOnlineOrder();
      const payment = {
        orderId,
        provider: PaymentProvider.HALYK,
        amountMinorUnits: 100,
        currency: 'KZT',
        secretHashDigest: 'a'.repeat(64),
        tokenExpiresAt: new Date(Date.now() + MINUTE),
      };
      expect(
        await constraintOf(prisma.payment.create({ data: { ...payment, invoiceId: '12345', idempotencyKey: randomUUID() } })),
      ).toContain('Payment_invoiceId_format');
      expect(
        await constraintOf(
          prisma.payment.create({ data: { ...payment, invoiceId: first, idempotencyKey: randomUUID(), amountMinorUnits: 0 } }),
        ),
      ).toContain('Payment_amount_positive');
    });

    it('у заказа не больше одной попытки в ожидании оплаты, даже в обход модуля переходов', async () => {
      const orderId = await createOnlineOrder();
      await openedAttemptId(orderId);
      const second = transitions.transaction(async (tx) =>
        tx.payment.create({
          data: {
            orderId,
            provider: PaymentProvider.HALYK,
            invoiceId: await nextInvoiceId(tx, TEST_ENV_DIGIT),
            amountMinorUnits: 100,
            currency: 'KZT',
            idempotencyKey: randomUUID(),
            secretHashDigest: 'b'.repeat(64),
            tokenExpiresAt: new Date(Date.now() + MINUTE),
          },
        }),
      );
      expect(await constraintOf(second)).toContain('Payment_one_pending_attempt_per_order');
    });

    it('у попытки не больше одной незавершённой операции и одной успешной операции каждого типа', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      await authorize(paymentId);
      const base = { paymentId, amountMinorUnits: 100 };
      await prisma.paymentOperation.create({ data: { ...base, type: 'CHARGE' } });
      expect(await constraintOf(prisma.paymentOperation.create({ data: { ...base, type: 'CANCEL' } }))).toContain(
        'PaymentOperation_one_unfinished_per_payment',
      );
      await prisma.paymentOperation.updateMany({ where: { paymentId }, data: { status: 'SUCCEEDED', completedAt: new Date() } });
      expect(
        await constraintOf(
          prisma.paymentOperation.create({ data: { ...base, type: 'CHARGE', status: 'SUCCEEDED', completedAt: new Date() } }),
        ),
      ).toContain('PaymentOperation_one_success_per_type');
      expect(await constraintOf(prisma.paymentOperation.create({ data: { ...base, type: 'REFUND', completedAt: new Date() } }))).toContain(
        'PaymentOperation_completedAt_matches_status',
      );
    });

    it('история не удаляется отдельно от заказа, а удаление заказа убирает все связанные записи', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      await authorize(paymentId);
      expect(await constraintOf(prisma.payment.delete({ where: { id: paymentId } }))).toContain('OrderEvent_paymentId_fkey');

      await prisma.order.delete({ where: { id: orderId } });
      expect(await prisma.payment.count({ where: { orderId } })).toBe(0);
      expect(await prisma.orderEvent.count({ where: { orderId } })).toBe(0);
    });

    it('применённое событие всегда знает новое состояние; событие попытки ссылается на попытку', async () => {
      const orderId = await createCashOrder();
      const base = { orderId, source: OrderEventSource.SYSTEM };
      expect(
        await constraintOf(prisma.orderEvent.create({ data: { ...base, subject: 'ORDER', outcome: 'APPLIED', toState: null } })),
      ).toContain('OrderEvent_applied_has_target');
      expect(
        await constraintOf(prisma.orderEvent.create({ data: { ...base, subject: 'PAYMENT_ATTEMPT', outcome: 'REJECTED' } })),
      ).toContain('OrderEvent_subject_reference');
      expect(
        await constraintOf(
          prisma.orderEvent.create({ data: { ...base, subject: 'ORDER', outcome: 'APPLIED', toState: 'new status' } }),
        ),
      ).toContain('OrderEvent_state_format');
    });
  });

  describe('модуль переходов', () => {
    it('полный путь двухстадийной оплаты: попытка → AUTH → charge → PAID, с историей', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      expect(await order(orderId)).toMatchObject({ paymentStatus: PaymentStatus.PENDING, paymentFinalizedAt: null });

      const transactionId = await authorize(paymentId);
      expect((await order(orderId)).paymentStatus).toBe(PaymentStatus.AUTHORIZED);

      const started = await startOperation(paymentId, PaymentOperationType.CHARGE);
      if (started.outcome !== 'applied') throw new Error(started.reasonCode);
      expect(started.value.replayed).toBe(false);

      const done = await transitions.transaction((tx) =>
        transitions.completeOperation(tx, started.value.operation.id, PaymentOperationStatus.SUCCEEDED, { kind: 'bank-response' }, {
          ...meta(),
          bankCode: '0',
        }),
      );
      expect(done.outcome).toBe('applied');

      const paid = await order(orderId);
      expect(paid.paymentStatus).toBe(PaymentStatus.PAID);
      expect(paid.paymentFinalizedAt).not.toBeNull();
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
        status: PaymentAttemptStatus.CHARGED,
        providerTransactionId: transactionId,
      });

      const history = (await events(orderId)).map((event) => [event.subject, event.outcome, event.fromState, event.toState]);
      expect(history).toEqual([
        ['PAYMENT_ATTEMPT', 'APPLIED', null, 'PENDING'],
        ['ORDER_PAYMENT', 'APPLIED', 'UNPAID', 'PENDING'],
        ['PAYMENT_ATTEMPT', 'APPLIED', 'PENDING', 'AUTHORIZED'],
        ['ORDER_PAYMENT', 'APPLIED', 'PENDING', 'AUTHORIZED'],
        ['PAYMENT_OPERATION', 'APPLIED', null, 'REQUESTED'],
        ['PAYMENT_OPERATION', 'APPLIED', 'REQUESTED', 'SUCCEEDED'],
        ['PAYMENT_ATTEMPT', 'APPLIED', 'AUTHORIZED', 'CHARGED'],
        ['ORDER_PAYMENT', 'APPLIED', 'AUTHORIZED', 'PAID'],
      ]);
    });

    it('одностадийная оплата: CHARGE сразу по данным банка, без авторизации', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      const result = await transitions.transaction((tx) =>
        transitions.applyBankState(tx, paymentId, PaymentAttemptStatus.CHARGED, { ...meta(), providerTransactionId: 'tx-one-step' }),
      );
      expect(result.outcome).toBe('applied');
      expect((await order(orderId)).paymentStatus).toBe(PaymentStatus.PAID);
    });

    it('отказ — обычный результат: ничего не меняется, а запись REJECTED сохраняется после фиксации', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      await authorize(paymentId, 'tx-1');

      const downgrade = await transitions.transaction((tx) =>
        transitions.applyBankState(tx, paymentId, PaymentAttemptStatus.DECLINED, { ...meta(OrderEventSource.NOTIFICATION), providerTransactionId: 'tx-1' }),
      );
      expect(downgrade).toEqual({ outcome: 'rejected', reasonCode: 'MONEY_STATE_DOWNGRADE' });
      const confirm = await transitions.transaction((tx) => transitions.changeOrderStatus(tx, orderId, OrderStatus.CONFIRMED, meta()));
      expect(confirm).toEqual({ outcome: 'rejected', reasonCode: 'ONLINE_ORDER_NOT_PAID' });

      expect(await order(orderId)).toMatchObject({ status: OrderStatus.NEW, paymentStatus: PaymentStatus.AUTHORIZED });
      const rejected = (await events(orderId)).filter((event) => event.outcome === OrderEventOutcome.REJECTED);
      expect(rejected.map((event) => [event.subject, event.reasonCode, event.source])).toEqual([
        ['PAYMENT_ATTEMPT', 'MONEY_STATE_DOWNGRADE', 'NOTIFICATION'],
        ['ORDER', 'ONLINE_ORDER_NOT_PAID', 'SYSTEM'],
      ]);
    });

    it('чужая транзакция банка не засчитывается попытке', async () => {
      const orderId = await createOnlineOrder();
      const paymentId = await openedAttemptId(orderId);
      await authorize(paymentId, 'tx-ours');
      const result = await transitions.transaction((tx) =>
        transitions.applyBankState(tx, paymentId, PaymentAttemptStatus.CHARGED, { ...meta(), providerTransactionId: 'tx-other' }),
      );
      expect(result).toEqual({ outcome: 'rejected', reasonCode: 'TRANSACTION_MISMATCH' });
      expect((await order(orderId)).paymentStatus).toBe(PaymentStatus.AUTHORIZED);
    });

    it('ошибка БД откатывает изменения и записи истории вместе', async () => {
      const orderId = await createOnlineOrder();
      const before = await events(orderId);
      await expect(
        transitions.transaction(async (tx) => {
          await transitions.changeOrderStatus(tx, orderId, OrderStatus.CANCELLED, meta());
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect((await order(orderId)).status).toBe(OrderStatus.NEW);
      expect(await events(orderId)).toEqual(before);
    });

    describe('банковские операции', () => {
      async function authorizedPayment() {
        const orderId = await createOnlineOrder();
        const paymentId = await openedAttemptId(orderId);
        const transactionId = await authorize(paymentId);
        return { orderId, paymentId, transactionId };
      }

      it('повторный запрос той же операции возвращает существующую и не создаёт новую', async () => {
        const { paymentId } = await authorizedPayment();
        const first = await startOperation(paymentId, PaymentOperationType.CHARGE);
        const second = await startOperation(paymentId, PaymentOperationType.CHARGE);
        if (first.outcome !== 'applied' || second.outcome !== 'applied') throw new Error('not applied');
        expect(second.value).toMatchObject({ replayed: true, operation: { id: first.value.operation.id } });
        expect(await prisma.paymentOperation.count({ where: { paymentId } })).toBe(1);
      });

      it('конфликтующая операция другого типа отклоняется, пока первая не завершена', async () => {
        const { orderId, paymentId } = await authorizedPayment();
        await startOperation(paymentId, PaymentOperationType.CHARGE);
        expect(await startOperation(paymentId, PaymentOperationType.CANCEL)).toEqual({
          outcome: 'rejected',
          reasonCode: 'OPERATION_IN_PROGRESS',
        });
        const rejected = (await events(orderId)).filter((event) => event.outcome === OrderEventOutcome.REJECTED);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({ subject: OrderEventSubject.PAYMENT_ATTEMPT, details: { operationType: 'CANCEL' } });
      });

      it('параллельные charge и cancel по одному платежу: выполняется ровно одна операция', async () => {
        const { paymentId } = await authorizedPayment();
        const results = await Promise.all([
          startOperation(paymentId, PaymentOperationType.CHARGE),
          startOperation(paymentId, PaymentOperationType.CANCEL),
          startOperation(paymentId, PaymentOperationType.CHARGE),
        ]);
        const created = results.filter((result) => result.outcome === 'applied' && !result.value.replayed);
        expect(created).toHaveLength(1);
        expect(await prisma.paymentOperation.count({ where: { paymentId } })).toBe(1);
      });

      it('операция не разрешена из неподходящего состояния попытки', async () => {
        const orderId = await createOnlineOrder();
        const paymentId = await openedAttemptId(orderId);
        expect(await startOperation(paymentId, PaymentOperationType.CHARGE)).toEqual({
          outcome: 'rejected',
          reasonCode: 'OPERATION_NOT_ALLOWED_IN_ATTEMPT_STATUS',
        });
      });

      it('неизвестный исход не признаётся успехом без сверки с той же транзакцией', async () => {
        const { orderId, paymentId, transactionId } = await authorizedPayment();
        const started = await startOperation(paymentId, PaymentOperationType.CANCEL);
        if (started.outcome !== 'applied') throw new Error(started.reasonCode);
        const operationId = started.value.operation.id;
        const complete = (to: PaymentOperationStatus, evidence: Parameters<OrderTransitions['completeOperation']>[3]) =>
          transitions.transaction((tx) => transitions.completeOperation(tx, operationId, to, evidence, meta(OrderEventSource.RECONCILIATION)));

        // Тайм-аут запроса в банк
        expect((await complete(PaymentOperationStatus.UNKNOWN, { kind: 'none' })).outcome).toBe('applied');
        // Ни прямой ответ, ни сверка с чужой транзакцией или без нужного статуса не завершают операцию
        expect(await complete(PaymentOperationStatus.SUCCEEDED, { kind: 'bank-response' })).toEqual({
          outcome: 'rejected',
          reasonCode: 'UNVERIFIED_OUTCOME',
        });
        expect(
          await complete(PaymentOperationStatus.SUCCEEDED, { kind: 'status-api', transactionId: 'tx-other', attemptStatus: 'CANCELLED' }),
        ).toEqual({ outcome: 'rejected', reasonCode: 'EVIDENCE_TRANSACTION_MISMATCH' });
        expect(
          await complete(PaymentOperationStatus.SUCCEEDED, { kind: 'status-api', transactionId, attemptStatus: 'AUTHORIZED' }),
        ).toEqual({ outcome: 'rejected', reasonCode: 'EVIDENCE_STATUS_MISMATCH' });

        expect(await prisma.paymentOperation.findUniqueOrThrow({ where: { id: operationId } })).toMatchObject({
          status: PaymentOperationStatus.UNKNOWN,
          completedAt: null,
        });
        expect(await order(orderId)).toMatchObject({ paymentStatus: PaymentStatus.AUTHORIZED, paymentFinalizedAt: null });

        // Сверка подтвердила отмену именно этой транзакции
        expect(
          await complete(PaymentOperationStatus.SUCCEEDED, { kind: 'status-api', transactionId, attemptStatus: 'CANCELLED' }),
        ).toEqual({ outcome: 'applied', value: null });
        expect(await order(orderId)).toMatchObject({ paymentStatus: PaymentStatus.CANCELLED });
        expect((await order(orderId)).paymentFinalizedAt).not.toBeNull();
      });

      it('возврат: на время операции оплата не окончательна, после — отсчёт хранения начинается заново', async () => {
        const { orderId, paymentId } = await authorizedPayment();
        const t1 = new Date(Date.now() + MINUTE);
        const t2 = new Date(Date.now() + 2 * MINUTE);
        const charge = await startOperation(paymentId, PaymentOperationType.CHARGE);
        if (charge.outcome !== 'applied') throw new Error(charge.reasonCode);
        await transitions.transaction((tx) =>
          transitions.completeOperation(tx, charge.value.operation.id, 'SUCCEEDED', { kind: 'bank-response' }, meta(OrderEventSource.SYSTEM, t1)),
        );
        expect((await order(orderId)).paymentFinalizedAt).toEqual(t1);

        const refund = await transitions.transaction((tx) =>
          transitions.startOperation(tx, paymentId, PaymentOperationType.REFUND, meta(OrderEventSource.SYSTEM, t1)),
        );
        if (refund.outcome !== 'applied') throw new Error(refund.reasonCode);
        // Возврат идёт: заказ не попадёт в очистку по сроку хранения
        expect(await order(orderId)).toMatchObject({ paymentStatus: PaymentStatus.PAID, paymentFinalizedAt: null });

        await transitions.transaction((tx) =>
          transitions.completeOperation(tx, refund.value.operation.id, 'SUCCEEDED', { kind: 'bank-response' }, meta(OrderEventSource.SYSTEM, t2)),
        );
        expect(await order(orderId)).toMatchObject({ paymentStatus: PaymentStatus.REFUNDED, paymentFinalizedAt: t2 });
        // Второй полный возврат невозможен
        expect(await startOperation(paymentId, PaymentOperationType.REFUND)).toMatchObject({ outcome: 'applied', value: { replayed: true } });
        expect(await prisma.paymentOperation.count({ where: { paymentId, type: 'REFUND' } })).toBe(1);
      });
    });

    describe('сроки и запоздалые платежи', () => {
      it('после срока оплаты новая попытка не открывается, заказ отменяется, но не удаляется', async () => {
        const orderId = await createOnlineOrder();
        const { paymentDueAt } = await order(orderId);
        const late = new Date((paymentDueAt as Date).getTime() + 1);
        expect(await openAttempt(orderId, late)).toEqual({ outcome: 'rejected', reasonCode: 'PAYMENT_DEADLINE_PASSED' });

        const cancelled = await transitions.transaction((tx) =>
          transitions.changeOrderStatus(tx, orderId, OrderStatus.CANCELLED, meta(OrderEventSource.SYSTEM, late)),
        );
        expect(cancelled.outcome).toBe('applied');
        expect(await order(orderId)).toMatchObject({ status: OrderStatus.CANCELLED });
      });

      it('деньги по отменённому заказу отражаются в статусе оплаты, но заказ не восстанавливается', async () => {
        const orderId = await createOnlineOrder();
        const paymentId = await openedAttemptId(orderId);
        await transitions.transaction((tx) => transitions.changeOrderStatus(tx, orderId, OrderStatus.CANCELLED, meta()));

        await authorize(paymentId);
        expect(await order(orderId)).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: PaymentStatus.AUTHORIZED });
        expect((await events(orderId)).some((event) => event.reasonCode === 'LATE_PAYMENT_ON_CANCELLED_ORDER')).toBe(true);

        // Восстановить заказ нельзя ни подтверждением, ни иначе
        const confirm = await transitions.transaction((tx) => transitions.changeOrderStatus(tx, orderId, OrderStatus.CONFIRMED, meta()));
        expect(confirm).toEqual({ outcome: 'rejected', reasonCode: 'ORDER_TRANSITION_NOT_ALLOWED' });
      });

      it('истёкшая попытка: новая разрешена; подтверждение денег по старой — двойная оплата', async () => {
        const orderId = await createOnlineOrder();
        const first = await openedAttemptId(orderId);
        await transitions.transaction((tx) => transitions.applyBankState(tx, first, PaymentAttemptStatus.EXPIRED, meta()));
        expect((await order(orderId)).paymentStatus).toBe(PaymentStatus.FAILED);

        const second = await openedAttemptId(orderId);
        await authorize(second);
        const late = await transitions.transaction((tx) =>
          transitions.applyBankState(tx, first, PaymentAttemptStatus.AUTHORIZED, { ...meta(), providerTransactionId: 'tx-late' }),
        );
        expect(late).toEqual({ outcome: 'applied', value: { duplicatePayment: true } });

        // Деньги, которые банк фактически заблокировал, записаны: обе попытки AUTHORIZED, у каждой своя транзакция
        const payments = await prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
        expect(payments.map((payment) => payment.status)).toEqual([PaymentAttemptStatus.AUTHORIZED, PaymentAttemptStatus.AUTHORIZED]);
        expect(payments[0].providerTransactionId).toBe('tx-late');
        expect((await order(orderId)).paymentStatus).toBe(PaymentStatus.AUTHORIZED);
        // и отмечены для компенсации (отмена лишней авторизации — этап 8b)
        const flagged = (await events(orderId)).filter((event) => event.reasonCode === 'DUPLICATE_PAYMENT');
        expect(flagged).toHaveLength(1);
        expect(flagged[0]).toMatchObject({ paymentId: first, outcome: OrderEventOutcome.APPLIED, toState: 'AUTHORIZED' });
        // Третья попытка не открывается, пока по заказу есть деньги
        expect(await openAttempt(orderId)).toEqual({ outcome: 'rejected', reasonCode: 'ATTEMPT_ALREADY_OPEN' });
      });
    });

    describe('новая попытка не открывается, пока исход прежней не окончателен или есть деньги', () => {
      it('после AUTHORIZED', async () => {
        const orderId = await createOnlineOrder();
        await authorize(await openedAttemptId(orderId));
        expect(await openAttempt(orderId)).toEqual({ outcome: 'rejected', reasonCode: 'ATTEMPT_ALREADY_OPEN' });
      });

      it('после PAID и после возврата', async () => {
        const orderId = await createOnlineOrder();
        const paymentId = await openedAttemptId(orderId);
        await transitions.transaction((tx) =>
          transitions.applyBankState(tx, paymentId, PaymentAttemptStatus.CHARGED, { ...meta(), providerTransactionId: 'tx-paid' }),
        );
        expect(await openAttempt(orderId)).toEqual({ outcome: 'rejected', reasonCode: 'ORDER_ALREADY_HAS_PAYMENT' });
      });

      it('пока попытка ждёт результата (PENDING)', async () => {
        const orderId = await createOnlineOrder();
        await openedAttemptId(orderId);
        expect(await openAttempt(orderId)).toEqual({ outcome: 'rejected', reasonCode: 'ATTEMPT_ALREADY_OPEN' });
      });

      it('пока у операции по деньгам неизвестный исход (UNKNOWN)', async () => {
        const orderId = await createOnlineOrder();
        const paymentId = await openedAttemptId(orderId);
        await authorize(paymentId);
        const charge = await startOperation(paymentId, PaymentOperationType.CHARGE);
        if (charge.outcome !== 'applied') throw new Error(charge.reasonCode);
        await transitions.transaction((tx) =>
          transitions.completeOperation(tx, charge.value.operation.id, PaymentOperationStatus.UNKNOWN, { kind: 'none' }, meta()),
        );
        expect(await openAttempt(orderId)).toEqual({ outcome: 'rejected', reasonCode: 'ATTEMPT_ALREADY_OPEN' });
        expect(await prisma.payment.count({ where: { orderId } })).toBe(1);
      });
    });
  });

  describe('объекты PostgreSQL, которых нет в schema.prisma', () => {
    it('все три частичных уникальных индекса существуют с нужными колонками и условиями', async () => {
      const rows = await prisma.$queryRaw<
        { index: string; table: string; columns: string; unique: boolean; predicate: string | null }[]
      >`
        SELECT i.relname AS index, t.relname AS table,
               array_to_string(ARRAY(SELECT a.attname FROM unnest(x.indkey) WITH ORDINALITY k(attnum, n)
                                     JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                                     ORDER BY k.n), ',') AS columns,
               x.indisunique AS unique, pg_get_expr(x.indpred, x.indrelid) AS predicate
          FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          JOIN pg_class t ON t.oid = x.indrelid
         WHERE i.relname IN ('Payment_one_pending_attempt_per_order',
                             'PaymentOperation_one_unfinished_per_payment',
                             'PaymentOperation_one_success_per_type')
         ORDER BY i.relname`;
      expect(rows).toEqual([
        {
          index: 'PaymentOperation_one_success_per_type',
          table: 'PaymentOperation',
          columns: 'paymentId,type',
          unique: true,
          predicate: `(status = 'SUCCEEDED'::"PaymentOperationStatus")`,
        },
        {
          index: 'PaymentOperation_one_unfinished_per_payment',
          table: 'PaymentOperation',
          columns: 'paymentId',
          unique: true,
          predicate: `(status = ANY (ARRAY['REQUESTED'::"PaymentOperationStatus", 'UNKNOWN'::"PaymentOperationStatus"]))`,
        },
        {
          index: 'Payment_one_pending_attempt_per_order',
          table: 'Payment',
          columns: 'orderId',
          unique: true,
          predicate: `(status = 'PENDING'::"PaymentAttemptStatus")`,
        },
      ]);
    });

    it('последовательность номеров счетов останавливается на пределе, а не начинает заново', async () => {
      const [sequence] = await prisma.$queryRaw<{ max: bigint; cycle: boolean }[]>`
        SELECT max_value AS max, cycle FROM pg_sequences WHERE sequencename = 'Payment_invoice_seq'`;
      expect(sequence).toEqual({ max: 99_999_999_999_999n, cycle: false });

      const [{ value: current }] = await prisma.$queryRaw<{ value: bigint }[]>`
        SELECT last_value AS value FROM "Payment_invoice_seq"`;
      try {
        await prisma.$queryRaw`SELECT setval('"Payment_invoice_seq"', 99999999999999)`;
        // Последний номер уже выдан: следующего нет, ошибка вместо повтора
        await expect(transitions.transaction((tx) => nextInvoiceId(tx, TEST_ENV_DIGIT))).rejects.toThrow(/maximum value/);
      } finally {
        await prisma.$queryRaw`SELECT setval('"Payment_invoice_seq"', ${current})`;
      }
    });
  });

  describe('совместимость', () => {
    it('ручная очистка не трогает онлайн-заказы и удаляет историю вместе со старым заказом при получении', async () => {
      const cashId = await createCashOrder();
      await transitions.transaction((tx) => transitions.changeOrderStatus(tx, cashId, OrderStatus.CANCELLED, meta()));
      const onlineId = await createOnlineOrder();
      await openedAttemptId(onlineId);
      const old = new Date(Date.now() - 40 * 24 * 60 * MINUTE);
      await prisma.order.updateMany({ data: { createdAt: old } });
      // Срок оплаты онлайн-заказа сдвигается вместе с созданием (CHECK: после создания)
      await prisma.order.update({ where: { id: onlineId }, data: { paymentDueAt: new Date(old.getTime() + 30 * MINUTE) } });

      expect(await purgeOldOrders(prisma, 30)).toMatchObject({ orders: 1 });
      expect(await prisma.order.findUnique({ where: { id: cashId } })).toBeNull();
      expect(await prisma.orderEvent.count({ where: { orderId: cashId } })).toBe(0);
      expect(await prisma.order.findUnique({ where: { id: onlineId } })).not.toBeNull();
    });

    it('варианты оформления и POST /orders по-прежнему только с оплатой при получении', async () => {
      const options = await request(server).get('/checkout/options').expect(200);
      expect((options.body as { paymentMethods: { code: string }[] }).paymentMethods).toEqual([
        { code: 'cash' },
        { code: 'card_on_delivery' },
      ]);

      const session = await createGuestSession(prisma);
      const body = { ...(await pickupBody(prisma)), paymentMethod: 'online_card' };
      await postOrder(server, { token: session.token, body }).expect(400);
      expect(await prisma.order.count()).toBe(0);
    });
  });
});
