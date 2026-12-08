import { Database } from "lucide-react";
import Link from "next/link";
import type { CSSProperties } from "react";
import { cn } from "@/lib/cn";

const STRATA = [
  {
    name: "rate limits",
    href: "/docs/rate-limiting",
    note: "one round trip",
    indent: "8%",
    tone: "bg-indigo-200 text-indigo-950",
  },
  {
    name: "audit log",
    href: "/docs/audit",
    note: "in your tx",
    indent: "2%",
    tone: "bg-indigo-300 text-indigo-950",
  },
  {
    name: "api keys",
    href: "/docs/api-keys",
    note: "scoped, hashed",
    indent: "12%",
    tone: "bg-indigo-400 text-indigo-950",
  },
  {
    name: "jobs + schedules",
    href: "/docs/jobs",
    note: "LISTEN/NOTIFY",
    indent: "0%",
    tone: "bg-indigo-500 text-white",
  },
  {
    name: "idempotency keys",
    href: "/docs/idempotency",
    note: "IETF draft",
    indent: "6%",
    tone: "bg-indigo-600 text-white",
  },
  {
    name: "webhooks",
    href: "/docs/webhooks",
    note: "Standard Webhooks",
    indent: "14%",
    tone: "bg-indigo-700 text-white",
  },
  {
    name: "counters",
    href: "/docs/counters",
    note: "leaderboards",
    indent: "4%",
    tone: "bg-indigo-800 text-indigo-50",
  },
  {
    name: "settings · bursts",
    href: "/docs/settings",
    note: "audited",
    indent: "10%",
    tone: "bg-indigo-900 text-indigo-100",
  },
] as const;

/** groundwork's modules as strata on your own Postgres, after the README banner. Each one links to its guide. */
export function Strata({ className }: { className?: string }) {
  return (
    <div className={cn("relative", className)}>
      <div
        aria-hidden="true"
        className="-z-10 absolute inset-x-6 top-10 bottom-0 rounded-full bg-indigo-500/25 blur-3xl"
      />
      <ol className="flex flex-col gap-2">
        {STRATA.map((stratum, index) => (
          <li
            key={stratum.name}
            className="animate-stratum"
            style={
              {
                marginLeft: stratum.indent,
                animationDelay: `${120 + index * 70}ms`,
              } as CSSProperties
            }
          >
            <Link
              href={stratum.href}
              className={cn(
                "group flex items-center justify-between gap-4 rounded-lg px-4 py-2.5 font-mono text-sm shadow-sm ring-1 ring-black/5 ring-inset transition-all duration-300 hover:-translate-x-2 hover:shadow-indigo-500/30 hover:shadow-lg",
                stratum.tone,
              )}
            >
              <span className="font-medium">{stratum.name}</span>
              <span className="text-xs opacity-70 transition-opacity group-hover:opacity-100">
                {stratum.note}
              </span>
            </Link>
          </li>
        ))}
        <li
          className="animate-stratum mt-1"
          style={{ animationDelay: `${120 + STRATA.length * 70}ms` } as CSSProperties}
        >
          <div className="flex items-center justify-between gap-4 rounded-lg border border-dashed border-fd-muted-foreground/40 bg-fd-muted/60 px-4 py-3 font-mono text-sm text-fd-muted-foreground">
            <span className="inline-flex items-center gap-2">
              <Database className="size-4" />
              your postgres · your drizzle schema
            </span>
            <span className="text-xs">no redis</span>
          </div>
        </li>
      </ol>
    </div>
  );
}
