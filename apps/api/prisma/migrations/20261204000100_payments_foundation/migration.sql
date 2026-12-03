-- Этап 8a: таблицы онлайн-оплаты и история заказа (см. docs/orders-architecture.md, "Requirements for the
-- payment stage"). Только добавления: существующие таблицы получают nullable-колонки, данные не меняются,
-- текущий код со схемой совместим.

-- CreateEnum
CREATE TYPE "PaymentProvider" AS ENUM ('HALYK');

-- CreateEnum
CREATE TYPE "PaymentAttemptStatus" AS ENUM ('PENDING', 'AUTHORIZED', 'CHARGED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PaymentOperationType" AS ENUM ('CHARGE', 'CANCEL', 'REFUND');

-- CreateEnum
CREATE TYPE "PaymentOperationStatus" AS ENUM ('REQUESTED', 'SUCCEEDED', 'FAILED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "PaymentWebhookResult" AS ENUM ('PROCESSED', 'REJECTED', 'FAILED');

-- CreateEnum
CREATE TYPE "OrderEventSubject" AS ENUM ('ORDER', 'ORDER_PAYMENT', 'PAYMENT_ATTEMPT', 'PAYMENT_OPERATION');

-- CreateEnum
CREATE TYPE "OrderEventOutcome" AS ENUM ('APPLIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OrderEventSource" AS ENUM ('SYSTEM', 'CUSTOMER', 'NOTIFICATION', 'RECONCILIATION', 'ADMIN');
-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "paymentDueAt" TIMESTAMP(3),
ADD COLUMN     "paymentFinalizedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "status" "PaymentAttemptStatus" NOT NULL DEFAULT 'PENDING',
    "invoiceId" CHAR(15) NOT NULL,
    "amountMinorUnits" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "secretHashDigest" CHAR(64) NOT NULL,
    "providerTransactionId" VARCHAR(64),
    "tokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "finalizedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentOperation" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "type" "PaymentOperationType" NOT NULL,
    "status" "PaymentOperationStatus" NOT NULL DEFAULT 'REQUESTED',
    "amountMinorUnits" INTEGER NOT NULL,
    "bankCode" VARCHAR(16),
    "statusChecks" INTEGER NOT NULL DEFAULT 0,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCheckedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentWebhookEvent" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "secretMatched" BOOLEAN NOT NULL,
    "bodySha256" CHAR(64) NOT NULL,
    "result" "PaymentWebhookResult" NOT NULL,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "PaymentWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderEvent" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "paymentId" UUID,
    "operationId" UUID,
    "subject" "OrderEventSubject" NOT NULL,
    "outcome" "OrderEventOutcome" NOT NULL,
    "fromState" VARCHAR(32),
    "toState" VARCHAR(32),
    "source" "OrderEventSource" NOT NULL,
    "actorUserId" UUID,
    "reasonCode" VARCHAR(64),
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_invoiceId_key" ON "Payment"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_providerTransactionId_key" ON "Payment"("providerTransactionId");

-- CreateIndex
CREATE INDEX "Payment_orderId_createdAt_idx" ON "Payment"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_status_tokenExpiresAt_idx" ON "Payment"("status", "tokenExpiresAt");

-- CreateIndex
CREATE INDEX "PaymentOperation_paymentId_requestedAt_idx" ON "PaymentOperation"("paymentId", "requestedAt");

-- CreateIndex
CREATE INDEX "PaymentOperation_status_idx" ON "PaymentOperation"("status");

-- CreateIndex
CREATE INDEX "PaymentWebhookEvent_paymentId_receivedAt_idx" ON "PaymentWebhookEvent"("paymentId", "receivedAt");

-- CreateIndex
CREATE INDEX "OrderEvent_orderId_createdAt_idx" ON "OrderEvent"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "OrderEvent_paymentId_idx" ON "OrderEvent"("paymentId");

-- CreateIndex
CREATE INDEX "OrderEvent_operationId_idx" ON "OrderEvent"("operationId");

-- CreateIndex
CREATE INDEX "Order_paymentDueAt_idx" ON "Order"("paymentDueAt");

-- CreateIndex
CREATE INDEX "Order_paymentFinalizedAt_idx" ON "Order"("paymentFinalizedAt");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOperation" ADD CONSTRAINT "PaymentOperation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentWebhookEvent" ADD CONSTRAINT "PaymentWebhookEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "PaymentOperation"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- Номера счетов банка: Payment.invoiceId = nextval × 10 + цифра окружения, дополнено нулями до 15 цифр.
-- Предел оставляет invoiceId в 15 цифрах; повтор значений исключён (NO CYCLE).
CREATE SEQUENCE "Payment_invoice_seq" AS BIGINT START WITH 1 MINVALUE 1 MAXVALUE 99999999999999 NO CYCLE;

-- Частичные уникальные индексы. Prisma описывает их только preview-функцией partialIndexes, которая
-- даёт расхождение схемы при каждом migrate diff, поэтому они заданы здесь, как и CHECK-ограничения.

-- Не больше одной попытки в ожидании оплаты (PENDING) на заказ: покупатель не оплачивает один заказ
-- двумя попытками одновременно. AUTHORIZED сюда не входит: подтверждённые банком деньги записываются
-- всегда, даже если это двойная оплата (её обнаруживает модуль переходов). Новую попытку при
-- авторизованной не разрешает модуль переходов (checkStartAttempt).
CREATE UNIQUE INDEX "Payment_one_pending_attempt_per_order" ON "Payment" ("orderId")
  WHERE "status" = 'PENDING';

-- Не больше одной незавершённой банковской операции любого типа на попытку: charge, cancel и refund
-- по одному платежу не выполняются параллельно
CREATE UNIQUE INDEX "PaymentOperation_one_unfinished_per_payment" ON "PaymentOperation" ("paymentId")
  WHERE "status" IN ('REQUESTED', 'UNKNOWN');

-- Не больше одной успешной операции каждого типа (повторное списание или возврат исключены;
-- на этапе 8 возвраты только полные, частичные потребуют другой проверки на этапе 10)
CREATE UNIQUE INDEX "PaymentOperation_one_success_per_type" ON "PaymentOperation" ("paymentId", "type")
  WHERE "status" = 'SUCCEEDED';

-- CHECK-ограничения (Prisma не умеет их описывать в schema.prisma, поэтому добавлены вручную)

-- Срок оплаты есть ровно у онлайн-заказов и наступает после создания
ALTER TABLE "Order" ADD CONSTRAINT "Order_paymentDueAt_online_only"
  CHECK (("paymentMethod" = 'ONLINE_CARD') = ("paymentDueAt" IS NOT NULL));
ALTER TABLE "Order" ADD CONSTRAINT "Order_paymentDueAt_after_created"
  CHECK ("paymentDueAt" IS NULL OR "paymentDueAt" > "createdAt");

-- Время окончательного состояния оплаты задаётся только при окончательном статусе: заказ с открытой
-- попыткой (PENDING) или авторизацией (AUTHORIZED) не попадёт в очистку по сроку хранения
ALTER TABLE "Order" ADD CONSTRAINT "Order_paymentFinalizedAt_final_status"
  CHECK ("paymentFinalizedAt" IS NULL OR "paymentStatus" IN ('PAID', 'FAILED', 'CANCELLED', 'REFUNDED'));

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_invoiceId_format" CHECK ("invoiceId" ~ '^[0-9]{15}$');
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_positive" CHECK ("amountMinorUnits" > 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_currency_format" CHECK ("currency" ~ '^[A-Z]{3}$');
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_secretHashDigest_sha256_hex"
  CHECK ("secretHashDigest" ~ '^[0-9a-f]{64}$');
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_token_expires_after_created" CHECK ("tokenExpiresAt" > "createdAt");
-- finalizedAt заполнен ровно у попыток вне открытых состояний
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_finalizedAt_matches_status"
  CHECK (("finalizedAt" IS NULL) = ("status" IN ('PENDING', 'AUTHORIZED')));
-- Состояния с движением денег всегда привязаны к транзакции банка
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_transaction_for_money_states"
  CHECK ("status" IN ('PENDING', 'DECLINED', 'EXPIRED') OR "providerTransactionId" IS NOT NULL);

ALTER TABLE "PaymentOperation" ADD CONSTRAINT "PaymentOperation_amount_positive" CHECK ("amountMinorUnits" > 0);
ALTER TABLE "PaymentOperation" ADD CONSTRAINT "PaymentOperation_statusChecks_nonnegative" CHECK ("statusChecks" >= 0);
-- completedAt заполнен ровно у завершённых операций
ALTER TABLE "PaymentOperation" ADD CONSTRAINT "PaymentOperation_completedAt_matches_status"
  CHECK (("completedAt" IS NOT NULL) = ("status" IN ('SUCCEEDED', 'FAILED')));

ALTER TABLE "PaymentWebhookEvent" ADD CONSTRAINT "PaymentWebhookEvent_bodySha256_hex"
  CHECK ("bodySha256" ~ '^[0-9a-f]{64}$');

ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_state_format"
  CHECK (("fromState" IS NULL OR "fromState" ~ '^[A-Z_]{1,32}$') AND ("toState" IS NULL OR "toState" ~ '^[A-Z_]{1,32}$'));
-- Применённый переход всегда знает новое состояние
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_applied_has_target"
  CHECK ("outcome" <> 'APPLIED' OR "toState" IS NOT NULL);
-- События попытки и операции ссылаются на свою запись
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_subject_reference"
  CHECK (("subject" <> 'PAYMENT_ATTEMPT' OR "paymentId" IS NOT NULL)
     AND ("subject" <> 'PAYMENT_OPERATION' OR ("operationId" IS NOT NULL AND "paymentId" IS NOT NULL)));
