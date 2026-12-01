import { getDeliveryFeeMinorUnits } from '../checkout/checkout-options.js';
import type { DeliveryMethod } from '../generated/prisma/enums.js';

/** Данные товара из БД, нужные для расчёта и снимка позиции. */
export type PricingProduct = {
  id: string;
  name: string;
  weightGrams: number;
  priceMinorUnits: number;
  isActive: boolean;
};

/** Позиция заказа со снимком товара на момент покупки (поля OrderItem). */
export type PricedLine = {
  productId: string;
  productName: string;
  productWeightGrams: number;
  unitPriceMinorUnits: number;
  quantity: number;
};

export type OrderPricing =
  | {
      ok: true;
      lines: PricedLine[];
      subtotalMinorUnits: number;
      deliveryFeeMinorUnits: number;
      totalMinorUnits: number;
    }
  | { ok: false; unavailableProductIds: string[] };

/**
 * Расчёт заказа по актуальным данным из БД: цены товаров и тариф доставки только серверные.
 * Отсутствующий или неактивный товар делает заказ невозможным (список таких id — в порядке запроса).
 *
 * Деньги — целые числа в минимальных единицах. Переполнения нет: даже 50 позиций по 99 штук
 * по максимальной цене int32 дают около 1e13, что меньше 2^53; лимит суммы проверяет вызывающий.
 */
export function priceOrder(
  items: readonly { productId: string; quantity: number }[],
  products: readonly PricingProduct[],
  deliveryMethod: DeliveryMethod,
): OrderPricing {
  const byId = new Map(products.map((product) => [product.id, product]));

  const unavailableProductIds = items
    .filter((item) => byId.get(item.productId)?.isActive !== true)
    .map((item) => item.productId);
  if (unavailableProductIds.length > 0) return { ok: false, unavailableProductIds };

  const lines = items.map((item): PricedLine => {
    const product = byId.get(item.productId) as PricingProduct;
    return {
      productId: product.id,
      productName: product.name,
      productWeightGrams: product.weightGrams,
      unitPriceMinorUnits: product.priceMinorUnits,
      quantity: item.quantity,
    };
  });

  const subtotalMinorUnits = lines.reduce(
    (sum, line) => sum + line.unitPriceMinorUnits * line.quantity,
    0,
  );
  const deliveryFeeMinorUnits = getDeliveryFeeMinorUnits(deliveryMethod);
  return {
    ok: true,
    lines,
    subtotalMinorUnits,
    deliveryFeeMinorUnits,
    totalMinorUnits: subtotalMinorUnits + deliveryFeeMinorUnits,
  };
}
