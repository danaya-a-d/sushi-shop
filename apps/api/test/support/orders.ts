import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { getDeliveryFeeMinorUnits } from '../../src/checkout/checkout-options.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { GUEST_SESSION_COOKIE } from '../../src/guest-session/guest-session-cookie.js';
import { GUEST_SESSION_TTL_MS } from '../../src/guest-session/guest-session.service.js';
import { generateGuestToken, hashGuestToken } from '../../src/guest-session/guest-token.js';

export type OrderItemInput = { productId: string; quantity: number };

export type OrderBody = {
  customer: { name: string; phone: string };
  delivery:
    | { method: 'pickup' }
    | {
        method: 'courier';
        address: {
          street: string;
          house: string;
          apartment?: string | null;
          floor?: string | null;
          intercom?: string | null;
        };
      };
  paymentMethod: 'cash' | 'card_on_delivery';
  comment?: string | null;
  items: OrderItemInput[];
  expectedTotalMinorUnits: number;
};

/** Гостевая сессия прямо в БД: токен для cookie и id строки. */
export async function createGuestSession(
  prisma: PrismaClient,
  { expiresInMs = GUEST_SESSION_TTL_MS }: { expiresInMs?: number } = {},
): Promise<{ token: string; id: string; expiresAt: Date }> {
  const token = generateGuestToken();
  const now = Date.now();
  const createdAt = new Date(Math.min(now, now + expiresInMs - 1000));
  const session = await prisma.guestSession.create({
    data: { tokenHash: hashGuestToken(token), createdAt, expiresAt: new Date(now + expiresInMs) },
  });
  return { token, id: session.id, expiresAt: session.expiresAt };
}

/** Сумма заказа по текущим ценам из БД — то, что показал бы клиенту frontend. */
export async function expectedTotal(
  prisma: PrismaClient,
  items: OrderItemInput[],
  method: 'pickup' | 'courier',
): Promise<number> {
  const products = await prisma.product.findMany({
    where: { id: { in: items.map((item) => item.productId) } },
  });
  const prices = new Map(products.map((product) => [product.id, product.priceMinorUnits]));
  const subtotal = items.reduce((sum, item) => sum + (prices.get(item.productId) ?? 0) * item.quantity, 0);
  return subtotal + getDeliveryFeeMinorUnits(method === 'courier' ? 'COURIER' : 'PICKUP');
}

export async function pickupBody(
  prisma: PrismaClient,
  items: OrderItemInput[] = [{ productId: '1', quantity: 2 }],
): Promise<OrderBody> {
  return {
    customer: { name: 'Айгерим Сапарова', phone: '+7 701 123-45-67' },
    delivery: { method: 'pickup' },
    paymentMethod: 'cash',
    items,
    expectedTotalMinorUnits: await expectedTotal(prisma, items, 'pickup'),
  };
}

export async function courierBody(
  prisma: PrismaClient,
  items: OrderItemInput[] = [
    { productId: '3', quantity: 2 },
    { productId: '1', quantity: 1 },
  ],
): Promise<OrderBody> {
  return {
    customer: { name: 'Ерлан Нурланов', phone: '87011234567' },
    delivery: {
      method: 'courier',
      address: { street: 'Абая', house: '10', apartment: '5', floor: '2', intercom: null },
    },
    paymentMethod: 'card_on_delivery',
    comment: 'Без васаби',
    items,
    expectedTotalMinorUnits: await expectedTotal(prisma, items, 'courier'),
  };
}

/** POST /orders с cookie сессии и ключом (null — без заголовка). */
export function postOrder(
  server: Server,
  {
    token,
    key = randomUUID(),
    body,
  }: { token?: string; key?: string | null; body: unknown },
): request.Test {
  let req = request(server).post('/orders').set('Content-Type', 'application/json');
  if (token !== undefined) req = req.set('Cookie', `${GUEST_SESSION_COOKIE}=${token}`);
  if (key !== null) req = req.set('Idempotency-Key', key);
  return req.send(JSON.stringify(body));
}

/** Значение и атрибуты cookie гостевой сессии из ответа. */
export function guestCookie(res: request.Response): { value: string; maxAge: number; raw: string } | undefined {
  const header = res.headers['set-cookie'] as unknown as string[] | undefined;
  const raw = header?.find((cookie) => cookie.startsWith(`${GUEST_SESSION_COOKIE}=`));
  if (!raw) return undefined;
  const value = raw.slice(GUEST_SESSION_COOKIE.length + 1).split(';')[0];
  const maxAge = Number(/Max-Age=(\d+)/.exec(raw)?.[1]);
  return { value, maxAge, raw };
}
