ALTER TABLE "Payment" ADD COLUMN "manualKey" TEXT;
CREATE UNIQUE INDEX "Payment_manualKey_key" ON "Payment" ("manualKey");
ALTER TABLE "StripeCheckout" ADD COLUMN "creatingUntil" TIMESTAMP(3);
-- FinanceEntry.paymentId and both Stripe identifiers already have unique indexes.
-- Legacy events remain untouched. Only payment.created receives a receipt key.
ALTER TABLE "AuditLog" ADD COLUMN "receiptKey" TEXT;
CREATE UNIQUE INDEX "AuditLog_receiptKey_key" ON "AuditLog" ("receiptKey");
