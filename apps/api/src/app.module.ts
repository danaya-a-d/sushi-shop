import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { CheckoutModule } from './checkout/checkout.module.js';
import { ApiExceptionFilter } from './common/api-exception.filter.js';
import { GuestSessionModule } from './guest-session/guest-session.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [PrismaModule, CatalogModule, CheckoutModule, GuestSessionModule, OrdersModule, PaymentsModule],
  controllers: [AppController],
  providers: [
    AppService,
    // Через модуль, а не useGlobalFilters: фильтр работает и в e2e-тестах без configureApp
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
