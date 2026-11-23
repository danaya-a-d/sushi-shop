import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { createConfiguredApp } from './support/create-app.js';

// На Vercel Services путь /api/... доходит до NestJS без изменений, поэтому с API_PREFIX=/api
// все маршруты живут под /api, а без префикса (локальная разработка) — как раньше.
describe('API_PREFIX (e2e)', () => {
  const create = (apiPrefix: string) => createConfiguredApp({ apiPrefix });

  describe('с префиксом api', () => {
    let app: NestExpressApplication;
    beforeAll(async () => {
      app = await create('api');
    });
    afterAll(() => app.close());

    it('маршруты каталога доступны под /api', async () => {
      await request(app.getHttpServer()).get('/api/categories').expect(200);
      const page = await request(app.getHttpServer())
        .get('/api/products?limit=2')
        .expect(200);
      expect(page.body).toHaveProperty('nextCursor');
      await request(app.getHttpServer())
        .get('/api/products/by-ids?ids=1')
        .expect(200);
    });

    it('те же маршруты без префикса больше не отвечают', async () => {
      await request(app.getHttpServer()).get('/categories').expect(404);
      await request(app.getHttpServer()).get('/products').expect(404);
    });
  });

  describe('без префикса', () => {
    let app: NestExpressApplication;
    beforeAll(async () => {
      app = await create('');
    });
    afterAll(() => app.close());

    it('маршруты остаются на прежних адресах', async () => {
      await request(app.getHttpServer()).get('/categories').expect(200);
      await request(app.getHttpServer()).get('/api/categories').expect(404);
    });
  });
});
