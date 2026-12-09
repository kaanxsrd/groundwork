import {
  ArrowRight,
  Bot,
  ChartColumn,
  Database,
  Gauge,
  GitMerge,
  Globe,
  KeyRound,
  LockKeyhole,
  type LucideIcon,
  Repeat2,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Table2,
  TicketCheck,
  Triangle,
  Type,
  Webhook,
  Workflow,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { CodeShowcase } from "@/components/home/code-showcase";
import { InstallCommand } from "@/components/home/install-command";
import { NotifyDiagram } from "@/components/home/notify-diagram";
import { Strata } from "@/components/home/strata";
import { Logo } from "@/components/logo";
import { version } from "@/content/version.json";
import { cn } from "@/lib/cn";
import { githubUrl, npmUrl, packageName } from "@/lib/shared";

const PACKAGES = `${packageName} drizzle-orm postgres`;

const PRINCIPLES: { icon: LucideIcon; title: string; text: string; wide?: boolean }[] = [
  {
    icon: Table2,
    title: "Your schema",
    text: "The tables are factories you export from your own Drizzle schema, and your drizzle-kit migrates them. groundwork never runs DDL.",
    wide: true,
  },
  {
    icon: GitMerge,
    title: "Your transaction",
    text: "Pass { tx }, and an audit entry or an enqueued job commits or rolls back with the change that caused it.",
  },
  {
    icon: Type,
    title: "Your names, typed",
    text: "Scopes, audit actions and job payloads are declared once, and TypeScript checks every place they're used.",
  },
  {
    icon: Database,
    title: "Only Postgres",
    text: "A rate-limit check is one round trip. Redis is an option for rate limits, never a requirement.",
  },
  {
    icon: ShieldCheck,
    title: "Secure by default",
    text: "Keys, subjects and idempotency keys are stored as HMACs under a secret you can rotate, comparisons are timing-safe, and secrets never reach a log.",
  },
];

const MODULES: { icon: LucideIcon; title: string; href: string; text: string }[] = [
  {
    icon: Gauge,
    title: "Rate limiting",
    href: "/docs/rate-limiting",
    text: "Fixed windows and token buckets in one atomic statement, with the standard RateLimit headers and a memory fallback.",
  },
  {
    icon: ScrollText,
    title: "Audit log",
    href: "/docs/audit",
    text: "Typed actions recorded in your transaction, field-level diffs, redaction, and keyset pagination that never skips a row.",
  },
  {
    icon: KeyRound,
    title: "Scoped API keys",
    href: "/docs/api-keys",
    text: "Keys secret scanners recognise, rotation with a grace period, IP and origin allowlists, per-key limits and quotas.",
  },
  {
    icon: Workflow,
    title: "Background jobs",
    href: "/docs/jobs",
    text: "Enqueued in your transaction, claimed in batches, leased, retried with jitter, with schedules and cron slots in a time zone.",
  },
  {
    icon: Repeat2,
    title: "Idempotency keys",
    href: "/docs/idempotency",
    text: "Safe retries per the IETF draft: a repeat gets the stored response, a concurrent duplicate gets a 409.",
  },
  {
    icon: Webhook,
    title: "Webhooks",
    href: "/docs/webhooks",
    text: "Signed the Standard Webhooks way, queued in your transaction, retried for a day, with verifyWebhook for receivers.",
  },
  {
    icon: ChartColumn,
    title: "Counters and quotas",
    href: "/docs/counters",
    text: "Numbers per subject in hour, day, week or month buckets in a time zone, for charts and leaderboards, and quotas that never go past their limit.",
  },
  {
    icon: SlidersHorizontal,
    title: "Settings",
    href: "/docs/settings",
    text: "Per guild, user or team over defaults, checked against a schema, changed by merging patches, every change audited.",
  },
  {
    icon: Zap,
    title: "Burst detection",
    href: "/docs/bursts",
    text: "Trips when enough different members hit a scope within a window, such as a raid, with exactly one alert per trip.",
  },
  {
    icon: LockKeyhole,
    title: "Distributed locks",
    href: "/docs/locks",
    text: "One holder per name across every process, leases that free a crashed holder's locks, and fencing tokens.",
  },
  {
    icon: TicketCheck,
    title: "One-time tokens",
    href: "/docs/tokens",
    text: "Password reset links, invites and email codes, stored as HMACs, each used at most as often as allowed, with a cap on wrong guesses.",
  },
];

const RUNTIMES: { icon: LucideIcon; name: string; href: string }[] = [
  { icon: Triangle, name: "Next.js 16", href: "/docs/next" },
  { icon: Globe, name: "Bun.serve", href: "/docs/http" },
  { icon: Globe, name: "Hono", href: "/docs/http" },
  { icon: Globe, name: "Deno", href: "/docs/http" },
  { icon: Globe, name: "tRPC", href: "/docs/http#trpc" },
  { icon: Bot, name: "Discord bots", href: "/docs/backend" },
];

const STATS = [
  { value: "1", label: "round trip per rate-limit check" },
  { value: "1,000", label: "jobs in one enqueueMany statement" },
  { value: "3", label: "Postgres drivers tested in CI" },
  { value: "0", label: "Redis servers required" },
];

export default function HomePage() {
  return (
    <main className="relative flex flex-1 flex-col overflow-x-clip">
      <Hero />
      <Stats />
      <Showcase />
      <Principles />
      <Modules />
      <Notify />
      <Runtimes />
      <CallToAction />
      <Footer />
    </main>
  );
}

function Hero() {
  return (
    <section className="relative">
      <div aria-hidden="true" className="bg-grid -z-10 absolute inset-0" />
      <div
        aria-hidden="true"
        className="-z-10 -translate-x-1/2 absolute -top-48 left-1/2 h-[520px] w-[min(1100px,100vw)] rounded-full bg-indigo-500/20 blur-3xl"
      />
      <div className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-14 px-6 pt-16 pb-20 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:pt-28">
        <div className="animate-rise">
          <Link
            href="/docs/tracing"
            className="group mb-6 inline-flex items-center gap-2 rounded-full border bg-fd-card/70 py-1 pr-3 pl-1 text-xs backdrop-blur transition-colors hover:border-fd-primary/50"
          >
            <span className="rounded-full bg-fd-primary px-2 py-0.5 font-medium font-mono text-fd-primary-foreground">
              v{version}
            </span>
            <span className="text-fd-muted-foreground">
              OpenTelemetry tracing, and quotas on counters
            </span>
            <ArrowRight className="group-hover:translate-x-0.5 size-3 text-fd-muted-foreground transition-transform" />
          </Link>
          <h1 className="font-semibold text-4xl tracking-tight sm:text-5xl lg:text-6xl lg:leading-[1.05]">
            The plumbing every <span className="text-gradient">Postgres app</span> rebuilds.
          </h1>
          <p className="mt-6 max-w-xl text-fd-muted-foreground text-lg leading-relaxed">
            Rate limiting, audit logs, scoped API keys, background jobs and idempotency keys for
            TypeScript. The tables live in your Drizzle schema, every write joins your transaction,
            and you don't need Redis.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link
              href="/docs/quickstart"
              className="group inline-flex items-center gap-2 rounded-full bg-fd-primary px-5 py-2.5 font-medium text-fd-primary-foreground text-sm shadow-indigo-500/30 shadow-lg transition-all hover:shadow-indigo-500/40 hover:shadow-xl"
            >
              Get started
              <ArrowRight className="group-hover:translate-x-0.5 size-4 transition-transform" />
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 rounded-full border bg-fd-card/70 px-5 py-2.5 font-medium text-sm backdrop-blur transition-colors hover:bg-fd-accent"
            >
              Read the docs
            </Link>
            <a
              href={githubUrl}
              className="inline-flex items-center gap-2 rounded-full px-4 py-2.5 font-medium text-fd-muted-foreground text-sm transition-colors hover:text-fd-foreground"
            >
              <GitHubIcon className="size-4" />
              Star on GitHub
            </a>
          </div>
          <InstallCommand packages={PACKAGES} className="mt-10" />
        </div>
        <Strata className="animate-rise [animation-delay:150ms]" />
      </div>
    </section>
  );
}

function Stats() {
  return (
    <section className="border-y bg-fd-card/40">
      <dl className="mx-auto grid max-w-6xl grid-cols-2 divide-fd-border px-6 md:grid-cols-4 md:divide-x">
        {STATS.map((stat) => (
          <div key={stat.label} className="flex flex-col gap-1 px-2 py-8 md:px-8">
            <dd className="order-first font-semibold font-mono text-3xl tracking-tight">
              {stat.value}
            </dd>
            <dt className="text-fd-muted-foreground text-sm">{stat.label}</dt>
          </div>
        ))}
      </dl>
    </section>
  );
}

function SectionHeading({
  eyebrow,
  title,
  text,
  className,
}: {
  eyebrow: string;
  title: string;
  text?: string;
  className?: string;
}) {
  return (
    <div className={cn("max-w-2xl", className)}>
      <p className="font-mono text-fd-primary text-xs uppercase tracking-[0.2em]">{eyebrow}</p>
      <h2 className="mt-3 font-semibold text-3xl tracking-tight sm:text-4xl">{title}</h2>
      {text ? (
        <p className="mt-4 text-fd-muted-foreground text-lg leading-relaxed">{text}</p>
      ) : null}
    </div>
  );
}

function Showcase() {
  return (
    <section className="mx-auto grid w-full max-w-6xl grid-cols-1 items-center gap-12 px-6 py-24 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)]">
      <div>
        <SectionHeading
          eyebrow="One instance"
          title="A protected, audited, retry-safe route, in one handler."
          text="Create one instance with your own names, and the route wrappers nest with full typing. The audit entry and the job commit with your write, or not at all."
        />
        <ul className="mt-8 flex flex-col gap-3 text-sm">
          {[
            "withApiKey checks the key and its scopes, and answers 401, 403 or 429 for you",
            "withIdempotency gives a retry the first response back",
            "gw.audit.record only accepts the actions you declared",
            "enqueue in the transaction: no job for a write that rolled back",
          ].map((item) => (
            <li key={item} className="flex gap-3">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-fd-primary" />
              <span className="text-fd-muted-foreground">{item}</span>
            </li>
          ))}
        </ul>
        <Link
          href="/docs/quickstart"
          className="group mt-8 inline-flex items-center gap-1.5 font-medium text-fd-primary text-sm"
        >
          Follow the quickstart
          <ArrowRight className="group-hover:translate-x-0.5 size-4 transition-transform" />
        </Link>
      </div>
      <CodeShowcase />
    </section>
  );
}

function Principles() {
  return (
    <section className="relative border-t">
      <div aria-hidden="true" className="bg-grid -z-10 absolute inset-0 opacity-60" />
      <div className="mx-auto max-w-6xl px-6 py-24">
        <SectionHeading
          eyebrow="Why groundwork"
          title="Libraries exist for each piece. Most bring their own everything."
          text="Their own schema, their own migrations, a Redis server or a hosted service. groundwork works differently."
        />
        <div className="mt-12 grid gap-4 md:grid-cols-3">
          {PRINCIPLES.map((principle) => (
            <div
              key={principle.title}
              className={cn(
                "group relative overflow-hidden rounded-2xl border bg-fd-card/70 p-6 backdrop-blur transition-colors hover:border-fd-primary/40",
                principle.wide && "md:col-span-2",
              )}
            >
              <div
                aria-hidden="true"
                className="-right-16 -top-16 absolute size-40 rounded-full bg-indigo-500/10 opacity-0 blur-2xl transition-opacity duration-500 group-hover:opacity-100"
              />
              <principle.icon className="size-5 text-fd-primary" />
              <h3 className="mt-4 font-semibold">{principle.title}</h3>
              <p className="mt-2 text-fd-muted-foreground text-sm leading-relaxed">
                {principle.text}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function Modules() {
  return (
    <section className="mx-auto max-w-6xl px-6 py-24">
      <div className="flex flex-wrap items-end justify-between gap-6">
        <SectionHeading
          eyebrow="Modules"
          title="Use all of them, or only the one you need."
          text="Each module also works on its own, without createGroundwork. Export only the tables you use."
        />
        <Link
          href="/docs"
          className="group inline-flex items-center gap-1.5 font-medium text-fd-primary text-sm"
        >
          Browse the guides
          <ArrowRight className="group-hover:translate-x-0.5 size-4 transition-transform" />
        </Link>
      </div>
      <div className="mt-12 grid gap-px overflow-hidden rounded-2xl border bg-fd-border sm:grid-cols-2 xl:grid-cols-5">
        {MODULES.map((module) => (
          <Link
            key={module.title}
            href={module.href}
            className="group relative bg-fd-background p-6 transition-colors hover:bg-fd-card"
          >
            <div className="flex items-center justify-between">
              <span className="grid size-10 place-items-center rounded-lg bg-indigo-500/10 text-fd-primary ring-1 ring-indigo-500/20 ring-inset">
                <module.icon className="size-5" />
              </span>
              <ArrowRight className="-translate-x-1 size-4 text-fd-muted-foreground opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-100" />
            </div>
            <h3 className="mt-5 font-semibold">{module.title}</h3>
            <p className="mt-2 text-fd-muted-foreground text-sm leading-relaxed">{module.text}</p>
          </Link>
        ))}
      </div>
    </section>
  );
}

function Notify() {
  return (
    <section className="border-y bg-gradient-to-b from-indigo-500/[0.06] to-transparent">
      <div className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-6 py-24 lg:grid-cols-2">
        <div>
          <SectionHeading
            eyebrow="Since 1.3"
            title="Jobs start in milliseconds, not at the next poll."
            text="With jobs: { notify: true }, enqueueing wakes idle workers through Postgres LISTEN/NOTIFY, in the same statement. Inside your transaction, the notification goes out on commit, and never on rollback."
          />
          <Link
            href="/docs/jobs#waking-workers-at-once"
            className="group mt-8 inline-flex items-center gap-1.5 font-medium text-fd-primary text-sm"
          >
            How workers wake
            <ArrowRight className="group-hover:translate-x-0.5 size-4 transition-transform" />
          </Link>
        </div>
        <NotifyDiagram />
      </div>
    </section>
  );
}

function Runtimes() {
  return (
    <section className="mx-auto max-w-6xl px-6 py-24 text-center">
      <SectionHeading
        className="mx-auto"
        eyebrow="Runs where you run"
        title="Not only for Next.js."
        text="Everything works in any Node or Bun process: route wrappers for any Request/Response server, and patterns for bots and long-running backends."
      />
      <div className="mt-10 flex flex-wrap justify-center gap-3">
        {RUNTIMES.map((runtime) => (
          <Link
            key={runtime.name}
            href={runtime.href}
            className="inline-flex items-center gap-2 rounded-full border bg-fd-card/70 px-4 py-2 text-sm transition-colors hover:border-fd-primary/40 hover:bg-fd-accent"
          >
            <runtime.icon className="size-4 text-fd-primary" />
            {runtime.name}
          </Link>
        ))}
      </div>
      <p className="mt-8 text-fd-muted-foreground text-sm">
        PostgreSQL 16+ · drizzle-orm 0.45 with postgres, pg or Bun.SQL · Node.js 22+ or Bun 1.4+ ·
        ESM only
      </p>
    </section>
  );
}

function CallToAction() {
  return (
    <section className="px-6 pb-24">
      <div className="relative mx-auto max-w-6xl overflow-hidden rounded-3xl border bg-fd-card px-6 py-16 text-center sm:px-12">
        <div aria-hidden="true" className="bg-grid -z-0 absolute inset-0 opacity-70" />
        <div
          aria-hidden="true"
          className="-translate-x-1/2 absolute -bottom-40 left-1/2 h-80 w-[700px] rounded-full bg-indigo-500/25 blur-3xl"
        />
        <div className="relative">
          <h2 className="font-semibold text-3xl tracking-tight sm:text-4xl">
            Stop rebuilding the boring parts.
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-fd-muted-foreground text-lg">
            Add the tables, create one instance, and protect your first route.
          </p>
          <div className="mt-8 flex justify-center">
            <InstallCommand packages={PACKAGES} />
          </div>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Link
              href="/docs/quickstart"
              className="group inline-flex items-center gap-2 rounded-full bg-fd-primary px-5 py-2.5 font-medium text-fd-primary-foreground text-sm shadow-indigo-500/30 shadow-lg"
            >
              Read the quickstart
              <ArrowRight className="group-hover:translate-x-0.5 size-4 transition-transform" />
            </Link>
            <Link
              href="/docs/api"
              className="inline-flex items-center gap-2 rounded-full border bg-fd-background/70 px-5 py-2.5 font-medium text-sm transition-colors hover:bg-fd-accent"
            >
              API reference
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function Footer() {
  const links = [
    { text: "Docs", href: "/docs" },
    { text: "API", href: "/docs/api" },
    { text: "Changelog", href: "/docs/changelog" },
    { text: "GitHub", href: githubUrl },
    { text: "npm", href: npmUrl },
    { text: "Security", href: `${githubUrl}/blob/main/SECURITY.md` },
  ];
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-6 px-6 py-10 text-fd-muted-foreground text-sm md:flex-row">
        <div className="flex items-center gap-2">
          <Logo className="size-5" />
          <span className="font-medium text-fd-foreground">groundwork</span>
          <span>· MIT licensed</span>
        </div>
        <nav className="flex flex-wrap justify-center gap-x-6 gap-y-2">
          {links.map((link) =>
            link.href.startsWith("http") ? (
              <a
                key={link.text}
                href={link.href}
                className="transition-colors hover:text-fd-foreground"
              >
                {link.text}
              </a>
            ) : (
              <Link
                key={link.text}
                href={link.href}
                className="transition-colors hover:text-fd-foreground"
              >
                {link.text}
              </Link>
            ),
          )}
        </nav>
      </div>
    </footer>
  );
}

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}
