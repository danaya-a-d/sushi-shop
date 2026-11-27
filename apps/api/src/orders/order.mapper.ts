import {
  DELIVERY_METHOD_CODES,
  type DeliveryMethodCode,
  PAYMENT_METHOD_CODES,
  type PaymentMethodCode,
} from '../checkout/checkout-options.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';

/** Заказ с позициями в порядке добавления (порядок корзины покупателя). */
export const orderWithItemsInclude = {
  items: { orderBy: { id: 'asc' } },
} as const satisfies Prisma.OrderInclude;

export type OrderWithItems = Prisma.OrderGetPayload<{ include: typeof orderWithItemsInclude }>;

export type OrderResponse = {
  id: string;
  number: number;
  status: Lowercase<OrderStatus>;
  paymentStatus: Lowercase<PaymentStatus>;
  createdAt: string;
  currency: string;
  customer: { name: string; phone: string };
  delivery:
    | { method: DeliveryMethodCode; address: null }
    | {
        method: DeliveryMethodCode;
        address: {
          street: string;
          house: string;
          apartment: string | null;
          floor: string | null;
          intercom: string | null;
        };
      };
  paymentMethod: PaymentMethodCode;
  comment: string | null;
  items: {
    /** null, если товар позже удалён из каталога; снимок позиции остаётся */
    productId: string | null;
    name: string;
    weightGrams: number;
    unitPriceMinorUnits: number;
    quantity: number;
    lineTotalMinorUnits: number;
  }[];
  subtotalMinorUnits: number;
  deliveryFeeMinorUnits: number;
  totalMinorUnits: number;
};

function lower<T extends string>(value: T): Lowercase<T> {
  return value.toLowerCase() as Lowercase<T>;
}

/**
 * Заказ в ответе API. Содержит персональные данные покупателя, поэтому отдаётся только владельцу
 * заказа (при создании — тому, кто его создал; чтение с проверкой доступа — этап 4).
 * Технические поля (владелец, ключ идемпотентности, отпечаток) наружу не выходят.
 */
export function toOrderResponse(order: OrderWithItems): OrderResponse {
  const method = DELIVERY_METHOD_CODES[order.deliveryMethod];
  return {
    id: order.id,
    number: order.number,
    status: lower(order.status),
    paymentStatus: lower(order.paymentStatus),
    createdAt: order.createdAt.toISOString(),
    currency: order.currency,
    customer: { name: order.customerName, phone: order.customerPhone },
    delivery:
      order.deliveryMethod === 'COURIER'
        ? {
            method,
            address: {
              // CHECK Order_courier_address_required гарантирует улицу и дом у курьерской доставки
              street: order.street ?? '',
              house: order.house ?? '',
              apartment: order.apartment,
              floor: order.floor,
              intercom: order.intercom,
            },
          }
        : { method, address: null },
    paymentMethod: PAYMENT_METHOD_CODES[order.paymentMethod],
    comment: order.comment,
    items: order.items.map((item) => ({
      productId: item.productId,
      name: item.productName,
      weightGrams: item.productWeightGrams,
      unitPriceMinorUnits: item.unitPriceMinorUnits,
      quantity: item.quantity,
      lineTotalMinorUnits: item.unitPriceMinorUnits * item.quantity,
    })),
    subtotalMinorUnits: order.subtotalMinorUnits,
    deliveryFeeMinorUnits: order.deliveryFeeMinorUnits,
    totalMinorUnits: order.totalMinorUnits,
  };
}
