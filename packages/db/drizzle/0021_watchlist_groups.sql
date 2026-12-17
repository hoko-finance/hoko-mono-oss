CREATE TABLE "hoko"."watchlist_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"sort_key" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watchlist_groups_scope_chk" CHECK ("hoko"."watchlist_groups"."scope" in ('perp'))
);
--> statement-breakpoint
ALTER TABLE "hoko"."watchlist_items" ADD COLUMN "group_id" uuid;--> statement-breakpoint
ALTER TABLE "hoko"."watchlist_groups" ADD CONSTRAINT "watchlist_groups_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "watchlist_groups_user_scope_name_uq" ON "hoko"."watchlist_groups" USING btree ("user_id","scope","name_key");--> statement-breakpoint
ALTER TABLE "hoko"."watchlist_items" ADD CONSTRAINT "watchlist_items_group_id_watchlist_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "hoko"."watchlist_groups"("id") ON DELETE set null ON UPDATE no action;