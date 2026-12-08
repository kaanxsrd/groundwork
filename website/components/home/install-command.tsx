"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";

const MANAGERS = {
  npm: "npm install",
  pnpm: "pnpm add",
  bun: "bun add",
  yarn: "yarn add",
} as const;

type Manager = keyof typeof MANAGERS;

/** The install command, with a switch per package manager and a copy button. */
export function InstallCommand({ packages, className }: { packages: string; className?: string }) {
  const [manager, setManager] = useState<Manager>("npm");
  const [copied, setCopied] = useState(false);
  const command = `${MANAGERS[manager]} ${packages}`;

  async function copy() {
    await navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div
      className={cn(
        "w-full max-w-xl overflow-hidden rounded-xl border bg-fd-card/80 shadow-lg shadow-indigo-500/5 backdrop-blur",
        className,
      )}
    >
      <div className="flex items-center gap-1 border-b px-2 pt-2" role="tablist">
        {(Object.keys(MANAGERS) as Manager[]).map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={manager === name}
            onClick={() => setManager(name)}
            className={cn(
              "-mb-px border-b-2 px-3 pb-2 font-mono text-xs transition-colors",
              manager === name
                ? "border-fd-primary text-fd-foreground"
                : "border-transparent text-fd-muted-foreground hover:text-fd-foreground",
            )}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="select-none font-mono text-sm text-fd-primary">$</span>
        <code className="flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm">
          {command}
        </code>
        <button
          type="button"
          onClick={copy}
          aria-label={copied ? "Copied" : "Copy the command"}
          className="rounded-md p-1.5 text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground"
        >
          {copied ? <Check className="size-4 text-emerald-500" /> : <Copy className="size-4" />}
        </button>
      </div>
    </div>
  );
}
