import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { e2eDatabaseUrl, repositoryRoot } from "./support/environment";

/** После прогона: заказы и гостевые сессии из тестовой БД удаляются (каталог остаётся до следующей подготовки). */
export default function globalTeardown() {
  const databaseUrl = e2eDatabaseUrl();
  execFileSync("pnpm", ["exec", "tsx", "test/support/browser-e2e-database.ts", "clean"], {
    cwd: join(repositoryRoot(), "apps/api"),
    env: { ...process.env, TEST_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl },
    stdio: "inherit",
    // pnpm на Windows — .cmd-файл, его запускает только оболочка
    shell: process.platform === "win32",
  });
}
