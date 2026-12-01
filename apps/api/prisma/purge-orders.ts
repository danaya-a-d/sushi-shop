// Ручная команда: pnpm --filter api db:purge:orders [--older-than-days=30] [--apply]
// Удаляет неоплаченные демонстрационные заказы старше срока и истёкшие гостевые сессии без заказов
// (prisma/order-retention.ts). Заказы с оплатой онлайн или с движением денег не удаляются.
// Без --apply только показывает, что будет удалено. Выводит число записей и имя БД, без персональных данных
// и без строки подключения.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createPrismaClient } from '../src/prisma/create-prisma-client.js';
import {
  DEFAULT_ORDER_RETENTION_DAYS,
  planOrderPurge,
  purgeOldOrders,
} from './order-retention.js';

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {
  // нет файла: используем переменные процесса
}

const { values } = parseArgs({
  options: {
    'older-than-days': { type: 'string', default: String(DEFAULT_ORDER_RETENTION_DAYS) },
    apply: { type: 'boolean', default: false },
  },
});
const days = Number(values['older-than-days']);

/** Хост и имя БД: чтобы было видно, к какой базе применяется команда (пароль не выводится). */
function describeDatabase(connectionString: string | undefined): string {
  if (!connectionString) return 'DATABASE_URL не задан';
  const url = new URL(connectionString);
  return `${url.hostname}/${decodeURIComponent(url.pathname.slice(1))}`;
}

const prisma = createPrismaClient();

async function main() {
  console.log(`База: ${describeDatabase(process.env.DATABASE_URL)}`);
  const result = values.apply ? await purgeOldOrders(prisma, days) : await planOrderPurge(prisma, days);
  const verb = values.apply ? 'Удалено' : 'Будет удалено';
  console.log(
    `${verb} неоплаченных заказов старше ${days} дн. (до ${result.cutoff.toISOString()}): ${result.orders}; ` +
      `истёкших гостевых сессий без заказов: ${result.guestSessions}`,
  );
  if (!values.apply) console.log('Это предварительный просмотр. Для удаления добавьте --apply.');
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
