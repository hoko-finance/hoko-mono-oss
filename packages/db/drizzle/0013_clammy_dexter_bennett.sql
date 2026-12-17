ALTER TABLE "hoko"."paper_fills" ADD COLUMN "market_type" text DEFAULT 'perp' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" ADD COLUMN "market_type" text DEFAULT 'perp' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_positions" ADD COLUMN "market_type" text DEFAULT 'perp' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_fills" ADD CONSTRAINT "paper_fills_market_type_chk" CHECK ("hoko"."paper_fills"."market_type" in ('perp','option'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" ADD CONSTRAINT "paper_orders_market_type_chk" CHECK ("hoko"."paper_orders"."market_type" in ('perp','option'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_positions" ADD CONSTRAINT "paper_positions_market_type_chk" CHECK ("hoko"."paper_positions"."market_type" in ('perp','option'));