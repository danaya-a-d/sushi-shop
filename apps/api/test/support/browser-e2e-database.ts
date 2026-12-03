/**
 * Тестовая БД для браузерных E2E-тестов (Playwright, apps/web/e2e). Запускается из playwright.config.ts:
 *   tsx test/support/browser-e2e-database.ts prepare — создать при отсутствии, применить миграции,
 *     очистить таблицы и залить seed-каталог (как перед e2e-тестами API);
 *   tsx test/support/browser-e2e-database.ts clean — удалить заказы и гостевые сессии после прогона.
 * Адрес — TEST_DATABASE_URL; имя БД обязано оканчиваться на _test (проверяет getTestDatabaseUrl),
 * поэтому рабочая БД и Neon сюда не попадут.
 */
import { createPrismaClient } from '../../src/prisma/create-prisma-client.js';
import { getTestDatabaseUrl, prepareTestDatabase } from './test-database.js';

const command = process.argv[2];

if (command === 'prepare') {
  await prepareTestDatabase();
} else if (command === 'clean') {
  const prisma = createPrismaClient(getTestDatabaseUrl());
  try {
    await prisma.$executeRawUnsafe('TRUNCATE "OrderEvent", "PaymentWebhookEvent", "PaymentOperation", "Payment", "OrderItem", "Order", "GuestSession" RESTART IDENTITY CASCADE');
  } finally {
    await prisma.$disconnect();
  }
} else {
  throw new Error('Usage: browser-e2e-database.ts prepare | clean');
}
