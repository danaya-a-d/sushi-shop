import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { GUEST_SESSION_TTL_MS } from '../src/guest-session/guest-session.service.js';
import { generateGuestToken, hashGuestToken } from '../src/guest-session/guest-token.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';

const TTL_SECONDS = GUEST_SESSION_TTL_MS / 1000;

/** Разбор Set-Cookie для sushi_guest: значение и атрибуты в нижнем регистре. */
function parseGuestCookie(setCookie: string[] | string | undefined) {
  const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const header = headers.find((value) => value.startsWith('sushi_guest='));
  if (!header) throw new Error('Set-Cookie для sushi_guest не найден');
  const [pair, ...attributes] = header.split(';').map((part) => part.trim());
  const attrs = new Map(
    attributes.map((attribute) => {
      const [name, ...value] = attribute.split('=');
      return [name.toLowerCase(), value.join('=')] as const;
    }),
  );
  return { token: pair.slice('sushi_guest='.length), attrs };
}

describe('POST /guest-session (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const previousSecure = process.env.GUEST_COOKIE_SECURE;

  beforeAll(async () => {
    // Значение по умолчанию (как на Vercel): переменная не задана — cookie с Secure
    delete process.env.GUEST_COOKIE_SECURE;
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
    if (previousSecure !== undefined) process.env.GUEST_COOKIE_SECURE = previousSecure;
  });

  beforeEach(async () => {
    await prisma.client.guestSession.deleteMany();
  });

  const post = (cookie?: string) => {
    const req = request(app.getHttpServer()).post('/guest-session');
    return cookie === undefined ? req : req.set('Cookie', cookie);
  };

  it('без cookie: 204, новая сессия, cookie со всеми защитными атрибутами', async () => {
    const before = Date.now();
    const res = await post().expect(204);
    const { token, attrs } = parseGuestCookie(res.headers['set-cookie']);

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attrs.has('httponly')).toBe(true);
    expect(attrs.has('secure')).toBe(true);
    expect(attrs.get('samesite')).toBe('Lax');
    expect(attrs.get('path')).toBe('/api');
    expect(Number(attrs.get('max-age'))).toBe(TTL_SECONDS);
    expect(attrs.has('domain')).toBe(false);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBe('');

    const sessions = await prisma.client.guestSession.findMany();
    expect(sessions).toHaveLength(1);
    // В БД только хеш: сам токен не хранится
    expect(sessions[0].tokenHash).toBe(hashGuestToken(token));
    expect(sessions[0].tokenHash).not.toContain(token);
    const expiresIn = sessions[0].expiresAt.getTime() - before;
    expect(expiresIn).toBeGreaterThanOrEqual(GUEST_SESSION_TTL_MS);
    expect(expiresIn).toBeLessThan(GUEST_SESSION_TTL_MS + 60_000);
  });

  it('с действующей cookie: 204, тот же токен, новой сессии нет, срок не продлевается', async () => {
    const first = parseGuestCookie((await post().expect(204)).headers['set-cookie']);
    const [session] = await prisma.client.guestSession.findMany();

    const res = await post(`sushi_guest=${first.token}`).expect(204);
    const second = parseGuestCookie(res.headers['set-cookie']);

    expect(second.token).toBe(first.token);
    expect(Number(second.attrs.get('max-age'))).toBeLessThanOrEqual(TTL_SECONDS);
    const sessions = await prisma.client.guestSession.findMany();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].expiresAt).toEqual(session.expiresAt);
  });

  it('cookie браузера отправляется вместе с другими cookie', async () => {
    const { token } = parseGuestCookie((await post().expect(204)).headers['set-cookie']);
    const res = await post(`theme=dark; sushi_guest=${token}; other=1`).expect(204);
    expect(parseGuestCookie(res.headers['set-cookie']).token).toBe(token);
    expect(await prisma.client.guestSession.count()).toBe(1);
  });

  it('неизвестный токен правильного формата: создаётся новая сессия', async () => {
    const unknown = generateGuestToken();
    const res = await post(`sushi_guest=${unknown}`).expect(204);
    const { token } = parseGuestCookie(res.headers['set-cookie']);
    expect(token).not.toBe(unknown);
    expect(await prisma.client.guestSession.count()).toBe(1);
  });

  it('битая cookie (мусор, JSON-cookie, пустая): новая сессия, без 500', async () => {
    for (const cookie of ['sushi_guest=abc', 'sushi_guest=j%3A%7B%22a%22%3A1%7D', 'sushi_guest=']) {
      const res = await post(cookie).expect(204);
      expect(parseGuestCookie(res.headers['set-cookie']).token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(await prisma.client.guestSession.count()).toBe(3);
  });

  it('истёкшая сессия не принимается: выдаётся новая, старая запись остаётся в БД', async () => {
    const expiredToken = generateGuestToken();
    const now = Date.now();
    await prisma.client.guestSession.create({
      data: {
        tokenHash: hashGuestToken(expiredToken),
        createdAt: new Date(now - GUEST_SESSION_TTL_MS - 60_000),
        expiresAt: new Date(now - 60_000),
      },
    });

    const res = await post(`sushi_guest=${expiredToken}`).expect(204);
    const { token } = parseGuestCookie(res.headers['set-cookie']);

    expect(token).not.toBe(expiredToken);
    // Истечение срока не удаляет запись: политика хранения будет определена отдельно
    expect(await prisma.client.guestSession.count()).toBe(2);
  });

  it('JSON-тело допускается и игнорируется', async () => {
    await post().set('Content-Type', 'application/json').send('{}').expect(204);
    expect(await prisma.client.guestSession.count()).toBe(1);
  });

  it('другие методы не поддерживаются: 404 в едином формате', async () => {
    const res = await request(app.getHttpServer()).get('/guest-session').expect(404);
    expect(res.body).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('доступен под префиксом /api', async () => {
    const prefixed = await createConfiguredApp({ apiPrefix: 'api' });
    try {
      await request(prefixed.getHttpServer()).post('/api/guest-session').expect(204);
    } finally {
      await prefixed.close();
    }
  });
});

describe('POST /guest-session с GUEST_COOKIE_SECURE=false (e2e)', () => {
  let app: NestExpressApplication;
  const previousSecure = process.env.GUEST_COOKIE_SECURE;

  beforeAll(async () => {
    process.env.GUEST_COOKIE_SECURE = 'false';
    app = await createConfiguredApp({ apiPrefix: '' });
  });

  afterAll(async () => {
    await app.close();
    await app.get(PrismaService).client.guestSession.deleteMany();
    if (previousSecure === undefined) delete process.env.GUEST_COOKIE_SECURE;
    else process.env.GUEST_COOKIE_SECURE = previousSecure;
  });

  it('cookie без Secure для локальной разработки по http, остальные атрибуты те же', async () => {
    const res = await request(app.getHttpServer()).post('/guest-session').expect(204);
    const { attrs } = parseGuestCookie(res.headers['set-cookie']);
    expect(attrs.has('secure')).toBe(false);
    expect(attrs.has('httponly')).toBe(true);
    expect(attrs.get('samesite')).toBe('Lax');
    expect(attrs.get('path')).toBe('/api');
  });
});
