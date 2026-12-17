CREATE TABLE "hoko"."chart_states" (
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chart_states_pk" PRIMARY KEY("user_id","key"),
	CONSTRAINT "chart_states_key_len_chk" CHECK (char_length("hoko"."chart_states"."key") <= 128)
);
--> statement-breakpoint
ALTER TABLE "hoko"."chart_states" ADD CONSTRAINT "chart_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hoko"."users"("id") ON DELETE no action ON UPDATE no action;