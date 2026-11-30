import { expect, test } from "@playwright/test";
import { openCheckout, seedCart, summaryTotal } from "./support/checkout";

// Регрессии ручной проверки этапа 6б: «Горячее» на главной и количество в корзине и на checkout.

test("главная: «Горячее» загружает товары из API, без сообщения об ошибке", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.goto("/");
  const hot = page.locator("section", { has: page.getByRole("heading", { name: "Горячее" }) });
  await expect(hot.getByRole("article").first()).toBeVisible();
  await expect(hot.getByText("Не удалось загрузить меню")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("checkout: при 1 шт «−» неактивен, позицию удаляет только кнопка удаления", async ({ page }) => {
  await seedCart(page, [
    { productId: "1", quantity: 1 },
    { productId: "2", quantity: 2 },
  ]);
  await openCheckout(page);
  const items = page.locator("section", { has: page.getByRole("heading", { name: "Ваш заказ" }) });
  const minusCrab = items.getByRole("button", { name: "Уменьшить количество: Запеченный краб" });
  const minusRainbow = items.getByRole("button", { name: "Уменьшить количество: Радуга" });

  await expect(minusCrab).toHaveAttribute("aria-disabled", "true");
  // Playwright не кликает по aria-disabled, а клавиатура до кнопки доходит: Enter ничего не меняет
  await minusCrab.press("Enter");
  await expect(items.getByRole("heading", { name: "Запеченный краб" })).toBeVisible();

  // Радуга 2 → 1: «−» становится неактивным, фокус остаётся на нём
  await minusRainbow.click();
  await expect(minusRainbow).toHaveAttribute("aria-disabled", "true");
  await expect(minusRainbow).toBeFocused();
  await page.getByRole("radio", { name: /Самовывоз из ресторана/ }).check();
  await expect.poll(() => summaryTotal(page)).toBe("7 400 ₸");

  await items.getByRole("button", { name: "Удалить из корзины: Радуга" }).click();
  await expect(items.getByRole("heading", { name: "Радуга" })).toHaveCount(0);
  await expect.poll(() => summaryTotal(page)).toBe("3 500 ₸");
});
