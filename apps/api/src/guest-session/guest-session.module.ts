import { Module } from '@nestjs/common';
import { GuestSessionController } from './guest-session.controller.js';
import { GuestSessionService } from './guest-session.service.js';

@Module({
  controllers: [GuestSessionController],
  providers: [GuestSessionService],
  // Сервис понадобится заказам: проверка владельца при создании и чтении
  exports: [GuestSessionService],
})
export class GuestSessionModule {}
