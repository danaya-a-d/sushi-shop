import { type Page, expect, test } from "@playwright/test";
import {
  ORDER_URL,
  choosePickup,
  expectCartCount,
  fillAddress,
  fillContacts,
  isOrderPost,
  openCheckout,
  orderAmount,
  recordOrderRequests,
  seedCart,
  submitButton,
  summaryTotal,
} from "./support/checkout";

/** Страница заказа. Next.js сохраняет предыдущую страницу скрытой в DOM, поэтому проверки — внутри article. */
const order = (page: Page) => page.locator("article");

// Основные сценарии оформления на настоящих Next.js, NestJS и PostgreSQL (тестовая БД *_e2e_test).
// Каждый тест — новый контекст браузера: своя гостевая сессия, корзина и sessionStorage.

test.describe("оформление заказа", () => {
  test("самовывоз: от карточки товара до страницы заказа, обновление и «Назад» @smoke", async ({ page }) => {
    await page.goto("/products/baked-crab");
    await page.getByRole("button", { name: "В корзину" }).click();
    await expectCartCount(page, 1);

    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);
    await page.getByRole("radio", { name: "Наличными при получении" }).check();
    const shownTotal = await summaryTotal(page);
    expect(shownTotal).toBe("3 500 ₸");

    await submitButton(page).click();

    await expect(page).toHaveURL(ORDER_URL);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Заказ №\d+ оформлен$/);
    await expect(order(page).getByText("Самовывоз из ресторана")).toBeVisible();
    await expect(order(page).getByText("Наличными при получении")).toBeVisible();
    await expect(order(page).getByText("Айгерим Сапарова")).toBeVisible();
    await expect(order(page).getByText(/по времени Алматы$/)).toBeVisible();
    expect(await orderAmount(page, "Итого")).toBe(shownTotal);
    expect(await orderAmount(page, "Доставка")).toBe("0 ₸");
    // оформленный товар убран из корзины
    await expectCartCount(page, 0);

    // Обновление страницы: заказ снова загружается из API
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Заказ №\d+ оформлен$/);

    // «Назад» не возвращает на оформление уже отправленного заказа (router.replace)
    await page.goBack();
    await expect(page).toHaveURL(/\/products\/baked-crab$/);
  });

  test("курьер: адрес, комментарий и тариф сервера на странице заказа", async ({ page }) => {
    await seedCart(page, [
      { productId: "1", quantity: 2 },
      { productId: "2", quantity: 1 },
    ]);
    await openCheckout(page);
    await fillContacts(page);
    await fillAddress(page);
    await page.getByRole("textbox", { name: "Комментарий к заказу" }).fill("Позвоните\nза 10 минут");
    const shownTotal = await summaryTotal(page);
    // 2 × 3 500 + 3 900 + курьер 700
    expect(shownTotal).toBe("11 600 ₸");

    await submitButton(page).click();

    await expect(page).toHaveURL(ORDER_URL);
    await expect(order(page).getByText("Курьер на дом")).toBeVisible();
    await expect(order(page).getByText("Абая, д. 10, кв. 5")).toBeVisible();
    await expect(order(page).getByText(/Позвоните\s+за 10 минут/)).toBeVisible();
    await expect(order(page).getByText("Картой при получении")).toBeVisible();
    await expect(order(page).getByText("Не оплачен")).toBeVisible();
    expect(await orderAmount(page, "Товары")).toBe("10 900 ₸");
    expect(await orderAmount(page, "Доставка")).toBe("700 ₸");
    expect(await orderAmount(page, "Итого")).toBe(shownTotal);
  });

  test("заказ видит только владелец: другая вкладка — да, другой браузер (сессия) — нет", async ({
    page,
    context,
    browser,
  }) => {
    await seedCart(page, [{ productId: "3", quantity: 1 }]);
    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);
    await submitButton(page).click();
    await expect(page).toHaveURL(ORDER_URL);
    const orderUrl = page.url();

    const sameSession = await context.newPage();
    await sameSession.goto(orderUrl);
    await expect(sameSession.getByRole("heading", { level: 1 })).toHaveText(/^Заказ №\d+ оформлен$/);

    const stranger = await browser.newContext();
    const strangerPage = await stranger.newPage();
    const response = strangerPage.waitForResponse((r) => r.url().includes("/api/orders/"));
    await strangerPage.goto(orderUrl);
    expect((await response).status()).toBe(404);
    await expect(strangerPage.getByRole("heading", { name: "Заказ не найден" })).toBeVisible();
    await expect(strangerPage.getByText("Айгерим Сапарова")).toHaveCount(0);
    await stranger.close();
  });

  test("корзина в другой вкладке обновляется после оформления", async ({ page, context }) => {
    await seedCart(page, [{ productId: "1", quantity: 2 }]);
    const other = await context.newPage();
    await other.goto("/catalog");
    await expectCartCount(other, 2);

    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);
    await submitButton(page).click();
    await expect(page).toHaveURL(ORDER_URL);

    await expectCartCount(other, 0);
  });
});

test.describe("надёжность отправки", () => {
  test("двойное нажатие и Enter во время отправки создают один запрос", async ({ page }) => {
    await seedCart(page, [{ productId: "1", quantity: 1 }]);
    const sent = recordOrderRequests(page);
    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);

    await submitButton(page).dblclick();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(ORDER_URL);
    expect(sent).toHaveLength(1);
  });

  test("ответ 201 потерян: автоповтор с тем же ключом возвращает тот же заказ", async ({ page }) => {
    await seedCart(page, [{ productId: "1", quantity: 1 }]);
    const sent = recordOrderRequests(page);
    let dropped = false;
    await page.route("**/api/orders", async (route) => {
      if (!isOrderPost(route.request()) || dropped) return route.fallback();
      dropped = true;
      // Запрос доходит до сервера (заказ создаётся), а ответ браузеру не доставляется
      await route.fetch();
      await route.abort("connectionreset");
    });
    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);

    const replay = page.waitForResponse((r) => isOrderPost(r.request()) && r.status() === 201);
    await submitButton(page).click();

    const response = await replay;
    expect(response.headers()["idempotent-replayed"]).toBe("true");
    await expect(page).toHaveURL(ORDER_URL);
    expect(sent).toHaveLength(2);
    expect(sent[1].key).toBe(sent[0].key);
    expect(sent[1].body).toEqual(sent[0].body);
    await expectCartCount(page, 0);
  });

  test("исход неизвестен: форма заблокирована; после перезагрузки тот же запрос завершает оформление", async ({
    page,
  }) => {
    await seedCart(page, [{ productId: "2", quantity: 1 }]);
    const sent = recordOrderRequests(page);
    // Все ответы теряются: заказ создан первым запросом, но браузер об этом не знает
    await page.route("**/api/orders", async (route) => {
      if (!isOrderPost(route.request())) return route.fallback();
      await route.fetch();
      await route.abort("connectionreset");
    });
    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);
    await submitButton(page).click();

    // две автоматические попытки после первой, затем решение за покупателем
    const retry = page.getByRole("button", { name: "Повторить отправку" });
    await expect(retry).toBeVisible();
    await expect(page.getByText(/заказ мог быть уже оформлен/)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Имя и фамилия" })).toBeDisabled();
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((request) => request.key)).size).toBe(1);
    await expectCartCount(page, 1);

    await page.unroute("**/api/orders");
    const replay = page.waitForResponse((r) => isOrderPost(r.request()) && r.status() === 201);
    await page.reload();

    const response = await replay;
    expect(response.headers()["idempotent-replayed"]).toBe("true");
    await expect(page).toHaveURL(ORDER_URL);
    expect(sent).toHaveLength(4);
    expect(sent[3].key).toBe(sent[0].key);
    await expectCartCount(page, 0);
  });

  test("сервер пересчитал сумму (409 CART_CHANGED): сообщение, форма сохранена, новая попытка с новым ключом", async ({
    page,
  }) => {
    await seedCart(page, [{ productId: "1", quantity: 1 }]);
    const sent = recordOrderRequests(page);
    // Сумма в запросе не совпадает с расчётом сервера, как если бы цена изменилась после загрузки страницы
    await page.route("**/api/orders", async (route) => {
      if (!isOrderPost(route.request())) return route.fallback();
      const body = JSON.parse(route.request().postData() ?? "{}") as { expectedTotalMinorUnits: number };
      await route.continue({ postData: JSON.stringify({ ...body, expectedTotalMinorUnits: body.expectedTotalMinorUnits - 100 }) });
    });
    await openCheckout(page);
    await fillContacts(page);
    await choosePickup(page);
    await submitButton(page).click();

    await expect(page.getByText(/Цены или стоимость доставки изменились/)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Имя и фамилия" })).toHaveValue("Айгерим Сапарова");
    await expect(page).toHaveURL(/\/checkout$/);
    await expectCartCount(page, 1);

    await page.unroute("**/api/orders");
    await expect(submitButton(page)).toBeEnabled();
    await submitButton(page).click();
    await expect(page).toHaveURL(ORDER_URL);
    expect(sent).toHaveLength(2);
    expect(sent[1].key).not.toBe(sent[0].key);
  });
});
