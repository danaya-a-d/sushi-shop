import { describeErrorForLog } from './error-log.js';

describe('describeErrorForLog', () => {
  it('ошибка Prisma: без сообщения и detail, но с кодами, ограничением и стеком', () => {
    class PrismaClientKnownRequestError extends Error {
      code = 'P2039';
      meta = {
        modelName: 'Order',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '23514',
            originalMessage: 'new row for relation "Order" violates check constraint "Order_courier_address_required"',
            detail: 'Failing row contains (…, SECRETNAME, +77019998877, …)',
          },
        },
      };
    }
    const error = new PrismaClientKnownRequestError(
      'Invalid `tx.order.create()` invocation: customerName: "SECRETNAME"',
    );

    const log = describeErrorForLog(error);
    expect(log).toContain(
      'PrismaClientKnownRequestError prismaCode=P2039 sqlState=23514 model=Order constraint=Order_courier_address_required',
    );
    expect(log).toMatch(/\n\s+at /);
    expect(log).not.toMatch(/SECRETNAME|77019998877|Failing row/);
  });

  it('ошибка валидации Prisma (печатает аргументы запроса) — без сообщения', () => {
    class PrismaClientValidationError extends Error {}
    const log = describeErrorForLog(
      new PrismaClientValidationError('Argument `customerPhone`: "+77019998877" is invalid'),
    );
    expect(log).toMatch(/^PrismaClientValidationError/);
    expect(log).not.toContain('77019998877');
  });

  it('ошибка pg без обёртки: без сообщения (в нём бывают значения)', () => {
    const pgError = Object.assign(new Error('invalid input syntax for type uuid: "SECRET"'), {
      code: '22P02',
    });
    expect(describeErrorForLog(pgError)).not.toContain('SECRET');
  });

  it('ошибка нашего кода логируется полностью', () => {
    const error = new Error('Order mapper failed');
    expect(describeErrorForLog(error)).toBe(error.stack);
  });

  it('не-Error — только тип значения', () => {
    expect(describeErrorForLog({ phone: '+77019998877' })).toBe('Non-error value thrown (object)');
    expect(describeErrorForLog('+77019998877')).toBe('Non-error value thrown (string)');
  });
});
