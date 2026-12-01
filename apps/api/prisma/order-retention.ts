import {
  PaymentMethod,
  PaymentStatus,
  type Prisma,
  type PrismaClient,
} from '../src/generated/prisma/client.js';

// Срок хранения демонстрационных заказов (docs/orders-architecture.md, «Personal data and demo orders»).
// Магазин демонстрационный: заказы не выполняются, а имя, телефон и адрес в них — персональные данные.
// Старые заказы удаляет владелец ручной командой (prisma/purge-orders.ts), расписания нет.

/** Установленный срок хранения; удаление ручное, поэтому заказ может храниться дольше до следующего запуска. */
export const DEFAULT_ORDER_RETENTION_DAYS = 30;

export type OrderRetentionPlan = {
  /** Заказы, созданные раньше этого момента, удаляются */
  cutoff: Date;
  orders: number;
  /** Истёкшие гостевые сессии, у которых не останется заказов */
  guestSessions: number;
};

export function retentionCutoff(olderThanDays: number, now: Date = new Date()): Date {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
    throw new Error('Срок хранения — целое число дней, не меньше 1');
  }
  return new Date(now.getTime() - olderThanDays * 24 * 60 * 60 * 1000);
}

/**
 * Заказы, которые можно удалить: старше границы и без денег — способ оплаты при получении и оплаты не было.
 * Способы оплаты перечислены явно, а не исключаются: заказы с онлайн-оплатой (этап 8) и любым платёжным
 * статусом, кроме UNPAID (PENDING, PAID, REFUNDED…), команда не удалит, пока это правило не пересмотрят.
 */
function removableOrders(cutoff: Date): Prisma.OrderWhereInput {
  return {
    createdAt: { lt: cutoff },
    paymentStatus: PaymentStatus.UNPAID,
    paymentMethod: { in: [PaymentMethod.CASH, PaymentMethod.CARD_ON_DELIVERY] },
  };
}

/**
 * Сессии, которые можно удалить: срок истёк (API их уже не принимает, новых заказов в них не будет)
 * и все их заказы удаляются вместе с ними. Действующие сессии не трогаются:
 * покупатель может ещё оформлять заказы в них.
 */
function removableSessions(cutoff: Date, now: Date): Prisma.GuestSessionWhereInput {
  return { expiresAt: { lt: now }, orders: { every: removableOrders(cutoff) } };
}

/** Что удалит purgeOldOrders, без изменений в БД. */
export async function planOrderPurge(
  prisma: PrismaClient,
  olderThanDays: number,
  now: Date = new Date(),
): Promise<OrderRetentionPlan> {
  const cutoff = retentionCutoff(olderThanDays, now);
  const [orders, guestSessions] = await Promise.all([
    prisma.order.count({ where: removableOrders(cutoff) }),
    prisma.guestSession.count({ where: removableSessions(cutoff, now) }),
  ]);
  return { cutoff, orders, guestSessions };
}

/**
 * Удаляет неоплаченные заказы старше срока (позиции — каскадом) и истёкшие гостевые сессии без оставшихся заказов.
 * Одна транзакция: заказы удаляются первыми, потому что сессию с заказами удалить нельзя (onDelete: Restrict).
 */
export async function purgeOldOrders(
  prisma: PrismaClient,
  olderThanDays: number,
  now: Date = new Date(),
): Promise<OrderRetentionPlan> {
  const cutoff = retentionCutoff(olderThanDays, now);
  return prisma.$transaction(async (tx) => {
    const orders = await tx.order.deleteMany({ where: removableOrders(cutoff) });
    const guestSessions = await tx.guestSession.deleteMany({ where: removableSessions(cutoff, now) });
    return { cutoff, orders: orders.count, guestSessions: guestSessions.count };
  });
}
