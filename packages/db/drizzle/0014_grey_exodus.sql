CREATE TABLE "hoko"."paper_option_settlements" (
	"position_id" uuid PRIMARY KEY NOT NULL,
	"wallet_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"source" "hoko"."exchange_id" NOT NULL,
	"symbol" text NOT NULL,
	"currency" text NOT NULL,
	"qty" numeric NOT NULL,
	"delivery_price" numeric NOT NULL,
	"gross" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"ts" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_option_settlements_source_chk" CHECK ("hoko"."paper_option_settlements"."source" in ('okx','bitget')),
	CONSTRAINT "paper_option_settlements_amounts_chk" CHECK ("hoko"."paper_option_settlements"."qty" > 0 and "hoko"."paper_option_settlements"."delivery_price" > 0 and "hoko"."paper_option_settlements"."gross" >= 0 and "hoko"."paper_option_settlements"."fee" >= 0)
);
--> statement-breakpoint
ALTER TABLE "hoko"."paper_option_settlements" ADD CONSTRAINT "paper_option_settlements_position_id_paper_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "hoko"."paper_positions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."paper_option_settlements" ADD CONSTRAINT "paper_option_settlements_wallet_id_paper_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "hoko"."paper_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "paper_option_settlements_wallet_ts_idx" ON "hoko"."paper_option_settlements" USING btree ("wallet_id","ts");