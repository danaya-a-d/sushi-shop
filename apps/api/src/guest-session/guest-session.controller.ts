import { Controller, Header, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  GUEST_SESSION_COOKIE,
  guestSessionCookieOptions,
  parseCookieSecure,
  readGuestToken,
} from './guest-session-cookie.js';
import { GuestSessionService } from './guest-session.service.js';

@Controller('guest-session')
export class GuestSessionController {
  private readonly secureCookie = parseCookieSecure();

  constructor(private readonly guestSessions: GuestSessionService) {}

  /**
   * Обеспечивает гостевую сессию перед оформлением заказа: подтверждает текущую или создаёт
   * новую и (пере)устанавливает cookie. Вызывается до POST /orders, чтобы потерянный ответ
   * на создание заказа не лишил клиента cookie, доказывающей владение заказом.
   */
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  async ensure(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const now = new Date();
    const session = await this.guestSessions.ensure(readGuestToken(request), now);
    response.cookie(
      GUEST_SESSION_COOKIE,
      session.token,
      guestSessionCookieOptions(session.expiresAt, now, this.secureCookie),
    );
  }
}
