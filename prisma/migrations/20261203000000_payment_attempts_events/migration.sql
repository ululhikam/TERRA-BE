-- Additive migration: payment attempts and webhook event audit trail.
CREATE TABLE IF NOT EXISTS "payment_attempts" (
    "id" TEXT NOT NULL,
    "local_type" TEXT NOT NULL,
    "local_id" TEXT NOT NULL,
    "gateway" TEXT NOT NULL DEFAULT 'midtrans',
    "gateway_order_id" TEXT NOT NULL,
    "gross_amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "superseded_at" TIMESTAMP(3),
    "transaction_id" TEXT,
    "expires_at" TIMESTAMP(3),
    "raw_status" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_attempts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_attempts_gateway_order_id_key" ON "payment_attempts"("gateway_order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "payment_attempts_transaction_id_key" ON "payment_attempts"("transaction_id");
CREATE INDEX IF NOT EXISTS "payment_attempts_local_type_local_id_idx" ON "payment_attempts"("local_type", "local_id");

CREATE TABLE IF NOT EXISTS "payment_events" (
    "id" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "gateway_order_id" TEXT,
    "transaction_status" TEXT,
    "transaction_id" TEXT,
    "refund_chargeback_id" TEXT,
    "payload_sanitized" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "processed_at" TIMESTAMP(3),
    "processing_result" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_events_event_key_key" ON "payment_events"("event_key");
CREATE INDEX IF NOT EXISTS "payment_events_gateway_order_id_idx" ON "payment_events"("gateway_order_id");
