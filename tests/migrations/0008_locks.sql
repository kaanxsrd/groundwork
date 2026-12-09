CREATE TABLE "groundwork_alt"."alt_locks" (
	"name" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"token" bigint NOT NULL,
	"acquired_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gw_locks" (
	"name" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"token" bigint NOT NULL,
	"acquired_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "alt_locks_expires_at_idx" ON "groundwork_alt"."alt_locks" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "gw_locks_expires_at_idx" ON "gw_locks" USING btree ("expires_at");