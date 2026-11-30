import { describe, expect, it, vi } from "vitest";
import { makeApiOrder } from "@/test-utils/fixtures";
import { createOrderClient } from "./orders";

const KEY = "0d6b8f0e-1c2a-4f3b-8e9d-123456789abc";
const ORDER_ID = "6f1c2a9e-4b7d-4e2a-9c1f-0a1b2c3d4e5f";

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("createOrderClient.createOrder", () => {
  it("POST /api/orders: ключ, тип тела и строка тела без изменений", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(201, makeApiOrder({ id: ORDER_ID })));
    const client = createOrderClient({ fetchImpl });
    const body = '{"customer":{"name":"А","phone":"1"}}';

    const result = await client.createOrder({ key: KEY, body });

    expect(result).toMatchObject({ kind: "created", orderId: ORDER_ID });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/orders");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(body);
    expect(init?.cache).toBe("no-store");
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      "Idempotency-Key": KEY,
      Accept: "application/json",
    });
    // credentials не переопределяются: same-origin по умолчанию, cookie /api уходит сама
    expect(init?.credentials).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("сетевой сбой и обрыв при чтении тела — неизвестный исход, а не исключение", async () => {
    const failing = createOrderClient({ fetchImpl: async () => Promise.reject(new TypeError("Failed to fetch")) });
    expect(await failing.createOrder({ key: KEY, body: "{}" })).toMatchObject({ kind: "retryable", reason: "network" });

    const broken = new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) }), { status: 201 });
    const torn = createOrderClient({ fetchImpl: async () => broken });
    expect(await torn.createOrder({ key: KEY, body: "{}" })).toMatchObject({ kind: "retryable", reason: "network" });
  });

  it("тайм-аут прерывает зависший запрос", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const client = createOrderClient({ fetchImpl, timeoutMs: 20 });
    expect(await client.createOrder({ key: KEY, body: "{}" })).toMatchObject({ kind: "retryable", reason: "network" });
  });

  it("HTML вместо JSON (страница ошибки прокси) не ломает разбор", async () => {
    const client = createOrderClient({
      fetchImpl: async () => new Response("<html>Bad gateway</html>", { status: 502 }),
    });
    expect(await client.createOrder({ key: KEY, body: "{}" })).toMatchObject({ kind: "retryable", definite: false });
  });
});

describe("createOrderClient.ensureGuestSession", () => {
  it("204 — сессия есть; запрос POST без тела на /api/guest-session", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    expect(await createOrderClient({ fetchImpl }).ensureGuestSession()).toBe(true);
    expect(fetchImpl.mock.calls[0][0]).toBe("/api/guest-session");
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "POST", cache: "no-store" });
    expect(fetchImpl.mock.calls[0][1]?.body).toBeUndefined();
  });

  it("ошибка и отказ — false", async () => {
    expect(await createOrderClient({ fetchImpl: async () => json(403, {}) }).ensureGuestSession()).toBe(false);
    expect(
      await createOrderClient({ fetchImpl: async () => Promise.reject(new TypeError("offline")) }).ensureGuestSession(),
    ).toBe(false);
  });
});

describe("createOrderClient.fetchOrder", () => {
  it("200 — заказ после проверки схемы", async () => {
    const order = makeApiOrder({ id: ORDER_ID });
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, order));
    expect(await createOrderClient({ fetchImpl }).fetchOrder(ORDER_ID)).toEqual({ status: "found", order });
    expect(fetchImpl.mock.calls[0][0]).toBe(`/api/orders/${ORDER_ID}`);
    expect(fetchImpl.mock.calls[0][1]?.cache).toBe("no-store");
  });

  it("404 — не найден (в том числе чужой заказ)", async () => {
    const client = createOrderClient({ fetchImpl: async () => json(404, { code: "NOT_FOUND" }) });
    expect(await client.fetchOrder(ORDER_ID)).toEqual({ status: "not-found" });
  });

  it("id не UUID — не найден без запроса", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await createOrderClient({ fetchImpl }).fetchOrder("../checkout")).toEqual({ status: "not-found" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("сеть, 5xx, неожиданный ответ и чужой id в ответе — ошибка", async () => {
    const cases: (() => Promise<Response>)[] = [
      async () => Promise.reject(new TypeError("offline")),
      async () => json(503, {}),
      async () => json(200, { id: ORDER_ID }),
      async () => json(200, makeApiOrder({ id: "1d6b8f0e-1c2a-4f3b-8e9d-123456789abc" })),
    ];
    for (const fetchImpl of cases) {
      expect(await createOrderClient({ fetchImpl }).fetchOrder(ORDER_ID)).toEqual({ status: "error" });
    }
  });
});
