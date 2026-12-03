import { z } from 'zod';
import { MAX_PRODUCT_IDS, PRODUCT_ID_PATTERN } from '../catalog/parse-product-ids.js';
import {
  CHECKOUT_PAYMENT_METHODS,
  type CheckoutPaymentMethod,
  type CheckoutPaymentMethodCode,
  DELIVERY_METHOD_CODES,
  PAYMENT_METHOD_CODES,
} from '../checkout/checkout-options.js';
import { parseUuid } from './order-access.js';

/**
 * Контракт тела POST /orders (см. docs/orders-architecture.md).
 *
 * Сервер — источник истины: схема не принимает цены, суммы и статусы (лишние поля — 400), а
 * длины не превышают колонки БД. Длина строки в JS считается в единицах UTF-16, это не меньше
 * числа символов в PostgreSQL, поэтому проверенная строка всегда помещается в колонку.
 */

/** Как CHECK OrderItem_quantity_range и MAX_QUANTITY корзины frontend. */
export const MAX_ITEM_QUANTITY = 99;
/** Позиций в заказе не больше, чем товаров в одном запросе проверки корзины. */
export const MAX_ORDER_ITEMS = MAX_PRODUCT_IDS;

/** Длины совпадают с VarChar в schema.prisma. */
export const FIELD_LIMITS = {
  name: 100,
  phone: 30,
  street: 100,
  house: 20,
  apartment: 20,
  floor: 10,
  intercom: 20,
  comment: 500,
} as const;

// Буквы любых алфавитов, пробел, дефис, апостроф и точка (как в форме frontend, но без табуляций и переводов строк)
const NAME_PATTERN = /^\p{L}[\p{L}\p{M} '’.-]*$/u;
// Необязательный «+», затем цифры и привычные разделители
const PHONE_PATTERN = /^\+?[\d ().-]+$/;
const PHONE_MIN_DIGITS = 7;
// Максимум по стандарту E.164
const PHONE_MAX_DIGITS = 15;
// Без управляющих символов; в комментарии разрешён только перевод строки
const NO_CONTROL_CHARS = /^\P{Cc}*$/u;
const NO_CONTROL_CHARS_EXCEPT_NEWLINE = /^(?:\n|\P{Cc})*$/u;

const CONTROL_CHARS_MESSAGE = 'Must not contain control characters';

function requiredText(max: number) {
  return z
    .string()
    .trim()
    .min(1, 'Required')
    .max(max)
    .regex(NO_CONTROL_CHARS, CONTROL_CHARS_MESSAGE);
}

/** Необязательная строка: отсутствие, null и пустая строка (после trim) одинаково дают null. */
function optionalText(max: number, pattern = NO_CONTROL_CHARS) {
  return z
    .string()
    .trim()
    .max(max)
    .regex(pattern, CONTROL_CHARS_MESSAGE)
    .nullish()
    .transform((value) => value || null);
}

function countDigits(value: string): number {
  return value.replace(/\D/g, '').length;
}

const customerSchema = z.strictObject({
  name: requiredText(FIELD_LIMITS.name)
    .min(2, 'Too short')
    .regex(NAME_PATTERN, 'Letters, spaces, hyphens, apostrophes and dots only'),
  phone: requiredText(FIELD_LIMITS.phone)
    .regex(PHONE_PATTERN, 'Invalid phone number')
    .refine(
      (value) => {
        const digits = countDigits(value);
        return digits >= PHONE_MIN_DIGITS && digits <= PHONE_MAX_DIGITS;
      },
      { message: `Phone number must contain ${PHONE_MIN_DIGITS} to ${PHONE_MAX_DIGITS} digits` },
    ),
});

const addressSchema = z.strictObject({
  street: requiredText(FIELD_LIMITS.street),
  house: requiredText(FIELD_LIMITS.house),
  apartment: optionalText(FIELD_LIMITS.apartment),
  floor: optionalText(FIELD_LIMITS.floor),
  intercom: optionalText(FIELD_LIMITS.intercom),
});

// Адрес только у курьерской доставки: при самовывозе поле address — лишнее (400)
const deliverySchema = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal(DELIVERY_METHOD_CODES.PICKUP) }),
  z.strictObject({ method: z.literal(DELIVERY_METHOD_CODES.COURIER), address: addressSchema }),
]);

// Принимаются только способы, доступные покупателю (не все значения enum PaymentMethod):
// ONLINE_CARD до этапа 8c отклоняется как неизвестный код (400)
const PAYMENT_CODES = CHECKOUT_PAYMENT_METHODS.map((method) => PAYMENT_METHOD_CODES[method]) as [
  CheckoutPaymentMethodCode,
  ...CheckoutPaymentMethodCode[],
];

const PAYMENT_METHOD_BY_CODE = Object.fromEntries(
  CHECKOUT_PAYMENT_METHODS.map((method) => [PAYMENT_METHOD_CODES[method], method]),
) as Record<CheckoutPaymentMethodCode, CheckoutPaymentMethod>;

const itemsSchema = z
  .array(
    z.strictObject({
      productId: z.string().regex(PRODUCT_ID_PATTERN, 'Invalid product id'),
      quantity: z.int().min(1).max(MAX_ITEM_QUANTITY),
    }),
  )
  .min(1)
  .max(MAX_ORDER_ITEMS)
  .superRefine((items, context) => {
    // Корзина уже объединяет одинаковые товары; повтор означает ошибку клиента, а молчаливое
    // сложение могло бы превысить MAX_ITEM_QUANTITY
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.productId)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'productId'],
          message: 'Duplicate productId',
        });
      }
      seen.add(item.productId);
    });
  });

export type CreateOrderAddress = {
  street: string;
  house: string;
  apartment: string | null;
  floor: string | null;
  intercom: string | null;
};

/** Проверенный и нормализованный запрос: строки обрезаны, пустые необязательные поля — null. */
export type CreateOrderInput = {
  customer: { name: string; phone: string };
  delivery: { method: 'PICKUP' } | { method: 'COURIER'; address: CreateOrderAddress };
  paymentMethod: CheckoutPaymentMethod;
  comment: string | null;
  items: { productId: string; quantity: number }[];
  /** Сумма, которую показал клиент: при расхождении с расчётом сервера — 409 CART_CHANGED */
  expectedTotalMinorUnits: number;
};

export const createOrderSchema = z
  .strictObject({
    customer: customerSchema,
    delivery: deliverySchema,
    paymentMethod: z.enum(PAYMENT_CODES),
    // Переводы строк приводятся к \n до проверки: \r — управляющий символ
    comment: z.preprocess(
      (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value),
      optionalText(FIELD_LIMITS.comment, NO_CONTROL_CHARS_EXCEPT_NEWLINE),
    ),
    items: itemsSchema,
    // Верхняя граница не задаётся: слишком большая сумма — бизнес-ошибка 422, а не ошибка формата
    expectedTotalMinorUnits: z.int().min(0),
  })
  .transform(
    (body): CreateOrderInput => ({
      customer: body.customer,
      delivery:
        body.delivery.method === DELIVERY_METHOD_CODES.COURIER
          ? { method: 'COURIER', address: body.delivery.address }
          : { method: 'PICKUP' },
      paymentMethod: PAYMENT_METHOD_BY_CODE[body.paymentMethod],
      comment: body.comment,
      items: body.items,
      expectedTotalMinorUnits: body.expectedTotalMinorUnits,
    }),
  );

export type IdempotencyKeyResult =
  | { ok: true; key: string }
  | { ok: false; reason: 'missing' | 'invalid' };

/** Idempotency-Key: UUID, приводится к нижнему регистру (в БД он хранится как uuid). */
export function parseIdempotencyKey(value: string | undefined): IdempotencyKeyResult {
  if (value === undefined || value.trim() === '') return { ok: false, reason: 'missing' };
  const key = parseUuid(value);
  return key === null ? { ok: false, reason: 'invalid' } : { ok: true, key };
}
