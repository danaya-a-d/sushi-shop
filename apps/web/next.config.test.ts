import { describe, expect, it } from "vitest";
import { apiRewrites } from "./next.config";

describe("apiRewrites (rewrite /api вне Vercel)", () => {
  it("локально проксирует /api/* на API_URL, сохраняя префикс /api", async () => {
    expect(await apiRewrites({ API_URL: "http://localhost:3001/" })).toEqual([
      { source: "/api/:path*", destination: "http://localhost:3001/api/:path*" },
    ]);
  });

  it("на Vercel не создаётся: /api направляет vercel.json, а API_URL при сборке нет", async () => {
    expect(await apiRewrites({ VERCEL: "1" })).toEqual([]);
  });

  it("без API_URL вне Vercel — понятная ошибка конфигурации", async () => {
    await expect(apiRewrites({})).rejects.toThrow(/API_URL/);
  });
});
