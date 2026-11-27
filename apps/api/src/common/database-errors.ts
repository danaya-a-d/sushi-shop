/**
 * Разбор ошибок Prisma и PostgreSQL без доступа к их текстам. Сообщения и `detail` ошибок БД
 * могут содержать значения из запроса (например, «Failing row contains (…, имя, телефон, …)»),
 * поэтому наружу отсюда выходят только коды, имя модели и имя ограничения.
 */

/** Безопасные для лога признаки ошибки БД. */
export type DatabaseErrorInfo = {
  /** Класс ошибки: PrismaClientKnownRequestError, DriverAdapterError и т. п. */
  name: string;
  /** Код Prisma (P2002, P2028, …) */
  prismaCode?: string;
  /** SQLSTATE PostgreSQL (23505, 55P03, …) */
  sqlState?: string;
  modelName?: string;
  /** Имя нарушенного ограничения или индекса */
  constraint?: string;
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const PRISMA_CODE = /^P\d{4}$/;
const SQL_STATE = /^[0-9A-Z]{5}$/;
/** Имя ограничения из текста ошибки PostgreSQL; захватывается только идентификатор */
const CONSTRAINT_IN_MESSAGE = /constraint "([A-Za-z0-9_]+)"/;

/**
 * Признаки ошибки, если это ошибка Prisma, драйверного адаптера или PostgreSQL, иначе undefined.
 * В Prisma 7 с драйверным адаптером исходная ошибка БД лежит в `meta.driverAdapterError.cause`.
 */
export function getDatabaseErrorInfo(error: unknown): DatabaseErrorInfo | undefined {
  const record = asRecord(error);
  if (!record) return undefined;

  // constructor — функция, поэтому читается напрямую, а не через asRecord
  const constructorName = asString((record.constructor as { name?: unknown } | undefined)?.name);
  const name =
    constructorName && constructorName !== 'Object' ? constructorName : (asString(record.name) ?? 'Error');
  const code = asString(record.code);
  const meta = asRecord(record.meta);
  // Адаптер кладёт ошибку БД в meta.driverAdapterError.cause; сам DriverAdapterError — в cause
  const cause =
    asRecord(asRecord(meta?.driverAdapterError)?.cause) ??
    (name === 'DriverAdapterError' ? asRecord(record.cause) : undefined);

  const isPrisma = name.startsWith('PrismaClient') || (code !== undefined && PRISMA_CODE.test(code));
  // Ошибка pg без обёртки Prisma: SQLSTATE в code
  const rawSqlState = !isPrisma && code !== undefined && SQL_STATE.test(code) ? code : undefined;
  if (!isPrisma && !cause && !rawSqlState) return undefined;

  const sqlState =
    rawSqlState ?? [cause?.originalCode, cause?.code].map(asString).find((value) => value !== undefined && SQL_STATE.test(value));
  const constraint =
    asString(asRecord(cause?.constraint)?.index) ??
    asString(asRecord(cause?.constraint)?.name) ??
    asString(cause?.originalMessage)?.match(CONSTRAINT_IN_MESSAGE)?.[1];

  return {
    name,
    ...(isPrisma && code !== undefined && { prismaCode: code }),
    ...(sqlState !== undefined && { sqlState }),
    ...(asString(meta?.modelName) !== undefined && { modelName: asString(meta?.modelName) }),
    ...(constraint !== undefined && { constraint }),
  };
}

/** Нарушение уникальности именно указанного индекса (например, `Order_idempotencyKey_key`). */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const info = getDatabaseErrorInfo(error);
  if (!info) return false;
  const isUnique = info.prismaCode === 'P2002' || info.sqlState === '23505';
  return isUnique && info.constraint === constraint;
}

/**
 * Временные ошибки: запрос не выполнен целиком (транзакция откатилась), и тот же запрос можно
 * безопасно повторить позже. Для создания заказа это безопасно благодаря Idempotency-Key.
 */
const TRANSIENT_PRISMA_CODES = new Set([
  'P1001', // сервер БД недоступен
  'P1002', // тайм-аут подключения к серверу БД
  'P1017', // сервер закрыл соединение
  'P2024', // тайм-аут ожидания соединения из пула
  'P2028', // ошибка API транзакций: тайм-аут начала (maxWait) или выполнения (timeout)
  'P2034', // конфликт записи или взаимная блокировка, транзакцию нужно повторить
]);

const TRANSIENT_SQL_STATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available (lock_timeout)
  '57014', // query_canceled (statement_timeout)
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P03', // cannot_connect_now
]);

export function isTransientDatabaseError(error: unknown): boolean {
  const info = getDatabaseErrorInfo(error);
  if (!info) return false;
  if (info.prismaCode !== undefined && TRANSIENT_PRISMA_CODES.has(info.prismaCode)) return true;
  if (info.sqlState === undefined) return false;
  // класс 08 — ошибки соединения
  return TRANSIENT_SQL_STATES.has(info.sqlState) || info.sqlState.startsWith('08');
}
