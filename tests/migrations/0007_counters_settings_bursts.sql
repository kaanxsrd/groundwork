CREATE TABLE "groundwork_alt"."alt_bursts" (
	"key" text NOT NULL,
	"member" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "alt_bursts_pkey" PRIMARY KEY("key","member")
);
--> statement-breakpoint
CREATE TABLE "groundwork_alt"."alt_counters" (
	"name" text NOT NULL,
	"subject" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"value" double precision DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "alt_counters_pkey" PRIMARY KEY("name","subject","bucket")
);
--> statement-breakpoint
CREATE TABLE "groundwork_alt"."alt_settings" (
	"namespace" text NOT NULL,
	"scope" text NOT NULL,
	"value" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "alt_settings_pkey" PRIMARY KEY("namespace","scope")
);
--> statement-breakpoint
CREATE TABLE "gw_bursts" (
	"key" text NOT NULL,
	"member" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "gw_bursts_pkey" PRIMARY KEY("key","member")
);
--> statement-breakpoint
CREATE TABLE "gw_counters" (
	"name" text NOT NULL,
	"subject" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"value" double precision DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "gw_counters_pkey" PRIMARY KEY("name","subject","bucket")
);
--> statement-breakpoint
CREATE TABLE "gw_settings" (
	"namespace" text NOT NULL,
	"scope" text NOT NULL,
	"value" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "gw_settings_pkey" PRIMARY KEY("namespace","scope")
);
--> statement-breakpoint
CREATE INDEX "alt_bursts_key_at_idx" ON "groundwork_alt"."alt_bursts" USING btree ("key","at");--> statement-breakpoint
CREATE INDEX "alt_bursts_expires_at_idx" ON "groundwork_alt"."alt_bursts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "alt_counters_name_bucket_idx" ON "groundwork_alt"."alt_counters" USING btree ("name","bucket");--> statement-breakpoint
CREATE INDEX "alt_counters_expires_at_idx" ON "groundwork_alt"."alt_counters" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "gw_bursts_key_at_idx" ON "gw_bursts" USING btree ("key","at");--> statement-breakpoint
CREATE INDEX "gw_bursts_expires_at_idx" ON "gw_bursts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "gw_counters_name_bucket_idx" ON "gw_counters" USING btree ("name","bucket");--> statement-breakpoint
CREATE INDEX "gw_counters_expires_at_idx" ON "gw_counters" USING btree ("expires_at");