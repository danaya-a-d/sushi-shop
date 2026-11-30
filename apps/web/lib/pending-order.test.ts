import { describe, expect, it } from "vitest";
import { buildOrderRequest, serializeOrderRequest } from "./order-request";
import {
  PENDING_ORDER_STORAGE_KEY,
  PENDING_ORDER_TTL_MS,
  type PendingOrderStorage,
  clearPendingOrder,
  loadPendingOrder,
  markPendingOrderCreated,
  savePendingOrder,
} from "./pending-order";

const KEY = "0d6b8f0e-1c2a-4f3b-8e9d-123456789abc";
const OTHER_KEY = "1d6b8f0e-1c2a-4f3b-8e9d-123456789abc";
const ORDER_ID = "6f1c2a9e-4b7d-4e2a-9c1f-0a1b2c3d4e5f";
const NOW = 1_800_000_000_000;

const body = serializeOrderRequest(
  buildOrderRequest(
    {
      name: "Айгерим",
      phone: "+77011234567",
      delivery: "pickup",
      street: "",
      house: "",
      apartment: "",
      floor: "",
      intercom: "",
      comment: "",
      payment: "cash",
    },
    [{ productId: "1", quantity: 2 }],
    250_000,
  ),
);

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: PendingOrderStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
  return { storage, raw: () => data.get(PENDING_ORDER_STORAGE_KEY) };
}

const broken: PendingOrderStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

describe("pending-order: запись и чтение", () => {
  it("сохраняет ключ и строку тела как есть", () => {
    const { storage } = memoryStorage();
    expect(savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, storage)).toBe(true);

    const pending = loadPendingOrder(storage, NOW + 1000);
    expect(pending).toMatchObject({ key: KEY, body, savedAt: NOW, orderId: null });
    expect(pending?.request.items).toEqual([{ productId: "1", quantity: 2 }]);
  });

  it("пустое хранилище — записи нет", () => {
    expect(loadPendingOrder(memoryStorage().storage, NOW)).toBeNull();
  });

  it.each([
    ["битый JSON", "{"],
    ["другая версия", JSON.stringify({ v: 2, key: KEY, body, savedAt: NOW, orderId: null })],
    ["ключ не UUID", JSON.stringify({ v: 1, key: "abc", body, savedAt: NOW, orderId: null })],
    ["тело не JSON", JSON.stringify({ v: 1, key: KEY, body: "{{", savedAt: NOW, orderId: null })],
    [
      "тело чужой формы",
      JSON.stringify({ v: 1, key: KEY, body: JSON.stringify({ hello: 1 }), savedAt: NOW, orderId: null }),
    ],
    ["лишнее поле", JSON.stringify({ v: 1, key: KEY, body, savedAt: NOW, orderId: null, token: "x" })],
  ])("повреждённая запись (%s) удаляется и не возвращается", (_name, raw) => {
    const { storage, raw: read } = memoryStorage({ [PENDING_ORDER_STORAGE_KEY]: raw });
    expect(loadPendingOrder(storage, NOW)).toBeNull();
    expect(read()).toBeUndefined();
  });

  it("устаревшая запись (старше суток) удаляется", () => {
    const { storage, raw } = memoryStorage();
    savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, storage);

    expect(loadPendingOrder(storage, NOW + PENDING_ORDER_TTL_MS)).not.toBeNull();
    expect(loadPendingOrder(storage, NOW + PENDING_ORDER_TTL_MS + 1)).toBeNull();
    expect(raw()).toBeUndefined();
  });

  it("запись «из будущего» (сбитые часы) не используется", () => {
    const { storage } = memoryStorage();
    savePendingOrder({ key: KEY, body, savedAt: NOW + 60_000, orderId: null }, storage);
    expect(loadPendingOrder(storage, NOW)).toBeNull();
  });

  it("недоступное хранилище не ломает работу", () => {
    expect(savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, broken)).toBe(false);
    expect(loadPendingOrder(broken, NOW)).toBeNull();
    expect(() => clearPendingOrder(KEY, broken)).not.toThrow();
    expect(loadPendingOrder(null, NOW)).toBeNull();
  });
});

describe("pending-order: отметка о созданном заказе", () => {
  it("запись своего ключа получает id заказа (после перезагрузки — ссылка, а не повтор)", () => {
    const { storage } = memoryStorage();
    savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, storage);

    markPendingOrderCreated(KEY, ORDER_ID, storage, NOW);
    expect(loadPendingOrder(storage, NOW)).toMatchObject({ key: KEY, orderId: ORDER_ID, savedAt: NOW });
  });

  it("запись другого ключа не меняется; без записи и хранилища ошибок нет", () => {
    const { storage } = memoryStorage();
    savePendingOrder({ key: OTHER_KEY, body, savedAt: NOW, orderId: null }, storage);
    markPendingOrderCreated(KEY, ORDER_ID, storage, NOW);
    expect(loadPendingOrder(storage, NOW)?.orderId).toBeNull();

    expect(() => markPendingOrderCreated(KEY, ORDER_ID, memoryStorage().storage, NOW)).not.toThrow();
    expect(() => markPendingOrderCreated(KEY, ORDER_ID, broken, NOW)).not.toThrow();
    expect(() => markPendingOrderCreated(KEY, ORDER_ID, null, NOW)).not.toThrow();
  });
});

describe("clearPendingOrder", () => {
  it("с ключом удаляет только свою запись", () => {
    const { storage, raw } = memoryStorage();
    savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, storage);

    clearPendingOrder(OTHER_KEY, storage);
    expect(raw()).toBeDefined();
    clearPendingOrder(KEY, storage);
    expect(raw()).toBeUndefined();
  });

  it("без ключа удаляет любую", () => {
    const { storage, raw } = memoryStorage();
    savePendingOrder({ key: KEY, body, savedAt: NOW, orderId: null }, storage);
    clearPendingOrder(undefined, storage);
    expect(raw()).toBeUndefined();
  });
});
