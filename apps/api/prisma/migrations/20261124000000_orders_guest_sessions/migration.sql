-- Гостевые сессии и поля заказа для владения и идемпотентности (этапы 2–4 заказов).
-- Только добавления: существующие таблицы и данные не меняются, текущий код со схемой совместим.
--
-- ВАЖНО: в "Order" добавляются обязательные idempotencyKey и requestFingerprint, а владелец заказа
-- обязателен (CHECK). Для уже существующих заказов честных значений нет, поэтому при наличии
-- строк миграция останавливается. Данные не удаляются и не заполняются выдуманными значениями:
-- такой случай требует отдельной стратегии миграции.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Order") THEN
    RAISE EXCEPTION 'В таблице "Order" уже есть заказы: для них нет владельца, Idempotency-Key и отпечатка запроса. Нужна отдельная стратегия миграции, данные не изменены.';
  END IF;
END $$;

-- CreateTable
CREATE TABLE "GuestSession" (
    "id" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuestSession_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "guestSessionId" UUID,
ADD COLUMN     "idempotencyKey" UUID NOT NULL,
ADD COLUMN     "requestFingerprint" CHAR(64) NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "GuestSession_tokenHash_key" ON "GuestSession"("tokenHash");

-- CreateIndex
CREATE INDEX "GuestSession_expiresAt_idx" ON "GuestSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_idempotencyKey_key" ON "Order"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Order_guestSessionId_createdAt_idx" ON "Order"("guestSessionId", "createdAt");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_guestSessionId_fkey" FOREIGN KEY ("guestSessionId") REFERENCES "GuestSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CHECK-ограничения (Prisma не умеет их описывать в schema.prisma, поэтому добавлены вручную)

-- В БД хранится только SHA-256 токена в hex
ALTER TABLE "GuestSession" ADD CONSTRAINT "GuestSession_tokenHash_sha256_hex" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "GuestSession" ADD CONSTRAINT "GuestSession_expires_after_created" CHECK ("expiresAt" > "createdAt");

-- У заказа всегда есть владелец. С аккаунтами условие станет
-- ("guestSessionId" IS NOT NULL OR "userId" IS NOT NULL)
ALTER TABLE "Order" ADD CONSTRAINT "Order_owner_present" CHECK ("guestSessionId" IS NOT NULL);

ALTER TABLE "Order" ADD CONSTRAINT "Order_requestFingerprint_sha256_hex" CHECK ("requestFingerprint" ~ '^[0-9a-f]{64}$');
