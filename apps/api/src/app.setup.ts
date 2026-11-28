import { BadRequestException, type NestApplicationOptions } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import {
  createOriginCheck,
  requireJsonBody,
  vercelDeploymentOrigins,
} from './common/request-guards.js';

/**
 * Максимальный размер JSON-тела запроса. Самый большой будущий запрос (заказ из 50 позиций
 * с адресом и комментарием) занимает несколько килобайт, так что запас десятикратный.
 */
export const JSON_BODY_LIMIT = '16kb';

/**
 * Опции создания приложения, общие для main.ts и e2e-тестов. Встроенные парсеры NestJS
 * (JSON и urlencoded, по 100 КБ) отключены: API принимает только JSON, его парсер
 * с ограничением размера подключает configureApp.
 */
export const nestAppOptions: NestApplicationOptions = { bodyParser: false };

/**
 * Express-обработчик ошибок сразу за JSON-парсером. Некорректный JSON NestJS превращает
 * в 400 с текстом SyntaxError, а сообщения V8 могут содержать фрагмент тела запроса
 * (например, телефон из формы). Поэтому ошибка разбора заменяется нейтральной.
 */
export function hideJsonParseErrorDetails(
  error: unknown,
  _request: Request,
  _response: Response,
  next: NextFunction,
): void {
  const isParseError =
    typeof error === 'object' &&
    error !== null &&
    (error as { type?: unknown }).type === 'entity.parse.failed';
  next(isParseError ? new BadRequestException('Malformed JSON body') : error);
}

/** Список разрешённых origin из WEB_ORIGINS (через запятую). Пусто — CORS не включается. */
export function parseAllowedOrigins(value = process.env.WEB_ORIGINS): string[] {
  return (value ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

/**
 * Глобальный префикс маршрутов из API_PREFIX («/api» или «api»). Публичный путь API — /api: Vercel Services
 * его не срезает, а локально rewrite Next.js передаёт путь без изменений, поэтому и там, и там API_PREFIX=/api.
 * Пусто — маршруты без префикса (e2e-тесты, где префикс задаётся явно).
 */
export function parseApiPrefix(value = process.env.API_PREFIX): string {
  return (value ?? '').trim().replace(/^\/+|\/+$/g, '');
}

/**
 * Origin, с которых принимаются изменяющие запросы: WEB_ORIGINS и адреса текущего деплоя Vercel
 * из системных переменных платформы. Дополнительные домены (например, собственный) добавляются
 * в WEB_ORIGINS.
 */
export function getMutationOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...parseAllowedOrigins(env.WEB_ORIGINS), ...vercelDeploymentOrigins(env)])];
}

/**
 * Настройка приложения, общая для main.ts и e2e-тестов (приложение создаётся с nestAppOptions).
 *
 * Изменяющие запросы (POST, PUT, PATCH, DELETE) проходят проверку origin и типа тела до разбора
 * тела: чужой запрос отклоняется, не будучи прочитанным.
 *
 * Тело запроса: только JSON не больше JSON_BODY_LIMIT; больше — 413 в едином формате ошибок.
 *
 * CORS: браузер обращается к API на своём origin (/api на Vercel и через rewrite Next.js локально),
 * поэтому сайту CORS не нужен. Он остаётся только для чтения с origin из WEB_ORIGINS, если frontend
 * запущен на другом origin. Серверные запросы Next.js CORS не используют.
 */
export function configureApp(
  app: NestExpressApplication,
  { apiPrefix = parseApiPrefix() }: { apiPrefix?: string } = {},
): void {
  app.use(createOriginCheck(getMutationOrigins()));
  app.use(requireJsonBody);
  app.use(cookieParser());
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.use(hideJsonParseErrorDetails);
  if (apiPrefix) {
    app.setGlobalPrefix(apiPrefix);
  }
  const origins = parseAllowedOrigins();
  if (origins.length > 0) {
    app.enableCors({ origin: origins, methods: ['GET', 'HEAD'] });
  }
}
