// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CartProvider } from "@/components/cart/CartProvider";
import { CART_STORAGE_KEY } from "@/lib/cart-storage";
import { createFakeCatalog, makeProduct } from "@/test-utils/fixtures";
import { AddToCartButton } from "./AddToCartButton";

// Каталог и страница товара: отдельной кнопки удаления нет, поэтому «−» с 1 шт убирает товар из корзины
// (в корзине и на checkout нижний предел 1, см. CartItem).

const product = makeProduct("1", { name: "Радуга" });

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
});

function renderButton() {
  const catalog = createFakeCatalog([product]);
  render(
    <CartProvider fetchProducts={catalog.fetchProducts}>
      <AddToCartButton product={product} label="Купить" />
    </CartProvider>,
  );
}

const minus = () => screen.getByRole("button", { name: "Уменьшить количество: Радуга" });
const stored = () => JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? "null")?.items;

describe("AddToCartButton: уменьшение до нуля в каталоге", () => {
  it("«−» с 1 шт активен и убирает товар; вместо контрола снова «Купить» с фокусом", async () => {
    renderButton();
    const buy = screen.getByRole("button", { name: "Купить" });
    await waitFor(() => expect(buy).toBeEnabled());

    await userEvent.click(buy);
    expect(minus()).toHaveAttribute("aria-disabled", "false");
    expect(stored()).toEqual([{ productId: "1", quantity: 1 }]);

    await userEvent.click(minus());
    const buyAgain = screen.getByRole("button", { name: "Купить" });
    expect(buyAgain).toHaveFocus();
    expect(stored()).toEqual([]);
  });
});
