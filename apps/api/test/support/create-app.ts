import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { configureApp, nestAppOptions } from '../../src/app.setup.js';

/**
 * Приложение для e2e-тестов, собранное так же, как в main.ts: те же опции создания
 * и та же настройка (парсер тела, префикс, CORS).
 */
export async function createConfiguredApp(
  options: { apiPrefix?: string } = {},
): Promise<NestExpressApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app =
    moduleRef.createNestApplication<NestExpressApplication>(nestAppOptions);
  configureApp(app, options);
  await app.init();
  return app;
}
