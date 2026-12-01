import { NETWORK_FAILURE, type OrderAttemptResult, classifyOrderResponse, isOrderId } from "@/lib/order-outcome";
import { BROWSER_API_BASE } from "./browser";
import { ApiError, requestJson } from "./http";
import { type ApiOrder, apiOrderSchema } from "./types";

// Браузерный клиент заказов. Изменяющие запросы идут только из браузера: cookie гостевой сессии
// (HttpOnly, Path=/api) и Origin подставляет сам браузер, а лимит WAF считается по IP покупателя,
// а не по серверу Next.js. Credentials по умолчанию same-origin: запрос на свой /api несёт cookie.

/**
 * Предел ожидания одного запроса. Транзакция заказа на сервере ограничена 10 с; запас — на холодный старт
 * функции. Без предела зависший запрос держал бы «Отправляем заказ…» бесконечно.
 */
export const ORDER_REQUEST_TIMEOUT_MS = 20_000;

export type OrderClient = {
  /** POST /guest-session: подтверждает текущую сессию или создаёт новую (204). false — не удалось */
  ensureGuestSession: (signal?: AbortSignal) => Promise<boolean>;
  /** POST /orders с готовой строкой тела. Не бросает: любой исход — OrderAttemptResult */
  createOrder: (request: { key: string; body: string; signal?: AbortSignal }) => Promise<OrderAttemptResult>;
  /** GET /orders/:id */
  fetchOrder: (id: string, signal?: AbortSignal) => Promise<FetchOrderResult>;
};

export type FetchOrderResult =
  | { status: "found"; order: ApiOrder }
  /** Заказа нет, он чужой или сессии нет: API отвечает одинаково и не уточняет причину */
  | { status: "not-found" }
  | { status: "error" };

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function createOrderClient(options?: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): OrderClient {
  const baseUrl = options?.baseUrl ?? BROWSER_API_BASE;
  const fetchImpl = options?.fetchImpl;
  const timeoutMs = options?.timeoutMs ?? ORDER_REQUEST_TIMEOUT_MS;

  return {
    async ensureGuestSession(signal) {
      try {
        const response = await requestJson({
          baseUrl,
          path: "/guest-session",
          init: { method: "POST", cache: "no-store", signal: withTimeout(signal, timeoutMs) },
          fetchImpl,
        });
        return response.status === 204;
      } catch {
        return false;
      }
    },

    async createOrder({ key, body, signal }) {
      try {
        const response = await requestJson({
          baseUrl,
          path: "/orders",
          init: {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json", "Idempotency-Key": key },
            body,
            signal: withTimeout(signal, timeoutMs),
          },
          fetchImpl,
        });
        return classifyOrderResponse(response);
      } catch (error) {
        if (error instanceof ApiError) return NETWORK_FAILURE;
        throw error;
      }
    },

    async fetchOrder(id, signal) {
      // id не UUID: заказа быть не может, запрос не нужен (API ответил бы тем же 404)
      if (!isOrderId(id)) return { status: "not-found" };
      try {
        const response = await requestJson({
          baseUrl,
          path: `/orders/${encodeURIComponent(id)}`,
          init: { cache: "no-store", signal: withTimeout(signal, timeoutMs) },
          fetchImpl,
        });
        if (response.status === 404) return { status: "not-found" };
        if (response.status !== 200) return { status: "error" };
        const order = apiOrderSchema.safeParse(response.body);
        return order.success && order.data.id === id ? { status: "found", order: order.data } : { status: "error" };
      } catch {
        return { status: "error" };
      }
    },
  };
}

export const orderClient: OrderClient = createOrderClient();
