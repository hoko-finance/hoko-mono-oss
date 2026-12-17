CREATE TABLE "hoko"."market_data_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"credentials_ciphertext" text NOT NULL,
	"dek_ciphertext" text NOT NULL,
	"kms_key_id" text NOT NULL,
	"key_hint" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_data_credentials_provider_ck" CHECK ("hoko"."market_data_credentials"."provider" in ('alpaca', 'massive'))
);
--> statement-breakpoint
CREATE TABLE "hoko"."market_data_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"routing" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hoko"."market_data_credentials" ADD CONSTRAINT "market_data_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hoko"."market_data_settings" ADD CONSTRAINT "market_data_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "market_data_credentials_user_provider_uq" ON "hoko"."market_data_credentials" USING btree ("user_id","provider");