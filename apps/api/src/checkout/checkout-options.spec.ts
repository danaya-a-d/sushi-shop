import { DeliveryMethod, PaymentMethod } from '../generated/prisma/enums.js';
import {
  CHECKOUT_CURRENCY,
  CHECKOUT_PAYMENT_METHODS,
  getCheckoutOptions,
  getDeliveryFeeMinorUnits,
  MAX_ORDER_TOTAL_MINOR_UNITS,
  PAYMENT_METHOD_CODES,
} from './checkout-options.js';

describe('checkout options', () => {
  it('тарифы доставки в тиынах: самовывоз бесплатно, курьер 700 ₸', () => {
    expect(getDeliveryFeeMinorUnits(DeliveryMethod.PICKUP)).toBe(0);
    expect(getDeliveryFeeMinorUnits(DeliveryMethod.COURIER)).toBe(70_000);
  });

  it('лимит суммы заказа — 1 000 000 ₸ и с запасом ниже предела int32', () => {
    expect(MAX_ORDER_TOTAL_MINOR_UNITS).toBe(100_000_000);
    expect(MAX_ORDER_TOTAL_MINOR_UNITS).toBeLessThan(2 ** 31 - 1);
  });

  it('ответ содержит все способы доставки из схемы БД и только доступные покупателю способы оплаты', () => {
    expect(getCheckoutOptions()).toEqual({
      currency: CHECKOUT_CURRENCY,
      deliveryMethods: [
        { code: 'pickup', feeMinorUnits: 0 },
        { code: 'courier', feeMinorUnits: 70_000 },
      ],
      paymentMethods: [{ code: 'cash' }, { code: 'card_on_delivery' }],
      maxOrderTotalMinorUnits: 100_000_000,
    });
    expect(getCheckoutOptions().deliveryMethods).toHaveLength(
      Object.values(DeliveryMethod).length,
    );
    expect(getCheckoutOptions().paymentMethods).toHaveLength(CHECKOUT_PAYMENT_METHODS.length);
  });

  it('онлайн-оплата есть в схеме БД, но покупателю до этапа 8c не предлагается', () => {
    expect(Object.values(PaymentMethod)).toContain(PaymentMethod.ONLINE_CARD);
    expect(PAYMENT_METHOD_CODES.ONLINE_CARD).toBe('online_card');
    expect(CHECKOUT_PAYMENT_METHODS).not.toContain(PaymentMethod.ONLINE_CARD);
    expect(getCheckoutOptions().paymentMethods.map((method) => method.code)).not.toContain(
      'online_card',
    );
  });

  it('у каждого значения enum PaymentMethod есть код API (заказы с ним отображаются)', () => {
    for (const method of Object.values(PaymentMethod)) {
      expect(PAYMENT_METHOD_CODES[method]).toMatch(/^[a-z_]+$/);
    }
  });

  it('суммы — неотрицательные целые числа', () => {
    for (const { feeMinorUnits } of getCheckoutOptions().deliveryMethods) {
      expect(Number.isInteger(feeMinorUnits)).toBe(true);
      expect(feeMinorUnits).toBeGreaterThanOrEqual(0);
    }
  });

  it('каждый вызов возвращает новый объект: изменение ответа не портит конфигурацию', () => {
    const first = getCheckoutOptions();
    first.deliveryMethods[0].feeMinorUnits = 999;
    expect(getCheckoutOptions().deliveryMethods[0].feeMinorUnits).toBe(0);
  });
});
