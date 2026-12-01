import { z } from "zod";

// Контракт ответов NestJS API (apps/api/src/catalog/catalog.types.ts). Деньги — целые минимальные единицы валюты (для KZT тиыны).
// Схемы проверяют ответ в рантайме: неожиданная форма даёт понятную ошибку, а не «undefined ₸».
// Это сырой контракт API; дальше во frontend идут только типы из @/types после mapper-а.

export const apiCategorySchema = z.object({
  slug: z.string(),
  label: z.string(),
});

const apiNutritionSchema = z.object({
  calories: z.number(),
  protein: z.number(),
  fat: z.number(),
  carbs: z.number(),
});

export const apiProductSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  composition: z.string(),
  categories: z.array(z.string()),
  weightGrams: z.number(),
  priceMinorUnits: z.number().int().nonnegative(),
  currency: z.literal("KZT"),
  nutrition: apiNutritionSchema.nullable(),
  image: z.object({
    src: z.string(),
    width: z.number(),
    height: z.number(),
  }),
});

/** Ответ `GET /products/by-ids`: каждый запрошенный id ровно в одном списке. */
export const apiProductsByIdsSchema = z.object({
  available: z.array(apiProductSchema),
  /** Товар есть, но отключён: приходит только id */
  unavailable: z.array(z.string()),
  /** Товара с таким id нет */
  missing: z.array(z.string()),
});

export const apiCategoriesSchema = z.array(apiCategorySchema);
/** Ответ `GET /products/:slug/related`: обычный массив (не больше limit) */
export const apiProductsSchema = z.array(apiProductSchema);

/** Ответ `GET /products`: страница каталога. nextCursor — непрозрачная строка или null в конце списка. */
export const apiProductsPageSchema = z.object({
  items: z.array(apiProductSchema),
  nextCursor: z.string().min(1).nullable(),
});

export type ApiCategory = z.infer<typeof apiCategorySchema>;
export type ApiProduct = z.infer<typeof apiProductSchema>;
export type ApiProductsPage = z.infer<typeof apiProductsPageSchema>;
export type ApiProductsByIds = z.infer<typeof apiProductsByIdsSchema>;

/**
 * Ответ `GET /checkout/options` (apps/api/src/checkout/checkout-options.ts): тарифы доставки, способы оплаты
 * и лимит суммы заказа. Коды — строки, а не enum: новый способ на сервере не ломает разбор ответа,
 * а неизвестные frontend коды отбрасываются mapper-ом.
 */
export const apiCheckoutOptionsSchema = z.object({
  currency: z.literal("KZT"),
  deliveryMethods: z.array(
    z.object({ code: z.string(), feeMinorUnits: z.number().int().nonnegative() }),
  ),
  paymentMethods: z.array(z.object({ code: z.string() })),
  maxOrderTotalMinorUnits: z.number().int().positive(),
});

export type ApiCheckoutOptions = z.infer<typeof apiCheckoutOptionsSchema>;

/**
 * Заказ из ответов `POST /orders` и `GET /orders/:id` (apps/api/src/orders/order.mapper.ts). Суммы — тиыны.
 * Статусы и коды способов — строки, а не enum: новые статусы админки и онлайн-оплаты не ломают разбор,
 * а неизвестные коды показываются запасной подписью (lib/order-view.ts).
 */
export const apiOrderSchema = z.object({
  id: z.string().min(1),
  number: z.number().int().positive(),
  status: z.string(),
  paymentStatus: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  currency: z.literal("KZT"),
  customer: z.object({ name: z.string(), phone: z.string() }),
  delivery: z.object({
    method: z.string(),
    address: z
      .object({
        street: z.string(),
        house: z.string(),
        apartment: z.string().nullable(),
        floor: z.string().nullable(),
        intercom: z.string().nullable(),
      })
      .nullable(),
  }),
  paymentMethod: z.string(),
  comment: z.string().nullable(),
  items: z.array(
    z.object({
      productId: z.string().nullable(),
      name: z.string(),
      weightGrams: z.number().int().nonnegative(),
      unitPriceMinorUnits: z.number().int().nonnegative(),
      quantity: z.number().int().positive(),
      lineTotalMinorUnits: z.number().int().nonnegative(),
    }),
  ),
  subtotalMinorUnits: z.number().int().nonnegative(),
  deliveryFeeMinorUnits: z.number().int().nonnegative(),
  totalMinorUnits: z.number().int().nonnegative(),
});

export type ApiOrder = z.infer<typeof apiOrderSchema>;

/**
 * Тело ошибки API (apps/api/src/common/api-error.ts). Необязательно: ответ может прийти не от нашего API
 * (лимит WAF, ошибка платформы), поэтому статус разбирается раньше тела.
 */
export const apiErrorBodySchema = z.object({
  statusCode: z.number(),
  code: z.string(),
  message: z.string(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>;
