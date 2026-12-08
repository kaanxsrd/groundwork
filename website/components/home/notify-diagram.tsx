import { Cpu, Send } from "lucide-react";

/** enqueue() commits, Postgres sends NOTIFY, an idle worker wakes: a dot travels from one to the other. */
export function NotifyDiagram() {
  return (
    <div className="relative rounded-2xl border bg-fd-card/70 p-6 backdrop-blur" aria-hidden="true">
      <div className="flex items-center justify-between gap-4 font-mono text-xs">
        <div className="flex flex-col items-center gap-2">
          <span className="grid size-12 place-items-center rounded-xl bg-indigo-500/15 text-fd-primary ring-1 ring-indigo-500/30">
            <Send className="size-5" />
          </span>
          <span>enqueue()</span>
        </div>
        <div className="relative h-px flex-1 bg-gradient-to-r from-indigo-500/10 via-indigo-500/60 to-indigo-500/10">
          <span className="absolute -top-5 left-1/2 -translate-x-1/2 whitespace-nowrap text-[10px] text-fd-muted-foreground uppercase tracking-widest">
            NOTIFY gw_jobs
          </span>
          <span className="animate-travel absolute -top-1 size-2 rounded-full bg-indigo-400 shadow-[0_0_12px_4px] shadow-indigo-400/60" />
        </div>
        <div className="flex flex-col items-center gap-2">
          <span className="grid size-12 place-items-center rounded-xl bg-emerald-500/15 text-emerald-500 ring-1 ring-emerald-500/30">
            <Cpu className="size-5" />
          </span>
          <span>work()</span>
        </div>
      </div>
      <dl className="mt-6 grid grid-cols-2 gap-4 border-t pt-5 text-sm">
        <div>
          <dt className="text-fd-muted-foreground">Without notify</dt>
          <dd className="mt-1 font-medium">a query every second</dd>
        </div>
        <div>
          <dt className="text-fd-muted-foreground">With notify</dt>
          <dd className="mt-1 font-medium">wakes in milliseconds</dd>
        </div>
      </dl>
    </div>
  );
}
