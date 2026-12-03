import { DeliveryMethod, PaymentMethod } from '../generated/prisma/enums.js';

/**
 * Условия оформления заказа: единственный источник тарифов доставки, способов оплаты и лимита суммы.
 * Их отдаёт GET /checkout/options, и по ним же сервер считает заказ. Своих констант у frontend нет.
 * Деньги — целые числа в тиынах (1 ₸ = 100 тиын).
 */

/** Валюта магазина; фиксируется в каждом заказе (Order.currency). */
export const CHECKOUT_CURRENCY = 'KZT';

/**
 * Максимальная итоговая сумма заказа: 1 000 000 ₸. Бизнес-лимит; заодно держит суммы
 * с большим запасом ниже предела int32 колонок сумм в БД (около 21,4 млн ₸).
 */
export const MAX_ORDER_TOTAL_MINOR_UNITS = 100_000_000;

/** Стоимость доставки по способу. `satisfies` требует тариф для каждого значения enum из Prisma-схемы. */
const DELIVERY_FEES_MINOR_UNITS = {
  PICKUP: 0,
  COURIER: 70_000,
} as const satisfies Record<DeliveryMethod, number>;

/** Представление способов доставки в API (enum Prisma — в верхнем регистре). */
export const DELIVERY_METHOD_CODES = {
  PICKUP: 'pickup',
  COURIER: 'courier',
} as const satisfies Record<DeliveryMethod, string>;

export type DeliveryMethodCode = (typeof DELIVERY_METHOD_CODES)[DeliveryMethod];

/** Представление в API всех способов оплаты, которые может хранить заказ. */
export const PAYMENT_METHOD_CODES = {
  CASH: 'cash',
  CARD_ON_DELIVERY: 'card_on_delivery',
  ONLINE_CARD: 'online_card',
} as const satisfies Record<PaymentMethod, string>;

export type PaymentMethodCode = (typeof PAYMENT_METHOD_CODES)[PaymentMethod];

/**
 * Способы оплаты, доступные покупателю: только их отдаёт GET /checkout/options и принимает POST /orders.
 * Не все значения enum: ONLINE_CARD хранится в схеме с этапа 8a, но покупателю предлагается только
 * после реализации оплаты (этап 8c). Порядок — порядок вариантов в ответе.
 */
export const CHECKOUT_PAYMENT_METHODS = [
  PaymentMethod.CASH,
  PaymentMethod.CARD_ON_DELIVERY,
] as const satisfies readonly PaymentMethod[];

export type CheckoutPaymentMethod = (typeof CHECKOUT_PAYMENT_METHODS)[number];

export type CheckoutPaymentMethodCode = (typeof PAYMENT_METHOD_CODES)[CheckoutPaymentMethod];

export type CheckoutOptionsResponse = {
  currency: string;
  deliveryMethods: { code: DeliveryMethodCode; feeMinorUnits: number }[];
  paymentMethods: { code: CheckoutPaymentMethodCode }[];
  maxOrderTotalMinorUnits: number;
};

export function getDeliveryFeeMinorUnits(method: DeliveryMethod): number {
  return DELIVERY_FEES_MINOR_UNITS[method];
}

/** Доставка — в порядке значений enum в schema.prisma, оплата — в порядке CHECKOUT_PAYMENT_METHODS. */
export function getCheckoutOptions(): CheckoutOptionsResponse {
  return {
    currency: CHECKOUT_CURRENCY,
    deliveryMethods: Object.values(DeliveryMethod).map((method) => ({
      code: DELIVERY_METHOD_CODES[method],
      feeMinorUnits: getDeliveryFeeMinorUnits(method),
    })),
    paymentMethods: CHECKOUT_PAYMENT_METHODS.map((method) => ({
      code: PAYMENT_METHOD_CODES[method],
    })),
    maxOrderTotalMinorUnits: MAX_ORDER_TOTAL_MINOR_UNITS,
  };
}
