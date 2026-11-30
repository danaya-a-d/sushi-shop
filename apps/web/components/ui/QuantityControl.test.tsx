// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuantityControl } from "./QuantityControl";

afterEach(cleanup);

function renderControl(props: { quantity: number; min?: 0 | 1; max?: number }) {
  const onDecrement = vi.fn();
  const onIncrement = vi.fn();
  render(
    <QuantityControl
      max={99}
      productName="Радуга"
      onDecrement={onDecrement}
      onIncrement={onIncrement}
      {...props}
    />,
  );
  return { onDecrement, onIncrement };
}

const minus = () => screen.getByRole("button", { name: "Уменьшить количество: Радуга" });
const plus = () => screen.getByRole("button", { name: "Увеличить количество: Радуга" });

describe("QuantityControl: нижний предел", () => {
  it("по умолчанию (min = 0) «−» с 1 шт активен: решение об удалении за корзиной", async () => {
    const { onDecrement } = renderControl({ quantity: 1 });

    expect(minus()).toHaveAttribute("aria-disabled", "false");
    await userEvent.click(minus());
    expect(onDecrement).toHaveBeenCalledTimes(1);
  });

  it("min = 1: при 1 шт «−» неактивен и ничего не вызывает, но остаётся в фокусной цепочке", async () => {
    const { onDecrement } = renderControl({ quantity: 1, min: 1 });

    expect(minus()).toHaveAttribute("aria-disabled", "true");
    expect(minus()).not.toHaveClass("hover:bg-lavender");

    // Клавиатура: кнопка фокусируется (первая в фокусной цепочке), Enter и пробел не уменьшают количество
    await userEvent.tab();
    expect(minus()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await userEvent.click(minus());
    expect(onDecrement).not.toHaveBeenCalled();
    expect(minus()).toHaveFocus();
  });

  it("min = 1: с 2 шт «−» активен", async () => {
    const { onDecrement } = renderControl({ quantity: 2, min: 1 });

    expect(minus()).toHaveAttribute("aria-disabled", "false");
    await userEvent.click(minus());
    expect(onDecrement).toHaveBeenCalledTimes(1);
  });

  it("верхний предел работает как прежде", async () => {
    const { onIncrement } = renderControl({ quantity: 99, min: 1 });

    expect(plus()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(plus());
    expect(onIncrement).not.toHaveBeenCalled();
  });
});
