import { type ApiOrder, apiErrorBodySchema, apiOrderSchema } from "@/lib/api/types";
import type { RawResponse } from "@/lib/api/http";

// Что означает ответ на POST /orders. Чистая логика без React и сети.
//
// Главный вопрос — создан ли заказ. Ответ однозначен для 201 и для отказов нашего API: сервер проверяет
// Idempotency-Key раньше цен, наличия и лимитов, поэтому 400/409/422/наш 429 означают, что заказа с этим
// ключом в этой сессии нет. Ответ неизвестен, если его не было (сеть, тайм-аут) или он пришёл не от нашего
// API (5xx платформы, HTML прокси): заказ мог быть создан, повторять можно только тот же запрос с тем же ключом.

export type OrderRejection =
  | { code: "CART_CHANGED"; totalMinorUnits: number | null }
  | { code: "PRODUCTS_UNAVAILABLE"; productIds: string[] }
  | { code: "ORDER_TOTAL_LIMIT_EXCEEDED" }
  | { code: "VALIDATION_FAILED"; errors: { path: string; message: string }[] }
  | { code: "ORDER_RATE_LIMITED"; retryAfterSeconds: number | null };

export type OrderAttemptResult =
  | { kind: "created"; orderId: string; order: ApiOrder | null }
  /** 401: нет действующей гостевой сессии. Заказ этим запросом не создан */
  | { kind: "session-required" }
  /**
   * Заказа с этим ключом в сессии точно нет: сервер дошёл до проверок после ключа (или тело неверно
   * и не могло создать заказ). Повтор того же запроса бессмыслен
   */
  | { kind: "rejected"; rejection: OrderRejection }
  /**
   * Запрос отклонён до обращения к заказам (ключ, Origin, размер или тип тела): ошибка клиента или
   * конфигурации, покупатель её не исправит. Об исходе прежних попыток с этим ключом ничего не говорит
   */
  | { kind: "request-failed"; status: number }
  /**
   * 422 IDEMPOTENCY_KEY_REUSED: ключ занят заказом другой сессии или с другим содержимым. Это не
   * доказательство отсутствия заказа (сессия могла смениться после потерянного ответа)
   */
  | { kind: "key-conflict" }
  /**
   * Временная проблема, повтор с тем же ключом безопасен. `definite` — этот запрос точно ничего не создал
   * (наш 503, лимит WAF); иначе исход неизвестен. `autoRetry: false` — повторять только по действию покупателя
   */
  | {
      kind: "retryable";
      reason: "network" | "unavailable" | "platform-rate-limit" | "unexpected";
      definite: boolean;
      autoRetry: boolean;
      retryAfterSeconds: number | null;
    };

/** Retry-After в секундах (форма с датой не используется нашим API и игнорируется). */
export function parseRetryAfter(headers: Headers): number | null {
  const value = headers.get("Retry-After")?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  return Number(value);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOrderId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** id из Location (`/api/orders/{id}`): запасной путь, если тело 201 не разобралось. */
function orderIdFromLocation(headers: Headers): string | null {
  const location = headers.get("Location");
  if (!location) return null;
  const id = decodeURIComponent(location.split("?")[0].replace(/\/+$/, "").split("/").pop() ?? "");
  return isOrderId(id) ? id : null;
}

function numberDetail(details: Record<string, unknown> | undefined, key: string): number | null {
  const value = details?.[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function stringsDetail(details: Record<string, unknown> | undefined, key: string): string[] {
  const value = details?.[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

type Retryable = Extract<OrderAttemptResult, { kind: "retryable" }>;

/** Ответ не нашего формата или без подтверждения: исход неизвестен, повтор с тем же ключом безопасен. */
function unexpected(retryAfterSeconds: number | null = null): Retryable {
  return { kind: "retryable", reason: "unexpected", definite: false, autoRetry: true, retryAfterSeconds };
}

/** Нет ответа: сеть, отмена по тайм-ауту, обрыв при чтении тела. */
export const NETWORK_FAILURE: OrderAttemptResult = {
  kind: "retryable",
  reason: "network",
  definite: false,
  autoRetry: true,
  retryAfterSeconds: null,
};

export function classifyOrderResponse({ status, headers, body }: RawResponse): OrderAttemptResult {
  if (status === 201) {
    const order = apiOrderSchema.safeParse(body);
    if (order.success && isOrderId(order.data.id)) {
      return { kind: "created", orderId: order.data.id, order: order.data };
    }
    const id = orderIdFromLocation(headers);
    // 201 без id: заказ есть, но какой — неизвестно; повтор с тем же ключом вернёт его же
    return id ? { kind: "created", orderId: id, order: null } : unexpected();
  }

  // Наш формат ошибки необязателен: сначала статус, потом код
  const parsed = apiErrorBodySchema.safeParse(body);
  const error = parsed.success ? parsed.data : null;
  const retryAfterSeconds = parseRetryAfter(headers);

  if (status === 429) {
    // Лимит заказов сессии (наш код) или лимит запросов платформы (WAF: свой формат, без Retry-After).
    // Оба срабатывают до создания заказа; ни один не повторяется автоматически
    if (error?.code === "ORDER_RATE_LIMITED") {
      return { kind: "rejected", rejection: { code: "ORDER_RATE_LIMITED", retryAfterSeconds } };
    }
    return {
      kind: "retryable",
      reason: "platform-rate-limit",
      definite: true,
      autoRetry: false,
      retryAfterSeconds,
    };
  }

  if (status === 503 && error?.code === "SERVICE_UNAVAILABLE") {
    // Транзакция откатилась, заказ не создан; повтор с тем же ключом безопасен
    return { kind: "retryable", reason: "unavailable", definite: true, autoRetry: true, retryAfterSeconds };
  }

  // Остальные 5xx, другие статусы и ответы не нашего формата: результат неизвестен
  if (status >= 500 || !error) return unexpected(retryAfterSeconds);

  switch (error.code) {
    case "GUEST_SESSION_REQUIRED":
      return { kind: "session-required" };
    case "IDEMPOTENCY_KEY_REUSED":
      return { kind: "key-conflict" };
    case "CART_CHANGED":
      return {
        kind: "rejected",
        rejection: { code: "CART_CHANGED", totalMinorUnits: numberDetail(error.details, "totalMinorUnits") },
      };
    case "PRODUCTS_UNAVAILABLE":
      return {
        kind: "rejected",
        rejection: { code: "PRODUCTS_UNAVAILABLE", productIds: stringsDetail(error.details, "productIds") },
      };
    case "ORDER_TOTAL_LIMIT_EXCEEDED":
      return { kind: "rejected", rejection: { code: "ORDER_TOTAL_LIMIT_EXCEEDED" } };
    case "VALIDATION_FAILED":
      return { kind: "rejected", rejection: { code: "VALIDATION_FAILED", errors: error.errors ?? [] } };
    default:
      // IDEMPOTENCY_KEY_REQUIRED, INVALID_IDEMPOTENCY_KEY, FORBIDDEN_ORIGIN, PAYLOAD_TOO_LARGE, ...:
      // запрос отклонён до обращения к заказам
      return status >= 400 ? { kind: "request-failed", status } : unexpected(retryAfterSeconds);
  }
}
