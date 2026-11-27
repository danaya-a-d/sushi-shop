import { ApiException } from '../common/api-error.js';
import type { GuestSessionService } from '../guest-session/guest-session.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { OrderWithItems } from './order.mapper.js';
import { type CreateOrderCommand, OrdersService } from './orders.service.js';

// Маршрутизация ошибок транзакции; сама транзакция и гонки проверяются e2e-тестами на реальной БД.

function prismaError(code: string, cause: Record<string, unknown>) {
  class PrismaClientKnownRequestError extends Error {
    code = code;
    meta = { modelName: 'Order', driverAdapterError: { name: 'DriverAdapterError', cause } };
  }
  return new PrismaClientKnownRequestError('Invalid invocation');
}

const uniqueViolation = (index: string) =>
  prismaError('P2002', { originalCode: '23505', constraint: { index } });

const now = new Date('2026-11-27T10:00:00Z');
const session = { id: 'session-1', tokenHash: 'h', createdAt: now, expiresAt: new Date('2026-12-01T00:00:00Z') };

const command: CreateOrderCommand = {
  guestToken: 'token',
  idempotencyKey: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
  input: {
    customer: { name: 'Ерлан', phone: '87011234567' },
    delivery: { method: 'PICKUP' },
    paymentMethod: 'CASH',
    comment: null,
    items: [{ productId: '1', quantity: 1 }],
    expectedTotalMinorUnits: 100,
  },
  fingerprint: 'f'.repeat(64),
  now,
};

function setup(transactionError: unknown, storedOrder: Partial<OrderWithItems> | null = null) {
  const findUnique = vi.fn().mockResolvedValue(storedOrder);
  const prisma = {
    client: {
      $transaction: vi.fn().mockRejectedValue(transactionError),
      order: { findUnique },
    },
  } as unknown as PrismaService;
  const guestSessions = {
    findActive: vi.fn().mockResolvedValue(session),
  } as unknown as GuestSessionService;
  return { service: new OrdersService(prisma, guestSessions), findUnique };
}

async function apiError(promise: Promise<unknown>): Promise<ApiException> {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiException);
  return error as ApiException;
}

describe('OrdersService.create: ошибки транзакции', () => {
  it('P2002 по Order_idempotencyKey_key и тот же запрос того же владельца — повтор', async () => {
    const stored = { id: 'order-1', guestSessionId: session.id, requestFingerprint: command.fingerprint };
    const { service } = setup(uniqueViolation('Order_idempotencyKey_key'), stored);
    await expect(service.create(command)).resolves.toEqual({
      order: stored,
      replayed: true,
      sessionExpiresAt: session.expiresAt,
    });
  });

  it('P2002 по ключу, но другой владелец или другое тело — 422', async () => {
    for (const stored of [
      { guestSessionId: 'session-2', requestFingerprint: command.fingerprint },
      { guestSessionId: session.id, requestFingerprint: 'e'.repeat(64) },
    ]) {
      const { service } = setup(uniqueViolation('Order_idempotencyKey_key'), stored);
      expect((await apiError(service.create(command))).code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
  });

  it('другое нарушение уникальности не считается повтором и не читает заказ по ключу', async () => {
    const error = uniqueViolation('OrderItem_orderId_productId_key');
    const { service, findUnique } = setup(error);
    await expect(service.create(command)).rejects.toBe(error);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('временная ошибка БД — 503 с Retry-After, причина сохраняется для лога', async () => {
    for (const error of [
      prismaError('P2028', {}),
      prismaError('P2010', { originalCode: '55P03' }),
      prismaError('P2010', { originalCode: '57014' }),
    ]) {
      const { service } = setup(error);
      const exception = await apiError(service.create(command));
      expect(exception.getStatus()).toBe(503);
      expect(exception.code).toBe('SERVICE_UNAVAILABLE');
      expect(exception.extra).toMatchObject({ retryAfterSeconds: 1, cause: error });
    }
  });

  it('прочие ошибки пробрасываются как есть (дальше — 500 без подробностей)', async () => {
    const error = new Error('unexpected');
    const { service } = setup(error);
    await expect(service.create(command)).rejects.toBe(error);
  });
});

describe('OrdersService.findForGuest', () => {
  function setupRead(activeSession: typeof session | null) {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = { client: { order: { findFirst } } } as unknown as PrismaService;
    const guestSessions = {
      findActive: vi.fn().mockResolvedValue(activeSession),
    } as unknown as GuestSessionService;
    return { service: new OrdersService(prisma, guestSessions), findFirst };
  }

  it('владелец проверяется в самом запросе: id заказа И фильтр сессии', async () => {
    const { service, findFirst } = setupRead(session);
    await service.findForGuest('order-1', 'token', now);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0].where).toEqual({
      AND: [{ id: 'order-1' }, { guestSessionId: session.id }],
    });
  });

  it('нет действующей сессии — null без запроса к заказам', async () => {
    const { service, findFirst } = setupRead(null);
    await expect(service.findForGuest('order-1', 'token', now)).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('сессия без id (ошибка данных) — отказ, а не запрос без фильтра владельца', async () => {
    const { service, findFirst } = setupRead({ ...session, id: '' });
    await expect(service.findForGuest('order-1', 'token', now)).rejects.toThrow(/requires an owner/);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
