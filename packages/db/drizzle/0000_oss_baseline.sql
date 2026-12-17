CREATE SCHEMA "hoko";
--> statement-breakpoint
CREATE TYPE "hoko"."conditional_kind" AS ENUM('tp', 'sl', 'entry', 'timed_close');--> statement-breakpoint
CREATE TYPE "hoko"."conditional_status" AS ENUM('pending', 'active', 'triggered', 'done', 'canceled', 'failed', 'expired');--> statement-breakpoint
CREATE TYPE "hoko"."exchange_id" AS ENUM('okx', 'bitget', 'binance', 'bybit', 'deribit', 'hyperliquid');--> statement-breakpoint
CREATE TYPE "hoko"."market_type" AS ENUM('spot', 'perp', 'option');--> statement-breakpoint
CREATE TYPE "hoko"."notification_category" AS ENUM('fill', 'tpsl', 'expiry', 'liq', 'copy', 'market', 'commission', 'account');--> statement-breakpoint
CREATE TYPE "hoko"."order_status" AS ENUM('pending', 'open', 'partiallyFilled', 'filled', 'canceled', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "hoko"."template_mode" AS ENUM('novice', 'pro', 'all');--> statement-breakpoint
CREATE TYPE "hoko"."template_scope" AS ENUM('option', 'perp');--> statement-breakpoint
CREATE TABLE "hoko"."conditional_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"market_type" "hoko"."market_type" NOT NULL,
	"symbol" text NOT NULL,
	"kind" "hoko"."conditional_kind" NOT NULL,
	"status" "hoko"."conditional_status" DEFAULT 'pending' NOT NULL,
	"source_order_id" uuid,
	"plan_request_id" uuid,
	"group_id" uuid,
	"client_order_id" text NOT NULL,
	"spec" jsonb NOT NULL,
	"state" jsonb,
	"trigger_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"triggered_order_id" uuid,
	"client_ref" text,
	"request_digest" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"amended_at" timestamp with time zone,
	"spec_history" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conditional_orders_client_order_id_unique" UNIQUE("client_order_id")
);
--> statement-breakpoint
CREATE TABLE "hoko"."copy_executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"follow_id" uuid NOT NULL,
	"leader_fill_id" text NOT NULL,
	"symbol" text NOT NULL,
	"status" text NOT NULL,
	"fail_reason" text,
	"executed_order_id" uuid,
	"executed_price" numeric,
	"fee" numeric,
	"pnl" numeric,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."copy_follows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"follower_user_id" uuid NOT NULL,
	"trader_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"sizing_mode" text NOT NULL,
	"amount" numeric,
	"ratio" numeric,
	"max_loss_per_trade" numeric,
	"max_daily_loss" numeric,
	"auto_stop_loss" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"max_consecutive_failures" integer DEFAULT 3 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."traders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"display_name" text NOT NULL,
	"source_exchange" "hoko"."exchange_id" NOT NULL,
	"source_exchange_account_id" uuid NOT NULL,
	"profit_share_bps" integer DEFAULT 0 NOT NULL,
	"stats" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."exchange_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"label" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"credentials_ciphertext" text NOT NULL,
	"dek_ciphertext" text NOT NULL,
	"kms_key_id" text NOT NULL,
	"api_key_masked" text,
	"last_check" jsonb,
	"exchange_account_ref" text,
	"broker_affiliation" text,
	"ip_whitelisted" boolean,
	"options_synced_at" timestamp with time zone,
	"perps_synced_at" timestamp with time zone,
	"perps_positions_synced_at" timestamp with time zone,
	"perps_fills_cursor_at" timestamp with time zone,
	"options_fills_cursor_at" timestamp with time zone,
	"perps_orders_cursor_at" timestamp with time zone,
	"options_orders_cursor_at" timestamp with time zone,
	"lots_cursor_ts" timestamp (3) with time zone,
	"lots_cursor_fill_id" uuid,
	"auth_fault_code" text,
	"auth_fault_since" timestamp with time zone,
	"auth_fault_last_at" timestamp with time zone,
	"auth_fault_count" integer DEFAULT 0 NOT NULL,
	"auth_fault_notice" text,
	"perp_position_mode" text,
	"perp_position_mode_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unbound_at" timestamp with time zone,
	CONSTRAINT "exchange_accounts_perp_position_mode_chk" CHECK ("hoko"."exchange_accounts"."perp_position_mode" is null or "hoko"."exchange_accounts"."perp_position_mode" in ('one_way','hedge'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."funding_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"symbol" text NOT NULL,
	"amount" numeric NOT NULL,
	"currency" text NOT NULL,
	"exchange_record_id" text NOT NULL,
	"settled_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"category" "hoko"."notification_category" NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"url" text,
	"dedupe_key" text NOT NULL,
	"thread_key" text,
	"read_at" timestamp with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "hoko"."telegram_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"chat_id" text NOT NULL,
	"chat_type" text DEFAULT 'private' NOT NULL,
	"telegram_user_id" text,
	"display_name" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "hoko"."telegram_thread_anchors" (
	"chat_id" text NOT NULL,
	"thread_key" text NOT NULL,
	"message_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_thread_anchors_chat_id_thread_key_pk" PRIMARY KEY("chat_id","thread_key")
);
--> statement-breakpoint
CREATE TABLE "hoko"."option_match_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"request" jsonb NOT NULL,
	"candidates" jsonb NOT NULL,
	"cards" jsonb,
	"selected" jsonb,
	"rejection_reason" text,
	"scoring_params" jsonb NOT NULL,
	"implied_expected_move_pct" numeric,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."option_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"data" jsonb NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."option_settlements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"symbol" text NOT NULL,
	"side" text,
	"quantity" numeric,
	"settlement_price" numeric,
	"index_price" numeric,
	"pnl" numeric NOT NULL,
	"pnl_currency" text NOT NULL,
	"exchange_record_id" text NOT NULL,
	"settled_at" timestamp with time zone NOT NULL,
	"raw" jsonb,
	"lot_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "option_settlements_lot_status_chk" CHECK ("hoko"."option_settlements"."lot_status" is null or "hoko"."option_settlements"."lot_status" in ('applied','skipped'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."fills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"market_type" "hoko"."market_type" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"exchange_fill_id" text NOT NULL,
	"exchange_order_id" text,
	"price" numeric NOT NULL,
	"quantity" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"fee_currency" text NOT NULL,
	"liquidity" text NOT NULL,
	"source" text DEFAULT 'hoko' NOT NULL,
	"reduce_only" boolean,
	"margin_mode" text,
	"exec_kind" text,
	"position_effect" text,
	"exchange_realized_pnl" numeric,
	"exchange_realized_pnl_ccy" text,
	"index_price" numeric,
	"ts" timestamp with time zone NOT NULL,
	CONSTRAINT "fills_exec_kind_chk" CHECK ("hoko"."fills"."exec_kind" is null or "hoko"."fills"."exec_kind" in ('normal','trigger','liquidation','adl','delivery')),
	CONSTRAINT "fills_position_effect_chk" CHECK ("hoko"."fills"."position_effect" is null or "hoko"."fills"."position_effect" in ('open','close')),
	CONSTRAINT "fills_margin_mode_chk" CHECK ("hoko"."fills"."margin_mode" is null or "hoko"."fills"."margin_mode" in ('cross','isolated'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"market_type" "hoko"."market_type" NOT NULL,
	"symbol" text NOT NULL,
	"exchange_order_id" text,
	"client_order_id" text NOT NULL,
	"side" text NOT NULL,
	"type" text NOT NULL,
	"price" numeric,
	"quantity" numeric NOT NULL,
	"filled_quantity" numeric DEFAULT '0' NOT NULL,
	"avg_fill_price" numeric,
	"status" "hoko"."order_status" DEFAULT 'pending' NOT NULL,
	"reject_reason" text,
	"reduce_only" boolean DEFAULT false NOT NULL,
	"margin_mode" text,
	"leverage" integer,
	"template_id" uuid,
	"template_version" integer,
	"tpsl" jsonb,
	"match_record_id" uuid,
	"ttl_minutes" integer,
	"raw" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"exchange_created_at" timestamp with time zone,
	"time_in_force" text,
	"order_intent" text,
	"request_digest" text,
	"conditional_order_id" uuid,
	"origin" text DEFAULT 'user' NOT NULL,
	"exec_kind" text,
	"parent_order_id" uuid,
	"plan_request_id" uuid,
	CONSTRAINT "orders_client_order_id_unique" UNIQUE("client_order_id"),
	CONSTRAINT "orders_time_in_force_chk" CHECK ("hoko"."orders"."time_in_force" is null or "hoko"."orders"."time_in_force" in ('gtc','ioc','fok','postOnly')),
	CONSTRAINT "orders_order_intent_chk" CHECK ("hoko"."orders"."order_intent" is null or "hoko"."orders"."order_intent" in ('limit','market')),
	CONSTRAINT "orders_margin_mode_chk" CHECK ("hoko"."orders"."margin_mode" is null or "hoko"."orders"."margin_mode" in ('cross','isolated')),
	CONSTRAINT "orders_leverage_chk" CHECK ("hoko"."orders"."leverage" is null or "hoko"."orders"."leverage" > 0),
	CONSTRAINT "orders_origin_chk" CHECK ("hoko"."orders"."origin" in ('user','engine','exchange')),
	CONSTRAINT "orders_exec_kind_chk" CHECK ("hoko"."orders"."exec_kind" is null or "hoko"."orders"."exec_kind" in ('normal','trigger','liquidation','adl','delivery'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."perp_plan_order_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"client_order_id" text NOT NULL,
	"request_digest" text NOT NULL,
	"request" jsonb,
	"plan_order_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"error" text,
	"oco_group_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "perp_plan_order_requests_client_order_id_unique" UNIQUE("client_order_id"),
	CONSTRAINT "perp_plan_order_requests_status_chk" CHECK ("hoko"."perp_plan_order_requests"."status" in ('pending','placed','rejected','ack_unknown','triggered'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."perp_plan_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"plan_order_id" text NOT NULL,
	"client_order_id" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"data" jsonb NOT NULL,
	"exchange_created_at" timestamp with time zone,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."perp_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"margin_mode" text DEFAULT 'cross' NOT NULL,
	"data" jsonb NOT NULL,
	"tpsl" jsonb,
	"triggered_tpsl" jsonb,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."perp_tpsl_amendments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"symbol" text NOT NULL,
	"position_side" text,
	"target" text NOT NULL,
	"exchange_order_id" text NOT NULL,
	"local_order_id" uuid,
	"leg_client_order_id" text,
	"leg" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "perp_tpsl_amendments_target_chk" CHECK ("hoko"."perp_tpsl_amendments"."target" in ('position_leg','order_attached','plan_attached')),
	CONSTRAINT "perp_tpsl_amendments_outcome_chk" CHECK ("hoko"."perp_tpsl_amendments"."outcome" in ('accepted','ack_unknown')),
	CONSTRAINT "perp_tpsl_amendments_leg_chk" CHECK ("hoko"."perp_tpsl_amendments"."leg" in ('takeProfit','stopLoss'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."perp_tpsl_leg_sightings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"symbol" text NOT NULL,
	"position_side" text NOT NULL,
	"leg" text NOT NULL,
	"exchange_order_id" text NOT NULL,
	"trigger_price" text NOT NULL,
	"order_price" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "perp_tpsl_leg_sightings_leg_chk" CHECK ("hoko"."perp_tpsl_leg_sightings"."leg" in ('takeProfit','stopLoss')),
	CONSTRAINT "perp_tpsl_leg_sightings_side_chk" CHECK ("hoko"."perp_tpsl_leg_sightings"."position_side" in ('long','short'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."equity_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"day" text NOT NULL,
	"equity_usd" numeric NOT NULL,
	"net_deposit_usd" numeric,
	"accounts" jsonb,
	"incomplete_accounts" numeric DEFAULT '0' NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."position_lot_closes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lot_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"market_type" "hoko"."market_type" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"close_fill_id" uuid,
	"close_kind" text DEFAULT 'fill' NOT NULL,
	"settlement_id" uuid,
	"close_order_id" uuid,
	"qty" numeric NOT NULL,
	"close_price" numeric,
	"fee" numeric DEFAULT '0' NOT NULL,
	"fee_currency" text,
	"realized_pnl_usd" numeric,
	"fee_usd" numeric,
	"realized_pnl_ccy" numeric,
	"pnl_ccy" text,
	"pnl_usd_rate" numeric,
	"pnl_basis" text NOT NULL,
	"closed_at" timestamp (3) with time zone NOT NULL,
	"close_group_key" text NOT NULL,
	CONSTRAINT "position_lot_closes_kind_ref_chk" CHECK (("hoko"."position_lot_closes"."close_kind" = 'fill' and "hoko"."position_lot_closes"."close_fill_id" is not null)
        or ("hoko"."position_lot_closes"."close_kind" = 'settlement' and "hoko"."position_lot_closes"."settlement_id" is not null)
        or ("hoko"."position_lot_closes"."close_kind" = 'reconcile' and "hoko"."position_lot_closes"."close_fill_id" is null
            and "hoko"."position_lot_closes"."settlement_id" is null))
);
--> statement-breakpoint
CREATE TABLE "hoko"."position_lots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"market_type" "hoko"."market_type" NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"margin_mode" text DEFAULT 'cross' NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"open_qty" numeric NOT NULL,
	"remaining_qty" numeric NOT NULL,
	"entry_price" numeric,
	"entry_fee" numeric DEFAULT '0' NOT NULL,
	"fee_currency" text,
	"open_fill_id" uuid,
	"order_id" uuid,
	"template_id" uuid,
	"opened_at" timestamp (3) with time zone NOT NULL,
	"closed_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "hoko"."template_propagation_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"local_order_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"frozen_mode" text NOT NULL,
	"from_version" integer NOT NULL,
	"from_rules" jsonb,
	"source_spec_hash" text,
	"skipped_legs" jsonb,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."template_propagations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"from_version" integer NOT NULL,
	"to_version" integer NOT NULL,
	"target_rules" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"lease_owner" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"epoch" integer DEFAULT 0 NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hoko"."tpsl_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scope" "hoko"."template_scope" NOT NULL,
	"mode" "hoko"."template_mode" DEFAULT 'all' NOT NULL,
	"take_profit" jsonb,
	"stop_loss" jsonb,
	"rules" jsonb,
	"trigger_price_type" text,
	"breakeven_after_tp" boolean DEFAULT false NOT NULL,
	"trailing_stop" boolean DEFAULT false NOT NULL,
	"laddered" boolean DEFAULT false NOT NULL,
	"selected_by_default" boolean DEFAULT false NOT NULL,
	"adhoc" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tpsl_templates_trigger_price_type_chk" CHECK ("hoko"."tpsl_templates"."trigger_price_type" is null or "hoko"."tpsl_templates"."trigger_price_type" in ('last','mark','index'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"privy_did" text NOT NULL,
	"email" text,
	"terms_version" text,
	"terms_accepted_at" timestamp with time zone,
	"lang" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_privy_did_unique" UNIQUE("privy_did")
);
--> statement-breakpoint
CREATE TABLE "hoko"."watchlist_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"symbol" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watchlist_items_scope_chk" CHECK ("hoko"."watchlist_items"."scope" in ('perp'))
);
--> statement-breakpoint
ALTER TABLE "hoko"."conditional_orders" ADD CONSTRAINT "conditional_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."conditional_orders" ADD CONSTRAINT "conditional_orders_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."conditional_orders" ADD CONSTRAINT "conditional_orders_source_order_id_orders_id_fk" FOREIGN KEY ("source_order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."conditional_orders" ADD CONSTRAINT "conditional_orders_triggered_order_id_orders_id_fk" FOREIGN KEY ("triggered_order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."conditional_orders" ADD CONSTRAINT "conditional_orders_plan_request_fk" FOREIGN KEY ("plan_request_id") REFERENCES "hoko"."perp_plan_order_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."copy_executions" ADD CONSTRAINT "copy_executions_follow_id_copy_follows_id_fk" FOREIGN KEY ("follow_id") REFERENCES "hoko"."copy_follows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."copy_follows" ADD CONSTRAINT "copy_follows_follower_user_id_users_id_fk" FOREIGN KEY ("follower_user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."copy_follows" ADD CONSTRAINT "copy_follows_trader_id_traders_id_fk" FOREIGN KEY ("trader_id") REFERENCES "hoko"."traders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."copy_follows" ADD CONSTRAINT "copy_follows_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."traders" ADD CONSTRAINT "traders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."traders" ADD CONSTRAINT "traders_source_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("source_exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."exchange_accounts" ADD CONSTRAINT "exchange_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."funding_payments" ADD CONSTRAINT "funding_payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."funding_payments" ADD CONSTRAINT "funding_payments_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."telegram_bindings" ADD CONSTRAINT "telegram_bindings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."option_match_records" ADD CONSTRAINT "option_match_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."option_positions" ADD CONSTRAINT "option_positions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."option_positions" ADD CONSTRAINT "option_positions_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."option_settlements" ADD CONSTRAINT "option_settlements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."option_settlements" ADD CONSTRAINT "option_settlements_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."fills" ADD CONSTRAINT "fills_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."fills" ADD CONSTRAINT "fills_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."fills" ADD CONSTRAINT "fills_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."orders" ADD CONSTRAINT "orders_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."orders" ADD CONSTRAINT "orders_template_id_tpsl_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "hoko"."tpsl_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_plan_order_requests" ADD CONSTRAINT "perp_plan_order_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_plan_order_requests" ADD CONSTRAINT "perp_plan_order_requests_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_plan_orders" ADD CONSTRAINT "perp_plan_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_plan_orders" ADD CONSTRAINT "perp_plan_orders_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_positions" ADD CONSTRAINT "perp_positions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_positions" ADD CONSTRAINT "perp_positions_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_tpsl_amendments" ADD CONSTRAINT "perp_tpsl_amendments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_tpsl_amendments" ADD CONSTRAINT "perp_tpsl_amendments_account_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."perp_tpsl_leg_sightings" ADD CONSTRAINT "perp_tpsl_leg_sightings_account_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."equity_snapshots" ADD CONSTRAINT "equity_snapshots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_lot_id_position_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "hoko"."position_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_close_fill_id_fills_id_fk" FOREIGN KEY ("close_fill_id") REFERENCES "hoko"."fills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_settlement_id_option_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "hoko"."option_settlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lot_closes" ADD CONSTRAINT "position_lot_closes_close_order_id_orders_id_fk" FOREIGN KEY ("close_order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lots" ADD CONSTRAINT "position_lots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lots" ADD CONSTRAINT "position_lots_exchange_account_id_exchange_accounts_id_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lots" ADD CONSTRAINT "position_lots_open_fill_id_fills_id_fk" FOREIGN KEY ("open_fill_id") REFERENCES "hoko"."fills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lots" ADD CONSTRAINT "position_lots_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."position_lots" ADD CONSTRAINT "position_lots_template_id_tpsl_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "hoko"."tpsl_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."template_propagation_items" ADD CONSTRAINT "template_propagation_items_run_id_template_propagations_id_fk" FOREIGN KEY ("run_id") REFERENCES "hoko"."template_propagations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."template_propagation_items" ADD CONSTRAINT "template_propagation_items_local_order_id_orders_id_fk" FOREIGN KEY ("local_order_id") REFERENCES "hoko"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."template_propagations" ADD CONSTRAINT "template_propagations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."template_propagations" ADD CONSTRAINT "template_propagations_template_id_tpsl_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "hoko"."tpsl_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."tpsl_templates" ADD CONSTRAINT "tpsl_templates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."watchlist_items" ADD CONSTRAINT "watchlist_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conditional_orders_status_idx" ON "hoko"."conditional_orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "conditional_orders_source_order_idx" ON "hoko"."conditional_orders" USING btree ("source_order_id");--> statement-breakpoint
CREATE INDEX "conditional_orders_plan_request_idx" ON "hoko"."conditional_orders" USING btree ("plan_request_id") WHERE "hoko"."conditional_orders"."plan_request_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "conditional_orders_client_ref_uq" ON "hoko"."conditional_orders" USING btree ("client_ref") WHERE "hoko"."conditional_orders"."client_ref" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "conditional_orders_group_kind_uq" ON "hoko"."conditional_orders" USING btree ("group_id","kind") WHERE "hoko"."conditional_orders"."kind" in ('entry','timed_close');--> statement-breakpoint
CREATE UNIQUE INDEX "exchange_accounts_user_account_active_uq" ON "hoko"."exchange_accounts" USING btree ("user_id","exchange","simulated","exchange_account_ref") WHERE "hoko"."exchange_accounts"."status" <> 'unbound';--> statement-breakpoint
CREATE UNIQUE INDEX "funding_payments_account_record_uq" ON "hoko"."funding_payments" USING btree ("exchange_account_id","exchange_record_id");--> statement-breakpoint
CREATE INDEX "funding_payments_user_settled_idx" ON "hoko"."funding_payments" USING btree ("user_id","settled_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_user_dedupe_uq" ON "hoko"."notifications" USING btree ("user_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "hoko"."notifications" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notifications_user_unread_idx" ON "hoko"."notifications" USING btree ("user_id") WHERE "hoko"."notifications"."read_at" is null;--> statement-breakpoint
CREATE INDEX "notifications_user_thread_idx" ON "hoko"."notifications" USING btree ("user_id","thread_key") WHERE "hoko"."notifications"."thread_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint_uq" ON "hoko"."push_subscriptions" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_idx" ON "hoko"."push_subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_bindings_chat_uq" ON "hoko"."telegram_bindings" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "telegram_bindings_user_idx" ON "hoko"."telegram_bindings" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "telegram_thread_anchors_created_idx" ON "hoko"."telegram_thread_anchors" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "option_positions_account_symbol_side_idx" ON "hoko"."option_positions" USING btree ("exchange_account_id","symbol","side");--> statement-breakpoint
CREATE UNIQUE INDEX "option_settlements_account_record_uq" ON "hoko"."option_settlements" USING btree ("exchange_account_id","exchange_record_id");--> statement-breakpoint
CREATE INDEX "option_settlements_user_settled_idx" ON "hoko"."option_settlements" USING btree ("user_id","settled_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "fills_account_symbol_fill_uq" ON "hoko"."fills" USING btree ("exchange_account_id","symbol","exchange_fill_id");--> statement-breakpoint
CREATE INDEX "fills_user_market_ts_idx" ON "hoko"."fills" USING btree ("user_id","market_type","ts" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "fills_user_ts_idx" ON "hoko"."fills" USING btree ("user_id","ts" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "fills_order_idx" ON "hoko"."fills" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "fills_account_ts_idx" ON "hoko"."fills" USING btree ("exchange_account_id","ts","id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_plan_request_uq" ON "hoko"."orders" USING btree ("plan_request_id") WHERE "hoko"."orders"."plan_request_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_parent_order_idx" ON "hoko"."orders" USING btree ("parent_order_id") WHERE "hoko"."orders"."parent_order_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_conditional_order_idx" ON "hoko"."orders" USING btree ("conditional_order_id") WHERE "hoko"."orders"."conditional_order_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_template_idx" ON "hoko"."orders" USING btree ("template_id") WHERE "hoko"."orders"."template_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_account_market_status_idx" ON "hoko"."orders" USING btree ("exchange_account_id","market_type","status");--> statement-breakpoint
CREATE INDEX "orders_user_market_open_idx" ON "hoko"."orders" USING btree ("user_id","market_type","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "hoko"."orders"."status" in ('pending','open','partiallyFilled');--> statement-breakpoint
CREATE INDEX "orders_user_market_created_idx" ON "hoko"."orders" USING btree ("user_id","market_type","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_user_created_idx" ON "hoko"."orders" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "orders_match_record_pending_uq" ON "hoko"."orders" USING btree ("match_record_id") WHERE "hoko"."orders"."match_record_id" is not null and "hoko"."orders"."status" not in ('rejected','canceled');--> statement-breakpoint
CREATE INDEX "perp_plan_order_requests_unknown_idx" ON "hoko"."perp_plan_order_requests" USING btree ("exchange_account_id","created_at") WHERE "hoko"."perp_plan_order_requests"."status" in ('pending','ack_unknown');--> statement-breakpoint
CREATE INDEX "perp_plan_order_requests_plan_order_id_idx" ON "hoko"."perp_plan_order_requests" USING btree ("user_id","plan_order_id") WHERE "hoko"."perp_plan_order_requests"."plan_order_id" is not null;--> statement-breakpoint
CREATE INDEX "perp_plan_order_requests_oco_idx" ON "hoko"."perp_plan_order_requests" USING btree ("exchange_account_id","oco_group_id") WHERE "hoko"."perp_plan_order_requests"."oco_group_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "perp_plan_orders_account_plan_id_uq" ON "hoko"."perp_plan_orders" USING btree ("exchange_account_id","plan_order_id");--> statement-breakpoint
CREATE INDEX "perp_plan_orders_user_created_idx" ON "hoko"."perp_plan_orders" USING btree ("user_id","exchange_created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "perp_positions_account_symbol_side_mode_idx" ON "hoko"."perp_positions" USING btree ("exchange_account_id","symbol","side","margin_mode");--> statement-breakpoint
CREATE INDEX "perp_tpsl_amendments_account_symbol_idx" ON "hoko"."perp_tpsl_amendments" USING btree ("exchange_account_id","symbol","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "perp_tpsl_leg_sightings_uq" ON "hoko"."perp_tpsl_leg_sightings" USING btree ("exchange_account_id","symbol","position_side","leg","exchange_order_id","trigger_price");--> statement-breakpoint
CREATE INDEX "perp_tpsl_leg_sightings_account_seen_idx" ON "hoko"."perp_tpsl_leg_sightings" USING btree ("exchange_account_id","last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "equity_snapshots_user_day_uq" ON "hoko"."equity_snapshots" USING btree ("user_id","day");--> statement-breakpoint
CREATE INDEX "equity_snapshots_user_day_idx" ON "hoko"."equity_snapshots" USING btree ("user_id","day" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "position_lot_closes_lot_fill_uq" ON "hoko"."position_lot_closes" USING btree ("lot_id","close_fill_id");--> statement-breakpoint
CREATE UNIQUE INDEX "position_lot_closes_lot_settlement_uq" ON "hoko"."position_lot_closes" USING btree ("lot_id","settlement_id");--> statement-breakpoint
CREATE INDEX "position_lot_closes_user_closed_idx" ON "hoko"."position_lot_closes" USING btree ("user_id","closed_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "position_lot_closes_lot_idx" ON "hoko"."position_lot_closes" USING btree ("lot_id");--> statement-breakpoint
CREATE INDEX "position_lot_closes_user_group_idx" ON "hoko"."position_lot_closes" USING btree ("user_id","close_group_key");--> statement-breakpoint
CREATE UNIQUE INDEX "position_lots_open_fill_uq" ON "hoko"."position_lots" USING btree ("exchange_account_id","symbol","side","margin_mode","open_fill_id");--> statement-breakpoint
CREATE INDEX "position_lots_open_scan_idx" ON "hoko"."position_lots" USING btree ("exchange_account_id","symbol","side","opened_at","id") WHERE "hoko"."position_lots"."remaining_qty"::numeric > 0;--> statement-breakpoint
CREATE INDEX "position_lots_user_symbol_idx" ON "hoko"."position_lots" USING btree ("user_id","market_type","symbol");--> statement-breakpoint
CREATE UNIQUE INDEX "template_propagation_items_run_order_uq" ON "hoko"."template_propagation_items" USING btree ("run_id","local_order_id");--> statement-breakpoint
CREATE INDEX "template_propagation_items_run_status_idx" ON "hoko"."template_propagation_items" USING btree ("run_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "template_propagations_active_uq" ON "hoko"."template_propagations" USING btree ("template_id") WHERE "hoko"."template_propagations"."status" in ('pending','running','partial');--> statement-breakpoint
CREATE INDEX "template_propagations_status_idx" ON "hoko"."template_propagations" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "tpsl_templates_user_default_uq" ON "hoko"."tpsl_templates" USING btree ("user_id","scope") WHERE "hoko"."tpsl_templates"."is_default" and "hoko"."tpsl_templates"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "tpsl_templates_user_adhoc_created_idx" ON "hoko"."tpsl_templates" USING btree ("user_id","adhoc","created_at") WHERE "hoko"."tpsl_templates"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "watchlist_items_user_scope_symbol_uq" ON "hoko"."watchlist_items" USING btree ("user_id","scope","symbol");