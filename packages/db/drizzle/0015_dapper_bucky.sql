ALTER TABLE "hoko"."paper_liquidity_consumption" DROP CONSTRAINT "paper_liquidity_source_chk";--> statement-breakpoint
ALTER TABLE "hoko"."paper_market_cursors" DROP CONSTRAINT "paper_market_cursors_source_chk";--> statement-breakpoint
ALTER TABLE "hoko"."paper_option_settlements" DROP CONSTRAINT "paper_option_settlements_source_chk";--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" DROP CONSTRAINT "paper_orders_source_chk";--> statement-breakpoint
ALTER TABLE "hoko"."paper_positions" DROP CONSTRAINT "paper_positions_source_chk";--> statement-breakpoint
ALTER TABLE "hoko"."paper_liquidity_consumption" ADD CONSTRAINT "paper_liquidity_source_chk" CHECK ("hoko"."paper_liquidity_consumption"."source" in ('okx','bitget','deribit'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_market_cursors" ADD CONSTRAINT "paper_market_cursors_source_chk" CHECK ("hoko"."paper_market_cursors"."source" in ('okx','bitget','deribit'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_option_settlements" ADD CONSTRAINT "paper_option_settlements_source_chk" CHECK ("hoko"."paper_option_settlements"."source" in ('okx','bitget','deribit'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" ADD CONSTRAINT "paper_orders_source_chk" CHECK ("hoko"."paper_orders"."source" in ('okx','bitget','deribit'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_positions" ADD CONSTRAINT "paper_positions_source_chk" CHECK ("hoko"."paper_positions"."source" in ('okx','bitget','deribit'));