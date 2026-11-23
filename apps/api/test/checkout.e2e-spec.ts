import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { createConfiguredApp } from './support/create-app.js';

describe('GET /checkout/options (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createConfiguredApp({ apiPrefix: '' });
  });
  afterAll(() => app.close());

  it('отдаёт тарифы доставки, способы оплаты, валюту и лимит суммы', async () => {
    const res = await request(app.getHttpServer())
      .get('/checkout/options')
      .expect(200)
      .expect('Content-Type', /application\/json/);

    expect(res.body).toEqual({
      currency: 'KZT',
      deliveryMethods: [
        { code: 'pickup', feeMinorUnits: 0 },
        { code: 'courier', feeMinorUnits: 70000 },
      ],
      paymentMethods: [{ code: 'cash' }, { code: 'card_on_delivery' }],
      maxOrderTotalMinorUnits: 100000000,
    });
  });

  it('кэшируется CDN до минуты, браузер всегда перепроверяет', async () => {
    const res = await request(app.getHttpServer()).get('/checkout/options').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=0, s-maxage=60');
  });

  it('другие методы не поддерживаются: 404 в едином формате', async () => {
    const res = await request(app.getHttpServer()).post('/checkout/options').expect(404);
    expect(res.body).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
  });

  it('доступен под префиксом /api', async () => {
    const prefixed = await createConfiguredApp({ apiPrefix: 'api' });
    try {
      await request(prefixed.getHttpServer()).get('/api/checkout/options').expect(200);
    } finally {
      await prefixed.close();
    }
  });
});
