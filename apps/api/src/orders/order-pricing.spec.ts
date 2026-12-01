import { getDeliveryFeeMinorUnits } from '../checkout/checkout-options.js';
import { type PricingProduct, priceOrder } from './order-pricing.js';

const product = (id: string, priceMinorUnits: number, isActive = true): PricingProduct => ({
  id,
  name: `Ролл ${id}`,
  weightGrams: 250,
  priceMinorUnits,
  isActive,
});

describe('priceOrder', () => {
  const products = [product('1', 450_000), product('2', 1_990_00), product('off', 100, false)];

  it('сумма позиций по ценам из БД, доставка из единого источника тарифов', () => {
    const pricing = priceOrder(
      [
        { productId: '2', quantity: 3 },
        { productId: '1', quantity: 2 },
      ],
      products,
      'COURIER',
    );
    expect(pricing).toEqual({
      ok: true,
      lines: [
        { productId: '2', productName: 'Ролл 2', productWeightGrams: 250, unitPriceMinorUnits: 199_000, quantity: 3 },
        { productId: '1', productName: 'Ролл 1', productWeightGrams: 250, unitPriceMinorUnits: 450_000, quantity: 2 },
      ],
      subtotalMinorUnits: 3 * 199_000 + 2 * 450_000,
      deliveryFeeMinorUnits: getDeliveryFeeMinorUnits('COURIER'),
      totalMinorUnits: 3 * 199_000 + 2 * 450_000 + getDeliveryFeeMinorUnits('COURIER'),
    });
  });

  it('самовывоз — тариф самовывоза', () => {
    const pricing = priceOrder([{ productId: '1', quantity: 1 }], products, 'PICKUP');
    expect(pricing).toMatchObject({
      ok: true,
      deliveryFeeMinorUnits: getDeliveryFeeMinorUnits('PICKUP'),
      totalMinorUnits: 450_000 + getDeliveryFeeMinorUnits('PICKUP'),
    });
  });

  it('отсутствующие и неактивные товары перечисляются в порядке запроса', () => {
    expect(
      priceOrder(
        [
          { productId: 'missing', quantity: 1 },
          { productId: '1', quantity: 1 },
          { productId: 'off', quantity: 1 },
        ],
        products,
        'PICKUP',
      ),
    ).toEqual({ ok: false, unavailableProductIds: ['missing', 'off'] });
  });

  it('большие суммы считаются точно (без переполнения и потери точности)', () => {
    const items = Array.from({ length: 50 }, (_, index) => ({ productId: `p${index}`, quantity: 99 }));
    const expensive = items.map((item) => product(item.productId, 2_147_483_647));
    const pricing = priceOrder(items, expensive, 'PICKUP');
    expect(pricing.ok && pricing.subtotalMinorUnits).toBe(50 * 99 * 2_147_483_647);
    expect(Number.isSafeInteger(pricing.ok && pricing.totalMinorUnits)).toBe(true);
  });
});
