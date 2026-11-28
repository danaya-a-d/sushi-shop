// Условия оформления заказа во frontend: тарифы, способы и лимит приходят только из API
// (GET /checkout/options), здесь нет ни одного тарифа. Frontend знает лишь подписи способов по коду.
// Чистая логика без React и сети; деньги — целые тиыны, как в API.

/** Подписи способов доставки. Код, которого здесь нет, не показывается и не выбирается. */
export const DELIVERY_METHOD_LABELS = {
  pickup: "Самовывоз из ресторана",
  courier: "Курьер на дом",
} as const;

export type DeliveryMethod = keyof typeof DELIVERY_METHOD_LABELS;

/** Подписи способов оплаты (оплата при получении; онлайн-оплата появится вместе с платёжной интеграцией). */
export const PAYMENT_METHOD_LABELS = {
  cash: "Наличными при получении",
  card_on_delivery: "Картой при получении",
} as const;

export type PaymentMethod = keyof typeof PAYMENT_METHOD_LABELS;

export const deliveryMethodCodes = Object.keys(DELIVERY_METHOD_LABELS) as [DeliveryMethod, ...DeliveryMethod[]];
export const paymentMethodCodes = Object.keys(PAYMENT_METHOD_LABELS) as [PaymentMethod, ...PaymentMethod[]];

export function isDeliveryMethod(code: string): code is DeliveryMethod {
  return Object.hasOwn(DELIVERY_METHOD_LABELS, code);
}

export function isPaymentMethod(code: string): code is PaymentMethod {
  return Object.hasOwn(PAYMENT_METHOD_LABELS, code);
}

/**
 * Условия, которые сейчас действуют на сервере, без неизвестных frontend способов.
 * Списки могут оказаться пустыми: тогда оформление недоступно (см. getCheckoutBlocker).
 */
export type CheckoutOptions = {
  deliveryMethods: readonly { code: DeliveryMethod; feeMinorUnits: number }[];
  paymentMethods: readonly { code: PaymentMethod }[];
  maxOrderTotalMinorUnits: number;
};

export type CheckoutTotal = {
  deliveryFeeMinorUnits: number;
  /** Товары + доставка. Это же значение уйдёт в заказ как expectedTotalMinorUnits */
  totalMinorUnits: number;
  /** Сумма больше лимита сервера: такой заказ API отклонит */
  exceedsLimit: boolean;
};

/**
 * Итог заказа по сумме товаров и тарифу выбранного способа. null — способ не выбран
 * или сейчас недоступен: сумму без подтверждённого тарифа не показываем и не отправляем.
 */
export function computeCheckoutTotal(
  itemsMinorUnits: number,
  deliveryMethod: string,
  options: CheckoutOptions,
): CheckoutTotal | null {
  const method = options.deliveryMethods.find((option) => option.code === deliveryMethod);
  if (!method) return null;
  const totalMinorUnits = itemsMinorUnits + method.feeMinorUnits;
  return {
    deliveryFeeMinorUnits: method.feeMinorUnits,
    totalMinorUnits,
    exceedsLimit: totalMinorUnits > options.maxOrderTotalMinorUnits,
  };
}

/** Почему заказ нельзя оформить при этих условиях, независимо от данных формы. */
export type CheckoutBlocker = "no-delivery-methods" | "no-payment-methods" | null;

export function getCheckoutBlocker(options: CheckoutOptions): CheckoutBlocker {
  if (options.deliveryMethods.length === 0) return "no-delivery-methods";
  if (options.paymentMethods.length === 0) return "no-payment-methods";
  return null;
}
