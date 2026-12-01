import { describe, expect, it } from "vitest";
import { emptyCart } from "@/lib/cart";
import {
  CART_STORAGE_KEY,
  type CartStorage,
  ORDERED_STORAGE_KEY,
  claimOrderedCartRemoval,
  loadCart,
  saveCart,
} from "@/lib/cart-storage";

/** Простое хранилище в памяти вместо localStorage. */
function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: CartStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
  return { storage, data };
}

const withCart = (value: unknown) =>
  fakeStorage({ [CART_STORAGE_KEY]: JSON.stringify(value) }).storage;

describe("loadCart", () => {
  it("нет сохранённых данных — пустая корзина", () => {
    expect(loadCart(fakeStorage().storage)).toEqual(emptyCart);
  });

  it("восстанавливает сохранённую корзину", () => {
    const storage = withCart({ items: [{ productId: "test-a", quantity: 2 }] });
    expect(loadCart(storage)).toEqual({ items: [{ productId: "test-a", quantity: 2 }] });
  });

  it("повреждённый JSON — пустая корзина, без исключения", () => {
    const { storage } = fakeStorage({ [CART_STORAGE_KEY]: "{not json" });
    expect(loadCart(storage)).toEqual(emptyCart);
  });

  it.each([null, 42, "text", [], { items: "nope" }])(
    "повреждённая структура (%j) — пустая корзина",
    (value) => {
      expect(loadCart(withCart(value))).toEqual(emptyCart);
    },
  );

  it("отбрасывает неверное количество и id, но сохраняет товары, которых больше нет в каталоге", () => {
    const storage = withCart({
      items: [
        { productId: "gone", quantity: 1 },
        { productId: "test-a", quantity: 0 },
        { productId: "bad id!", quantity: 1 },
        { productId: "test-b", quantity: 3 },
      ],
    });
    expect(loadCart(storage)).toEqual({
      items: [
        { productId: "gone", quantity: 1 },
        { productId: "test-b", quantity: 3 },
      ],
    });
  });

  it("ошибка чтения — пустая корзина", () => {
    const storage: CartStorage = {
      getItem: () => {
        throw new Error("доступ запрещён");
      },
      setItem: () => {},
    };
    expect(loadCart(storage)).toEqual(emptyCart);
  });

  it("хранилища нет (сервер, запрет доступа) — пустая корзина", () => {
    expect(loadCart(null)).toEqual(emptyCart);
    // В окружении node нет window: вызов без аргументов тоже безопасен
    expect(loadCart()).toEqual(emptyCart);
  });
});

describe("saveCart", () => {
  it("сохраняет под ключом версии только productId и quantity", () => {
    const { storage, data } = fakeStorage();
    // Лишние поля (цена, название) в хранилище попадать не должны
    const state = {
      items: [{ productId: "test-a", quantity: 2, price: 100, name: "x" }],
    };

    expect(saveCart(state, storage)).toBe(true);
    expect(CART_STORAGE_KEY).toBe("sushi-shop:cart:v1");
    expect(JSON.parse(data.get(CART_STORAGE_KEY)!)).toEqual({
      items: [{ productId: "test-a", quantity: 2 }],
    });
  });

  it("сохранённое можно восстановить обратно", () => {
    const { storage } = fakeStorage();
    const state = { items: [{ productId: "test-a", quantity: 2 }, { productId: "test-b", quantity: 1 }] };
    saveCart(state, storage);
    expect(loadCart(storage)).toEqual(state);
  });

  it("ошибка записи (например, переполнено) — false, без исключения", () => {
    const storage: CartStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(saveCart({ items: [] }, storage)).toBe(false);
  });

  it("хранилища нет — false", () => {
    expect(saveCart({ items: [] }, null)).toBe(false);
    expect(saveCart({ items: [] })).toBe(false);
  });
});

describe("claimOrderedCartRemoval", () => {
  const NOW = 1_800_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  it("товары заказа убираются один раз: вторая обработка (другая вкладка, повтор) получает false", () => {
    const { storage } = fakeStorage();
    expect(claimOrderedCartRemoval("order-a", storage, NOW)).toBe(true);
    expect(claimOrderedCartRemoval("order-a", storage, NOW + 1000)).toBe(false);
    expect(claimOrderedCartRemoval("order-b", storage, NOW + 2000)).toBe(true);
  });

  it("отметки старше недели и сверх 20 последних забываются", () => {
    const { storage, data } = fakeStorage();
    claimOrderedCartRemoval("old", storage, NOW);
    expect(claimOrderedCartRemoval("old", storage, NOW + 8 * DAY)).toBe(true);

    for (let i = 0; i < 25; i += 1) claimOrderedCartRemoval(`o-${i}`, storage, NOW + 9 * DAY);
    expect(JSON.parse(data.get(ORDERED_STORAGE_KEY) ?? "[]")).toHaveLength(20);
  });

  it("повреждённая отметка и недоступное хранилище не мешают убрать товары", () => {
    expect(claimOrderedCartRemoval("x", fakeStorage({ [ORDERED_STORAGE_KEY]: "{bad" }).storage, NOW)).toBe(true);
    expect(claimOrderedCartRemoval("x", fakeStorage({ [ORDERED_STORAGE_KEY]: '{"a":1}' }).storage, NOW)).toBe(true);
    const full: CartStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(claimOrderedCartRemoval("x", full, NOW)).toBe(true);
    expect(claimOrderedCartRemoval("x", null, NOW)).toBe(true);
  });
});
