import { Module } from '@nestjs/common';
import { GuestSessionController } from './guest-session.controller.js';
import { GuestSessionService } from './guest-session.service.js';

@Module({
  controllers: [GuestSessionController],
  providers: [GuestSessionService],
  // Заказы проверяют владельца через сервис сессий
  exports: [GuestSessionService],
})
export class GuestSessionModule {}
