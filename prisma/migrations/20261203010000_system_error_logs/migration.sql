-- Additive migration: system error logs and ticket tracking for Superadmin console.
CREATE TABLE IF NOT EXISTS "system_error_logs" (
    "id" TEXT NOT NULL,
    "ticket_code" TEXT NOT NULL,
    "request_id" TEXT,
    "source" TEXT NOT NULL DEFAULT 'backend',
    "severity" TEXT NOT NULL DEFAULT 'error',
    "status" TEXT NOT NULL DEFAULT 'open',
    "http_method" TEXT,
    "path" TEXT NOT NULL,
    "status_code" INTEGER,
    "error_code" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "fingerprint" TEXT,
    "user_id" TEXT,
    "user_email" TEXT,
    "user_name" TEXT,
    "user_role" TEXT,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "details" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "context" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "admin_notes" TEXT,
    "resolved_by" TEXT,
    "resolved_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_error_logs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "system_error_logs_ticket_code_key" ON "system_error_logs"("ticket_code");
CREATE INDEX IF NOT EXISTS "system_error_logs_request_id_idx" ON "system_error_logs"("request_id");
CREATE INDEX IF NOT EXISTS "system_error_logs_user_id_idx" ON "system_error_logs"("user_id");
CREATE INDEX IF NOT EXISTS "system_error_logs_user_email_idx" ON "system_error_logs"("user_email");
CREATE INDEX IF NOT EXISTS "system_error_logs_status_severity_idx" ON "system_error_logs"("status", "severity");
CREATE INDEX IF NOT EXISTS "system_error_logs_error_code_idx" ON "system_error_logs"("error_code");
CREATE INDEX IF NOT EXISTS "system_error_logs_created_at_idx" ON "system_error_logs"("created_at");
