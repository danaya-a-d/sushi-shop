// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatPrice } from "@/lib/format-price";
import { makeProduct } from "@/test-utils/fixtures";
import { CartItem } from "./CartItem";

// Позиция корзины (CartDrawer и checkout): «−» не опускает количество ниже 1, удаление — только своей кнопкой.

afterEach(cleanup);

function renderItem(quantity: number) {
  const handlers = { onIncrement: vi.fn(), onDecrement: vi.fn(), onRemove: vi.fn() };
  render(
    <ul>
      <CartItem product={makeProduct("2", { name: "Радуга", price: 1250 })} quantity={quantity} {...handlers} />
    </ul>,
  );
  return handlers;
}

const minus = () => screen.getByRole("button", { name: "Уменьшить количество: Радуга" });

describe("CartItem: количество и удаление", () => {
  it("при 1 шт «−» неактивен: нажатие не уменьшает и не удаляет позицию", async () => {
    const { onDecrement, onRemove } = renderItem(1);

    expect(minus()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(minus());
    expect(onDecrement).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("с 2 шт «−» уменьшает количество", async () => {
    const { onDecrement } = renderItem(2);

    expect(minus()).toHaveAttribute("aria-disabled", "false");
    await userEvent.click(minus());
    expect(onDecrement).toHaveBeenCalledTimes(1);
  });

  it("позицию удаляет кнопка удаления, в том числе при 1 шт", async () => {
    const { onRemove } = renderItem(1);

    await userEvent.click(screen.getByRole("button", { name: "Удалить из корзины: Радуга" }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("сумма позиции — цена × количество", () => {
    renderItem(3);
    expect(screen.getByText(formatPrice(3750), { normalizer: (text) => text })).toBeInTheDocument();
  });
});
