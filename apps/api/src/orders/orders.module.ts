import { Module } from '@nestjs/common';
import { GuestSessionModule } from '../guest-session/guest-session.module.js';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';

@Module({
  imports: [GuestSessionModule],
  controllers: [OrdersController],
  providers: [OrdersService],
})
export class OrdersModule {}
