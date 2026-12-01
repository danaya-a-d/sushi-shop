import { parseOrThrow } from '../common/validation.js';
import { createOrderSchema } from './create-order.schema.js';
import { orderRequestFingerprint } from './order-fingerprint.js';

type Body = {
  customer: { name: string; phone: string };
  delivery:
    | { method: 'pickup' }
    | {
        method: 'courier';
        address: { street: string; house: string; apartment?: string | null; floor?: string; intercom?: string };
      };
  paymentMethod: string;
  comment?: string | null;
  items: { productId: string; quantity: number }[];
  expectedTotalMinorUnits: number;
};

const body = (): Body => ({
  customer: { name: 'Айгерим', phone: '+77011234567' },
  delivery: { method: 'courier', address: { street: 'Абая', house: '10', apartment: '5' } },
  paymentMethod: 'cash',
  comment: 'Позвонить',
  items: [
    { productId: '2', quantity: 1 },
    { productId: '10', quantity: 3 },
  ],
  expectedTotalMinorUnits: 1000,
});

const fingerprint = (value: Body) => orderRequestFingerprint(parseOrThrow(createOrderSchema, value));

describe('orderRequestFingerprint', () => {
  const base = fingerprint(body());

  it('SHA-256 в hex (формат CHECK Order_requestFingerprint_sha256_hex)', () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('не зависит от порядка позиций, пробелов по краям и способа записать «пусто»', () => {
    const reordered = body();
    reordered.items.reverse();
    expect(fingerprint(reordered)).toBe(base);

    const spaced = body();
    spaced.customer.name = '  Айгерим ';
    spaced.comment = ' Позвонить\t'.replace('\t', ' ');
    expect(fingerprint(spaced)).toBe(base);

    const explicitEmpty = body();
    if (explicitEmpty.delivery.method === 'courier') {
      Object.assign(explicitEmpty.delivery.address, { floor: '', intercom: '  ' });
    }
    expect(fingerprint(explicitEmpty)).toBe(base);

    const noComment = { ...body(), comment: undefined };
    expect(fingerprint({ ...body(), comment: '' })).toBe(fingerprint(noComment));
    expect(fingerprint({ ...body(), comment: null })).toBe(fingerprint(noComment));
  });

  it('меняется при любом смысловом отличии', () => {
    const variants: ((value: Body) => void)[] = [
      (value) => (value.customer.name = 'Айгерим С'),
      (value) => (value.customer.phone = '+77011234568'),
      (value) => (value.delivery = { method: 'pickup' }),
      (value) => value.delivery.method === 'courier' && (value.delivery.address.street = 'Сатпаева'),
      (value) => value.delivery.method === 'courier' && (value.delivery.address.house = '11'),
      (value) => value.delivery.method === 'courier' && (value.delivery.address.apartment = '6'),
      (value) => value.delivery.method === 'courier' && (value.delivery.address.floor = '3'),
      (value) => value.delivery.method === 'courier' && (value.delivery.address.intercom = '5'),
      (value) => (value.paymentMethod = 'card_on_delivery'),
      (value) => (value.comment = 'Не звонить'),
      (value) => (value.comment = null),
      (value) => (value.items[0].quantity = 2),
      (value) => (value.items[0].productId = '3'),
      (value) => value.items.pop(),
      (value) => (value.expectedTotalMinorUnits = 1001),
    ];
    const fingerprints = variants.map((change) => {
      const value = body();
      change(value);
      return fingerprint(value);
    });
    for (const changed of fingerprints) expect(changed).not.toBe(base);
    expect(new Set(fingerprints).size).toBe(variants.length);
  });

  it('значения разных полей не «перетекают» друг в друга', () => {
    // При простой склейке строк эти два адреса дали бы одинаковый текст
    const first = body();
    const second = body();
    if (first.delivery.method === 'courier' && second.delivery.method === 'courier') {
      first.delivery.address = { street: 'Абая 1', house: '0' };
      second.delivery.address = { street: 'Абая', house: '1 0' };
    }
    expect(fingerprint(first)).not.toBe(fingerprint(second));
  });
});
