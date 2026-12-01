// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchOrderResult } from "@/lib/api/orders";
import { PENDING_ORDER_STORAGE_KEY, savePendingOrder } from "@/lib/pending-order";
import { createFakeOrderClient, deferred, makeApiOrder } from "@/test-utils/fixtures";
import { OrderResult } from "./OrderResult";

const ORDER_ID = "6f1c2a9e-4b7d-4e2a-9c1f-0a1b2c3d4e5f";
const normalize = (text: string | null) => (text ?? "").replace(/\s/g, " ");

let orders = createFakeOrderClient();

beforeEach(() => {
  orders = createFakeOrderClient();
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe("OrderResult", () => {
  it("загрузка, затем заказ: номер, дата во времени Алматы, состав и серверные суммы", async () => {
    const gate = deferred<FetchOrderResult>();
    orders.fetchOrder.mockReturnValueOnce(gate.promise);
    render(<OrderResult id={ORDER_ID} client={orders.client} />);

    expect(screen.getByRole("status")).toHaveTextContent("Загружаем заказ…");
    await act(async () => gate.resolve({ status: "found", order: makeApiOrder({ id: ORDER_ID }) }));

    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("Заказ №42 оформлен");
    expect(screen.getByText("Заказ №42 оформлен")).toHaveFocus();
    expect(normalize(screen.getByText(/по времени Алматы/).textContent)).toBe(
      "30 ноября 2026 г., 14:05 по времени Алматы",
    );
    expect(screen.getByText("Запеченный краб")).toBeInTheDocument();
    expect(normalize(screen.getByText(/2 ×/).textContent)).toBe("450 г · 2 × 1 250 ₸");

    const totals = within(screen.getByText("Итого").closest("dl") as HTMLElement);
    expect(normalize(totals.getByText("Товары").nextElementSibling?.textContent ?? "")).toBe("2 500 ₸");
    expect(normalize(totals.getByText("Доставка").nextElementSibling?.textContent ?? "")).toBe("700 ₸");
    expect(normalize(totals.getByText("Итого").nextElementSibling?.textContent ?? "")).toBe("3 200 ₸");

    expect(screen.getByText("Принят")).toBeInTheDocument();
    expect(screen.getByText("Курьер на дом")).toBeInTheDocument();
    expect(screen.getByText("Абая, д. 10, кв. 5")).toBeInTheDocument();
    expect(screen.getByText("Картой при получении")).toBeInTheDocument();
    expect(screen.getByText("Не оплачен")).toBeInTheDocument();
    expect(screen.getByText("Айгерим Сапарова")).toBeInTheDocument();
    expect(screen.getByText("+7 701 123-45-67")).toBeInTheDocument();
    expect(screen.getByText(/демонстрационный магазин/)).toBeInTheDocument();
    expect(orders.fetchOrder).toHaveBeenCalledWith(ORDER_ID, expect.any(AbortSignal));
  });

  it("самовывоз без адреса; комментарий — текст, а не HTML; неизвестный статус — запасная подпись", async () => {
    orders.fetchOrder.mockResolvedValueOnce({
      status: "found",
      order: makeApiOrder({
        id: ORDER_ID,
        status: "on_hold",
        delivery: { method: "pickup", address: null },
        comment: '<img src=x onerror="alert(1)">\nвторая строка',
      }),
    });
    const { container } = render(<OrderResult id={ORDER_ID} client={orders.client} />);

    expect(await screen.findByText("Самовывоз из ресторана")).toBeInTheDocument();
    expect(screen.getByText("Уточняется")).toBeInTheDocument();
    expect(screen.getByText(/<img src=x/)).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByText(/Абая/)).not.toBeInTheDocument();
  });

  it("заказ открыт: буфер повтора его отправки удаляется, запись другого заказа остаётся", async () => {
    const body = JSON.stringify({
      customer: { name: "А Б", phone: "+77011234567" },
      delivery: { method: "pickup" },
      paymentMethod: "cash",
      comment: null,
      items: [{ productId: "1", quantity: 1 }],
      expectedTotalMinorUnits: 125_000,
    });
    const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const otherOrder = "1d6b8f0e-1c2a-4f3b-8e9d-123456789abc";
    orders.fetchOrder.mockResolvedValue({ status: "found", order: makeApiOrder({ id: ORDER_ID }) });

    savePendingOrder({ key, body, savedAt: Date.now(), orderId: otherOrder });
    const first = render(<OrderResult id={ORDER_ID} client={orders.client} />);
    await screen.findByText("Заказ №42 оформлен");
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).not.toBeNull();
    first.unmount();

    savePendingOrder({ key, body, savedAt: Date.now(), orderId: ORDER_ID });
    render(<OrderResult id={ORDER_ID} client={orders.client} />);
    await screen.findByText("Заказ №42 оформлен");
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  it("не найден (чужой заказ, истёкшая сессия, неверный id): одно и то же сообщение", async () => {
    render(<OrderResult id={ORDER_ID} client={orders.client} />);

    expect(await screen.findByRole("heading", { name: "Заказ не найден" })).toBeInTheDocument();
    expect(screen.getByText(/недоступен в этом браузере/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Вернуться в меню" })).toHaveAttribute("href", "/catalog");
  });

  it("ошибка загрузки: сообщение и повтор", async () => {
    orders.fetchOrder.mockResolvedValueOnce({ status: "error" });
    orders.fetchOrder.mockResolvedValueOnce({ status: "found", order: makeApiOrder({ id: ORDER_ID }) });
    const user = userEvent.setup();
    render(<OrderResult id={ORDER_ID} client={orders.client} />);

    expect(await screen.findByRole("heading", { name: "Не удалось загрузить заказ" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Проверьте подключение");

    await user.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByText("Заказ №42 оформлен")).toBeInTheDocument();
    expect(orders.fetchOrder).toHaveBeenCalledTimes(2);
  });
});
