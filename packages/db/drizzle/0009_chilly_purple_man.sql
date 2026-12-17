CREATE TABLE "hoko"."instance_identity" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_identity_singleton_chk" CHECK ("hoko"."instance_identity"."singleton"),
	CONSTRAINT "instance_identity_kind_chk" CHECK ("hoko"."instance_identity"."kind" in ('live','paper'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_equity_snapshots" (
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"ts" timestamp (3) with time zone NOT NULL,
	"balance" numeric NOT NULL,
	"equity" numeric NOT NULL,
	"unrealized_pnl" numeric NOT NULL,
	CONSTRAINT "paper_equity_snapshots_wallet_id_epoch_ts_pk" PRIMARY KEY("wallet_id","epoch","ts")
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_fills" (
	"id" text PRIMARY KEY NOT NULL,
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"order_id" uuid NOT NULL,
	"position_id" uuid,
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"price" numeric NOT NULL,
	"qty" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"liquidity" text NOT NULL,
	"ref_mid" numeric,
	"realized_pnl" numeric DEFAULT '0' NOT NULL,
	"ts" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_fills_qty_chk" CHECK ("hoko"."paper_fills"."qty" > 0 and "hoko"."paper_fills"."price" > 0),
	CONSTRAINT "paper_fills_fee_chk" CHECK ("hoko"."paper_fills"."fee" >= 0)
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"type" text NOT NULL,
	"amount" numeric NOT NULL,
	"key" text NOT NULL,
	"instrument" text,
	"fill_id" text,
	"position_id" uuid,
	"ts" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_ledger_sign_chk" CHECK (("hoko"."paper_ledger"."type" <> 'fee' or "hoko"."paper_ledger"."amount" <= 0) and ("hoko"."paper_ledger"."type" <> 'reset' or "hoko"."paper_ledger"."amount" >= 0))
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_liquidity_consumption" (
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"consumed" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_liquidity_consumption_source_symbol_pk" PRIMARY KEY("source","symbol"),
	CONSTRAINT "paper_liquidity_source_chk" CHECK ("hoko"."paper_liquidity_consumption"."source" in ('okx','bitget'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_market_cursors" (
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"cursor_ts" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_market_cursors_source_symbol_pk" PRIMARY KEY("source","symbol"),
	CONSTRAINT "paper_market_cursors_source_chk" CHECK ("hoko"."paper_market_cursors"."source" in ('okx','bitget'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"client_order_id" text NOT NULL,
	"kind" text NOT NULL,
	"side" text NOT NULL,
	"order_type" text NOT NULL,
	"time_in_force" text,
	"price" numeric,
	"quantity" numeric,
	"trigger_price" numeric,
	"trigger_source" text,
	"trigger_direction" text,
	"tpsl_role" text,
	"parent_order_id" uuid,
	"reduce_only" boolean DEFAULT false NOT NULL,
	"leverage" numeric NOT NULL,
	"margin_mode" text NOT NULL,
	"status" "hoko"."order_status" NOT NULL,
	"status_reason" text,
	"filled_quantity" numeric DEFAULT '0' NOT NULL,
	"avg_fill_price" numeric,
	"fee" numeric DEFAULT '0' NOT NULL,
	"triggered_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_orders_source_chk" CHECK ("hoko"."paper_orders"."source" in ('okx','bitget')),
	CONSTRAINT "paper_orders_quantity_chk" CHECK (("hoko"."paper_orders"."quantity" is null and "hoko"."paper_orders"."kind" = 'position_tpsl') or "hoko"."paper_orders"."quantity" > 0),
	CONSTRAINT "paper_orders_limit_price_chk" CHECK (("hoko"."paper_orders"."order_type" = 'limit') = ("hoko"."paper_orders"."price" is not null)),
	CONSTRAINT "paper_orders_trigger_chk" CHECK (("hoko"."paper_orders"."kind" = 'regular') = ("hoko"."paper_orders"."trigger_price" is null)),
	CONSTRAINT "paper_orders_leverage_chk" CHECK ("hoko"."paper_orders"."leverage" >= 1)
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"qty" numeric NOT NULL,
	"entry_price" numeric NOT NULL,
	"margin_mode" text NOT NULL,
	"leverage" numeric NOT NULL,
	"isolated_margin" numeric DEFAULT '0' NOT NULL,
	"realized_pnl" numeric DEFAULT '0' NOT NULL,
	"opened_at" timestamp (3) with time zone NOT NULL,
	"closed_at" timestamp (3) with time zone,
	"close_reason" text,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_positions_source_chk" CHECK ("hoko"."paper_positions"."source" in ('okx','bitget')),
	CONSTRAINT "paper_positions_open_qty_chk" CHECK (("hoko"."paper_positions"."closed_at" is null and "hoko"."paper_positions"."qty" > 0) or ("hoko"."paper_positions"."closed_at" is not null and "hoko"."paper_positions"."qty" = 0)),
	CONSTRAINT "paper_positions_close_reason_chk" CHECK (("hoko"."paper_positions"."closed_at" is null) = ("hoko"."paper_positions"."close_reason" is null)),
	CONSTRAINT "paper_positions_leverage_chk" CHECK ("hoko"."paper_positions"."leverage" >= 1)
);
--> statement-breakpoint
CREATE TABLE "hoko"."paper_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"initial_balance" numeric NOT NULL,
	"reset_at" timestamp (3) with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_wallets_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "paper_wallets_epoch_chk" CHECK ("hoko"."paper_wallets"."epoch" >= 1),
	CONSTRAINT "paper_wallets_initial_balance_chk" CHECK ("hoko"."paper_wallets"."initial_balance" > 0)
);
--> statement-breakpoint
ALTER TABLE "hoko"."paper_equity_snapshots" ADD CONSTRAINT "paper_equity_snapshots_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_fills" ADD CONSTRAINT "paper_fills_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_fills" ADD CONSTRAINT "paper_fills_order_id_paper_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "hoko"."paper_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_fills" ADD CONSTRAINT "paper_fills_position_id_paper_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "hoko"."paper_positions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_ledger" ADD CONSTRAINT "paper_ledger_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_ledger" ADD CONSTRAINT "paper_ledger_fill_id_paper_fills_id_fk" FOREIGN KEY ("fill_id") REFERENCES "hoko"."paper_fills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_ledger" ADD CONSTRAINT "paper_ledger_position_id_paper_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "hoko"."paper_positions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" ADD CONSTRAINT "paper_orders_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_orders" ADD CONSTRAINT "paper_orders_parent_order_id_paper_orders_id_fk" FOREIGN KEY ("parent_order_id") REFERENCES "hoko"."paper_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_positions" ADD CONSTRAINT "paper_positions_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_wallets" ADD CONSTRAINT "paper_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "paper_fills_wallet_epoch_ts_idx" ON "hoko"."paper_fills" USING btree ("wallet_id","epoch","ts");--> statement-breakpoint
CREATE INDEX "paper_fills_order_idx" ON "hoko"."paper_fills" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "paper_ledger_wallet_key_uq" ON "hoko"."paper_ledger" USING btree ("wallet_id","key");--> statement-breakpoint
CREATE INDEX "paper_ledger_wallet_epoch_idx" ON "hoko"."paper_ledger" USING btree ("wallet_id","epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "paper_orders_wallet_cloid_uq" ON "hoko"."paper_orders" USING btree ("wallet_id","client_order_id");--> statement-breakpoint
CREATE INDEX "paper_orders_live_instrument_idx" ON "hoko"."paper_orders" USING btree ("source","symbol") WHERE "hoko"."paper_orders"."status" in ('pending','open','partiallyFilled');--> statement-breakpoint
CREATE INDEX "paper_orders_wallet_created_idx" ON "hoko"."paper_orders" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE INDEX "paper_orders_parent_idx" ON "hoko"."paper_orders" USING btree ("parent_order_id") WHERE "hoko"."paper_orders"."parent_order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "paper_positions_open_uq" ON "hoko"."paper_positions" USING btree ("wallet_id","source","symbol") WHERE "hoko"."paper_positions"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "paper_positions_open_instrument_idx" ON "hoko"."paper_positions" USING btree ("source","symbol") WHERE "hoko"."paper_positions"."closed_at" is null;