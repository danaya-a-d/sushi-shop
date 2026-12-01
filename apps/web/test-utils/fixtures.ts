import { vi } from "vitest";
import type { FetchProductsByIds, ProductsByIds } from "@/lib/api/browser";
import type { OrderClient } from "@/lib/api/orders";
import type { ApiOrder, ApiProduct } from "@/lib/api/types";
import type { CheckoutOptions } from "@/lib/checkout-options";
import type { OrderAttemptResult } from "@/lib/order-outcome";
import type { Product } from "@/types/product";

// Управляемые данные для тестов: настоящий API и PostgreSQL не нужны.

export function makeProduct(id: string, overrides: Partial<Product> = {}): Product {
  return {
    id,
    slug: `product-${id}`,
    name: `Ролл ${id}`,
    composition: "рис, нори, лосось",
    categories: ["rolls"],
    weight: 450,
    price: 1250,
    image: { src: `/images/products/roll-0${id}.webp`, width: 100, height: 100 },
    ...overrides,
  };
}

export function makeApiProduct(id: string, overrides: Partial<ApiProduct> = {}): ApiProduct {
  return {
    id,
    slug: `product-${id}`,
    name: `Ролл ${id}`,
    composition: "рис, нори, лосось",
    categories: ["rolls"],
    weightGrams: 450,
    priceMinorUnits: 125000,
    currency: "KZT",
    nutrition: null,
    image: { src: "/images/products/roll-01.webp", width: 100, height: 100 },
    ...overrides,
  };
}

/**
 * Поддельный пакетный запрос корзины. Состояние каталога меняется на ходу:
 * `setProduct` (цена/новый товар), `deactivate`, `remove`, `failNext` (ошибка API).
 * `calls` хранит id каждого запроса: по ним проверяют, сколько и каких запросов было.
 */
export function createFakeCatalog(initial: Product[] = []) {
  const products = new Map(initial.map((product) => [product.id, product]));
  const inactive = new Set<string>();
  let failures = 0;
  const calls: string[][] = [];

  const respond = (ids: readonly string[]): ProductsByIds => {
    const result: ProductsByIds = { available: [], unavailable: [], missing: [] };
    for (const id of ids) {
      const product = products.get(id);
      if (!product) result.missing.push(id);
      else if (inactive.has(id)) result.unavailable.push(id);
      else result.available.push(product);
    }
    return result;
  };

  const fetchProducts = vi.fn<FetchProductsByIds>(async (ids) => {
    calls.push([...ids]);
    if (failures > 0) {
      failures -= 1;
      throw new Error("API недоступен");
    }
    return respond(ids);
  });

  return {
    fetchProducts,
    calls,
    setProduct: (product: Product) => {
      products.set(product.id, product);
    },
    deactivate: (id: string) => void inactive.add(id),
    remove: (id: string) => void products.delete(id),
    failNext: (times = 1) => {
      failures = times;
    },
  };
}

/** Запрос, ответом на который тест управляет вручную (для проверки гонок и устаревших ответов). */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Условия оформления для тестов. Тариф курьера намеренно отличается от серверного (700 ₸):
 * если frontend где-то подставляет свой тариф, тесты это покажут.
 */
export function makeCheckoutOptions(overrides: Partial<CheckoutOptions> = {}): CheckoutOptions {
  return {
    deliveryMethods: [
      { code: "pickup", feeMinorUnits: 0 },
      { code: "courier", feeMinorUnits: 55_000 },
    ],
    paymentMethods: [{ code: "cash" }, { code: "card_on_delivery" }],
    maxOrderTotalMinorUnits: 100_000_000,
    ...overrides,
  };
}

/** Заказ в ответе API для тестов: id — UUID, суммы — тиыны. */
export function makeApiOrder(overrides: Partial<ApiOrder> = {}): ApiOrder {
  return {
    id: "6f1c2a9e-4b7d-4e2a-9c1f-0a1b2c3d4e5f",
    number: 42,
    status: "new",
    paymentStatus: "unpaid",
    createdAt: "2026-11-30T09:05:00.000Z",
    currency: "KZT",
    customer: { name: "Айгерим Сапарова", phone: "+7 701 123-45-67" },
    delivery: {
      method: "courier",
      address: { street: "Абая", house: "10", apartment: "5", floor: null, intercom: null },
    },
    paymentMethod: "card_on_delivery",
    comment: null,
    items: [
      {
        productId: "1",
        name: "Запеченный краб",
        weightGrams: 450,
        unitPriceMinorUnits: 125_000,
        quantity: 2,
        lineTotalMinorUnits: 250_000,
      },
    ],
    subtotalMinorUnits: 250_000,
    deliveryFeeMinorUnits: 70_000,
    totalMinorUnits: 320_000,
    ...overrides,
  };
}

type QueuedAttempt = OrderAttemptResult | Promise<OrderAttemptResult> | (() => Promise<OrderAttemptResult>);

/**
 * Поддельный клиент заказов. Ответы на POST /orders берутся из очереди (`respond`), по умолчанию — 201
 * с новым id на каждый ключ (повтор с тем же ключом возвращает тот же id, как сервер). Вызовы
 * записываются: по ним проверяют ключи, тела и число запросов.
 */
export function createFakeOrderClient() {
  const queue: QueuedAttempt[] = [];
  const idsByKey = new Map<string, string>();

  const createOrder = vi.fn<OrderClient["createOrder"]>(async ({ key }) => {
    const next = queue.shift();
    if (next !== undefined) return typeof next === "function" ? next() : next;
    let id = idsByKey.get(key);
    if (!id) {
      id = `00000000-0000-4000-8000-${String(idsByKey.size + 1).padStart(12, "0")}`;
      idsByKey.set(key, id);
    }
    return { kind: "created", orderId: id, order: null };
  });
  const ensureGuestSession = vi.fn<OrderClient["ensureGuestSession"]>(async () => true);
  const fetchOrder = vi.fn<OrderClient["fetchOrder"]>(async () => ({ status: "not-found" }));

  const client: OrderClient = { createOrder, ensureGuestSession, fetchOrder };
  return {
    client,
    createOrder,
    ensureGuestSession,
    fetchOrder,
    /** Следующие ответы на POST /orders по порядку */
    respond: (...results: QueuedAttempt[]) => void queue.push(...results),
    /** Тела и ключи всех запросов на создание */
    sent: () =>
      createOrder.mock.calls.map(([request]) => ({ key: request.key, body: JSON.parse(request.body) as unknown })),
  };
}

export const NETWORK_ERROR: OrderAttemptResult = {
  kind: "retryable",
  reason: "network",
  definite: false,
  autoRetry: true,
  retryAfterSeconds: null,
};
