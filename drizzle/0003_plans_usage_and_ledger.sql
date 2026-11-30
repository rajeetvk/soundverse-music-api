CREATE TABLE "credit_ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"period" text NOT NULL,
	"entry_type" text NOT NULL,
	"credits" integer NOT NULL,
	"overage_credits" integer DEFAULT 0 NOT NULL,
	"license" text,
	"duration_sec" integer,
	"reference_id" text,
	"api_key_id" uuid,
	"used_after" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_ledger_credits_nonzero" CHECK ("credit_ledger"."credits" <> 0),
	CONSTRAINT "credit_ledger_entry_type_check" CHECK ("credit_ledger"."entry_type" in ('generation', 'refund', 'adjustment'))
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"monthly_credits" integer NOT NULL,
	"max_parallel" integer NOT NULL,
	"requests_per_hour" integer NOT NULL,
	"requests_per_day" integer NOT NULL,
	"licenses" text[] NOT NULL,
	"overage_allowed" boolean NOT NULL,
	"live_mode_allowed" boolean NOT NULL
);
--> statement-breakpoint
-- The plans from the brief. Seeded here (not in a later migration) because
-- accounts.plan_id below needs 'sandbox' to exist for existing accounts.
-- To change a plan later, UPDATE this table: no deploy needed.
INSERT INTO "plans" ("id", "name", "monthly_credits", "max_parallel", "requests_per_hour", "requests_per_day", "licenses", "overage_allowed", "live_mode_allowed") VALUES
  ('sandbox', 'Sandbox', 0,    1,  60,   500,   ARRAY['royalty_free'],                         false, false),
  ('starter', 'Starter', 200,  3,  300,  3000,  ARRAY['royalty_free','sync'],                  false, true),
  ('growth',  'Growth',  2000, 10, 2000, 30000, ARRAY['royalty_free','sync','full_ownership'], true,  true);
--> statement-breakpoint
CREATE TABLE "usage_periods" (
	"account_id" uuid NOT NULL,
	"period" text NOT NULL,
	"credits_used" integer DEFAULT 0 NOT NULL,
	"overage_credits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_periods_account_id_period_pk" PRIMARY KEY("account_id","period"),
	CONSTRAINT "usage_periods_nonnegative" CHECK ("usage_periods"."credits_used" >= 0 and "usage_periods"."overage_credits" >= 0)
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "plan_id" text DEFAULT 'sandbox' NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_periods" ADD CONSTRAINT "usage_periods_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_ledger_account_period_idx" ON "credit_ledger" USING btree ("account_id","period","id");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_type_reference_unique" ON "credit_ledger" USING btree ("account_id","entry_type","reference_id") WHERE "credit_ledger"."reference_id" is not null;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;