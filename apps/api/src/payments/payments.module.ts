import { Module } from '@nestjs/common';
import { OrderTransitions } from './order-transitions.service.js';

/**
 * Онлайн-оплата. Этап 8a: модуль переходов статусов и история заказа, без эндпоинтов и без провайдера
 * (клиент банка, начало оплаты и уведомления — этап 8b).
 */
@Module({
  providers: [OrderTransitions],
  exports: [OrderTransitions],
})
export class PaymentsModule {}
