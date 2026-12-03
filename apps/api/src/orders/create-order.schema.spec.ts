import { ApiException } from '../common/api-error.js';
import { parseOrThrow } from '../common/validation.js';
import {
  type CreateOrderInput,
  createOrderSchema,
  MAX_ORDER_ITEMS,
  parseIdempotencyKey,
} from './create-order.schema.js';

const pickupBody = () => ({
  customer: { name: 'Айгерим Сапарова', phone: '+7 701 123-45-67' },
  delivery: { method: 'pickup' },
  paymentMethod: 'cash',
  items: [{ productId: '1', quantity: 2 }],
  expectedTotalMinorUnits: 900000,
});

const courierBody = () => ({
  ...pickupBody(),
  delivery: {
    method: 'courier',
    address: { street: 'Абая', house: '10', apartment: '5', floor: '2', intercom: '5К' },
  },
  paymentMethod: 'card_on_delivery',
  comment: 'Без васаби',
});

/** Ошибки полей для тела, которое должно не пройти проверку. */
function fieldErrors(body: unknown): { path: string; message: string }[] {
  try {
    parseOrThrow(createOrderSchema, body);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiException);
    const exception = error as ApiException;
    expect(exception.getStatus()).toBe(400);
    expect(exception.code).toBe('VALIDATION_FAILED');
    return exception.extra.errors ?? [];
  }
  throw new Error('Ожидалась ошибка проверки');
}

const errorPaths = (body: unknown) => fieldErrors(body).map((error) => error.path);

function parse(body: unknown): CreateOrderInput {
  return parseOrThrow(createOrderSchema, body);
}

describe('createOrderSchema', () => {
  describe('корректные запросы', () => {
    it('самовывоз: коды API превращаются в значения Prisma, комментарий по умолчанию null', () => {
      expect(parse(pickupBody())).toEqual({
        customer: { name: 'Айгерим Сапарова', phone: '+7 701 123-45-67' },
        delivery: { method: 'PICKUP' },
        paymentMethod: 'CASH',
        comment: null,
        items: [{ productId: '1', quantity: 2 }],
        expectedTotalMinorUnits: 900000,
      });
    });

    it('курьер: адрес сохраняется', () => {
      const input = parse(courierBody());
      expect(input.delivery).toEqual({
        method: 'COURIER',
        address: { street: 'Абая', house: '10', apartment: '5', floor: '2', intercom: '5К' },
      });
      expect(input.paymentMethod).toBe('CARD_ON_DELIVERY');
      expect(input.comment).toBe('Без васаби');
    });

    it('строки обрезаются, пустые необязательные поля и null становятся null', () => {
      const body = courierBody();
      body.customer.name = '  Иван Петров  ';
      Object.assign(body.delivery.address, { apartment: '   ', floor: null, intercom: '' });
      Object.assign(body, { comment: '   ' });
      const input = parse(body);
      expect(input.customer.name).toBe('Иван Петров');
      expect(input.delivery).toMatchObject({
        address: { apartment: null, floor: null, intercom: null },
      });
      expect(input.comment).toBeNull();

      const withoutOptional = courierBody();
      withoutOptional.delivery.address = { street: 'Абая', house: '1' } as never;
      expect(parse(withoutOptional).delivery).toMatchObject({
        address: { apartment: null, floor: null, intercom: null },
      });
    });

    it('границы длины проходят (после trim)', () => {
      const body = courierBody();
      body.customer.name = `  ${'Я'.repeat(100)}  `;
      body.delivery.address.street = 'у'.repeat(100);
      body.delivery.address.floor = '1'.repeat(10);
      Object.assign(body, { comment: 'к'.repeat(500) });
      expect(() => parse(body)).not.toThrow();
    });

    it('в комментарии разрешены переводы строк, \\r\\n приводится к \\n', () => {
      expect(parse({ ...pickupBody(), comment: 'Домофон не работает\r\nпозвоните' }).comment).toBe(
        'Домофон не работает\nпозвоните',
      );
    });

    it('имя с дефисом, апострофом и точкой; телефон в разных записях', () => {
      for (const name of ["Анна-Мария О'Нил", 'J. R. Smith', 'Ерлан']) {
        expect(() => parse({ ...pickupBody(), customer: { name, phone: '87011234567' } })).not.toThrow();
      }
      for (const phone of ['+7 (701) 123-45-67', '8.701.123.45.67', '1234567']) {
        expect(() => parse({ ...pickupBody(), customer: { name: 'Ерлан', phone } })).not.toThrow();
      }
    });

    it(`до ${MAX_ORDER_ITEMS} позиций, количество от 1 до 99`, () => {
      const items = Array.from({ length: MAX_ORDER_ITEMS }, (_, index) => ({
        productId: `p${index}`,
        quantity: index % 2 === 0 ? 1 : 99,
      }));
      expect(parse({ ...pickupBody(), items }).items).toHaveLength(MAX_ORDER_ITEMS);
    });
  });

  describe('отклоняемые запросы', () => {
    it('не объект', () => {
      for (const body of [undefined, null, [], 'order', 42]) {
        expect(errorPaths(body)).toEqual(['']);
      }
    });

    it('лишние поля, в том числе цены, суммы и статусы (на любом уровне)', () => {
      const messages = (body: unknown) => fieldErrors(body).map((error) => error.message).join(' ');
      expect(messages({ ...pickupBody(), status: 'PAID', totalMinorUnits: 1 })).toMatch(/status/);
      expect(
        errorPaths({ ...pickupBody(), items: [{ productId: '1', quantity: 1, priceMinorUnits: 1 }] }),
      ).toEqual(['items.0']);
      expect(errorPaths({ ...pickupBody(), customer: { name: 'Ерлан', phone: '87011234567', email: 'a@b.c' } })).toEqual([
        'customer',
      ]);
    });

    it('самовывоз с адресом', () => {
      const body = { ...pickupBody(), delivery: { method: 'pickup', address: courierBody().delivery.address } };
      expect(errorPaths(body)).toEqual(['delivery']);
    });

    it('курьер без адреса, без улицы или дома', () => {
      expect(errorPaths({ ...pickupBody(), delivery: { method: 'courier' } })).toEqual(['delivery.address']);
      const body = courierBody();
      body.delivery.address.street = '  ';
      body.delivery.address.house = '';
      expect(errorPaths(body).sort()).toEqual(['delivery.address.house', 'delivery.address.street']);
    });

    it('неизвестный способ доставки или оплаты (в том числе в верхнем регистре)', () => {
      expect(errorPaths({ ...pickupBody(), delivery: { method: 'drone' } })).toEqual(['delivery.method']);
      expect(errorPaths({ ...pickupBody(), delivery: { method: 'PICKUP' } })).toEqual(['delivery.method']);
      expect(errorPaths({ ...pickupBody(), paymentMethod: 'online' })).toEqual(['paymentMethod']);
      expect(errorPaths({ ...pickupBody(), paymentMethod: 'CASH' })).toEqual(['paymentMethod']);
    });

    it('онлайн-оплата есть в схеме БД, но покупателю ещё не доступна: код online_card отклоняется', () => {
      expect(errorPaths({ ...pickupBody(), paymentMethod: 'online_card' })).toEqual(['paymentMethod']);
      expect(errorPaths({ ...pickupBody(), paymentMethod: 'ONLINE_CARD' })).toEqual(['paymentMethod']);
    });

    it('длина сверх колонки БД', () => {
      const body = courierBody();
      body.customer.name = 'Я'.repeat(101);
      body.customer.phone = `+7 ${'1'.repeat(28)}`;
      body.delivery.address.house = '1'.repeat(21);
      body.delivery.address.floor = '1'.repeat(11);
      Object.assign(body, { comment: 'к'.repeat(501) });
      expect(errorPaths(body).sort()).toEqual([
        'comment',
        'customer.name',
        'customer.phone',
        'delivery.address.floor',
        'delivery.address.house',
      ]);
    });

    it('имя: пустое, из одной буквы, с цифрами или переводом строки', () => {
      for (const name of ['', '   ', 'Я', 'Иван2', 'Иван\nПетров', '-Иван']) {
        expect(errorPaths({ ...pickupBody(), customer: { name, phone: '87011234567' } })).toEqual([
          'customer.name',
        ]);
      }
    });

    it('телефон: пустой, с буквами, меньше 7 или больше 15 цифр', () => {
      for (const phone of ['', '+7 701 ABC', '123456', '1234567890123456', '++77011234567']) {
        expect(errorPaths({ ...pickupBody(), customer: { name: 'Ерлан', phone } })).toEqual([
          'customer.phone',
        ]);
      }
    });

    it('управляющие символы', () => {
      const body = courierBody();
      body.delivery.address.street = 'Абая\u0000';
      body.delivery.address.intercom = '1\t2';
      Object.assign(body, { comment: 'текст\u0007' });
      expect(errorPaths(body).sort()).toEqual([
        'comment',
        'delivery.address.intercom',
        'delivery.address.street',
      ]);
    });

    it('позиции: пусто, больше лимита, повтор товара', () => {
      expect(errorPaths({ ...pickupBody(), items: [] })).toEqual(['items']);
      const tooMany = Array.from({ length: MAX_ORDER_ITEMS + 1 }, (_, index) => ({
        productId: `p${index}`,
        quantity: 1,
      }));
      expect(errorPaths({ ...pickupBody(), items: tooMany })).toEqual(['items']);
      expect(
        errorPaths({
          ...pickupBody(),
          items: [
            { productId: '1', quantity: 1 },
            { productId: '2', quantity: 1 },
            { productId: '1', quantity: 3 },
          ],
        }),
      ).toEqual(['items.2.productId']);
    });

    it('количество: 0, 100, дробное, строка, отрицательное', () => {
      for (const quantity of [0, 100, 1.5, '2', -1, null]) {
        expect(
          errorPaths({ ...pickupBody(), items: [{ productId: '1', quantity }] }),
        ).toEqual(['items.0.quantity']);
      }
    });

    it('недопустимый id товара', () => {
      for (const productId of ['', 'a b', 'x'.repeat(65), 1, '../1']) {
        expect(errorPaths({ ...pickupBody(), items: [{ productId, quantity: 1 }] })).toEqual([
          'items.0.productId',
        ]);
      }
    });

    it('ожидаемая сумма: отрицательная, дробная, строка, отсутствует', () => {
      for (const expectedTotalMinorUnits of [-1, 10.5, '100', undefined, Number.MAX_SAFE_INTEGER + 2]) {
        expect(errorPaths({ ...pickupBody(), expectedTotalMinorUnits })).toEqual([
          'expectedTotalMinorUnits',
        ]);
      }
    });

    it('ответ не содержит значений полей', () => {
      const body = courierBody();
      body.customer.phone = 'SECRET-PHONE-77';
      body.customer.name = 'SECRETNAME1';
      expect(JSON.stringify(fieldErrors(body))).not.toMatch(/SECRET/);
    });
  });
});

describe('parseIdempotencyKey', () => {
  it('UUID любой версии, приводится к нижнему регистру', () => {
    expect(parseIdempotencyKey('0193B0C2-7A1B-7C3D-8E4F-0123456789AB')).toEqual({
      ok: true,
      key: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
    });
    expect(parseIdempotencyKey(' 6f1c2d3e-4b5a-4c6d-9e8f-0a1b2c3d4e5f ').ok).toBe(true);
  });

  it('отсутствует или пустой', () => {
    expect(parseIdempotencyKey(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(parseIdempotencyKey('  ')).toEqual({ ok: false, reason: 'missing' });
  });

  it('не UUID, в том числе два ключа через запятую', () => {
    for (const value of [
      'order-1',
      '6f1c2d3e4b5a4c6d9e8f0a1b2c3d4e5f',
      '6f1c2d3e-4b5a-4c6d-9e8f-0a1b2c3d4e5f, 6f1c2d3e-4b5a-4c6d-9e8f-0a1b2c3d4e5f',
    ]) {
      expect(parseIdempotencyKey(value)).toEqual({ ok: false, reason: 'invalid' });
    }
  });
});
