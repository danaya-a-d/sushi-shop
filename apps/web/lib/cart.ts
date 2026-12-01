import { majorToMinorUnits } from "@/lib/money";
import type { Product } from "@/types/product";

// Чистая логика корзины: без React, localStorage, сети и других браузерных API.

export const MAX_QUANTITY = 99;

/** Позиция корзины: только идентификатор товара и количество. */
export type CartLine = {
  productId: string;
  quantity: number;
};

/**
 * Цена и итог в состоянии не хранятся: они считаются селекторами по справочнику товаров
 * (см. lib/cart-products.ts). Корзина не знает, какие товары существуют: это знает только API.
 */
export type CartState = {
  items: readonly CartLine[];
};

export type CartAction =
  | { type: "add"; productId: string }
  | { type: "increment"; productId: string }
  | { type: "decrement"; productId: string }
  | { type: "remove"; productId: string }
  | { type: "clear" }
  /** Убрать оформленные количества (после создания заказа): добавленное позже остаётся */
  | { type: "subtract"; items: readonly CartLine[] }
  | { type: "hydrate"; state: CartState };

export const emptyCart: CartState = { items: [] };

/** Поиск товара по id (из справочника корзины). */
export type ProductLookup = (id: string) => Pick<Product, "id" | "price"> | undefined;

// Тот же формат, что принимает API (apps/api/src/catalog/parse-product-ids.ts)
const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Допустимый вид идентификатора товара. Существует ли товар, решает API, а не корзина. */
export function isValidProductId(productId: unknown): productId is string {
  return typeof productId === "string" && PRODUCT_ID_PATTERN.test(productId);
}

function increase(state: CartState, productId: string): CartState {
  if (!isValidProductId(productId)) return state;

  const line = state.items.find((item) => item.productId === productId);
  if (!line) {
    return { items: [...state.items, { productId, quantity: 1 }] };
  }
  if (line.quantity >= MAX_QUANTITY) return state;

  return {
    items: state.items.map((item) =>
      item.productId === productId
        ? { ...item, quantity: item.quantity + 1 }
        : item,
    ),
  };
}

function decrease(state: CartState, productId: string): CartState {
  const line = state.items.find((item) => item.productId === productId);
  if (!line) return state;

  if (line.quantity <= 1) return remove(state, productId);

  return {
    items: state.items.map((item) =>
      item.productId === productId
        ? { ...item, quantity: item.quantity - 1 }
        : item,
    ),
  };
}

/**
 * Вычитает количества из корзины; позиция, у которой ничего не осталось, удаляется. Товары, которых
 * в корзине уже нет, пропускаются. Если менять нечего, возвращается тот же объект.
 */
function subtract(state: CartState, ordered: readonly CartLine[]): CartState {
  const orderedById = new Map<string, number>();
  for (const { productId, quantity } of ordered) {
    orderedById.set(productId, (orderedById.get(productId) ?? 0) + quantity);
  }
  let changed = false;
  const items: CartLine[] = [];
  for (const item of state.items) {
    const minus = orderedById.get(item.productId) ?? 0;
    if (minus <= 0) {
      items.push(item);
      continue;
    }
    changed = true;
    if (item.quantity > minus) items.push({ ...item, quantity: item.quantity - minus });
  }
  return changed ? { items } : state;
}

function remove(state: CartState, productId: string): CartState {
  if (!state.items.some((item) => item.productId === productId)) return state;
  return { items: state.items.filter((item) => item.productId !== productId) };
}

/**
 * Если действие ничего не меняет (недопустимый id, предел количества),
 * возвращается тот же объект состояния: React не будет перерисовываться.
 */
export function cartReducer(state: CartState, action: CartAction): CartState {
  switch (action.type) {
    case "add":
    case "increment":
      // Повторный add и increment — одно и то же: +1 к существующей позиции
      return increase(state, action.productId);
    case "decrement":
      return decrease(state, action.productId);
    case "remove":
      return remove(state, action.productId);
    case "clear":
      return state.items.length === 0 ? state : emptyCart;
    case "subtract":
      return subtract(state, action.items);
    case "hydrate":
      return action.state;
  }
}

/** Общее количество единиц товаров (сумма количеств по позициям). */
export function getCartCount(state: CartState): number {
  return state.items.reduce((sum, item) => sum + item.quantity, 0);
}

/**
 * Итог в целых тиынах по ценам из lookup; товары, которых там нет (не загружены, недоступны),
 * не учитываются. Целые числа: дробные цены не копят ошибку округления, а итог заказа
 * (товары + доставка) считается и сверяется с сервером в тех же единицах.
 */
export function getCartTotalMinorUnits(state: CartState, lookup: ProductLookup): number {
  return state.items.reduce((sum, item) => {
    const product = lookup(item.productId);
    return product ? sum + majorToMinorUnits(product.price) * item.quantity : sum;
  }, 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Превращает произвольные данные (например, из localStorage) в безопасное
 * состояние. Ожидаемая форма: { items: [{ productId, quantity }] }.
 * Некорректные записи (в том числе количество вне 1…MAX_QUANTITY и id недопустимого вида)
 * отбрасываются. Товары, которых уже нет в каталоге, здесь НЕ фильтруются: это решает API,
 * а сохранённая позиция остаётся и помечается недоступной. Дубликаты суммируются с пределом
 * MAX_QUANTITY. Не бросает ошибок.
 */
export function sanitizeCart(input: unknown): CartState {
  if (!isRecord(input) || !Array.isArray(input.items)) return emptyCart;

  const quantities = new Map<string, number>();

  for (const entry of input.items) {
    if (!isRecord(entry)) continue;

    const { productId, quantity } = entry;
    if (!isValidProductId(productId)) continue;
    if (typeof quantity !== "number" || !Number.isInteger(quantity)) continue;
    if (quantity < 1 || quantity > MAX_QUANTITY) continue;

    const total = (quantities.get(productId) ?? 0) + quantity;
    quantities.set(productId, Math.min(total, MAX_QUANTITY));
  }

  return {
    items: [...quantities].map(([productId, quantity]) => ({
      productId,
      quantity,
    })),
  };
}

/**
 * Объединяет две корзины: количества одинаковых товаров суммируются (не больше
 * MAX_QUANTITY), порядок — сначала `base`, затем новые товары из `extra`.
 * Нужна при восстановлении: сохранённая корзина + то, что пользователь успел
 * добавить до завершения восстановления.
 */
export function mergeCarts(base: CartState, extra: CartState): CartState {
  return sanitizeCart({ items: [...base.items, ...extra.items] });
}
