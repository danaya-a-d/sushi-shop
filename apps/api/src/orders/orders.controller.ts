import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { parseOrThrow } from '../common/validation.js';
import {
  GUEST_SESSION_COOKIE,
  guestSessionCookieOptions,
  parseCookieSecure,
  readGuestToken,
} from '../guest-session/guest-session-cookie.js';
import { isWellFormedGuestToken } from '../guest-session/guest-token.js';
import { createOrderSchema, parseIdempotencyKey } from './create-order.schema.js';
import { orderErrors } from './order-errors.js';
import { orderRequestFingerprint } from './order-fingerprint.js';
import { type OrderResponse, toOrderResponse } from './order.mapper.js';
import { OrdersService } from './orders.service.js';

export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

@Controller('orders')
export class OrdersController {
  private readonly secureCookie = parseCookieSecure();

  constructor(private readonly orders: OrdersService) {}

  /**
   * POST /orders — создание заказа гостем. Проверки без БД идут первыми: формат cookie (401),
   * Idempotency-Key (400), тело (400). Остальное — в транзакции сервиса.
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Body() body: unknown,
  ): Promise<OrderResponse> {
    const now = new Date();

    const guestToken = readGuestToken(request);
    if (!isWellFormedGuestToken(guestToken)) throw orderErrors.guestSessionRequired();

    const idempotencyKey = parseIdempotencyKey(idempotencyKeyHeader);
    if (!idempotencyKey.ok) {
      throw idempotencyKey.reason === 'missing'
        ? orderErrors.idempotencyKeyRequired()
        : orderErrors.invalidIdempotencyKey();
    }

    const input = parseOrThrow(createOrderSchema, body);

    const result = await this.orders.create({
      guestToken,
      idempotencyKey: idempotencyKey.key,
      input,
      fingerprint: orderRequestFingerprint(input),
      now,
    });

    // Cookie выставляется и при повторе (с текущим сроком сессии): если ответ на первый запрос
    // потерялся, браузер всё равно получит актуальную cookie
    response.cookie(
      GUEST_SESSION_COOKIE,
      guestToken,
      guestSessionCookieOptions(result.sessionExpiresAt, now, this.secureCookie),
    );
    if (result.replayed) response.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
    return toOrderResponse(result.order);
  }
}
