ALTER TABLE "events" ADD COLUMN "fee_bps" INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE "events" ADD CONSTRAINT "events_fee_bps_range" CHECK ("fee_bps" >= 0 AND "fee_bps" < 10000);
