import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * Кто читает заказ покупателя. Сейчас это только гостевая сессия; с аккаунтами появится userId,
 * и ownedBy вернёт «гость ИЛИ пользователь». Доступ администратора сюда не относится: он идёт
 * через отдельные эндпоинты /admin/* с проверкой роли.
 */
export type OrderViewer = { guestSessionId: string };

/**
 * Условие «заказ принадлежит читателю» для запросов к Order (одного заказа и, позже, списка).
 *
 * Возвращает только непустой фильтр. В Prisma `{ guestSessionId: undefined }` означает «без
 * условия», то есть все заказы, поэтому отсутствие владельца — ошибка программы (500), а не
 * запрос без ограничения доступа. Проверка выполняется во время работы, а не только типами:
 * значение может прийти из кода, обходящего типизацию.
 */
export function ownedBy(viewer: OrderViewer): Prisma.OrderWhereInput {
  const guestSessionId: unknown = viewer?.guestSessionId;
  if (typeof guestSessionId !== 'string' || guestSessionId.trim() === '') {
    throw new Error('Order access filter requires an owner: refusing to query orders without one');
  }
  return { guestSessionId };
}

const uuidSchema = z.uuid();

/** UUID в нижнем регистре или null, если значение не UUID. */
export function parseUuid(value: string | undefined): string | null {
  const parsed = uuidSchema.safeParse(value?.trim());
  return parsed.success ? parsed.data.toLowerCase() : null;
}
