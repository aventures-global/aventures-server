BEGIN;
-- Fail atomically if historical intent duplicates require manual review.
CREATE UNIQUE INDEX "Payment_stripePaymentIntentId_key" ON "Payment"("stripePaymentIntentId");
ALTER TABLE "StripeCheckout" ADD COLUMN "expiresAt" TIMESTAMP(3), ADD COLUMN "requestHash" TEXT;
CREATE INDEX "StripeCheckout_bookingId_state_idx" ON "StripeCheckout"("bookingId","state");
COMMIT;
