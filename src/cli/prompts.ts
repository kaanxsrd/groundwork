// Interactive prompts on a raw terminal: text, confirm, select and multiselect. Without a terminal
// (CI, a pipe) they throw, and the command says which flag answers the question instead.
import { emitKeypressEvents } from "node:readline";
import { Cancelled, CliError } from "./errors.ts";
import { c, symbols, truncate, visibleWidth as visible } from "./terminal.ts";

export interface Key {
  readonly name?: string | undefined;
  readonly ctrl?: boolean | undefined;
  readonly meta?: boolean | undefined;
  readonly shift?: boolean | undefined;
  readonly sequence?: string | undefined;
}

export interface Choice<T extends string = string> {
  readonly value: T;
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
}

export function interactive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** Runs one prompt: draws it, feeds it keys until it resolves, then leaves a one-line summary. */
function session<T>(
  draw: () => string[],
  onKey: (input: string | undefined, key: Key) => { value: T } | undefined,
  summary: (value: T) => string,
  options: { readonly cursor?: boolean } = {},
): Promise<T> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!interactive())
    throw new CliError("This needs an answer, and there's no terminal to ask in.");
  return new Promise<T>((resolve, reject) => {
    let drawn = 0;
    const paint = (lines: string[]) => {
      const width = Math.max(20, (stdout.columns ?? 80) - 1);
      const fitted = lines.map((line) => line);
      let out = "";
      if (drawn > 1) out += `\x1b[${drawn - 1}A`;
      out += "\r\x1b[J";
      out += fitted.join("\n");
      stdout.write(out);
      drawn = fitted.reduce((sum, line) => sum + Math.max(1, Math.ceil(visible(line) / width)), 0);
    };
    const finish = () => {
      stdin.off("keypress", handler);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      if (!options.cursor) stdout.write("\x1b[?25h");
    };
    const handler = (input: string | undefined, key: Key = {}) => {
      if ((key.ctrl && key.name === "c") || key.name === "escape") {
        paint([`${c.red(symbols.fail)} ${c.dim("Cancelled")}`]);
        stdout.write("\n");
        finish();
        reject(new Cancelled());
        return;
      }
      try {
        const result = onKey(input, key);
        if (result) {
          paint([summary(result.value)]);
          stdout.write("\n");
          finish();
          resolve(result.value);
          return;
        }
      } catch (error) {
        finish();
        reject(error);
        return;
      }
      paint(draw());
    };
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    if (!options.cursor) stdout.write("\x1b[?25l");
    stdin.on("keypress", handler);
    paint(draw());
  });
}

const question = (message: string) => `${c.indigo("?")} ${c.bold(message)}`;
const answered = (message: string, answer: string) =>
  `${c.green(symbols.ok)} ${message} ${c.dim(symbols.arrow)} ${c.lavender(answer)}`;

export async function text(options: {
  readonly message: string;
  readonly default?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly validate?: ((value: string) => string | null) | undefined;
}): Promise<string> {
  let value = "";
  let error: string | null = null;
  return session(
    () => {
      const shown =
        value === "" && (options.default ?? options.placeholder)
          ? c.dim(options.default ?? options.placeholder ?? "")
          : value;
      const lines = [`${question(options.message)} ${shown}${c.inverse(" ")}`];
      if (error) lines.push(`  ${c.red(error)}`);
      return lines;
    },
    (input, key) => {
      if (key.name === "return" || key.name === "enter") {
        const result = value === "" ? (options.default ?? "") : value;
        error = options.validate?.(result) ?? null;
        return error === null ? { value: result } : undefined;
      }
      if (key.name === "backspace") value = value.slice(0, -1);
      else if (key.name === "tab" && value === "" && options.default) value = options.default;
      else if (key.ctrl && key.name === "u") value = "";
      else if (input && !key.ctrl && !key.meta && input >= " " && input !== "\x7f") value += input;
      error = null;
      return undefined;
    },
    (result) => answered(options.message, result === "" ? c.dim("(none)") : result),
  );
}

export async function confirm(options: {
  readonly message: string;
  readonly default?: boolean | undefined;
}): Promise<boolean> {
  let value = options.default ?? true;
  return session(
    () => [
      `${question(options.message)} ${value ? c.underline("Yes") : c.dim("Yes")} ${c.dim("/")} ${value ? c.dim("No") : c.underline("No")}`,
    ],
    (input, key) => {
      if (key.name === "return" || key.name === "enter") return { value };
      if (input === "y" || input === "Y") return { value: true };
      if (input === "n" || input === "N") return { value: false };
      if (key.name === "left" || key.name === "right" || key.name === "tab" || input === " ") {
        value = !value;
      }
      return undefined;
    },
    (result) => answered(options.message, result ? "Yes" : "No"),
  );
}

function choiceLines<T extends string>(
  choices: readonly Choice<T>[],
  cursor: number,
  marker: (choice: Choice<T>, index: number) => string,
): string[] {
  const height = Math.max(5, Math.min(choices.length, (process.stdout.rows ?? 24) - 4));
  const start = Math.min(
    Math.max(0, cursor - Math.floor(height / 2)),
    Math.max(0, choices.length - height),
  );
  const width = (process.stdout.columns ?? 80) - 8;
  return choices.slice(start, start + height).map((choice, offset) => {
    const index = start + offset;
    const active = index === cursor;
    const label = choice.label ?? choice.value;
    const hint = choice.hint
      ? `  ${c.dim(truncate(choice.hint, Math.max(0, width - label.length - 4)))}`
      : "";
    const pointer = active ? c.indigo(symbols.pointer) : " ";
    return `${pointer} ${marker(choice, index)}${active ? c.bold(label) : label}${hint}`;
  });
}

export async function select<T extends string>(options: {
  readonly message: string;
  readonly choices: readonly Choice<T>[];
  readonly default?: T | undefined;
}): Promise<T> {
  if (options.choices.length === 0)
    throw new CliError(`Nothing to choose for "${options.message}".`);
  let cursor = Math.max(
    0,
    options.choices.findIndex((choice) => choice.value === options.default),
  );
  let typed = "";
  return session(
    () => [
      `${question(options.message)} ${c.dim("↑↓ to move, enter to pick")}`,
      ...choiceLines(options.choices, cursor, () => ""),
    ],
    (input, key) => {
      const count = options.choices.length;
      if (key.name === "up" || input === "k") cursor = (cursor - 1 + count) % count;
      else if (key.name === "down" || input === "j") cursor = (cursor + 1) % count;
      else if (key.name === "home") cursor = 0;
      else if (key.name === "end") cursor = count - 1;
      else if (key.name === "return" || key.name === "enter") {
        const choice = options.choices[cursor];
        return choice ? { value: choice.value } : undefined;
      } else if (input && /^[a-z0-9]$/i.test(input)) {
        // typing jumps to the first choice that starts with what's typed
        typed += input.toLowerCase();
        const found = options.choices.findIndex((choice) =>
          (choice.label ?? choice.value).toLowerCase().startsWith(typed),
        );
        if (found === -1) typed = input.toLowerCase();
        else cursor = found;
      }
      return undefined;
    },
    (value) =>
      answered(
        options.message,
        options.choices.find((choice) => choice.value === value)?.label ?? value,
      ),
  );
}

export async function multiselect<T extends string>(options: {
  readonly message: string;
  readonly choices: readonly Choice<T>[];
  readonly default?: readonly T[] | undefined;
}): Promise<T[]> {
  const chosen = new Set<T>(options.default ?? []);
  let cursor = 0;
  return session(
    () => [
      `${question(options.message)} ${c.dim("space to pick, a for all, enter when done")}`,
      ...choiceLines(options.choices, cursor, (choice) =>
        chosen.has(choice.value) ? `${c.green("◉")} ` : `${c.dim("◯")} `,
      ),
    ],
    (input, key) => {
      const count = options.choices.length;
      if (key.name === "up" || input === "k") cursor = (cursor - 1 + count) % count;
      else if (key.name === "down" || input === "j") cursor = (cursor + 1) % count;
      else if (input === " ") {
        const choice = options.choices[cursor];
        if (choice) {
          if (chosen.has(choice.value)) chosen.delete(choice.value);
          else chosen.add(choice.value);
        }
      } else if (input === "a") {
        const all = chosen.size === count;
        chosen.clear();
        if (!all) for (const choice of options.choices) chosen.add(choice.value);
      } else if (key.name === "return" || key.name === "enter") {
        return {
          value: options.choices.map((choice) => choice.value).filter((value) => chosen.has(value)),
        };
      }
      return undefined;
    },
    (values) => answered(options.message, values.length > 0 ? values.join(", ") : "(none)"),
  );
}
