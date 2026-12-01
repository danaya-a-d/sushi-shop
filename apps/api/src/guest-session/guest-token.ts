import { createHash, randomBytes } from 'node:crypto';

const TOKEN_BYTES = 32;
/** 32 байта в base64url без выравнивания — ровно 43 символа */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Новый токен гостевой сессии: 256 случайных бит из криптографического генератора. */
export function generateGuestToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * SHA-256 токена в hex: то, что хранится в БД. Соль не нужна: токен случайный и длинный,
 * перебор по хешу невозможен, а детерминированный хеш позволяет искать сессию по индексу.
 */
export function hashGuestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Похоже ли значение cookie на наш токен. Всё остальное считается отсутствием сессии без запроса к БД. */
export function isWellFormedGuestToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}
