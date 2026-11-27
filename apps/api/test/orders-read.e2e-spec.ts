import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { GUEST_SESSION_COOKIE } from '../src/guest-session/guest-session-cookie.js';
import { OrdersService } from '../src/orders/orders.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';
import { courierBody, createGuestSession, pickupBody, postOrder } from './support/orders.js';

// GET /orders/:id: заказ читает только владелец действующей гостевой сессии, всем остальным —
// одинаковый 404, по которому нельзя понять, существует ли заказ.
describe('GET /orders/:id (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let server: Server;
  const previousOrigins = process.env.WEB_ORIGINS;

  beforeAll(async () => {
    process.env.WEB_ORIGINS = 'http://localhost:3000';
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService).client;
    server = app.getHttpServer();
  });

  // Сессию с заказами удалить нельзя (onDelete: Restrict), поэтому заказы удаляются первыми
  const cleanUp = async () => {
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
  };

  beforeEach(cleanUp);

  afterAll(async () => {
    await cleanUp();
    await app.close();
    if (previousOrigins === undefined) delete process.env.WEB_ORIGINS;
    else process.env.WEB_ORIGINS = previousOrigins;
  });

  const getOrder = (id: string, token?: string, path = '/orders') => {
    const req = request(server).get(`${path}/${id}`);
    return token === undefined ? req : req.set('Cookie', `${GUEST_SESSION_COOKIE}=${token}`);
  };

  /** Создаёт заказ от имени новой сессии. */
  async function createOrder(body?: Awaited<ReturnType<typeof pickupBody>>) {
    const session = await createGuestSession(prisma);
    const res = await postOrder(server, {
      token: session.token,
      body: body ?? (await courierBody(prisma)),
    }).expect(201);
    return { session, order: res.body as { id: string; number: number }, created: res };
  }

  const NOT_FOUND_BODY = { statusCode: 404, code: 'NOT_FOUND', message: 'Order not found' };

  /** Единый 404: то же тело, no-store, без cookie. */
  const expectHiddenNotFound = (res: request.Response) => {
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND_BODY);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
  };

  describe('владелец', () => {
    it('200: тот же заказ, что в ответе на создание; no-store; без cookie; срок сессии не меняется', async () => {
      const { session, order, created } = await createOrder();
      const before = await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } });

      const res = await getOrder(order.id, session.token).expect(200);

      expect(res.body).toEqual(created.body);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']).toBeUndefined();
      const after = await prisma.guestSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(after.expiresAt).toEqual(before.expiresAt);
    });

    it('id в верхнем регистре — тот же заказ', async () => {
      const { session, order } = await createOrder();
      const res = await getOrder(order.id.toUpperCase(), session.token).expect(200);
      expect(res.body.id).toBe(order.id);
    });

    it('один владелец видит все свои заказы', async () => {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);
      const ids: string[] = [];
      for (let index = 0; index < 2; index++) {
        ids.push((await postOrder(server, { token: session.token, body }).expect(201)).body.id);
      }
      for (const id of ids) await getOrder(id, session.token).expect(200);
    });

    it('после правки и удаления товара отдаётся снимок позиции', async () => {
      const temp = await prisma.product.create({
        data: {
          id: 'test-temp-read',
          slug: 'test-temp-read',
          name: 'Временный ролл',
          composition: 'тест',
          weightGrams: 200,
          priceMinorUnits: 150_000,
          imageSrc: '/images/products/temp.webp',
          imageWidth: 1,
          imageHeight: 1,
        },
      });
      try {
        const { session, order } = await createOrder(
          await pickupBody(prisma, [{ productId: temp.id, quantity: 2 }]),
        );
        await prisma.product.update({ where: { id: temp.id }, data: { priceMinorUnits: 1, name: 'Другое' } });
        await prisma.product.delete({ where: { id: temp.id } });

        const res = await getOrder(order.id, session.token).expect(200);
        expect(res.body.items).toEqual([
          {
            productId: null,
            name: 'Временный ролл',
            weightGrams: 200,
            unitPriceMinorUnits: 150_000,
            quantity: 2,
            lineTotalMinorUnits: 300_000,
          },
        ]);
      } finally {
        await prisma.product.deleteMany({ where: { id: temp.id } });
      }
    });
  });

  describe('единый 404 для всех, кто не владелец', () => {
    it('чужая действующая сессия не видит заказ', async () => {
      const { order } = await createOrder();
      const stranger = await createGuestSession(prisma);
      expectHiddenNotFound(await getOrder(order.id, stranger.token));
    });

    it('без cookie, с битой и с неизвестной cookie — 404, хотя заказ существует', async () => {
      const { order } = await createOrder();
      for (const token of [undefined, 'garbage', '', 'x'.repeat(43)]) {
        expectHiddenNotFound(await getOrder(order.id, token));
      }
    });

    it('сессия-владелец истекла: 404; заказ и сессия в БД остаются', async () => {
      const { session, order } = await createOrder();
      await prisma.guestSession.update({
        where: { id: session.id },
        data: { createdAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) },
      });

      expectHiddenNotFound(await getOrder(order.id, session.token));
      expect(await prisma.order.count({ where: { id: order.id } })).toBe(1);
      expect(await prisma.guestSession.count({ where: { id: session.id } })).toBe(1);
    });

    it('несуществующий UUID и id не в формате UUID — 404, а не 400 или 500', async () => {
      const session = await createGuestSession(prisma);
      for (const id of [randomUUID(), 'abc', '42', "1'%20OR%20'1'='1", '0193b0c27a1b7c3d8e4f0123456789ab']) {
        expectHiddenNotFound(await getOrder(id, session.token));
      }
    });

    it('ответ о чужом существующем заказе неотличим от ответа о несуществующем', async () => {
      const { order } = await createOrder();
      const stranger = await createGuestSession(prisma);
      const foreign = await getOrder(order.id, stranger.token);
      const missing = await getOrder(randomUUID(), stranger.token);
      const pick = (res: request.Response) => ({
        status: res.status,
        body: res.body,
        cacheControl: res.headers['cache-control'],
        contentType: res.headers['content-type'],
        setCookie: res.headers['set-cookie'],
      });
      expect(pick(foreign)).toEqual(pick(missing));
    });

    it('знание id соседнего заказа доступа не даёт', async () => {
      const first = await createOrder();
      const second = await createOrder();
      expect(second.order.number).toBe(first.order.number + 1);
      expectHiddenNotFound(await getOrder(first.order.id, second.session.token));
      expectHiddenNotFound(await getOrder(second.order.id, first.session.token));
    });

    it('чужой сайт не получает CORS-доступа к ответу с cookie', async () => {
      const { session, order } = await createOrder();
      const evil = await getOrder(order.id, session.token).set('Origin', 'https://evil.example').expect(200);
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
      expect(evil.headers['access-control-allow-credentials']).toBeUndefined();

      // Даже разрешённый для чтения каталога origin не получает права читать ответы с cookie
      const allowed = await getOrder(order.id, session.token).set('Origin', 'http://localhost:3000');
      expect(allowed.headers['access-control-allow-credentials']).toBeUndefined();
    });
  });

  describe('Cache-Control вместе с фильтром ошибок', () => {
    afterEach(() => vi.restoreAllMocks());

    it('ошибка сервера при чтении: 500 без подробностей, no-store сохраняется', async () => {
      const { session, order } = await createOrder();
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      vi.spyOn(app.get(OrdersService), 'findForGuest').mockRejectedValueOnce(new Error('db down'));

      const res = await getOrder(order.id, session.token).expect(500);
      expect(res.body).toEqual({ statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' });
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });

    describe('Location в POST /orders', () => {
    it('при создании и при повторе указывает на один и тот же ресурс, доступный владельцу', async () => {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);

      const created = await postOrder(server, { token: session.token, key, body }).expect(201);
      const replay = await postOrder(server, { token: session.token, key, body }).expect(201);

      expect(created.headers.location).toBe(`/orders/${created.body.id}`);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.headers.location).toBe(created.headers.location);

      const read = await request(server)
        .get(created.headers.location)
        .set('Cookie', `${GUEST_SESSION_COOKIE}=${session.token}`)
        .expect(200);
      expect(read.body).toEqual(created.body);
    });

    it('ошибка создания не содержит Location', async () => {
      const session = await createGuestSession(prisma);
      const body = { ...(await pickupBody(prisma)), expectedTotalMinorUnits: 1 };
      const res = await postOrder(server, { token: session.token, body }).expect(409);
      expect(res.headers.location).toBeUndefined();
    });
  });
});

describe('GET /api/orders/:id под префиксом /api (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    app = await createConfiguredApp({ apiPrefix: '/api' });
    prisma = app.get(PrismaService).client;
  });

  afterAll(async () => {
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
    await app.close();
  });

  it('Location с префиксом ведёт на рабочий GET', async () => {
    const session = await createGuestSession(prisma);
    const created = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Content-Type', 'application/json')
      .set('Cookie', `${GUEST_SESSION_COOKIE}=${session.token}`)
      .set('Idempotency-Key', randomUUID())
      .send(JSON.stringify(await pickupBody(prisma)))
      .expect(201);

    expect(created.headers.location).toBe(`/api/orders/${created.body.id}`);
    const read = await request(app.getHttpServer())
      .get(created.headers.location)
      .set('Cookie', `${GUEST_SESSION_COOKIE}=${session.token}`)
      .expect(200);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.body.id).toBe(created.body.id);
  });
});
