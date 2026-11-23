import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';

// Проверка origin и типа тела для изменяющих запросов (защита от CSRF).
// Разрешены WEB_ORIGINS и адреса деплоя Vercel из системных переменных.
describe('Проверка origin и типа тела (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const ENV_KEYS = ['WEB_ORIGINS', 'VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL'];
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

  beforeAll(async () => {
    process.env.WEB_ORIGINS = 'http://localhost:3000';
    process.env.VERCEL_URL = 'shop-abc123-team.vercel.app';
    delete process.env.VERCEL_BRANCH_URL;
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'shop.vercel.app';
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  beforeEach(async () => {
    await prisma.client.guestSession.deleteMany();
  });

  const createSession = () => request(app.getHttpServer()).post('/guest-session');

  const expectRejected = async (
    req: request.Test,
    status: number,
    code: string,
  ): Promise<void> => {
    const res = await req.expect(status);
    expect(res.body).toEqual({ statusCode: status, code, message: expect.any(String) });
    expect(res.headers['set-cookie']).toBeUndefined();
    // Запрос отклонён до обработчика: сессия не создана
    expect(await prisma.client.guestSession.count()).toBe(0);
  };

  describe('Origin', () => {
    it('разрешённые origin проходят: WEB_ORIGINS и адреса деплоя Vercel', async () => {
      for (const origin of [
        'http://localhost:3000',
        'https://shop-abc123-team.vercel.app',
        'https://shop.vercel.app',
      ]) {
        await createSession().set('Origin', origin).set('Sec-Fetch-Site', 'same-origin').expect(204);
      }
    });

    it('запрос без Origin (не браузер) проходит', async () => {
      await createSession().expect(204);
    });

    it('чужой origin: 403 FORBIDDEN_ORIGIN, сессия не создаётся', async () => {
      await expectRejected(
        createSession().set('Origin', 'https://evil.example'),
        403,
        'FORBIDDEN_ORIGIN',
      );
    });

    it('чужой origin не становится своим через Host и X-Forwarded-*', async () => {
      await expectRejected(
        createSession()
          .set('Origin', 'https://evil.example')
          .set('Host', 'evil.example')
          .set('X-Forwarded-Host', 'evil.example')
          .set('X-Forwarded-Proto', 'https'),
        403,
        'FORBIDDEN_ORIGIN',
      );
    });

    it('Origin: null отклоняется', async () => {
      await expectRejected(createSession().set('Origin', 'null'), 403, 'FORBIDDEN_ORIGIN');
    });

    it('Sec-Fetch-Site: cross-site отклоняется', async () => {
      await expectRejected(
        createSession().set('Sec-Fetch-Site', 'cross-site'),
        403,
        'FORBIDDEN_ORIGIN',
      );
    });

    it('проверка срабатывает до разбора тела и до маршрутизации', async () => {
      const res = await request(app.getHttpServer())
        .post('/no-such-route')
        .set('Origin', 'https://evil.example')
        .set('Content-Type', 'application/json')
        .send('{"broken": ')
        .expect(403);
      expect(res.body.code).toBe('FORBIDDEN_ORIGIN');
    });

    it('чтение с чужим origin не блокируется (CORS решает, что увидит браузер)', async () => {
      await request(app.getHttpServer())
        .get('/checkout/options')
        .set('Origin', 'https://evil.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(200);
    });
  });

  describe('Тип тела', () => {
    it('тело не JSON: 415, сессия не создаётся', async () => {
      await expectRejected(
        createSession().set('Content-Type', 'text/plain').send('hello'),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
      await expectRejected(
        createSession().set('Content-Type', 'application/x-www-form-urlencoded').send('a=1'),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
      await expectRejected(
        createSession().field('a', '1'),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
    });

    it('тело без Content-Type: 415', async () => {
      await expectRejected(
        createSession().set('Content-Length', '2').send(Buffer.from('{}')).unset('Content-Type'),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      );
    });

    it('JSON с указанием кодировки проходит', async () => {
      await createSession()
        .set('Content-Type', 'application/json; charset=utf-8')
        .send('{}')
        .expect(204);
    });

    it('без тела тип не важен', async () => {
      await createSession().set('Content-Type', 'text/plain').expect(204);
    });
  });
});
