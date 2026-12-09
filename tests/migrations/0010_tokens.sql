CREATE TABLE "groundwork_alt"."alt_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"purpose" text NOT NULL,
	"subject" text NOT NULL,
	"hash" text NOT NULL,
	"data" jsonb,
	"uses" integer DEFAULT 0 NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "alt_tokens_kind_check" CHECK (kind in ('token', 'code'))
);
--> statement-breakpoint
CREATE TABLE "gw_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"purpose" text NOT NULL,
	"subject" text NOT NULL,
	"hash" text NOT NULL,
	"data" jsonb,
	"uses" integer DEFAULT 0 NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "gw_tokens_kind_check" CHECK (kind in ('token', 'code'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "alt_tokens_hash_idx" ON "groundwork_alt"."alt_tokens" USING btree ("hash") WHERE kind = 'token';--> statement-breakpoint
CREATE INDEX "alt_tokens_subject_idx" ON "groundwork_alt"."alt_tokens" USING btree ("subject","purpose","created_at");--> statement-breakpoint
CREATE INDEX "alt_tokens_expires_at_idx" ON "groundwork_alt"."alt_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "gw_tokens_hash_idx" ON "gw_tokens" USING btree ("hash") WHERE kind = 'token';--> statement-breakpoint
CREATE INDEX "gw_tokens_subject_idx" ON "gw_tokens" USING btree ("subject","purpose","created_at");--> statement-breakpoint
CREATE INDEX "gw_tokens_expires_at_idx" ON "gw_tokens" USING btree ("expires_at");