CREATE TABLE "hoko"."trade_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"order_id" uuid,
	"plan_request_id" uuid,
	"anchor_lot_id" uuid,
	"body" jsonb NOT NULL,
	"plain" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trade_notes_order_uq" UNIQUE("order_id"),
	CONSTRAINT "trade_notes_plan_request_uq" UNIQUE("plan_request_id"),
	CONSTRAINT "trade_notes_anchor_lot_uq" UNIQUE("anchor_lot_id"),
	CONSTRAINT "trade_notes_one_anchor_chk" CHECK (num_nonnulls("hoko"."trade_notes"."order_id", "hoko"."trade_notes"."plan_request_id", "hoko"."trade_notes"."anchor_lot_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "hoko"."trade_notes" ADD CONSTRAINT "trade_notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."trade_notes" ADD CONSTRAINT "trade_notes_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "hoko"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."trade_notes" ADD CONSTRAINT "trade_notes_plan_request_id_perp_plan_order_requests_id_fk" FOREIGN KEY ("plan_request_id") REFERENCES "hoko"."perp_plan_order_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."trade_notes" ADD CONSTRAINT "trade_notes_anchor_lot_id_position_lots_id_fk" FOREIGN KEY ("anchor_lot_id") REFERENCES "hoko"."position_lots"("id") ON DELETE cascade ON UPDATE no action;