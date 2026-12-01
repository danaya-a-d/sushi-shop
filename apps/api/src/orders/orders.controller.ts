import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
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
import { parseUuid } from './order-access.js';
import { orderErrors } from './order-errors.js';
import { orderRequestFingerprint } from './order-fingerprint.js';
import { type OrderResponse, toOrderResponse } from './order.mapper.js';
import { OrdersService } from './orders.service.js';

export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

/**
 * Адрес созданного заказа для Location: путь текущего запроса (/api/orders на Vercel и локально,
 * где rewrite Next.js не меняет путь) плюс id. Query-строка не переносится.
 */
export function orderLocation(request: Request, orderId: string): string {
  const collectionPath = request.originalUrl.split('?')[0].replace(/\/+$/, '');
  return `${collectionPath}/${encodeURIComponent(orderId)}`;
}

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
    // И для нового заказа, и для повтора: один и тот же ресурс
    response.setHeader('Location', orderLocation(request, result.order.id));
    if (result.replayed) response.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
    return toOrderResponse(result.order);
  }

  /**
   * GET /orders/:id — заказ владельца действующей гостевой сессии.
   * Нет заказа, чужой заказ, id не UUID, нет cookie или сессия истекла — один и тот же 404.
   * Cache-Control выставляется до любых проверок, поэтому есть и у 404 (фильтр ошибок заголовки
   * ответа не сбрасывает). Cookie не выставляется, срок сессии не продлевается.
   */
  @Get(':id')
  async findOne(
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OrderResponse> {
    response.setHeader('Cache-Control', 'no-store');

    // Не UUID — заказа быть не может; в БД такое значение не передаётся (иначе ошибка типа uuid → 500)
    const orderId = parseUuid(id);
    if (orderId === null) throw orderErrors.orderNotFound();

    const guestToken = readGuestToken(request);
    if (!isWellFormedGuestToken(guestToken)) throw orderErrors.orderNotFound();

    const order = await this.orders.findForGuest(orderId, guestToken, new Date());
    if (!order) throw orderErrors.orderNotFound();
    return toOrderResponse(order);
  }
}
