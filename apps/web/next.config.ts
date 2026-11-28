import type { NextConfig } from "next";
import { normalizeBaseUrl } from "./lib/api/http";

/**
 * Браузер обращается к API на своём origin по /api (lib/api/browser.ts). На Vercel этот путь до Next.js
 * не доходит: его направляет в сервис api vercel.json. Вне Vercel (next dev, локальный next start)
 * тот же путь проксирует rewrite на API_URL без изменений: NestJS работает с API_PREFIX=/api, поэтому
 * пути, cookie гостевой сессии (Path=/api) и Location совпадают с Vercel, а CORS браузеру не нужен.
 * При сборке на Vercel API_URL нет (он появляется только в runtime), и rewrite там не создаётся.
 */
export async function apiRewrites(env: Record<string, string | undefined> = process.env) {
  if (env.VERCEL) return [];
  const apiUrl = normalizeBaseUrl(env.API_URL, "API_URL");
  return [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }];
}

const nextConfig: NextConfig = {
  rewrites: () => apiRewrites(),
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  // Временно: в Vercel Services Beta запрос /_next/image не доходит до оптимизатора Vercel и получает 404
  // от самого Next.js. Пока не выяснена причина, <Image> отдаёт исходные файлы из /public напрямую.
  images: {
    unoptimized: true,
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
