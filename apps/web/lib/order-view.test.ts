import { describe, expect, it } from "vitest";
import {
  deliveryMethodLabel,
  formatAddress,
  formatOrderDate,
  orderStatusLabel,
  paymentMethodLabel,
  paymentStatusLabel,
} from "./order-view";

const normalize = (text: string) => text.replace(/\s/g, " ");

describe("order-view: подписи", () => {
  it("известные коды", () => {
    expect(orderStatusLabel("new")).toBe("Принят");
    expect(orderStatusLabel("cancelled")).toBe("Отменён");
    expect(paymentStatusLabel("unpaid")).toBe("Не оплачен");
    expect(paymentStatusLabel("paid")).toBe("Оплачен");
    expect(deliveryMethodLabel("pickup")).toBe("Самовывоз из ресторана");
    expect(paymentMethodLabel("card_on_delivery")).toBe("Картой при получении");
  });

  it("неизвестный код (будущие статусы и способы) — запасная подпись, а не код или пустота", () => {
    expect(orderStatusLabel("on_hold")).toBe("Уточняется");
    expect(paymentStatusLabel("authorized")).toBe("Уточняется");
    expect(deliveryMethodLabel("drone")).toBe("Способ получения уточняется");
    expect(paymentMethodLabel("online")).toBe("Способ оплаты уточняется");
    expect(orderStatusLabel("toString")).toBe("Уточняется");
  });
});

describe("formatOrderDate", () => {
  it("UTC из API показывается во времени Алматы (UTC+5) с подписью", () => {
    expect(normalize(formatOrderDate("2026-11-30T09:05:00.000Z"))).toBe(
      "30 ноября 2026 г., 14:05 по времени Алматы",
    );
  });

  it("переход через полночь учитывается", () => {
    expect(normalize(formatOrderDate("2026-12-31T20:30:00Z"))).toBe("1 января 2027 г., 01:30 по времени Алматы");
  });
});

describe("formatAddress", () => {
  it("необязательные части пропускаются", () => {
    expect(formatAddress({ street: "Абая", house: "10", apartment: null, floor: null, intercom: null })).toBe(
      "Абая, д. 10",
    );
    expect(formatAddress({ street: "Абая", house: "10", apartment: "5", floor: "3", intercom: "5К" })).toBe(
      "Абая, д. 10, кв. 5, этаж 3, домофон 5К",
    );
  });
});
