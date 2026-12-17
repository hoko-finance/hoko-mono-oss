ALTER TABLE "hoko"."rth_daily_series" ADD COLUMN "genesis_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hoko"."rth_daily_series" DROP COLUMN "genesis_day";