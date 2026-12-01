import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { JSON_BODY_LIMIT } from '../src/app.setup.js';
import { createConfiguredApp } from './support/create-app.js';

// Формат ошибок и обработка тела запроса на уровне всего приложения.
// Парсер тела работает до маршрутизации, поэтому ошибки парсера проверяются на пути без
// POST-обработчика (/checkout/options): запрос, прошедший парсер, получает 404.
describe('Ошибки и тело запроса (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createConfiguredApp({ apiPrefix: '' });
  });
  afterAll(() => app.close());

  const server = () => app.getHttpServer();

  const expectErrorShape = (body: unknown, statusCode: number, code: string) => {
    expect(body).toEqual({ statusCode, code, message: expect.any(String) });
  };

  it('неизвестный маршрут — 404 в едином формате', async () => {
    const res = await request(server()).get('/no-such-route').expect(404);
    expectErrorShape(res.body, 404, 'NOT_FOUND');
  });

  it('ошибки каталога — в едином формате, сообщение сохраняется', async () => {
    const notFound = await request(server()).get('/products/no-such-product').expect(404);
    expect(notFound.body).toEqual({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Product "no-such-product" not found',
    });

    const badRequest = await request(server()).get('/products?limit=abc').expect(400);
    expectErrorShape(badRequest.body, 400, 'BAD_REQUEST');
  });

  it('тело больше лимита — 413 в едином формате', async () => {
    expect(JSON_BODY_LIMIT).toBe('16kb');
    const res = await request(server())
      .post('/checkout/options')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ comment: 'x'.repeat(17 * 1024) }))
      .expect(413);
    expect(res.body).toEqual({
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body is too large',
    });
  });

  it('тело в пределах лимита проходит парсер (маршрута нет — 404)', async () => {
    await request(server())
      .post('/checkout/options')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ comment: 'x'.repeat(15 * 1024) }))
      .expect(404);
  });

  it('некорректный JSON — 400 без фрагментов тела в ответе', async () => {
    const res = await request(server())
      .post('/checkout/options')
      .set('Content-Type', 'application/json')
      .send('{"phone": +77011234567}')
      .expect(400);
    expect(res.body).toEqual({
      statusCode: 400,
      code: 'BAD_REQUEST',
      message: 'Malformed JSON body',
    });
    expect(JSON.stringify(res.body)).not.toContain('7701');
  });

  it('urlencoded-тело отклоняется 415 до чтения: принимается только JSON', async () => {
    // Тело не читается вовсе, поэтому даже сверх лимита ответ 415, а не 413
    const res = await request(server())
      .post('/checkout/options')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(`comment=${'x'.repeat(17 * 1024)}`)
      .expect(415);
    expect(res.body).toEqual({
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Request body must be application/json',
    });
  });
});
