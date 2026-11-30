import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

// Окружение браузерных E2E-тестов. Тесты создают заказы, поэтому работают только с отдельной локальной БД
// <имя рабочей БД>_e2e_test (или E2E_DATABASE_URL): не с рабочей базой, не с БД e2e-тестов API и не с Neon.

export const WEB_URL = "http://localhost:3000";
export const API_URL = "http://localhost:3001";

/** Корень монорепозитория (там лежит общий .env): ищется вверх от текущего каталога. */
export function repositoryRoot(from = process.cwd()): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    if (dirname(dir) === dir) throw new Error("E2E: не найден корень репозитория (pnpm-workspace.yaml)");
  }
}

/** DATABASE_URL из окружения или корневого .env, не меняя process.env (значение нигде не выводится). */
function baseDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const parsed = parseEnv(readFileSync(join(repositoryRoot(), ".env"), "utf8"));
    if (parsed.DATABASE_URL) return parsed.DATABASE_URL;
  } catch {
    // нет файла: значение должно прийти из окружения
  }
  throw new Error("E2E: задайте DATABASE_URL (корневой .env) или E2E_DATABASE_URL");
}

export function e2eDatabaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? baseDatabaseUrl());
  if (!process.env.E2E_DATABASE_URL) url.pathname = `${url.pathname}_e2e_test`;

  const name = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    throw new Error(`E2E: имя тестовой БД должно оканчиваться на _test, получено "${name}"`);
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("E2E: тестовая БД должна быть локальной (localhost)");
  }
  return url.toString();
}
