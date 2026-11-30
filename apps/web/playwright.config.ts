import { defineConfig, devices } from "@playwright/test";
import { API_URL, WEB_URL, e2eDatabaseUrl } from "./e2e/support/environment";

/**
 * Браузерные E2E-тесты: настоящие Next.js (production-сборка), NestJS и PostgreSQL.
 *
 * Перед запуском: локальная PostgreSQL (`pnpm db:up`) и свободные порты 3000/3001 — dev-серверы нужно
 * остановить. Уже запущенные серверы намеренно не переиспользуются: они работают с рабочей БД.
 * API получает отдельную БД *_e2e_test: она создаётся, мигрируется, очищается и заполняется seed-каталогом
 * перед прогоном, а заказы и сессии удаляются после него (e2e/global-teardown.ts).
 *
 * Основной движок — Chromium. Критический сценарий (@smoke) дополнительно проверяется в Firefox и WebKit,
 * если задать E2E_ALL_BROWSERS=1 и установить их браузеры (`pnpm exec playwright install firefox webkit`).
 */
const databaseUrl = e2eDatabaseUrl();
const allBrowsers = process.env.E2E_ALL_BROWSERS === "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Один сервер и одна БД на прогон: два воркера достаточно и не перегружают локальную машину
  workers: 2,
  reporter: process.env.CI ? "list" : [["list"], ["html", { open: "never" }]],
  globalTeardown: "./e2e/global-teardown.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: WEB_URL,
    locale: "ru-RU",
    timezoneId: "Asia/Almaty",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    ...(allBrowsers
      ? [
          { name: "firefox", grep: /@smoke/, use: { ...devices["Desktop Firefox"] } },
          { name: "webkit", grep: /@smoke/, use: { ...devices["Desktop Safari"] } },
        ]
      : []),
  ],
  webServer: [
    {
      // Сначала API: production-сборке Next.js нужен работающий API для пререндера каталога
      name: "api",
      cwd: "../api",
      command: "pnpm exec tsx test/support/browser-e2e-database.ts prepare && pnpm start",
      url: `${API_URL}/api/checkout/options`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        DATABASE_URL: databaseUrl,
        TEST_DATABASE_URL: databaseUrl,
        PORT: "3001",
        API_PREFIX: "/api",
        WEB_ORIGINS: WEB_URL,
        // http://localhost: cookie без Secure (иначе её не примет WebKit)
        GUEST_COOKIE_SECURE: "false",
      },
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      name: "web",
      command: "pnpm build && pnpm start",
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        API_URL,
        API_PREFIX: "/api",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
