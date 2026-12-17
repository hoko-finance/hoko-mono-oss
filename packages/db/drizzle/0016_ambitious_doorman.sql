ALTER TYPE "hoko"."notification_category" ADD VALUE 'price';--> statement-breakpoint
CREATE TABLE "hoko"."price_alert_firings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"alert_id" uuid NOT NULL,
	"fired_at" timestamp (3) with time zone NOT NULL,
	"exchange" text NOT NULL,
	"env" text NOT NULL,
	"symbol" text NOT NULL,
	"price" double precision NOT NULL,
	"level" double precision NOT NULL,
	"direction" text NOT NULL,
	"late" boolean DEFAULT false NOT NULL,
	CONSTRAINT "price_alert_firings_direction_chk" CHECK ("hoko"."price_alert_firings"."direction" in ('up', 'down'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."price_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange" text NOT NULL,
	"env" text NOT NULL,
	"symbol" text NOT NULL,
	"status" text NOT NULL,
	"doc" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_alerts_env_chk" CHECK ("hoko"."price_alerts"."env" in ('live', 'demo')),
	CONSTRAINT "price_alerts_status_chk" CHECK ("hoko"."price_alerts"."status" in ('active', 'paused', 'triggered', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "hoko"."price_alert_firings" ADD CONSTRAINT "price_alert_firings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."price_alerts" ADD CONSTRAINT "price_alerts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "price_alert_firings_user_fired_idx" ON "hoko"."price_alert_firings" USING btree ("user_id","fired_at");--> statement-breakpoint
CREATE INDEX "price_alerts_user_idx" ON "hoko"."price_alerts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "price_alerts_status_idx" ON "hoko"."price_alerts" USING btree ("status");