ALTER TABLE "hoko"."paper_ledger" ADD COLUMN "currency" text DEFAULT 'USDT' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_wallets" ADD COLUMN "initial_btc" numeric DEFAULT '10' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_wallets" ADD COLUMN "initial_eth" numeric DEFAULT '100' NOT NULL;--> statement-breakpoint
ALTER TABLE "hoko"."paper_ledger" ADD CONSTRAINT "paper_ledger_currency_chk" CHECK ("hoko"."paper_ledger"."currency" in ('USDT','BTC','ETH'));--> statement-breakpoint
ALTER TABLE "hoko"."paper_wallets" ADD CONSTRAINT "paper_wallets_initial_coins_chk" CHECK ("hoko"."paper_wallets"."initial_btc" >= 0 and "hoko"."paper_wallets"."initial_eth" >= 0);