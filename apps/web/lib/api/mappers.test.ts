import { describe, expect, it } from "vitest";
import { makeApiProduct } from "@/test-utils/fixtures";
import { toCategory, toCheckoutOptions, toProduct, toProductsPage } from "./mappers";

describe("toCheckoutOptions", () => {
  const api = {
    currency: "KZT" as const,
    deliveryMethods: [
      { code: "drone", feeMinorUnits: 100 },
      { code: "courier", feeMinorUnits: 70000 },
      { code: "pickup", feeMinorUnits: 0 },
      { code: "courier", feeMinorUnits: 1 },
    ],
    paymentMethods: [{ code: "card_online" }, { code: "card_on_delivery" }, { code: "cash" }],
    maxOrderTotalMinorUnits: 100000000,
  };

  it("оставляет только известные frontend коды в порядке API, повтор кода игнорируется", () => {
    expect(toCheckoutOptions(api)).toEqual({
      deliveryMethods: [
        { code: "courier", feeMinorUnits: 70000 },
        { code: "pickup", feeMinorUnits: 0 },
      ],
      paymentMethods: [{ code: "card_on_delivery" }, { code: "cash" }],
      maxOrderTotalMinorUnits: 100000000,
    });
  });

  it("только неизвестные коды — пустые списки, а не вариант по умолчанию", () => {
    const result = toCheckoutOptions({
      ...api,
      deliveryMethods: [{ code: "drone", feeMinorUnits: 0 }],
      paymentMethods: [],
    });
    expect(result.deliveryMethods).toEqual([]);
    expect(result.paymentMethods).toEqual([]);
  });
});

describe("toProduct", () => {
  it("переводит минимальные единицы в основные в одном месте", () => {
    expect(toProduct(makeApiProduct("1", { priceMinorUnits: 125000 })).price).toBe(1250);
    expect(toProduct(makeApiProduct("1", { priceMinorUnits: 1250 })).price).toBe(12.5);
    expect(toProduct(makeApiProduct("1", { priceMinorUnits: 0 })).price).toBe(0);
  });

  it("weightGrams → weight", () => {
    const product = toProduct(makeApiProduct("1", { weightGrams: 320 }));
    expect(product.weight).toBe(320);
    expect(product).not.toHaveProperty("weightGrams");
  });

  it("nutrition: null превращается в отсутствие поля, объект сохраняется", () => {
    expect(toProduct(makeApiProduct("1", { nutrition: null }))).not.toHaveProperty("nutrition");
    const nutrition = { calories: 180, protein: 6, fat: 5, carbs: 27 };
    expect(toProduct(makeApiProduct("1", { nutrition })).nutrition).toEqual(nutrition);
  });

  it("категории — массив slug как есть, в том числе новые, которых нет в коде", () => {
    expect(
      toProduct(makeApiProduct("1", { categories: ["hits", "brand-new-category"] })).categories,
    ).toEqual(["hits", "brand-new-category"]);
  });

  it("сохраняет изображение с размерами и не тянет служебные поля API", () => {
    const product = toProduct(
      makeApiProduct("1", { image: { src: "/a.webp", width: 10, height: 20 } }),
    );
    expect(product.image).toEqual({ src: "/a.webp", width: 10, height: 20 });
    expect(Object.keys(product).sort()).toEqual(
      ["categories", "composition", "id", "image", "name", "price", "slug", "weight"].sort(),
    );
  });
});

describe("toCategory", () => {
  it("копирует slug и label", () => {
    expect(toCategory({ slug: "rolls", label: "Роллы" })).toEqual({
      slug: "rolls",
      label: "Роллы",
    });
  });
});

describe("toProductsPage", () => {
  it("переводит товары страницы и сохраняет курсор", () => {
    const page = toProductsPage({
      items: [makeApiProduct("1", { priceMinorUnits: 50000 })],
      nextCursor: "abc",
    });
    expect(page.items[0].price).toBe(500);
    expect(page.nextCursor).toBe("abc");
  });

  it("конец списка: nextCursor = null", () => {
    expect(toProductsPage({ items: [], nextCursor: null })).toEqual({ items: [], nextCursor: null });
  });
});
