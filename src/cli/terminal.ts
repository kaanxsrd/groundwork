// Colors, symbols and tables for the CLI, with no dependencies. Colors follow NO_COLOR and
// FORCE_COLOR, and are off when stdout isn't a terminal, so piped output stays plain.
import { stripVTControlCharacters } from "node:util";

const env = process.env;

function supportsColor(stream: NodeJS.WriteStream): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  return stream.isTTY === true && env.TERM !== "dumb";
}

let colors = supportsColor(process.stdout);
const trueColor = env.COLORTERM === "truecolor" || env.COLORTERM === "24bit";

/** Turns colors on or off, such as for `--no-color`. */
export function setColors(on: boolean): void {
  colors = on;
}

export function colorsEnabled(): boolean {
  return colors;
}

const wrap =
  (open: string, close: string) =>
  (text: string | number): string =>
    colors ? `\x1b[${open}m${text}\x1b[${close}m` : String(text);

const rgb = (r: number, g: number, b: number, fallback: number) =>
  wrap(trueColor ? `38;2;${r};${g};${b}` : `38;5;${fallback}`, "39");

export const c = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  italic: wrap("3", "23"),
  underline: wrap("4", "24"),
  inverse: wrap("7", "27"),
  red: wrap("31", "39"),
  green: wrap("32", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  magenta: wrap("35", "39"),
  cyan: wrap("36", "39"),
  gray: wrap("90", "39"),
  /** The README banner's indigo. */
  indigo: rgb(129, 140, 248, 105),
  lavender: rgb(165, 180, 252, 147),
};

export const symbols = {
  ok: "✔",
  fail: "✖",
  warn: "▲",
  info: "●",
  pending: "○",
  arrow: "›",
  pointer: "❯",
  bullet: "•",
  line: "─",
};

/** The width of `text` on screen, without its escape codes. */
export function visibleWidth(text: string): number {
  return stripVTControlCharacters(text).length;
}

/** `text` cut to `width` characters on screen with an ellipsis. Only for text without escape codes. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  return width === 1 ? "…" : `${text.slice(0, width - 1)}…`;
}

/** `text` padded with spaces to `width` on screen, counting escape codes as zero width. */
export function pad(text: string, width: number, align: "left" | "right" = "left"): string {
  const gap = Math.max(0, width - visibleWidth(text));
  return align === "left" ? text + " ".repeat(gap) : " ".repeat(gap) + text;
}

export interface Column<T> {
  readonly header: string;
  readonly value: (row: T) => string;
  /** Colors the cell after it's been fitted, so the width counts only the text. */
  readonly color?: ((text: string, row: T) => string) | undefined;
  readonly align?: "left" | "right" | undefined;
  /** The most characters this column takes before it's truncated. */
  readonly max?: number | undefined;
}

/** Rows as an aligned table with a dim header, one string per line. */
export function table<T>(rows: readonly T[], columns: readonly Column<T>[]): string[] {
  const cells = rows.map((row) =>
    columns.map((column) => truncate(column.value(row), column.max ?? 80)),
  );
  const widths = columns.map((column, index) =>
    Math.max(column.header.length, ...cells.map((row) => row[index]?.length ?? 0)),
  );
  const header = columns
    .map((column, index) => c.dim(pad(column.header, widths[index] ?? 0, column.align)))
    .join("  ");
  const lines = cells.map((row, rowIndex) =>
    columns
      .map((column, index) => {
        const text = pad(row[index] ?? "", widths[index] ?? 0, column.align);
        const source = rows[rowIndex];
        return column.color && source !== undefined ? column.color(text, source) : text;
      })
      .join("  ")
      .trimEnd(),
  );
  return [header.trimEnd(), ...lines];
}

/** "3m ago", "in 2h", "just now": a short relative time. */
export function relativeTime(date: Date | null, now = Date.now()): string {
  if (date === null) return "—";
  const ms = date.getTime() - now;
  const abs = Math.abs(ms);
  if (abs < 5_000) return "just now";
  const text = shortDuration(abs);
  return ms < 0 ? `${text} ago` : `in ${text}`;
}

/** 950ms, 12s, 4m, 3h, 2d. */
export function shortDuration(ms: number): string {
  // each unit is used while it rounds below the next one: 59.9 minutes is "1h", not "60m"
  if (Math.round(ms) < 1_000) return `${Math.round(ms)}ms`;
  if (Math.round(ms / 1_000) < 60) return `${Math.round(ms / 1_000)}s`;
  if (Math.round(ms / 60_000) < 60) return `${Math.round(ms / 60_000)}m`;
  if (Math.round(ms / 3_600_000) < 24) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

/** Writes lines to stdout. */
export function print(...lines: string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** Writes lines to stderr. */
export function printError(...lines: string[]): void {
  process.stderr.write(`${lines.join("\n")}\n`);
}
