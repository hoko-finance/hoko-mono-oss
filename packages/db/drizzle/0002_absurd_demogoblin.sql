CREATE TABLE "hoko"."exchange_position_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exchange_account_id" uuid NOT NULL,
	"exchange" "hoko"."exchange_id" NOT NULL,
	"simulated" boolean DEFAULT false NOT NULL,
	"symbol" text NOT NULL,
	"record_key" text NOT NULL,
	"side" text NOT NULL,
	"margin_mode" text NOT NULL,
	"closed" boolean NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"exchange_updated_at" timestamp with time zone NOT NULL,
	"open_quantity" numeric,
	"closed_quantity" numeric,
	"open_avg_price" numeric,
	"close_avg_price" numeric,
	"pnl" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"funding" numeric NOT NULL,
	"liquidation_penalty" numeric,
	"net_pnl" numeric,
	"currency" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hoko"."exchange_position_history" ADD CONSTRAINT "exchange_position_history_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."exchange_position_history" ADD CONSTRAINT "exchange_position_history_account_fk" FOREIGN KEY ("exchange_account_id") REFERENCES "hoko"."exchange_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "exchange_position_history_account_record_uq" ON "hoko"."exchange_position_history" USING btree ("exchange_account_id","record_key");--> statement-breakpoint
CREATE INDEX "exchange_position_history_pair_idx" ON "hoko"."exchange_position_history" USING btree ("exchange_account_id","symbol","side","margin_mode","opened_at");