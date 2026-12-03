import { type OrderWithItems, toOrderResponse } from './order.mapper.js';

const createdAt = new Date('2026-11-27T10:00:00.000Z');

const order = (overrides: Partial<OrderWithItems> = {}): OrderWithItems => ({
  id: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
  number: 42,
  guestSessionId: 'session-id',
  idempotencyKey: 'key',
  requestFingerprint: 'f'.repeat(64),
  customerName: 'Айгерим',
  customerPhone: '+77011234567',
  deliveryMethod: 'COURIER',
  paymentMethod: 'CARD_ON_DELIVERY',
  street: 'Абая',
  house: '10',
  apartment: null,
  floor: '2',
  intercom: null,
  comment: null,
  status: 'NEW',
  paymentStatus: 'UNPAID',
  currency: 'KZT',
  subtotalMinorUnits: 900_000,
  deliveryFeeMinorUnits: 70_000,
  totalMinorUnits: 970_000,
  paymentDueAt: null,
  paymentFinalizedAt: null,
  createdAt,
  updatedAt: createdAt,
  items: [
    {
      id: 1,
      orderId: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
      productId: '3',
      productName: 'Филадельфия',
      productWeightGrams: 250,
      unitPriceMinorUnits: 450_000,
      quantity: 2,
    },
  ],
  ...overrides,
});

describe('toOrderResponse', () => {
  it('курьерский заказ: коды API, адрес, суммы строк', () => {
    expect(toOrderResponse(order())).toEqual({
      id: '0193b0c2-7a1b-7c3d-8e4f-0123456789ab',
      number: 42,
      status: 'new',
      paymentStatus: 'unpaid',
      createdAt: '2026-11-27T10:00:00.000Z',
      currency: 'KZT',
      customer: { name: 'Айгерим', phone: '+77011234567' },
      delivery: {
        method: 'courier',
        address: { street: 'Абая', house: '10', apartment: null, floor: '2', intercom: null },
      },
      paymentMethod: 'card_on_delivery',
      comment: null,
      items: [
        {
          productId: '3',
          name: 'Филадельфия',
          weightGrams: 250,
          unitPriceMinorUnits: 450_000,
          quantity: 2,
          lineTotalMinorUnits: 900_000,
        },
      ],
      subtotalMinorUnits: 900_000,
      deliveryFeeMinorUnits: 70_000,
      totalMinorUnits: 970_000,
    });
  });

  it('самовывоз: адрес null; удалённый товар — productId null, снимок остаётся', () => {
    const response = toOrderResponse(
      order({
        deliveryMethod: 'PICKUP',
        street: null,
        house: null,
        floor: null,
        items: [{ ...order().items[0], productId: null }],
      }),
    );
    expect(response.delivery).toEqual({ method: 'pickup', address: null });
    expect(response.items[0]).toMatchObject({ productId: null, name: 'Филадельфия' });
  });

  it('технические поля владельца и идемпотентности наружу не выходят', () => {
    const json = JSON.stringify(toOrderResponse(order()));
    expect(json).not.toMatch(/guestSession|idempotency|requestFingerprint|session-id/i);
  });
});
