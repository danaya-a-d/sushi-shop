import type { Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  planOrderPurge,
  purgeOldOrders,
  retentionCutoff,
} from '../prisma/order-retention.js';
import { PaymentStatus, type PrismaClient } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createConfiguredApp } from './support/create-app.js';
import { createGuestSession, pickupBody, postOrder } from './support/orders.js';

// Ручное удаление старых демонстрационных заказов (prisma/purge-orders.ts): удаляются только заказы старше
// срока и истёкшие гостевые сессии, у которых заказов не осталось.
describe('order retention (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let server: Server;
  const previousOrigins = process.env.WEB_ORIGINS;
  const DAY = 24 * 60 * 60 * 1000;

  beforeAll(async () => {
    process.env.WEB_ORIGINS = 'http://localhost:3000';
    app = await createConfiguredApp({ apiPrefix: '' });
    prisma = app.get(PrismaService).client;
    server = app.getHttpServer();
  });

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

  /** Заказ через API, затем дата создания сдвигается в прошлое. */
  async function orderAgedDays(token: string, days: number): Promise<string> {
    const res = await postOrder(server, { token, body: await pickupBody(prisma) }).expect(201);
    const id = (res.body as { id: string }).id;
    await prisma.order.update({ where: { id }, data: { createdAt: new Date(Date.now() - days * DAY) } });
    return id;
  }

  /** Срок сессии истёк: API её больше не принимает (создана раньше, чем истекла, как требует CHECK). */
  const expire = (id: string) =>
    prisma.guestSession.update({
      where: { id },
      data: { createdAt: new Date(Date.now() - 60 * DAY), expiresAt: new Date(Date.now() - DAY) },
    });

  it('удаляет заказы старше срока с позициями; свежие заказы и действующие сессии остаются', async () => {
    const active = await createGuestSession(prisma);
    const oldOrder = await orderAgedDays(active.token, 31);
    const freshOrder = await orderAgedDays(active.token, 1);

    const expiredOld = await createGuestSession(prisma);
    await orderAgedDays(expiredOld.token, 40);
    await expire(expiredOld.id);

    const expiredMixed = await createGuestSession(prisma);
    await orderAgedDays(expiredMixed.token, 40);
    const recentInExpired = await orderAgedDays(expiredMixed.token, 5);
    await expire(expiredMixed.id);

    const expiredEmpty = await createGuestSession(prisma);
    await expire(expiredEmpty.id);

    const plan = await planOrderPurge(prisma, 30);
    expect(plan).toMatchObject({ orders: 3, guestSessions: 2 });
    // предварительный просмотр ничего не удаляет
    expect(await prisma.order.count()).toBe(5);

    const result = await purgeOldOrders(prisma, 30);
    expect(result).toMatchObject({ orders: 3, guestSessions: 2 });

    const orders = await prisma.order.findMany({ select: { id: true } });
    expect(orders.map((order) => order.id).sort()).toEqual([freshOrder, recentInExpired].sort());
    expect(await prisma.orderItem.count({ where: { orderId: oldOrder } })).toBe(0);

    const sessions = await prisma.guestSession.findMany({ select: { id: true } });
    expect(sessions.map((session) => session.id).sort()).toEqual([active.id, expiredMixed.id].sort());
  });

  it('не удаляет заказы с движением денег: оплаченные, ожидающие оплаты и возвращённые', async () => {
    const session = await createGuestSession(prisma);
    const unpaid = await orderAgedDays(session.token, 60);
    const kept: string[] = [];
    for (const paymentStatus of [PaymentStatus.PAID, PaymentStatus.PENDING, PaymentStatus.REFUNDED]) {
      const id = await orderAgedDays(session.token, 60);
      await prisma.order.update({ where: { id }, data: { paymentStatus } });
      kept.push(id);
    }
    await expire(session.id);

    expect(await planOrderPurge(prisma, 30)).toMatchObject({ orders: 1, guestSessions: 0 });
    expect(await purgeOldOrders(prisma, 30)).toMatchObject({ orders: 1, guestSessions: 0 });

    const orders = await prisma.order.findMany({ select: { id: true } });
    expect(orders.map((order) => order.id).sort()).toEqual(kept.sort());
    expect(orders.map((order) => order.id)).not.toContain(unpaid);
    // сессия остаётся: в ней есть сохранённые заказы (и удалить её не дал бы внешний ключ)
    expect(await prisma.guestSession.count({ where: { id: session.id } })).toBe(1);
  });

  it('повторный запуск ничего не удаляет', async () => {
    const session = await createGuestSession(prisma);
    await orderAgedDays(session.token, 60);

    expect(await purgeOldOrders(prisma, 30)).toMatchObject({ orders: 1, guestSessions: 0 });
    expect(await purgeOldOrders(prisma, 30)).toMatchObject({ orders: 0, guestSessions: 0 });
  });

  it('срок хранения — целое число дней не меньше 1', () => {
    for (const days of [0, -1, 1.5, Number.NaN]) {
      expect(() => retentionCutoff(days)).toThrow('не меньше 1');
    }
    const now = new Date('2026-12-01T00:00:00Z');
    expect(retentionCutoff(30, now).toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });
});
