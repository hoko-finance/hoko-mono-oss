CREATE TABLE "hoko"."rth_daily_bars" (
	"exchange" text NOT NULL,
	"env" text NOT NULL,
	"symbol" text NOT NULL,
	"price_type" text NOT NULL,
	"spec_id" text NOT NULL,
	"day" date NOT NULL,
	"open_time" timestamp with time zone NOT NULL,
	"open" numeric,
	"high" numeric,
	"low" numeric,
	"close" numeric,
	"volume" numeric,
	"empty" boolean DEFAULT false NOT NULL,
	"spans" text NOT NULL,
	"version" smallint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rth_daily_bars_pk" PRIMARY KEY("exchange","env","symbol","price_type","spec_id","day"),
	CONSTRAINT "rth_daily_bars_ohlc_chk" CHECK (("hoko"."rth_daily_bars"."empty" and "hoko"."rth_daily_bars"."open" is null and "hoko"."rth_daily_bars"."close" is null) or (not "hoko"."rth_daily_bars"."empty" and "hoko"."rth_daily_bars"."open" is not null and "hoko"."rth_daily_bars"."high" is not null and "hoko"."rth_daily_bars"."low" is not null and "hoko"."rth_daily_bars"."close" is not null and "hoko"."rth_daily_bars"."volume" is not null))
);
--> statement-breakpoint
CREATE TABLE "hoko"."rth_daily_series" (
	"exchange" text NOT NULL,
	"env" text NOT NULL,
	"symbol" text NOT NULL,
	"price_type" text NOT NULL,
	"spec_id" text NOT NULL,
	"genesis_day" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rth_daily_series_pk" PRIMARY KEY("exchange","env","symbol","price_type","spec_id")
);
