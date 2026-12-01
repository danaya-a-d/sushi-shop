import {
  type CheckoutOptions,
  type DeliveryMethod,
  type PaymentMethod,
  isDeliveryMethod,
  isPaymentMethod,
} from "@/lib/checkout-options";
import { minorUnitsToMajor } from "@/lib/money";
import type { Category } from "@/types/category";
import type { Product, ProductsPage } from "@/types/product";
import type { ApiCategory, ApiCheckoutOptions, ApiProduct, ApiProductsPage } from "./types";

/** API → frontend Product: единственное место перевода минимальных единиц в основные и переименования полей. */
export function toProduct(api: ApiProduct): Product {
  return {
    id: api.id,
    slug: api.slug,
    name: api.name,
    composition: api.composition,
    categories: api.categories,
    weight: api.weightGrams,
    price: minorUnitsToMajor(api.priceMinorUnits),
    // null (данных нет) → поле отсутствует: блок «Пищевая ценность» не показывается
    ...(api.nutrition && { nutrition: api.nutrition }),
    image: api.image,
  };
}

export function toCategory(api: ApiCategory): Category {
  return { slug: api.slug, label: api.label };
}

export function toProductsPage(api: ApiProductsPage): ProductsPage {
  return { items: api.items.map(toProduct), nextCursor: api.nextCursor };
}

/**
 * API → условия оформления. Остаются только способы, которые frontend умеет показать (неизвестный код
 * не выбирается ни явно, ни по умолчанию), в порядке API; повтор кода игнорируется. Суммы — тиыны как есть.
 */
export function toCheckoutOptions(api: ApiCheckoutOptions): CheckoutOptions {
  const deliveryMethods: { code: DeliveryMethod; feeMinorUnits: number }[] = [];
  for (const { code, feeMinorUnits } of api.deliveryMethods) {
    if (isDeliveryMethod(code) && !deliveryMethods.some((method) => method.code === code)) {
      deliveryMethods.push({ code, feeMinorUnits });
    }
  }
  const paymentMethods: { code: PaymentMethod }[] = [];
  for (const { code } of api.paymentMethods) {
    if (isPaymentMethod(code) && !paymentMethods.some((method) => method.code === code)) {
      paymentMethods.push({ code });
    }
  }
  return { deliveryMethods, paymentMethods, maxOrderTotalMinorUnits: api.maxOrderTotalMinorUnits };
}
