CREATE TABLE "hoko"."push_quiet_deferrals" (
	"subscription_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_quiet_deferrals_subscription_id_notification_id_pk" PRIMARY KEY("subscription_id","notification_id")
);
--> statement-breakpoint
CREATE TABLE "hoko"."telegram_quiet_deferrals" (
	"binding_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_quiet_deferrals_binding_id_notification_id_pk" PRIMARY KEY("binding_id","notification_id")
);
--> statement-breakpoint
ALTER TABLE "hoko"."push_quiet_deferrals" ADD CONSTRAINT "push_quiet_deferrals_subscription_id_push_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "hoko"."push_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."push_quiet_deferrals" ADD CONSTRAINT "push_quiet_deferrals_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "hoko"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."telegram_quiet_deferrals" ADD CONSTRAINT "telegram_quiet_deferrals_binding_id_telegram_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "hoko"."telegram_bindings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."telegram_quiet_deferrals" ADD CONSTRAINT "telegram_quiet_deferrals_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "hoko"."notifications"("id") ON DELETE cascade ON UPDATE no action;