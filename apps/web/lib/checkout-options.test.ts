import { describe, expect, it } from "vitest";
import { makeCheckoutOptions } from "@/test-utils/fixtures";
import {
  computeCheckoutTotal,
  deliveryMethodCodes,
  getCheckoutBlocker,
  isDeliveryMethod,
  isPaymentMethod,
  paymentMethodCodes,
} from "./checkout-options";

describe("computeCheckoutTotal", () => {
  const options = makeCheckoutOptions({ maxOrderTotalMinorUnits: 300_000 });

  it("товары + тариф выбранного способа, в целых тиынах", () => {
    expect(computeCheckoutTotal(250_000, "courier", options)).toEqual({
      deliveryFeeMinorUnits: 55_000,
      totalMinorUnits: 305_000,
      exceedsLimit: true,
    });
    expect(computeCheckoutTotal(250_000, "pickup", options)).toEqual({
      deliveryFeeMinorUnits: 0,
      totalMinorUnits: 250_000,
      exceedsLimit: false,
    });
  });

  it("граница лимита: ровно лимит разрешён, на тиын больше — нет", () => {
    expect(computeCheckoutTotal(300_000, "pickup", options)?.exceedsLimit).toBe(false);
    expect(computeCheckoutTotal(300_001, "pickup", options)?.exceedsLimit).toBe(true);
  });

  it("дробные тенге не дают ошибки округления: всё в целых тиынах", () => {
    const fractional = makeCheckoutOptions({ deliveryMethods: [{ code: "courier", feeMinorUnits: 20 }] });
    // 0,10 ₸ + 0,20 ₸ = ровно 0,30 ₸
    expect(computeCheckoutTotal(10, "courier", fractional)?.totalMinorUnits).toBe(30);
  });

  it("способ не выбран, недоступен или неизвестен — итога нет", () => {
    const pickupOnly = makeCheckoutOptions({ deliveryMethods: [{ code: "pickup", feeMinorUnits: 0 }] });
    expect(computeCheckoutTotal(100, "", options)).toBeNull();
    expect(computeCheckoutTotal(100, "courier", pickupOnly)).toBeNull();
    expect(computeCheckoutTotal(100, "drone", options)).toBeNull();
  });
});

describe("getCheckoutBlocker", () => {
  it("нет способов доставки или оплаты — оформление недоступно", () => {
    expect(getCheckoutBlocker(makeCheckoutOptions())).toBeNull();
    expect(getCheckoutBlocker(makeCheckoutOptions({ deliveryMethods: [] }))).toBe("no-delivery-methods");
    expect(getCheckoutBlocker(makeCheckoutOptions({ paymentMethods: [] }))).toBe("no-payment-methods");
  });
});

describe("коды способов", () => {
  it("frontend знает те же коды, что отдаёт API, и больше никаких", () => {
    expect(deliveryMethodCodes).toEqual(["pickup", "courier"]);
    expect(paymentMethodCodes).toEqual(["cash", "card_on_delivery"]);
  });

  it("проверка кода не принимает свойства прототипа и неизвестные значения", () => {
    expect(isDeliveryMethod("courier")).toBe(true);
    expect(isDeliveryMethod("toString")).toBe(false);
    expect(isDeliveryMethod("")).toBe(false);
    expect(isPaymentMethod("card_online")).toBe(false);
    expect(isPaymentMethod("constructor")).toBe(false);
  });
});
