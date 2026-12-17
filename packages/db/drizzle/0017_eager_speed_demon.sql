CREATE TABLE "hoko"."trade_playbooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" jsonb NOT NULL,
	"plain" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hoko"."trade_playbooks" ADD CONSTRAINT "trade_playbooks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trade_playbooks_user_updated_idx" ON "hoko"."trade_playbooks" USING btree ("user_id","updated_at");