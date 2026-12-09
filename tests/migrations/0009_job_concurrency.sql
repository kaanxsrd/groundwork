ALTER TABLE "groundwork_alt"."alt_jobs" ADD COLUMN "concurrency_key" text;--> statement-breakpoint
ALTER TABLE "gw_jobs" ADD COLUMN "concurrency_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "alt_jobs_concurrency_idx" ON "groundwork_alt"."alt_jobs" USING btree ("concurrency_key") WHERE concurrency_key is not null and status = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "gw_jobs_concurrency_idx" ON "gw_jobs" USING btree ("concurrency_key") WHERE concurrency_key is not null and status = 'running';