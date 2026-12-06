-- RAD-444: unsubscribe suppression list + per-recipient announcement log.
-- Additive only: two new tables, no change to existing ones. Same DDL as
-- `prisma migrate diff` produces for the models, written idempotently
-- (IF NOT EXISTS, guarded FKs) because scripts/migrate-safe.js may mark a
-- failed migration as applied, so a manual re-run must be safe.

-- CreateTable
CREATE TABLE IF NOT EXISTS "email_suppressions" (
    "id" TEXT NOT NULL,
    "list" TEXT NOT NULL DEFAULT 'announcements',
    "user_id" TEXT,
    "email" TEXT,
    "reason" TEXT NOT NULL DEFAULT 'unsubscribe',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "announcement_deliveries" (
    "id" TEXT NOT NULL,
    "campaign" TEXT NOT NULL,
    "user_id" TEXT,
    "email" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "resend_id" TEXT,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "announcement_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "email_suppressions_list_email_idx" ON "email_suppressions"("list", "email");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "email_suppressions_list_user_id_key" ON "email_suppressions"("list", "user_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "announcement_deliveries_campaign_status_idx" ON "announcement_deliveries"("campaign", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "announcement_deliveries_campaign_user_id_idx" ON "announcement_deliveries"("campaign", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "announcement_deliveries_campaign_email_key" ON "announcement_deliveries"("campaign", "email");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_suppressions_user_id_fkey') THEN
        ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'announcement_deliveries_user_id_fkey') THEN
        ALTER TABLE "announcement_deliveries" ADD CONSTRAINT "announcement_deliveries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
