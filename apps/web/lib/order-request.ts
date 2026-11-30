import { z } from "zod";
import { type CartLine, MAX_QUANTITY, isValidProductId } from "@/lib/cart";
import { paymentMethodCodes } from "@/lib/checkout-options";
import type { CheckoutFormInput, CheckoutFormValues } from "@/lib/checkout-schema";

// Тело POST /orders (контракт: docs/orders-architecture.md, apps/api/src/orders/create-order.schema.ts).
// Чистые функции без React и сети. Цен в теле нет: сервер считает их сам, а expectedTotalMinorUnits —
// сумма, которую видел покупатель; при расхождении сервер отвечает 409 CART_CHANGED.

const nullableText = z.string().min(1).nullable();

/**
 * Форма тела запроса. Нужна для данных, пришедших извне (буфер повтора в sessionStorage):
 * повреждённая или чужая запись не отправляется. Содержимое полей всё равно проверяет сервер.
 */
export const orderRequestSchema = z.strictObject({
  customer: z.strictObject({ name: z.string().min(1), phone: z.string().min(1) }),
  delivery: z.discriminatedUnion("method", [
    z.strictObject({ method: z.literal("pickup") }),
    z.strictObject({
      method: z.literal("courier"),
      address: z.strictObject({
        street: z.string().min(1),
        house: z.string().min(1),
        apartment: nullableText,
        floor: nullableText,
        intercom: nullableText,
      }),
    }),
  ]),
  paymentMethod: z.enum(paymentMethodCodes),
  comment: nullableText,
  items: z
    .array(
      z.strictObject({
        productId: z.string().refine(isValidProductId),
        quantity: z.int().min(1).max(MAX_QUANTITY),
      }),
    )
    .min(1),
  expectedTotalMinorUnits: z.int().nonnegative(),
});

export type OrderRequest = z.infer<typeof orderRequestSchema>;

/** Пустая необязательная строка уходит как null (сервер понимает и то и другое, но тело должно быть однозначным). */
function orNull(value: string): string | null {
  return value === "" ? null : value;
}

/**
 * Тело заказа из проверенных данных формы, позиций корзины и показанной покупателю суммы.
 * Порядок полей фиксирован, поэтому одинаковые данные всегда дают одинаковую строку JSON:
 * по ней определяется, то же это намерение (повтор с прежним Idempotency-Key) или новое.
 */
export function buildOrderRequest(
  values: CheckoutFormValues,
  items: readonly CartLine[],
  expectedTotalMinorUnits: number,
): OrderRequest {
  return {
    customer: { name: values.name, phone: values.phone },
    delivery:
      values.delivery === "courier"
        ? {
            method: "courier",
            address: {
              street: values.street,
              house: values.house,
              apartment: orNull(values.apartment),
              floor: orNull(values.floor),
              intercom: orNull(values.intercom),
            },
          }
        : { method: "pickup" },
    paymentMethod: values.payment,
    comment: orNull(values.comment),
    items: items.map(({ productId, quantity }) => ({ productId, quantity })),
    expectedTotalMinorUnits,
  };
}

export function serializeOrderRequest(request: OrderRequest): string {
  return JSON.stringify(request);
}

/** Значения формы из тела запроса: форма показывает именно то, что повторно отправляется. */
export function formValuesFromRequest(request: OrderRequest): CheckoutFormInput {
  const address = request.delivery.method === "courier" ? request.delivery.address : null;
  return {
    name: request.customer.name,
    phone: request.customer.phone,
    delivery: request.delivery.method,
    street: address?.street ?? "",
    house: address?.house ?? "",
    apartment: address?.apartment ?? "",
    floor: address?.floor ?? "",
    intercom: address?.intercom ?? "",
    comment: request.comment ?? "",
    payment: request.paymentMethod,
  };
}

const FIELD_BY_SERVER_PATH: Readonly<Record<string, keyof CheckoutFormInput>> = {
  "customer.name": "name",
  "customer.phone": "phone",
  delivery: "delivery",
  "delivery.method": "delivery",
  "delivery.address.street": "street",
  "delivery.address.house": "house",
  "delivery.address.apartment": "apartment",
  "delivery.address.floor": "floor",
  "delivery.address.intercom": "intercom",
  paymentMethod: "payment",
  comment: "comment",
};

/** Поле формы для пути ошибки сервера (`errors[].path` у 400 VALIDATION_FAILED); null — к полю не относится. */
export function formFieldForServerPath(path: string): keyof CheckoutFormInput | null {
  return Object.hasOwn(FIELD_BY_SERVER_PATH, path) ? FIELD_BY_SERVER_PATH[path] : null;
}
