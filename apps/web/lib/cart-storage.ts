import { type CartState, emptyCart, sanitizeCart } from "@/lib/cart";

// Работа с localStorage. Модуль безопасно импортируется на сервере: к `window`
// обращаются только функции, и только когда их вызывают (в браузере, в эффекте).

export const CART_STORAGE_KEY = "sushi-shop:cart:v1";

/** Минимум, который нужен от Storage: удобно подставлять в тестах. */
export type CartStorage = Pick<Storage, "getItem" | "setItem">;

/** Доступ к localStorage может бросить исключение (запрет cookies, приватный режим). */
function getBrowserStorage(): CartStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Читает корзину. При любой проблеме (нет данных, битый JSON, ошибка) — пустая корзина. */
export function loadCart(storage: CartStorage | null = getBrowserStorage()): CartState {
  if (!storage) return emptyCart;

  try {
    const raw = storage.getItem(CART_STORAGE_KEY);
    if (raw === null) return emptyCart;
    return sanitizeCart(JSON.parse(raw));
  } catch {
    return emptyCart;
  }
}

/**
 * Сохраняет только productId и quantity. Возвращает false, если записать не
 * удалось (хранилище недоступно или переполнено): корзина живёт в памяти.
 */
export function saveCart(
  state: CartState,
  storage: CartStorage | null = getBrowserStorage(),
): boolean {
  if (!storage) return false;

  try {
    const items = state.items.map(({ productId, quantity }) => ({
      productId,
      quantity,
    }));
    storage.setItem(CART_STORAGE_KEY, JSON.stringify({ items }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Заказы, оформленные товары которых уже убраны из корзины. Хранится рядом с корзиной (localStorage),
 * поэтому общий для всех вкладок: повторная обработка того же 201 (перезагрузка, повтор запроса,
 * дубликат вкладки с копией sessionStorage) не вычтет товары второй раз.
 */
export const ORDERED_STORAGE_KEY = "sushi-shop:ordered:v1";
const ORDERED_LIMIT = 20;
/** Дольше гостевой сессии (7 дней) отметка не нужна: повтор после неё заказ уже не вернёт. */
const ORDERED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type OrderedEntry = { orderId: string; at: number };

function readOrdered(storage: CartStorage, now: number): OrderedEntry[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(ORDERED_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is OrderedEntry =>
        typeof entry?.orderId === "string" &&
        typeof entry?.at === "number" &&
        entry.at <= now &&
        now - entry.at <= ORDERED_TTL_MS,
    );
  } catch {
    return [];
  }
}

/**
 * Право убрать из корзины товары заказа: true — впервые (отметка поставлена), false — уже убраны.
 * Без доступного хранилища — true: корзина тогда живёт только в памяти страницы, а в её пределах
 * ответ обрабатывается один раз (useOrderSubmission).
 */
export function claimOrderedCartRemoval(
  orderId: string,
  storage: CartStorage | null = getBrowserStorage(),
  now: number = Date.now(),
): boolean {
  if (!storage) return true;
  const entries = readOrdered(storage, now);
  if (entries.some((entry) => entry.orderId === orderId)) return false;
  try {
    const next = [...entries, { orderId, at: now }].slice(-ORDERED_LIMIT);
    storage.setItem(ORDERED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // переполнено: отметка не сохранится, но вычесть товары всё равно нужно
  }
  return true;
}
