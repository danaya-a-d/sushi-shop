import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { hashGuestToken } from '../src/guest-session/guest-token.js';
import { createPrismaClient } from '../src/prisma/create-prisma-client.js';

// Ограничения схемы заказов и гостевых сессий на уровне БД: последняя линия защиты,
// если код приложения допустит ошибку. Работает напрямую с тестовой БД (*_test).
describe('Схема заказов и гостевых сессий (e2e)', () => {
  let prisma: PrismaClient;

  const fingerprint = 'a'.repeat(64);

  const createSession = (token: string = randomUUID()) =>
    prisma.guestSession.create({
      data: {
        tokenHash: hashGuestToken(token),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

  const orderData = (guestSessionId: string | null, overrides: Record<string, unknown> = {}) => ({
    guestSessionId,
    idempotencyKey: randomUUID(),
    requestFingerprint: fingerprint,
    customerName: 'Тест',
    customerPhone: '+77010000000',
    deliveryMethod: 'PICKUP' as const,
    paymentMethod: 'CASH' as const,
    subtotalMinorUnits: 100,
    deliveryFeeMinorUnits: 0,
    totalMinorUnits: 100,
    ...overrides,
  });

  beforeAll(() => {
    prisma = createPrismaClient();
  });

  afterEach(async () => {
    await prisma.order.deleteMany();
    await prisma.guestSession.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('корректный заказ гостя сохраняется', async () => {
    const session = await createSession();
    const order = await prisma.order.create({ data: orderData(session.id) });
    expect(order.guestSessionId).toBe(session.id);
    expect(order.status).toBe('NEW');
    expect(order.paymentStatus).toBe('UNPAID');
  });

  it('заказ без владельца отклоняется (Order_owner_present)', async () => {
    await expect(prisma.order.create({ data: orderData(null) })).rejects.toThrow(
      /Order_owner_present/,
    );
  });

  it('Idempotency-Key уникален глобально, даже для разных сессий', async () => {
    const first = await createSession();
    const second = await createSession();
    const idempotencyKey = randomUUID();
    await prisma.order.create({ data: orderData(first.id, { idempotencyKey }) });
    await expect(
      prisma.order.create({ data: orderData(second.id, { idempotencyKey }) }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('отпечаток запроса — только 64 hex-символа в нижнем регистре', async () => {
    const session = await createSession();
    for (const requestFingerprint of ['A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(63)} `]) {
      await expect(
        prisma.order.create({ data: orderData(session.id, { requestFingerprint }) }),
      ).rejects.toThrow(/Order_requestFingerprint_sha256_hex/);
    }
  });

  it('несуществующая сессия как владелец отклоняется (внешний ключ)', async () => {
    await expect(prisma.order.create({ data: orderData(randomUUID()) })).rejects.toMatchObject({
      code: 'P2003',
    });
  });

  it('хеш токена — только 64 hex-символа в нижнем регистре, и он уникален', async () => {
    await expect(
      prisma.guestSession.create({
        data: { tokenHash: 'not-a-hash'.padEnd(64, 'x'), expiresAt: new Date(Date.now() + 60_000) },
      }),
    ).rejects.toThrow(/GuestSession_tokenHash_sha256_hex/);

    await createSession('same-token');
    await expect(createSession('same-token')).rejects.toMatchObject({ code: 'P2002' });
  });

  it('срок сессии должен быть позже создания', async () => {
    const now = new Date();
    await expect(
      prisma.guestSession.create({
        data: { tokenHash: hashGuestToken('t'), createdAt: now, expiresAt: now },
      }),
    ).rejects.toThrow(/GuestSession_expires_after_created/);
  });

  it('сессию с заказами удалить нельзя (onDelete: Restrict)', async () => {
    const session = await createSession();
    await prisma.order.create({ data: orderData(session.id) });
    await expect(prisma.guestSession.delete({ where: { id: session.id } })).rejects.toMatchObject({
      code: 'P2003',
    });
    expect(await prisma.guestSession.count()).toBe(1);
  });
});
