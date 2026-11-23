import type { Request } from 'express';
import {
  GUEST_SESSION_COOKIE,
  guestSessionCookieOptions,
  parseCookieSecure,
  readGuestToken,
} from './guest-session-cookie.js';

describe('parseCookieSecure', () => {
  it('Secure по умолчанию', () => {
    expect(parseCookieSecure(undefined)).toBe(true);
    expect(parseCookieSecure('')).toBe(true);
    expect(parseCookieSecure('true')).toBe(true);
  });

  it('выключается только явным false', () => {
    expect(parseCookieSecure('false')).toBe(false);
    expect(parseCookieSecure(' FALSE ')).toBe(false);
  });

  it('прочие значения не выключают Secure', () => {
    for (const value of ['0', 'no', 'off', 'disabled', 'fals']) {
      expect(parseCookieSecure(value)).toBe(true);
    }
  });
});

describe('guestSessionCookieOptions', () => {
  const now = new Date('2026-11-24T10:00:00Z');

  it('HttpOnly, SameSite=Lax, Path=/api, срок до expiresAt', () => {
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    expect(guestSessionCookieOptions(expiresAt, now, true)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/api',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
  });

  it('Secure передаётся как есть', () => {
    expect(guestSessionCookieOptions(now, now, false).secure).toBe(false);
  });

  it('срок не бывает отрицательным', () => {
    expect(guestSessionCookieOptions(new Date(now.getTime() - 1000), now, true).maxAge).toBe(0);
  });
});

describe('readGuestToken', () => {
  const withCookies = (cookies: unknown) => ({ cookies }) as unknown as Request;

  it('возвращает строковое значение cookie', () => {
    expect(readGuestToken(withCookies({ [GUEST_SESSION_COOKIE]: 'token' }))).toBe('token');
  });

  it('нет cookie, нет разобранных cookie или не строка (JSON-cookie с j:) — undefined', () => {
    expect(readGuestToken(withCookies({}))).toBeUndefined();
    expect(readGuestToken(withCookies(undefined))).toBeUndefined();
    expect(readGuestToken(withCookies({ [GUEST_SESSION_COOKIE]: { a: 1 } }))).toBeUndefined();
  });
});
