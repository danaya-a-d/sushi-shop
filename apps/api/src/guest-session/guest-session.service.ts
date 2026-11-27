import { Injectable } from '@nestjs/common';
import type { GuestSession, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { generateGuestToken, hashGuestToken, isWellFormedGuestToken } from './guest-token.js';

/** Срок жизни сессии: 7 дней от создания или от последнего успешного заказа. */
export const GUEST_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type EnsuredGuestSession = {
  /** Токен для cookie: прежний, если сессия действует, или новый */
  token: string;
  expiresAt: Date;
  created: boolean;
};

@Injectable()
export class GuestSessionService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Действующая сессия по токену из cookie или null. Битый токен в БД не ищется;
   * просроченная сессия не принимается, но и не удаляется (политика хранения — отдельно).
   */
  async findActive(token: string | undefined, now = new Date()): Promise<GuestSession | null> {
    if (!isWellFormedGuestToken(token)) return null;
    const session = await this.prisma.client.guestSession.findUnique({
      where: { tokenHash: hashGuestToken(token) },
    });
    return session && session.expiresAt > now ? session : null;
  }

  /** Подтверждает действующую сессию или создаёт новую, если cookie нет, она неизвестна или истекла. */
  async ensure(token: string | undefined, now = new Date()): Promise<EnsuredGuestSession> {
    const existing = await this.findActive(token, now);
    if (existing && token !== undefined) {
      return { token, expiresAt: existing.expiresAt, created: false };
    }

    const newToken = generateGuestToken();
    const expiresAt = new Date(now.getTime() + GUEST_SESSION_TTL_MS);
    await this.prisma.client.guestSession.create({
      data: { tokenHash: hashGuestToken(newToken), createdAt: now, expiresAt },
    });
    return { token: newToken, expiresAt, created: true };
  }

  /**
   * Действующая сессия внутри транзакции, с блокировкой строки (SELECT … FOR UPDATE) до конца
   * транзакции. Запросы одной сессии так выполняются по очереди: проверки идемпотентности и лимита
   * заказов видят результат предыдущего запроса. Просроченная сессия — null (блокировка всё равно
   * снимется при откате транзакции).
   */
  async lockActive(
    tx: Prisma.TransactionClient,
    token: string,
    now: Date,
  ): Promise<GuestSession | null> {
    if (!isWellFormedGuestToken(token)) return null;
    const tokenHash = hashGuestToken(token);
    // Prisma не умеет FOR UPDATE; параметр передаётся отдельно, не подставляется в текст SQL
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "GuestSession" WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
    if (locked.length === 0) return null;
    const session = await tx.guestSession.findUnique({ where: { tokenHash } });
    return session && session.expiresAt > now ? session : null;
  }

  /** Продлевает сессию после успешного заказа (вызывается в той же транзакции). Срок не сокращается. */
  async extend(
    tx: Prisma.TransactionClient,
    session: Pick<GuestSession, 'id' | 'expiresAt'>,
    now: Date,
  ): Promise<Date> {
    const expiresAt = new Date(
      Math.max(session.expiresAt.getTime(), now.getTime() + GUEST_SESSION_TTL_MS),
    );
    await tx.guestSession.update({ where: { id: session.id }, data: { expiresAt } });
    return expiresAt;
  }
}
