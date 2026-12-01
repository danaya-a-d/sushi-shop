import { DeliveryMethod, PaymentMethod } from '../generated/prisma/enums.js';
import {
  CHECKOUT_CURRENCY,
  getCheckoutOptions,
  getDeliveryFeeMinorUnits,
  MAX_ORDER_TOTAL_MINOR_UNITS,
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

  it('ответ содержит все способы доставки и оплаты из схемы БД, в порядке схемы', () => {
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
    expect(getCheckoutOptions().paymentMethods).toHaveLength(
      Object.values(PaymentMethod).length,
    );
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
