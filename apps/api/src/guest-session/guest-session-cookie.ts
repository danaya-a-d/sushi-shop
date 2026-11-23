import type { CookieOptions, Request } from 'express';

export const GUEST_SESSION_COOKIE = 'sushi_guest';

/**
 * Публичный путь API в браузере. Не зависит от API_PREFIX: на Vercel API доступен по /api,
 * а локально браузер тоже обращается к /api через rewrite Next.js.
 */
export const GUEST_SESSION_COOKIE_PATH = '/api';

/**
 * Атрибут Secure. Выключается только явным GUEST_COOKIE_SECURE=false (локальная разработка
 * по http); любое другое значение или его отсутствие оставляет cookie защищённой.
 */
export function parseCookieSecure(value = process.env.GUEST_COOKIE_SECURE): boolean {
  return value?.trim().toLowerCase() !== 'false';
}

/** Параметры cookie: срок в браузере совпадает со сроком сессии в БД. */
export function guestSessionCookieOptions(
  expiresAt: Date,
  now: Date,
  secure: boolean,
): CookieOptions {
  return {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: GUEST_SESSION_COOKIE_PATH,
    maxAge: Math.max(0, expiresAt.getTime() - now.getTime()),
  };
}

/**
 * Значение cookie гостевой сессии как есть (проверку формата делает сервис). cookie-parser
 * превращает значения с префиксом `j:` в объекты, поэтому не-строка считается отсутствием cookie.
 */
export function readGuestToken(request: Request): string | undefined {
  const cookies = request.cookies as Record<string, unknown> | undefined;
  const value = cookies?.[GUEST_SESSION_COOKIE];
  return typeof value === 'string' ? value : undefined;
}
