import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type request from 'supertest';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { ORDER_RATE_LIMIT, OrdersService } from '../src/orders/orders.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';
import { createGuestSession, pickupBody, postOrder } from './support/orders.js';

/**
 * Настоящие параллельные HTTP-запросы к одному процессу с общим пулом соединений
 * (как несколько одновременных запросов к одному экземпляру функции на Vercel).
 * Каждый сценарий повторяется несколько раз: гонка, проявляющаяся изредка, тоже должна ловиться.
 */
const PARALLEL = 10;
const ROUNDS = 5;

describe('POST /orders: конкурентные запросы (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let server: Server;

  beforeAll(async () => {
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService).client;
    server = app.getHttpServer();
    // Сервер слушает порт заранее: supertest не должен запускать его заново для каждого запроса
    await new Promise<void>((resolve) => server.listen(0, resolve));
  });

  // Заказы удаляются и после файла: сессию с заказами удалить нельзя (onDelete: Restrict),
  // а другие e2e-файлы очищают таблицу сессий
  const cleanUp = async () => {
    // OrderItem удаляются каскадом
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
  };

  beforeEach(cleanUp);

  afterAll(async () => {
    await cleanUp();
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const statuses = (responses: request.Response[]) =>
    responses.map((res) => res.status).sort((a, b) => a - b);

  it(`${PARALLEL} одинаковых запросов одной сессии с одним ключом: один заказ, остальные — повторы`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const body = await pickupBody(prisma);

      const responses = await Promise.all(
        Array.from({ length: PARALLEL }, () => postOrder(server, { token: session.token, key, body })),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(201));
      expect(new Set(responses.map((res) => res.body.id)).size).toBe(1);
      expect(responses.filter((res) => res.headers['idempotent-replayed'] === 'true')).toHaveLength(PARALLEL - 1);
      expect(await prisma.order.count({ where: { idempotencyKey: key } })).toBe(1);
    }
  });

  it('один ключ с разными телами в одной сессии: ровно один заказ, остальные — 422', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const session = await createGuestSession(prisma);
      const key = randomUUID();
      const bodies = await Promise.all(
        Array.from({ length: PARALLEL }, (_, index) =>
          pickupBody(prisma, [{ productId: String((index % 8) + 1), quantity: index + 1 }]),
        ),
      );

      const responses = await Promise.all(
        bodies.map((body) => postOrder(server, { token: session.token, key, body })),
      );

      expect(statuses(responses)).toEqual([201, ...Array(PARALLEL - 1).fill(422)]);
      for (const res of responses.filter((item) => item.status === 422)) {
        expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      }
      expect(await prisma.order.count()).toBe(round + 1);
    }
  });

  it('один ключ из разных сессий: один заказ, остальные — 422 (через уникальный индекс)', async () => {
    const service = app.get(OrdersService);
    // resolveKeyConflict вызывается только после P2002 по Order_idempotencyKey_key
    const conflictResolution = vi.spyOn(
      service as unknown as { resolveKeyConflict: (...args: unknown[]) => Promise<unknown> },
      'resolveKeyConflict',
    );

    for (let round = 0; round < ROUNDS; round++) {
      const sessions = await Promise.all(
        Array.from({ length: PARALLEL }, () => createGuestSession(prisma)),
      );
      const key = randomUUID();
      const body = await pickupBody(prisma);

      const responses = await Promise.all(
        sessions.map((session) => postOrder(server, { token: session.token, key, body })),
      );

      expect(statuses(responses)).toEqual([201, ...Array(PARALLEL - 1).fill(422)]);
      const created = responses.find((res) => res.status === 201);
      const stored = await prisma.order.findMany({ where: { idempotencyKey: key } });
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe(created?.body.id);
    }

    // Сессии не блокируют друг друга, поэтому гонка доходила до уникального индекса
    expect(conflictResolution).toHaveBeenCalled();
  });

  it(`${PARALLEL} разных заказов одной сессии: ровно ${ORDER_RATE_LIMIT.maxOrders} созданы, остальные — 429`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const session = await createGuestSession(prisma);
      const body = await pickupBody(prisma);

      const responses = await Promise.all(
        Array.from({ length: PARALLEL }, () => postOrder(server, { token: session.token, body })),
      );

      expect(statuses(responses)).toEqual([
        ...Array(ORDER_RATE_LIMIT.maxOrders).fill(201),
        ...Array(PARALLEL - ORDER_RATE_LIMIT.maxOrders).fill(429),
      ]);
      expect(await prisma.order.count({ where: { guestSessionId: session.id } })).toBe(
        ORDER_RATE_LIMIT.maxOrders,
      );
    }
  });

  it('параллельные заказы разных сессий не мешают друг другу', async () => {
    const sessions = await Promise.all(Array.from({ length: PARALLEL }, () => createGuestSession(prisma)));
    const body = await pickupBody(prisma);
    const responses = await Promise.all(
      sessions.map((session) => postOrder(server, { token: session.token, body })),
    );
    expect(statuses(responses)).toEqual(Array(PARALLEL).fill(201));
    // Номера заказов уникальны
    expect(new Set(responses.map((res) => res.body.number)).size).toBe(PARALLEL);
  });
});
