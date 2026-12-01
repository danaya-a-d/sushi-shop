import { Controller, Get, Header } from '@nestjs/common';
import {
  type CheckoutOptionsResponse,
  getCheckoutOptions,
} from './checkout-options.js';

/**
 * CDN (s-maxage) держит ответ до минуты, браузер каждый раз перепроверяет его (max-age=0).
 * Кэш CDN на Vercel привязан к деплою, поэтому новый тариф виден сразу после деплоя.
 * Устаревший тариф всё равно не попадёт в заказ: сервер пересчитывает сумму сам.
 */
export const CHECKOUT_OPTIONS_CACHE_CONTROL = 'public, max-age=0, s-maxage=60';

@Controller('checkout')
export class CheckoutController {
  /** GET /checkout/options — тарифы доставки, способы оплаты, валюта и лимит суммы заказа */
  @Get('options')
  @Header('Cache-Control', CHECKOUT_OPTIONS_CACHE_CONTROL)
  getOptions(): CheckoutOptionsResponse {
    return getCheckoutOptions();
  }
}
