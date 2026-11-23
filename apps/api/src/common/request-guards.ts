import { HttpStatus } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ApiException } from './api-error.js';

/** Методы, меняющие состояние: для них действуют проверки origin и типа тела. */
const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const isMutating = (request: Request): boolean => MUTATING_METHODS.has(request.method);

/**
 * Адреса текущего деплоя Vercel как origin (`https://host`). Значения берутся из системных
 * переменных, которые задаёт сама платформа, а не из заголовков запроса:
 * VERCEL_URL — адрес деплоя, VERCEL_BRANCH_URL — постоянный адрес ветки,
 * VERCEL_PROJECT_PRODUCTION_URL — основной домен Production. Вне Vercel список пуст.
 */
export function vercelDeploymentOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.VERCEL_URL, env.VERCEL_BRANCH_URL, env.VERCEL_PROJECT_PRODUCTION_URL]
    .map((host) => host?.trim())
    .filter((host): host is string => Boolean(host))
    .map((host) => `https://${host}`.toLowerCase());
}

/**
 * Проверка источника изменяющих запросов (защита от CSRF вместе с SameSite=Lax).
 *
 * - `Sec-Fetch-Site: cross-site` отклоняется;
 * - если `Origin` есть, он должен входить в явный список разрешённых (`Origin: null` — нет);
 * - запрос без `Origin` пропускается: браузер отправляет `Origin` с любым межсайтовым POST,
 *   так что без него это не браузер жертвы, и её cookie в запросе нет.
 *
 * Собственный origin не вычисляется из `Host` или `X-Forwarded-*`: заголовки запроса не считаются
 * доказательством адреса сайта. Домен, которого нет в списке, получит 403, а не лишний доступ.
 */
export function createOriginCheck(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins.map((origin) => origin.toLowerCase()));

  return (request: Request, _response: Response, next: NextFunction): void => {
    if (!isMutating(request)) return next();

    const fetchSite = request.get('sec-fetch-site');
    const origin = request.get('origin');
    const rejected =
      fetchSite?.toLowerCase() === 'cross-site' ||
      (origin !== undefined && !allowed.has(origin.trim().toLowerCase()));

    next(
      rejected
        ? new ApiException(
            HttpStatus.FORBIDDEN,
            'FORBIDDEN_ORIGIN',
            'Request origin is not allowed',
          )
        : undefined,
    );
  };
}

/** Есть ли у запроса тело: `Content-Length` больше нуля или потоковая передача. */
function hasBody(request: Request): boolean {
  if (request.get('transfer-encoding') !== undefined) return true;
  const length = Number(request.get('content-length'));
  return Number.isFinite(length) && length > 0;
}

/**
 * Изменяющий запрос с телом принимается только как `application/json` (иначе 415), так что
 * HTML-форма с другого сайта не может отправить корректный запрос. Запрос без тела
 * (например, `POST /guest-session`) проходит.
 */
export function requireJsonBody(request: Request, _response: Response, next: NextFunction): void {
  if (!isMutating(request) || !hasBody(request)) return next();
  // req.is учитывает параметры: `application/json; charset=utf-8` подходит
  next(
    request.is('application/json')
      ? undefined
      : new ApiException(
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          'UNSUPPORTED_MEDIA_TYPE',
          'Request body must be application/json',
        ),
  );
}
