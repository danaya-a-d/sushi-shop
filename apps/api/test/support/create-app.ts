import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { configureApp, nestAppOptions } from '../../src/app.setup.js';

/**
 * Приложение для e2e-тестов, собранное так же, как в main.ts: те же опции создания
 * и та же настройка (парсер тела, префикс, CORS). Префикс по умолчанию пустой и не берётся
 * из окружения: локальный .env задаёт API_PREFIX=/api для разработки, а тесты не должны от него зависеть.
 */
export async function createConfiguredApp(
  options: { apiPrefix?: string } = {},
): Promise<NestExpressApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app =
    moduleRef.createNestApplication<NestExpressApplication>(nestAppOptions);
  configureApp(app, { apiPrefix: options.apiPrefix ?? '' });
  await app.init();
  return app;
}
