CREATE TABLE "hoko"."device_push_quiet_deferrals" (
	"device_token_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_push_quiet_deferrals_device_token_id_notification_id_pk" PRIMARY KEY("device_token_id","notification_id")
);
--> statement-breakpoint
CREATE TABLE "hoko"."device_push_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"token" text NOT NULL,
	"environment" text NOT NULL,
	"bundle_id" text,
	"app_version" text,
	"preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_error_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "hoko"."device_push_quiet_deferrals" ADD CONSTRAINT "device_push_quiet_deferrals_token_fk" FOREIGN KEY ("device_token_id") REFERENCES "hoko"."device_push_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."device_push_quiet_deferrals" ADD CONSTRAINT "device_push_quiet_deferrals_notification_fk" FOREIGN KEY ("notification_id") REFERENCES "hoko"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."device_push_tokens" ADD CONSTRAINT "device_push_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "device_push_tokens_platform_token_uq" ON "hoko"."device_push_tokens" USING btree ("platform","token");--> statement-breakpoint
CREATE INDEX "device_push_tokens_user_idx" ON "hoko"."device_push_tokens" USING btree ("user_id");