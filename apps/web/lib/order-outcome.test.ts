import { describe, expect, it } from "vitest";
import type { RawResponse } from "@/lib/api/http";
import { makeApiOrder } from "@/test-utils/fixtures";
import { classifyOrderResponse, parseRetryAfter } from "./order-outcome";

const ORDER_ID = "6f1c2a9e-4b7d-4e2a-9c1f-0a1b2c3d4e5f";

function response(status: number, body?: unknown, headers: Record<string, string> = {}): RawResponse {
  return { status, body, headers: new Headers(headers) };
}

function apiError(status: number, code: string, extra: Record<string, unknown> = {}) {
  return { statusCode: status, code, message: "developer message", ...extra };
}

describe("classifyOrderResponse: 201", () => {
  it("заказ из тела", () => {
    const order = makeApiOrder({ id: ORDER_ID });
    expect(classifyOrderResponse(response(201, order))).toEqual({ kind: "created", orderId: ORDER_ID, order });
  });

  it("тело не разобралось, но есть Location: заказ создан, id из адреса", () => {
    expect(
      classifyOrderResponse(response(201, undefined, { Location: `/api/orders/${ORDER_ID}` })),
    ).toEqual({ kind: "created", orderId: ORDER_ID, order: null });
  });

  it("ни тела, ни Location: исход неизвестен, повтор с тем же ключом", () => {
    expect(classifyOrderResponse(response(201, { id: "not-a-uuid" }))).toMatchObject({
      kind: "retryable",
      definite: false,
      autoRetry: true,
    });
  });
});

describe("classifyOrderResponse: отказы, после которых заказа с этим ключом точно нет", () => {
  it("409 CART_CHANGED с новой суммой", () => {
    expect(
      classifyOrderResponse(response(409, apiError(409, "CART_CHANGED", { details: { totalMinorUnits: 330_000 } }))),
    ).toEqual({ kind: "rejected", rejection: { code: "CART_CHANGED", totalMinorUnits: 330_000 } });
  });

  it("409 PRODUCTS_UNAVAILABLE со списком id", () => {
    expect(
      classifyOrderResponse(
        response(409, apiError(409, "PRODUCTS_UNAVAILABLE", { details: { productIds: ["2", 3, "5"] } })),
      ),
    ).toEqual({ kind: "rejected", rejection: { code: "PRODUCTS_UNAVAILABLE", productIds: ["2", "5"] } });
  });

  it("422 ORDER_TOTAL_LIMIT_EXCEEDED", () => {
    expect(classifyOrderResponse(response(422, apiError(422, "ORDER_TOTAL_LIMIT_EXCEEDED")))).toEqual({
      kind: "rejected",
      rejection: { code: "ORDER_TOTAL_LIMIT_EXCEEDED" },
    });
  });

  it("400 VALIDATION_FAILED с ошибками полей", () => {
    const errors = [{ path: "customer.name", message: "Too short" }];
    expect(classifyOrderResponse(response(400, apiError(400, "VALIDATION_FAILED", { errors })))).toEqual({
      kind: "rejected",
      rejection: { code: "VALIDATION_FAILED", errors },
    });
  });

  it("наш 429 ORDER_RATE_LIMITED с Retry-After", () => {
    expect(
      classifyOrderResponse(response(429, apiError(429, "ORDER_RATE_LIMITED"), { "Retry-After": "420" })),
    ).toEqual({ kind: "rejected", rejection: { code: "ORDER_RATE_LIMITED", retryAfterSeconds: 420 } });
  });
});

describe("classifyOrderResponse: остальные ответы", () => {
  it("401 GUEST_SESSION_REQUIRED", () => {
    expect(classifyOrderResponse(response(401, apiError(401, "GUEST_SESSION_REQUIRED")))).toEqual({
      kind: "session-required",
    });
  });

  it("422 IDEMPOTENCY_KEY_REUSED — конфликт ключа, а не отказ", () => {
    expect(classifyOrderResponse(response(422, apiError(422, "IDEMPOTENCY_KEY_REUSED")))).toEqual({
      kind: "key-conflict",
    });
  });

  it.each([
    [400, "IDEMPOTENCY_KEY_REQUIRED"],
    [400, "INVALID_IDEMPOTENCY_KEY"],
    [403, "FORBIDDEN_ORIGIN"],
    [413, "PAYLOAD_TOO_LARGE"],
    [415, "UNSUPPORTED_MEDIA_TYPE"],
  ])("%i %s — ошибка запроса, о прежних попытках ничего не говорит", (status, code) => {
    expect(classifyOrderResponse(response(status, apiError(status, code)))).toEqual({
      kind: "request-failed",
      status,
    });
  });

  it("наш 503 SERVICE_UNAVAILABLE: ничего не создано, автоповтор с Retry-After", () => {
    expect(
      classifyOrderResponse(response(503, apiError(503, "SERVICE_UNAVAILABLE"), { "Retry-After": "1" })),
    ).toEqual({ kind: "retryable", reason: "unavailable", definite: true, autoRetry: true, retryAfterSeconds: 1 });
  });

  it("429 WAF (чужой формат, без Retry-After): ничего не создано, без автоповтора", () => {
    const waf = { error: { code: "429", message: "Too Many Requests" } };
    expect(classifyOrderResponse(response(429, waf))).toEqual({
      kind: "retryable",
      reason: "platform-rate-limit",
      definite: true,
      autoRetry: false,
      retryAfterSeconds: null,
    });
  });

  it.each([
    ["500 нашего API", response(500, apiError(500, "INTERNAL_ERROR"))],
    ["502 HTML прокси", response(502, undefined)],
    ["504 платформы", response(504, { error: "timeout" })],
    ["503 не нашего формата", response(503, undefined)],
    ["404 не нашего формата", response(404, undefined)],
  ])("%s — исход неизвестен, повтор с тем же ключом", (_name, raw) => {
    expect(classifyOrderResponse(raw)).toMatchObject({ kind: "retryable", reason: "unexpected", definite: false });
  });
});

describe("parseRetryAfter", () => {
  it.each([
    ["1", 1],
    [" 600 ", 600],
    ["", null],
    ["Wed, 21 Oct 2026 07:28:00 GMT", null],
    ["-5", null],
  ])("%j → %j", (value, expected) => {
    expect(parseRetryAfter(new Headers(value === "" ? {} : { "Retry-After": value }))).toBe(expected);
  });
});
