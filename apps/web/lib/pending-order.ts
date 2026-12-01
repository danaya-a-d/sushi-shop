import { z } from "zod";
import { isOrderId } from "@/lib/order-outcome";
import { type OrderRequest, orderRequestSchema } from "@/lib/order-request";

// Буфер повтора отправки заказа в sessionStorage (см. docs/orders-architecture.md, «Idempotency»).
//
// Запись появляется до первой отправки и хранит ровно то, что уходит на сервер: Idempotency-Key и строку
// тела. Если ответ потерялся или вкладку перезагрузили, тот же запрос можно повторить, и сервер вернёт тот же
// заказ, а не создаст второй. Это только буфер повтора: данные заказа на экран из него не выводятся
// (их отдаёт API), cookie гостевой сессии сюда не попадает (она HttpOnly). sessionStorage живёт в пределах
// вкладки: другие вкладки и окна запись не видят.

export const PENDING_ORDER_STORAGE_KEY = "sushi-shop:pending-order:v1";

/** Дольше запись не хранится: повтор через сутки скорее запутает, чем поможет. */
export const PENDING_ORDER_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingOrderStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type PendingOrder = {
  /** Idempotency-Key (UUID) */
  key: string;
  /** Тело запроса ровно в том виде, в каком отправляется */
  body: string;
  request: OrderRequest;
  savedAt: number;
  /** Сервер подтвердил создание (201): заказ есть, повторять отправку не нужно, достаточно ссылки на него */
  orderId: string | null;
};

const storedSchema = z.strictObject({
  v: z.literal(1),
  key: z.string().refine(isOrderId),
  body: z.string().min(2),
  savedAt: z.number().int().nonnegative(),
  orderId: z.string().refine(isOrderId).nullable(),
});

function getBrowserStorage(): PendingOrderStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function remove(storage: PendingOrderStorage): void {
  try {
    storage.removeItem(PENDING_ORDER_STORAGE_KEY);
  } catch {
    // хранилище недоступно: записи и так нет
  }
}

/**
 * Читает запись. Повреждённая, чужого формата или устаревшая запись удаляется и не возвращается:
 * без проверенной записи заказ автоматически не отправляется.
 */
export function loadPendingOrder(
  storage: PendingOrderStorage | null = getBrowserStorage(),
  now: number = Date.now(),
): PendingOrder | null {
  if (!storage) return null;

  let raw: string | null;
  try {
    raw = storage.getItem(PENDING_ORDER_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;

  try {
    const stored = storedSchema.parse(JSON.parse(raw));
    const request = orderRequestSchema.parse(JSON.parse(stored.body));
    const age = now - stored.savedAt;
    if (age < 0 || age > PENDING_ORDER_TTL_MS) {
      remove(storage);
      return null;
    }
    return { key: stored.key, body: stored.body, request, savedAt: stored.savedAt, orderId: stored.orderId };
  } catch {
    remove(storage);
    return null;
  }
}

/** Сохраняет запись перед отправкой. false — хранилище недоступно: отправка возможна, но без восстановления. */
export function savePendingOrder(
  pending: Pick<PendingOrder, "key" | "body" | "savedAt" | "orderId">,
  storage: PendingOrderStorage | null = getBrowserStorage(),
): boolean {
  if (!storage) return false;
  try {
    const { key, body, savedAt, orderId } = pending;
    storage.setItem(PENDING_ORDER_STORAGE_KEY, JSON.stringify({ v: 1, key, body, savedAt, orderId }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Отмечает, что заказ по ключу создан: после перезагрузки запрос не отправляется снова, а показывается
 * ссылка на заказ. Записи другого ключа не трогает. Убраны ли товары из корзины, хранит не эта запись
 * (она своя у каждой вкладки), а общая отметка рядом с корзиной (claimOrderedCartRemoval).
 */
export function markPendingOrderCreated(
  key: string,
  orderId: string,
  storage: PendingOrderStorage | null = getBrowserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  const pending = loadPendingOrder(storage, now);
  if (pending?.key !== key || pending.orderId === orderId) return;
  savePendingOrder({ ...pending, orderId }, storage);
}

/** Удаляет запись; с `key` — только если она относится к этому ключу (не трогает более новое намерение). */
export function clearPendingOrder(
  key?: string,
  storage: PendingOrderStorage | null = getBrowserStorage(),
): void {
  if (!storage) return;
  if (key !== undefined) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(PENDING_ORDER_STORAGE_KEY);
    } catch {
      return;
    }
    if (raw === null) return;
    try {
      if ((JSON.parse(raw) as { key?: unknown }).key !== key) return;
    } catch {
      // повреждённую запись удаляем в любом случае
    }
  }
  remove(storage);
}
