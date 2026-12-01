import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../common/api-error.js';

/** Ошибки POST /orders из контракта API (docs/orders-architecture.md). */
export const orderErrors = {
  idempotencyKeyRequired: () =>
    new ApiException(
      HttpStatus.BAD_REQUEST,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Idempotency-Key header is required',
    ),

  invalidIdempotencyKey: () =>
    new ApiException(
      HttpStatus.BAD_REQUEST,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key header must be a UUID',
    ),

  /** Нет cookie, она битая, неизвестная или просроченная: причина не уточняется */
  guestSessionRequired: () =>
    new ApiException(
      HttpStatus.UNAUTHORIZED,
      'GUEST_SESSION_REQUIRED',
      'A valid guest session is required, call POST /guest-session first',
    ),

  /**
   * Заказа нет, он чужой или читатель без действующей сессии: ответ одинаковый,
   * чтобы по нему нельзя было узнать, существует ли заказ
   */
  orderNotFound: () => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Order not found'),

  /** Ключ уже занят заказом с другим содержимым или другого владельца; о том заказе ничего не сообщается */
  idempotencyKeyReused: () =>
    new ApiException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used for a different request',
    ),

  rateLimited: (retryAfterSeconds: number) =>
    new ApiException(
      HttpStatus.TOO_MANY_REQUESTS,
      'ORDER_RATE_LIMITED',
      'Too many orders, try again later',
      { retryAfterSeconds },
    ),

  /** id только из самого запроса: о других товарах ничего не раскрывается */
  productsUnavailable: (productIds: string[]) =>
    new ApiException(
      HttpStatus.CONFLICT,
      'PRODUCTS_UNAVAILABLE',
      'Some products are not available',
      { details: { productIds } },
    ),

  cartChanged: (totalMinorUnits: number) =>
    new ApiException(
      HttpStatus.CONFLICT,
      'CART_CHANGED',
      'Order total has changed, review the cart',
      { details: { totalMinorUnits } },
    ),

  totalLimitExceeded: (maxTotalMinorUnits: number) =>
    new ApiException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'ORDER_TOTAL_LIMIT_EXCEEDED',
      'Order total exceeds the limit',
      { details: { maxTotalMinorUnits } },
    ),

  /**
   * Временная ошибка БД (тайм-аут блокировки или транзакции, обрыв соединения): транзакция
   * откатилась, заказ не создан. Повтор с тем же Idempotency-Key безопасен.
   */
  temporarilyUnavailable: (cause: unknown) =>
    new ApiException(
      HttpStatus.SERVICE_UNAVAILABLE,
      'SERVICE_UNAVAILABLE',
      'Service temporarily unavailable, retry the request with the same Idempotency-Key',
      { retryAfterSeconds: 1, cause },
    ),
};
