CREATE TYPE "CheckoutState" AS ENUM ('OPEN', 'PROCESSING', 'FAILED', 'EXPIRED', 'PAID');

CREATE TABLE "StripeCheckout" (
    "sessionId" TEXT PRIMARY KEY,
    "returnId" TEXT NOT NULL,
    "customerUserId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "shareId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "state" "CheckoutState" NOT NULL DEFAULT 'OPEN'
);
CREATE UNIQUE INDEX "StripeCheckout_returnId_key" ON "StripeCheckout"("returnId");
