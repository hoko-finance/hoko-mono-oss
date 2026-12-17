CREATE TABLE "hoko"."perp_position_epochs" (
	"position_key" text PRIMARY KEY NOT NULL,
	"epoch" timestamp (3) with time zone NOT NULL,
	"held" boolean DEFAULT true NOT NULL,
	"origin" text NOT NULL,
	"anchor_thread_key" text,
	CONSTRAINT "perp_position_epochs_origin_chk" CHECK ("hoko"."perp_position_epochs"."origin" in ('hoko','external','legacy')),
	CONSTRAINT "perp_position_epochs_anchor_chk" CHECK ("hoko"."perp_position_epochs"."origin" <> 'hoko' or "hoko"."perp_position_epochs"."anchor_thread_key" is not null)
);
