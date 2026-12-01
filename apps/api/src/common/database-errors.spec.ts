import {
  getDatabaseErrorInfo,
  isTransientDatabaseError,
  isUniqueViolation,
} from './database-errors.js';

/** Форма ошибки Prisma 7 с драйверным адаптером pg (снята с реальной ошибки тестовой БД). */
function prismaError(code: string, cause: Record<string, unknown>, modelName = 'Order') {
  class PrismaClientKnownRequestError extends Error {
    code = code;
    meta = { modelName, driverAdapterError: { name: 'DriverAdapterError', cause } };
  }
  return new PrismaClientKnownRequestError('Invalid `prisma.order.create()` invocation');
}

const uniqueOnKey = prismaError('P2002', {
  originalCode: '23505',
  originalMessage: 'duplicate key value violates unique constraint "Order_idempotencyKey_key"',
  kind: 'UniqueConstraintViolation',
  constraint: { index: 'Order_idempotencyKey_key' },
});

const checkViolation = prismaError('P2039', {
  originalCode: '23514',
  originalMessage: 'new row for relation "Order" violates check constraint "Order_courier_address_required"',
  detail: 'Failing row contains (…, Айгерим, +77011234567, COURIER, …)',
});

describe('getDatabaseErrorInfo', () => {
  it('из ошибки Prisma — только коды, модель и имя ограничения', () => {
    expect(getDatabaseErrorInfo(uniqueOnKey)).toEqual({
      name: 'PrismaClientKnownRequestError',
      prismaCode: 'P2002',
      sqlState: '23505',
      modelName: 'Order',
      constraint: 'Order_idempotencyKey_key',
    });
    const info = getDatabaseErrorInfo(checkViolation);
    expect(info).toMatchObject({ sqlState: '23514', constraint: 'Order_courier_address_required' });
    expect(JSON.stringify(info)).not.toContain('77011234567');
  });

  it('ошибка pg без обёртки: SQLSTATE в code', () => {
    const pgError = Object.assign(new Error('could not obtain lock'), { code: '55P03' });
    expect(getDatabaseErrorInfo(pgError)).toEqual({ name: 'Error', sqlState: '55P03' });
  });

  it('обычные ошибки и не-ошибки — не ошибки БД', () => {
    expect(getDatabaseErrorInfo(new Error('boom'))).toBeUndefined();
    expect(getDatabaseErrorInfo(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBeUndefined();
    expect(getDatabaseErrorInfo('boom')).toBeUndefined();
    expect(getDatabaseErrorInfo(null)).toBeUndefined();
  });
});

describe('isUniqueViolation', () => {
  it('только нарушение указанного индекса', () => {
    expect(isUniqueViolation(uniqueOnKey, 'Order_idempotencyKey_key')).toBe(true);
    expect(isUniqueViolation(uniqueOnKey, 'Order_number_key')).toBe(false);
  });

  it('другая уникальность, CHECK или ошибка без имени ограничения — не повтор заказа', () => {
    const otherUnique = prismaError('P2002', {
      originalCode: '23505',
      constraint: { index: 'OrderItem_orderId_productId_key' },
    });
    expect(isUniqueViolation(otherUnique, 'Order_idempotencyKey_key')).toBe(false);
    expect(isUniqueViolation(checkViolation, 'Order_courier_address_required')).toBe(false);
    expect(isUniqueViolation(prismaError('P2002', {}), 'Order_idempotencyKey_key')).toBe(false);
  });
});

describe('isTransientDatabaseError', () => {
  it('тайм-ауты транзакции, блокировки и оператора, обрыв соединения, взаимная блокировка', () => {
    for (const code of ['P2028', 'P2034', 'P2024', 'P1001', 'P1017']) {
      expect(isTransientDatabaseError(prismaError(code, {}))).toBe(true);
    }
    for (const sqlState of ['55P03', '57014', '40001', '40P01', '08006', '57P01']) {
      expect(isTransientDatabaseError(prismaError('P2010', { originalCode: sqlState }))).toBe(true);
    }
  });

  it('нарушения ограничений и прочие ошибки — не временные', () => {
    expect(isTransientDatabaseError(uniqueOnKey)).toBe(false);
    expect(isTransientDatabaseError(checkViolation)).toBe(false);
    expect(isTransientDatabaseError(new Error('timeout'))).toBe(false);
  });
});
