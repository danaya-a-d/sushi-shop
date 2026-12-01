import { describe, expect, it, vi } from "vitest";
import { makeApiProduct } from "@/test-utils/fixtures";
import {
  BROWSER_API_BASE,
  MAX_IDS_PER_REQUEST,
  createFetchCheckoutOptions,
  createFetchProductsByIds,
  createFetchProductsPage,
} from "./browser";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const idsOf = (url: string) => new URL(url).searchParams.get("ids")?.split(",") ?? [];
const empty = { available: [], unavailable: [], missing: [] };

describe("createFetchProductsByIds", () => {
  it("один пакетный запрос на все id, ответ приводится к frontend Product", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      json({
        available: [makeApiProduct("1", { priceMinorUnits: 125000 })],
        unavailable: ["2"],
        missing: ["3"],
      }),
    );
    const fetchProducts = createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl });

    const result = await fetchProducts(["1", "2", "3"]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://api.test/products/by-ids?ids=1,2,3");
    expect(result.available[0].price).toBe(1250);
    expect(result.unavailable).toEqual(["2"]);
    expect(result.missing).toEqual(["3"]);
  });

  it("дубликаты id убираются", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      json({ ...empty, missing: ["1"] }),
    );
    await createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl })(["1", "1", "1"]);
    expect(idsOf(String(fetchImpl.mock.calls[0][0]))).toEqual(["1"]);
  });

  it("пустой список не вызывает сеть", async () => {
    const fetchImpl = vi.fn();
    const result = await createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl })([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toEqual(empty);
  });

  it("большой набор делится на запросы не больше MAX_IDS_PER_REQUEST", async () => {
    const all = Array.from({ length: MAX_IDS_PER_REQUEST * 2 + 5 }, (_, i) => `p${i}`);
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      json({ ...empty, missing: idsOf(String(url)) }),
    );
    const result = await createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl })(all);

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url] of fetchImpl.mock.calls) {
      expect(idsOf(String(url)).length).toBeLessThanOrEqual(MAX_IDS_PER_REQUEST);
    }
    expect(result.missing).toEqual(all);
  });

  it("если упал один из запросов, отклоняется весь вызов (частичный результат не выдаётся)", async () => {
    const all = Array.from({ length: MAX_IDS_PER_REQUEST + 1 }, (_, i) => `p${i}`);
    let n = 0;
    const fetchImpl = vi.fn(async () => (++n === 1 ? json(empty) : json({}, 500)));
    await expect(
      createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl })(all),
    ).rejects.toMatchObject({ kind: "http", status: 500 });
  });

  it("сетевая ошибка и неверный формат — ApiError", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl: down })(["1"]),
    ).rejects.toMatchObject({ kind: "network" });

    const bad = vi.fn(async () => json({ unexpected: true }));
    await expect(
      createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl: bad })(["1"]),
    ).rejects.toMatchObject({ kind: "invalid" });
  });

  it("не использует браузерный HTTP-кэш: цена и доступность должны быть актуальными", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      json({ ...empty, missing: ["1"] }),
    );
    await createFetchProductsByIds({ baseUrl: "http://api.test", fetchImpl })(["1"]);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ cache: "no-store" });
  });
});

describe("адрес API по умолчанию: /api на том же origin", () => {
  it("без baseUrl все браузерные запросы идут на /api/... без абсолютного адреса", async () => {
    expect(BROWSER_API_BASE).toBe("/api");

    const page = vi.fn<typeof fetch>(async () => json({ items: [], nextCursor: null }));
    await createFetchProductsPage({ fetchImpl: page })({ category: "rolls" });
    expect(String(page.mock.calls[0][0])).toBe("/api/products?category=rolls&limit=12");

    const byIds = vi.fn<typeof fetch>(async () => json({ ...empty, missing: ["1"] }));
    await createFetchProductsByIds({ fetchImpl: byIds })(["1"]);
    expect(String(byIds.mock.calls[0][0])).toBe("/api/products/by-ids?ids=1");

    const checkout = vi.fn<typeof fetch>(async () => json(checkoutOptionsBody()));
    await createFetchCheckoutOptions({ fetchImpl: checkout })();
    expect(String(checkout.mock.calls[0][0])).toBe("/api/checkout/options");
  });
});

/** Ответ GET /checkout/options в том виде, в каком его отдаёт API сейчас */
const checkoutOptionsBody = (overrides: Record<string, unknown> = {}) => ({
  currency: "KZT",
  deliveryMethods: [
    { code: "pickup", feeMinorUnits: 0 },
    { code: "courier", feeMinorUnits: 70000 },
  ],
  paymentMethods: [{ code: "cash" }, { code: "card_on_delivery" }],
  maxOrderTotalMinorUnits: 100000000,
  ...overrides,
});

describe("createFetchCheckoutOptions", () => {
  const fetchWith = (body: unknown, status = 200) =>
    createFetchCheckoutOptions({ baseUrl: "http://api.test", fetchImpl: async () => json(body, status) })();

  it("приводит ответ к условиям оформления: суммы в тиынах, порядок как в API", async () => {
    await expect(fetchWith(checkoutOptionsBody())).resolves.toEqual({
      deliveryMethods: [
        { code: "pickup", feeMinorUnits: 0 },
        { code: "courier", feeMinorUnits: 70000 },
      ],
      paymentMethods: [{ code: "cash" }, { code: "card_on_delivery" }],
      maxOrderTotalMinorUnits: 100000000,
    });
  });

  it("передаёт signal и не использует браузерный кэш: тариф должен быть актуальным", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(checkoutOptionsBody()));
    const controller = new AbortController();
    await createFetchCheckoutOptions({ baseUrl: "http://api.test", fetchImpl })({ signal: controller.signal });
    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://api.test/checkout/options");
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ cache: "no-store", signal: controller.signal });
  });

  it.each([
    ["другая валюта", { currency: "USD" }],
    ["отрицательный тариф", { deliveryMethods: [{ code: "pickup", feeMinorUnits: -1 }] }],
    ["дробные тиыны", { deliveryMethods: [{ code: "courier", feeMinorUnits: 700.5 }] }],
    ["тариф строкой", { deliveryMethods: [{ code: "courier", feeMinorUnits: "70000" }] }],
    ["нулевой лимит", { maxOrderTotalMinorUnits: 0 }],
    ["нет списка способов оплаты", { paymentMethods: undefined }],
  ])("неожиданный ответ (%s) — ApiError invalid, а не тариф по умолчанию", async (_, overrides) => {
    await expect(fetchWith(checkoutOptionsBody(overrides))).rejects.toMatchObject({ kind: "invalid" });
  });

  it("ошибки сети и HTTP (в том числе 429 от WAF и 503) — ApiError", async () => {
    await expect(fetchWith({}, 503)).rejects.toMatchObject({ kind: "http", status: 503 });
    await expect(
      fetchWith({ error: { code: "429", message: "Too Many Requests", id: "fra1::x" } }, 429),
    ).rejects.toMatchObject({ kind: "http", status: 429 });
    await expect(
      createFetchCheckoutOptions({
        baseUrl: "http://api.test",
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      })(),
    ).rejects.toMatchObject({ kind: "network" });
  });
});

describe("createFetchProductsPage", () => {
  const page = (items: unknown[], nextCursor: string | null) => json({ items, nextCursor });

  it("запрашивает следующую страницу с категорией, курсором и размером страницы", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page([makeApiProduct("13", { priceMinorUnits: 50000 })], "c2"));
    const result = await createFetchProductsPage({ baseUrl: "http://api.test", fetchImpl })({
      category: "rolls",
      cursor: "c1",
    });

    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://api.test/products?category=rolls&limit=12&cursor=c1");
    expect(result.items[0].price).toBe(500);
    expect(result.nextCursor).toBe("c2");
  });

  it("«all» не превращается в параметр category", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page([], null));
    await createFetchProductsPage({ baseUrl: "http://api.test", fetchImpl })({ category: "all", cursor: "c1" });
    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://api.test/products?limit=12&cursor=c1");
  });

  it("передаёт signal и не использует браузерный кэш", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => page([], null));
    const controller = new AbortController();
    await createFetchProductsPage({ baseUrl: "http://api.test", fetchImpl })({ signal: controller.signal });
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ cache: "no-store", signal: controller.signal });
  });

  it("ошибки: HTTP 400, сеть, неверный формат — ApiError", async () => {
    await expect(
      createFetchProductsPage({ baseUrl: "http://api.test", fetchImpl: async () => json({}, 400) })({}),
    ).rejects.toMatchObject({ kind: "http", status: 400 });
    await expect(
      createFetchProductsPage({
        baseUrl: "http://api.test",
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      })({}),
    ).rejects.toMatchObject({ kind: "network" });
    await expect(
      createFetchProductsPage({ baseUrl: "http://api.test", fetchImpl: async () => json([]) })({}),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
});
