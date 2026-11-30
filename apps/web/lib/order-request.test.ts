import { describe, expect, it } from "vitest";
import { type CheckoutFormValues, checkoutDefaultValues, checkoutSchema } from "./checkout-schema";
import {
  buildOrderRequest,
  formFieldForServerPath,
  formValuesFromRequest,
  orderRequestSchema,
  serializeOrderRequest,
} from "./order-request";

function values(overrides: Partial<typeof checkoutDefaultValues> = {}): CheckoutFormValues {
  return checkoutSchema.parse({
    ...checkoutDefaultValues,
    name: "  Айгерим Сапарова ",
    phone: "+7 701 123-45-67",
    street: "Абая",
    house: "10",
    ...overrides,
  });
}

const items = [
  { productId: "3", quantity: 2 },
  { productId: "1", quantity: 1 },
];

describe("buildOrderRequest", () => {
  it("курьер: адрес с null вместо пустых необязательных полей, сумма как показана", () => {
    const request = buildOrderRequest(values({ apartment: "5" }), items, 320_000);

    expect(request).toEqual({
      customer: { name: "Айгерим Сапарова", phone: "+7 701 123-45-67" },
      delivery: {
        method: "courier",
        address: { street: "Абая", house: "10", apartment: "5", floor: null, intercom: null },
      },
      paymentMethod: "card_on_delivery",
      comment: null,
      items,
      expectedTotalMinorUnits: 320_000,
    });
    expect(orderRequestSchema.safeParse(request).success).toBe(true);
  });

  it("самовывоз: адреса нет, даже если он был введён раньше", () => {
    const request = buildOrderRequest(
      values({ delivery: "pickup", payment: "cash", comment: "Позвоните\r\nзаранее" }),
      items,
      250_000,
    );

    expect(request.delivery).toEqual({ method: "pickup" });
    expect(request.paymentMethod).toBe("cash");
    // переводы строк приведены к \n схемой формы, как на сервере
    expect(request.comment).toBe("Позвоните\nзаранее");
  });

  it("позиции копируются без лишних полей и в порядке корзины", () => {
    const request = buildOrderRequest(values(), [{ productId: "2", quantity: 3, extra: 1 } as never], 0);
    expect(request.items).toEqual([{ productId: "2", quantity: 3 }]);
  });

  it("одинаковые данные дают одинаковую строку, любое отличие — другую", () => {
    const a = serializeOrderRequest(buildOrderRequest(values(), items, 320_000));
    const b = serializeOrderRequest(buildOrderRequest(values(), items.map((item) => ({ ...item })), 320_000));
    const c = serializeOrderRequest(buildOrderRequest(values(), items, 320_100));
    const d = serializeOrderRequest(buildOrderRequest(values({ comment: "Без лука" }), items, 320_000));

    expect(a).toBe(b);
    expect(c).not.toBe(a);
    expect(d).not.toBe(a);
  });
});

describe("formValuesFromRequest", () => {
  it("восстанавливает значения формы из тела (обратно к тому же телу)", () => {
    const original = buildOrderRequest(values({ floor: "3", comment: "Код 12" }), items, 320_000);
    const restored = checkoutSchema.parse(formValuesFromRequest(original));

    expect(buildOrderRequest(restored, items, 320_000)).toEqual(original);
  });

  it("самовывоз: адресные поля пустые", () => {
    const original = buildOrderRequest(values({ delivery: "pickup" }), items, 250_000);
    expect(formValuesFromRequest(original)).toMatchObject({ delivery: "pickup", street: "", house: "" });
  });
});

describe("orderRequestSchema", () => {
  const valid = buildOrderRequest(values(), items, 320_000);

  it.each([
    ["лишнее поле", { ...valid, totalMinorUnits: 1 }],
    ["пустой список позиций", { ...valid, items: [] }],
    ["дробная сумма", { ...valid, expectedTotalMinorUnits: 1.5 }],
    ["количество вне диапазона", { ...valid, items: [{ productId: "1", quantity: 100 }] }],
    ["неизвестный способ оплаты", { ...valid, paymentMethod: "online" }],
    ["адрес у самовывоза", { ...valid, delivery: { method: "pickup", address: {} } }],
  ])("отклоняет: %s", (_name, request) => {
    expect(orderRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe("formFieldForServerPath", () => {
  it.each([
    ["customer.name", "name"],
    ["customer.phone", "phone"],
    ["delivery.address.street", "street"],
    ["delivery.address.intercom", "intercom"],
    ["delivery", "delivery"],
    ["paymentMethod", "payment"],
    ["comment", "comment"],
  ])("%s → %s", (path, field) => {
    expect(formFieldForServerPath(path)).toBe(field);
  });

  it.each(["items.0.quantity", "", "expectedTotalMinorUnits", "constructor", "__proto__"])(
    "%s не относится к полю формы",
    (path) => {
      expect(formFieldForServerPath(path)).toBeNull();
    },
  );
});
