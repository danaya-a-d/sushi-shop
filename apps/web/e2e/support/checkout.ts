import { type Page, type Request, expect } from "@playwright/test";

// Действия и проверки оформления заказа в E2E. Цены seed-каталога (apps/api/prisma/seed-data.ts):
// «Запеченный краб» (id 1) — 3 500 ₸, «Радуга» (id 2) — 3 900 ₸; курьер — 700 ₸ (тариф сервера).

const CART_STORAGE_KEY = "sushi-shop:cart:v1";

export const ORDER_URL = /\/orders\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Корзина без кликов по каталогу (быстрее, а путь через карточку проверяет отдельный тест). */
export async function seedCart(page: Page, items: { productId: string; quantity: number }[]) {
  await page.goto("/about");
  // Ждём, пока приложение восстановит корзину и запишет её: иначе эта запись перезатёрла бы тестовую
  await page.waitForFunction((key) => localStorage.getItem(key) !== null, CART_STORAGE_KEY);
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [CART_STORAGE_KEY, JSON.stringify({ items })] as const,
  );
}

export const submitButton = (page: Page) => page.getByRole("button", { name: "Оформить заказ", exact: true });
const textbox = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });

/** Открывает checkout и ждёт, пока корзина проверена API и условия загружены. */
export async function openCheckout(page: Page) {
  await page.goto("/checkout");
  await expect(submitButton(page)).toBeEnabled();
}

export async function fillContacts(page: Page, name = "Айгерим Сапарова", phone = "+7 701 123-45-67") {
  await textbox(page, "Имя и фамилия").fill(name);
  await textbox(page, "Номер телефона").fill(phone);
}

export async function fillAddress(page: Page) {
  await textbox(page, "Улица").fill("Абая");
  await textbox(page, "Дом").fill("10");
  await textbox(page, "Квартира").fill("5");
}

export async function choosePickup(page: Page) {
  await page.getByRole("radio", { name: /Самовывоз из ресторана/ }).check();
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/** Сумма в блоке «Итого» на checkout — то, что видит покупатель. */
export async function summaryTotal(page: Page): Promise<string> {
  const block = page.getByRole("heading", { name: "Итого:" }).locator("..");
  return normalize(await block.locator("p", { hasText: "₸" }).first().innerText());
}

/** Значение строки итогов на странице заказа («Товары», «Доставка», «Итого»). */
export async function orderAmount(page: Page, label: "Товары" | "Доставка" | "Итого"): Promise<string> {
  const row = page.locator("article dl div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) });
  return normalize(await row.locator("dd").innerText());
}

export type SentOrder = { key: string; body: Record<string, unknown> };

/** Все POST /api/orders этой страницы: Idempotency-Key и тело. */
export function recordOrderRequests(page: Page): SentOrder[] {
  const sent: SentOrder[] = [];
  page.on("request", (request: Request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/orders")) return;
    sent.push({
      key: request.headers()["idempotency-key"] ?? "",
      body: JSON.parse(request.postData() ?? "null") as Record<string, unknown>,
    });
  });
  return sent;
}

export function isOrderPost(request: Request): boolean {
  return request.method() === "POST" && request.url().endsWith("/api/orders");
}

/** Счётчик в кнопке корзины шапки: 0 — бейджа нет. */
export async function expectCartCount(page: Page, count: number) {
  const name = count === 0 ? "Корзина" : `Корзина, товаров: ${count}`;
  await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
}
