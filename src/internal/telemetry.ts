// OpenTelemetry without depending on it: the app passes its own `@opentelemetry/api`, and
// groundwork calls only the few functions typed below. Without it, nothing is traced, and the
// no-op version below costs a function call.
import { GroundworkError } from "./errors.ts";

/** Attribute values groundwork sets on its spans. */
export type SpanAttributes = Record<string, string | number | boolean>;

/** A trace context as `propagation.inject` writes it, such as `{ traceparent: "00-…" }`. */
export type TraceCarrier = Record<string, string>;

interface OtelSpan {
  setAttributes(attributes: SpanAttributes): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  recordException(exception: Error | string): void;
  end(): void;
}

interface OtelTracer {
  startSpan(
    name: string,
    options?: { kind?: number; attributes?: SpanAttributes },
    context?: unknown,
  ): OtelSpan;
}

/**
 * The parts of `@opentelemetry/api` groundwork uses. Pass the module itself:
 *
 * ```ts
 * import * as otel from "@opentelemetry/api";
 * const gw = createGroundwork({ db, tables, secret, opentelemetry: otel });
 * ```
 */
export interface OpenTelemetryApi {
  readonly trace: {
    getTracer(name: string, version?: string): OtelTracer;
    setSpan(context: unknown, span: OtelSpan): unknown;
  };
  readonly context: {
    active(): unknown;
    with<T>(context: unknown, fn: () => T): T;
  };
  readonly propagation: {
    inject(context: unknown, carrier: TraceCarrier): void;
    extract(context: unknown, carrier: TraceCarrier): unknown;
  };
}

/** `SpanKind` values, which are part of the OpenTelemetry spec. */
const KINDS = { internal: 0, producer: 3, consumer: 4 } as const;
const STATUS_ERROR = 2;
/** A stored trace context larger than this (a lot of baggage, say) isn't kept with a job. */
const MAX_CARRIER_LENGTH = 4_096;

export interface SpanHandle {
  set(attributes: SpanAttributes): void;
  /** Marks the span as failed, for an outcome that doesn't throw (a job that will be retried). */
  fail(error: unknown): void;
}

export interface SpanOptions {
  readonly kind?: keyof typeof KINDS | undefined;
  readonly attributes?: SpanAttributes | undefined;
  /** A trace context stored earlier, such as a job's: the span continues that trace. */
  readonly parent?: TraceCarrier | null | undefined;
}

export interface Telemetry {
  readonly enabled: boolean;
  /** Runs `fn` in a span, ended when it settles. An error it throws is recorded and rethrown. */
  span<T>(name: string, options: SpanOptions, fn: (span: SpanHandle) => T | Promise<T>): Promise<T>;
  /** The current trace context, to store with a job, or `null` when there's none. */
  carrier(): TraceCarrier | null;
}

const NO_SPAN: SpanHandle = { set() {}, fail() {} };

export const NO_TELEMETRY: Telemetry = {
  enabled: false,
  async span(_name, _options, fn) {
    return fn(NO_SPAN);
  },
  carrier: () => null,
};

function isApi(value: unknown): value is OpenTelemetryApi {
  const api = value as Partial<Record<keyof OpenTelemetryApi, Record<string, unknown>>> | null;
  return (
    typeof api === "object" &&
    api !== null &&
    typeof api.trace?.getTracer === "function" &&
    typeof api.trace.setSpan === "function" &&
    typeof api.context?.active === "function" &&
    typeof api.context.with === "function" &&
    typeof api.propagation?.inject === "function" &&
    typeof api.propagation.extract === "function"
  );
}

function recordError(span: OtelSpan, error: unknown): void {
  const isError = error instanceof Error;
  span.recordException(isError ? error : String(error));
  span.setStatus({ code: STATUS_ERROR, message: isError ? error.message : String(error) });
  span.setAttributes({ "error.type": isError ? error.name : typeof error });
}

/** A carrier read back from the database: a flat object of strings, or nothing. */
export function carrierOf(value: unknown): TraceCarrier | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

/** Tracing through the app's OpenTelemetry API, or none without one. */
export function createTelemetry(api: unknown): Telemetry {
  if (api === undefined || api === null) return NO_TELEMETRY;
  if (!isApi(api)) {
    throw new GroundworkError(
      "invalid_config",
      'opentelemetry must be the @opentelemetry/api module: import * as otel from "@opentelemetry/api", then pass opentelemetry: otel.',
    );
  }
  const tracer = api.trace.getTracer("@vantedev/groundwork");
  return {
    enabled: true,
    async span(name, options, fn) {
      const active = api.context.active();
      const base = options.parent ? api.propagation.extract(active, options.parent) : active;
      const span = tracer.startSpan(
        name,
        {
          kind: KINDS[options.kind ?? "internal"],
          ...(options.attributes ? { attributes: options.attributes } : {}),
        },
        base,
      );
      let failed = false;
      const handle: SpanHandle = {
        set: (attributes) => {
          span.setAttributes(attributes);
        },
        fail: (error) => {
          if (failed) return;
          failed = true;
          recordError(span, error);
        },
      };
      try {
        return await api.context.with(api.trace.setSpan(base, span), () => fn(handle));
      } catch (error) {
        handle.fail(error);
        throw error;
      } finally {
        span.end();
      }
    },
    carrier() {
      const carrier: TraceCarrier = {};
      api.propagation.inject(api.context.active(), carrier);
      const kept = carrierOf(carrier);
      return kept !== null && JSON.stringify(kept).length <= MAX_CARRIER_LENGTH ? kept : null;
    },
  };
}

/**
 * `fn` in a span named `name`, or `fn` itself when tracing is off. `describe` gives attributes
 * from the arguments (set when the span starts) and from the result.
 */
export function traced<A extends unknown[], R>(
  telemetry: Telemetry,
  name: string,
  fn: (...args: A) => Promise<R>,
  describe: {
    readonly start?: ((...args: A) => SpanAttributes) | undefined;
    readonly result?: ((result: R) => SpanAttributes) | undefined;
  } = {},
): (...args: A) => Promise<R> {
  if (!telemetry.enabled) return fn;
  return (...args: A) =>
    telemetry.span(name, { attributes: safely(() => describe.start?.(...args)) }, async (span) => {
      const result = await fn(...args);
      const attributes = safely(() => describe.result?.(result));
      if (attributes) span.set(attributes);
      return result;
    });
}

/** Attributes from arguments a call is about to reject (an invalid subject, say) are skipped. */
function safely(describe: () => SpanAttributes | undefined): SpanAttributes | undefined {
  try {
    return describe();
  } catch {
    return undefined;
  }
}
