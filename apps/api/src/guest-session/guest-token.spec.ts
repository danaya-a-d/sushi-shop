import { generateGuestToken, hashGuestToken, isWellFormedGuestToken } from './guest-token.js';

describe('guest token', () => {
  it('токен — 43 символа base64url (32 случайных байта)', () => {
    const token = generateGuestToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
  });

  it('токены не повторяются', () => {
    const tokens = new Set(Array.from({ length: 1000 }, generateGuestToken));
    expect(tokens.size).toBe(1000);
  });

  it('хеш — SHA-256 в hex: детерминированный и не равный токену', () => {
    const token = generateGuestToken();
    const hash = hashGuestToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashGuestToken(token)).toBe(hash);
    expect(hash).not.toContain(token);
    expect(hashGuestToken(generateGuestToken())).not.toBe(hash);
  });

  it('известное значение SHA-256', () => {
    expect(hashGuestToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('isWellFormed принимает только токены нашего формата', () => {
    expect(isWellFormedGuestToken(generateGuestToken())).toBe(true);
    const valid = 'a'.repeat(43);
    expect(isWellFormedGuestToken(valid)).toBe(true);

    expect(isWellFormedGuestToken('a'.repeat(42))).toBe(false);
    expect(isWellFormedGuestToken('a'.repeat(44))).toBe(false);
    expect(isWellFormedGuestToken(`${'a'.repeat(42)}+`)).toBe(false);
    expect(isWellFormedGuestToken(`${'a'.repeat(42)}/`)).toBe(false);
    expect(isWellFormedGuestToken(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isWellFormedGuestToken(` ${'a'.repeat(42)}`)).toBe(false);
    expect(isWellFormedGuestToken('')).toBe(false);
    expect(isWellFormedGuestToken(undefined)).toBe(false);
    expect(isWellFormedGuestToken({})).toBe(false);
    expect(isWellFormedGuestToken(['a'.repeat(43)])).toBe(false);
  });
});
