import type { SpanAttributes, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";

import type { Outcome } from "./domain.ts";
export type { Outcome } from "./domain.ts";
/** Event hooks cannot return the callback promise (it would block event delivery). */
export class SpanLifetime {
  readonly span: TelemetrySpan;
  readonly name: string;
  readonly done: Promise<void>;
  private release!: () => void;
  private finished = false;
  constructor(context: TelemetryContext, name: string, attributes: SpanAttributes) {
    let admitted!: TelemetrySpan;
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    this.release = resolve;
    this.name = name;
    this.done = context.startSpan({ name, attributes }, (span) => {
      admitted = span;
      return gate;
    });
    // Install rejection handling immediately; the owner also observes completion on close.
    void this.done.catch(() => {});
    this.span = admitted;
  }
  setAttribute(name: string, value: SpanAttributes[string]) {
    this.span.setAttributes({ [name]: value });
  }
  setAttributes(attrs: SpanAttributes) {
    this.span.setAttributes(attrs);
  }
  finish(outcome: Outcome, error?: { name: string; message: string }) {
    if (this.finished) return;
    this.finished = true;
    this.span.setAttributes({ "pi.outcome": outcome });
    if (outcome === "error") this.span.setStatus({ status: "error", ...(error ? { error } : {}) });
    this.release();
  }
}
