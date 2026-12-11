import {
  serializeContent,
  usageMeasurements,
  usageMetrics,
  type ExportHealth,
  type Usage,
} from "./domain.ts";
import { Effect } from "effect";
import { ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { OTelTelemetryAdapter } from "./adapter.ts";
import { SpanLifetime } from "./lifetime.ts";
import type { TelemetryCarrier } from "@earendil-works/pi-telemetry";
import { ExportResultCode } from "@opentelemetry/core";
import { TracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import { LoggerProvider, BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  AggregationTemporality,
} from "@opentelemetry/sdk-metrics";
import {
  detectResources,
  osDetector,
  resourceAttributesEnvDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import {
  OTLPExporterBase,
  createOtlpNetworkExportDelegate,
  getSharedConfigurationDefaults,
  type ExporterMetrics,
} from "@opentelemetry/otlp-exporter-base";
import { createOtlpHttpExporterMetrics } from "@opentelemetry/otlp-exporter-base/node-http";
import {
  LogsExporterMetricsHelper,
  MetricsExporterMetricsHelper,
  ProtobufLogsSerializer,
  ProtobufMetricsSerializer,
  ProtobufTraceSerializer,
  TraceExporterMetricsHelper,
  type IExporterMetricsHelper,
  type ISerializer,
} from "@opentelemetry/otlp-transformer";
import type { MeterProvider as ApiMeterProvider } from "@opentelemetry/api";
import { ExportWorker, workerTransport } from "./export-transport.ts";
import { watchStalls } from "./stall.ts";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Config } from "./config.ts";

/** Consecutive failed exports before the user is warned that data is being dropped. */
export const EXPORT_WARN_AFTER = 3;

/** Exporter errors can echo the endpoint; keep the reason without it. */
export function exportReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  return message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<endpoint>").slice(0, 160);
}

/** Node's process.arch as OTel's well-known host.arch values; arm64, ppc64 and s390x match already. */
const HOST_ARCH: Record<string, string> = {
  x64: "amd64",
  ia32: "x86",
  arm: "arm32",
  ppc: "ppc32",
};

/** An OTLP/protobuf exporter whose requests go through the export worker. */
class Exporter<T> extends OTLPExporterBase<T> {
  private readonly url: string;
  private readonly componentType: string;
  private readonly helper: IExporterMetricsHelper<T>;
  constructor(
    url: string,
    componentType: string,
    helper: IExporterMetricsHelper<T>,
    serializer: ISerializer<T, unknown>,
    worker: ExportWorker,
    headers: Record<string, string>,
  ) {
    const metrics = createOtlpHttpExporterMetrics(componentType, helper, url, undefined);
    super(
      createOtlpNetworkExportDelegate(
        { ...getSharedConfigurationDefaults(), timeoutMillis: 2000 },
        serializer,
        metrics as ExporterMetrics<T>,
        workerTransport(worker, url, headers),
      ),
    );
    this.url = url;
    this.componentType = componentType;
    this.helper = helper;
  }
  /** Record otel.sdk.exporter.* metrics (failures by error.type) once the MeterProvider exists. */
  observe(meterProvider: ApiMeterProvider) {
    this.setMetrics(
      createOtlpHttpExporterMetrics(this.componentType, this.helper, this.url, meterProvider),
    );
  }
}

export class Telemetry {
  traces: TracerProvider;
  logs: LoggerProvider;
  metrics: MeterProvider;
  failures = 0;
  /** Failed exports since the last successful one, across all signals. */
  exportFailures = 0;
  onExportHealth?: (health: ExportHealth) => void;
  /** When an export last succeeded, in ms since the epoch. */
  lastExportOk?: number;
  /** The newest failed export; `reason` never includes the endpoint. */
  lastExportFailure?: { at: number; signal: string; reason: string };
  readonly adapter: OTelTelemetryAdapter;
  private held = new Set<SpanLifetime>();
  private tokenCounters = new Map<
    string,
    { add(value: number, attrs: Record<string, string>): void }
  >();
  private costCounter;
  private closing?: Promise<void>;
  private worker = new ExportWorker();
  private stallDuration;
  private stopStallWatch;
  readonly cfg: Config;
  constructor(cfg: Config) {
    this.cfg = cfg;
    // host.name/os.type tell machines apart; OTEL_RESOURCE_ATTRIBUTES adds the user's own.
    // No hostDetector: it also sends host.id, the machine's hardware UUID.
    const resource = detectResources({
      detectors: [osDetector, resourceAttributesEnvDetector],
    }).merge(
      resourceFromAttributes({
        "host.name": hostname(),
        "host.arch": HOST_ARCH[process.arch] ?? process.arch,
        "service.name": cfg.serviceName ?? "pi",
        "service.instance.id": randomUUID(),
        ...(cfg.serviceVersion ? { "service.version": cfg.serviceVersion } : {}),
      }),
    );
    const url = (signal: string) => `${cfg.endpoint!.replace(/\/$/, "")}/v1/${signal}`;
    const headers = cfg.headers;
    const spans = new Exporter(
      url("traces"),
      "otlp_http_span_exporter",
      TraceExporterMetricsHelper,
      ProtobufTraceSerializer,
      this.worker,
      headers,
    );
    const logs = new Exporter(
      url("logs"),
      "otlp_http_log_exporter",
      LogsExporterMetricsHelper,
      ProtobufLogsSerializer,
      this.worker,
      headers,
    );
    const metrics = Object.assign(
      new Exporter(
        url("metrics"),
        "otlp_http_metric_exporter",
        MetricsExporterMetricsHelper,
        ProtobufMetricsSerializer,
        this.worker,
        headers,
      ),
      { selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE },
    );
    this.traces = new TracerProvider({
      resource,
      spanProcessors: [new BatchSpanProcessor({ exporter: this.monitor("traces", spans) })],
    });
    this.logs = new LoggerProvider({
      resource,
      processors: [new BatchLogRecordProcessor({ exporter: this.monitor("logs", logs) })],
    });
    this.metrics = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: this.monitor("metrics", metrics),
          exportIntervalMillis: 30000,
          exportTimeoutMillis: 3000,
        }),
      ],
    });
    for (const exporter of [spans, logs, metrics]) exporter.observe(this.metrics);
    const meter = this.metrics.getMeter("pi-opentelemetry");
    this.adapter = new OTelTelemetryAdapter(this.traces.getTracer("pi-opentelemetry"), meter);
    this.costCounter = this.adapter.metrics!.counter("pi.cost", { unit: "USD" });
    this.stallDuration = meter.createHistogram("pi.event_loop.stall.duration", {
      unit: "s",
      description: "How long Pi's main thread was blocked, for stalls of 250 ms or more.",
      advice: { explicitBucketBoundaries: [0.25, 0.5, 1, 2, 5, 10, 30, 60] },
    });
    this.stopStallWatch = watchStalls((start, ms) => this.stalled(start, ms));
  }
  /**
   * Records a stall as a `pi.stall` span under the newest open Pi span (the tool, model call or
   * interaction that was running), or as a root span when Pi was idle.
   */
  private stalled(startMs: number, durationMs: number) {
    const open = [...this.held];
    const parent = open.at(-1);
    const sc = parent && this.adapter.identity(parent.span);
    const state = parent ? "busy" : "idle";
    this.stallDuration.record(durationMs / 1000, { "pi.stall.state": state });
    this.traces
      .getTracer("pi-opentelemetry")
      .startSpan(
        "pi.stall",
        {
          startTime: startMs,
          attributes: {
            "pi.stall.state": state,
            "pi.stall.open_spans": open.map((span) => span.name),
          },
        },
        sc ? trace.setSpanContext(ROOT_CONTEXT, sc) : ROOT_CONTEXT,
      )
      .end(startMs + durationMs);
  }
  private monitor<T extends { export: (...args: any[]) => void }>(signal: string, exporter: T): T {
    const original = exporter.export.bind(exporter);
    exporter.export = ((data: unknown, callback: (result: any) => void) => {
      original(data, (result: any) => {
        if (result.code === ExportResultCode.SUCCESS) this.exportSucceeded();
        else this.exportFailed(signal, result.error);
        callback(result);
      });
    }) as T["export"];
    return exporter;
  }
  private exportFailed(signal: string, error: unknown) {
    this.failures++;
    const reason = exportReason(error);
    this.lastExportFailure = { at: Date.now(), signal, reason };
    // Warn once per failing streak, not on every dropped batch.
    if (++this.exportFailures !== EXPORT_WARN_AFTER) return;
    this.report({ state: "failing", failures: this.exportFailures, signal, reason });
  }
  private exportSucceeded() {
    const failures = this.exportFailures;
    this.exportFailures = 0;
    this.lastExportOk = Date.now();
    if (failures >= EXPORT_WARN_AFTER) this.report({ state: "recovered", failures });
  }
  private report(health: ExportHealth) {
    try {
      this.onExportHealth?.(health);
    } catch {
      // A broken listener must not break the export pipeline.
    }
  }
  /** A span under `parent`: a span of this session, or W3C trace context from another session or process. */
  span(name: string, session: string, parent?: SpanLifetime | TelemetryCarrier, attrs = {}) {
    const context =
      parent instanceof SpanLifetime
        ? this.adapter.propagation.extract(this.adapter.propagation.inject(parent.span))
        : parent
          ? this.adapter.propagation.extract(parent)
          : this.adapter;
    const held = new SpanLifetime(context, name, { "gen_ai.conversation.id": session, ...attrs });
    this.held.add(held);
    void held.done.then(
      () => this.held.delete(held),
      () => {
        this.held.delete(held);
        this.failures++;
      },
    );
    if (this.closing) held.finish("interrupted");
    return held;
  }
  /** W3C trace context for handing this span to another session or process. */
  carrier(span: SpanLifetime): TelemetryCarrier | undefined {
    return this.adapter.propagation.inject(span.span);
  }
  content(span: SpanLifetime, session: string, kind: string, value: unknown) {
    const content = serializeContent(this.cfg.content, value);
    if (content.kind === "disabled") return;
    if (content.kind === "invalid") {
      this.failures++;
      return;
    }
    const sc = this.adapter.identity(span.span);
    if (!sc) return;
    this.logs.getLogger("pi-opentelemetry").emit({
      context: trace.setSpanContext(ROOT_CONTEXT, sc),
      body: content.body,
      attributes: {
        "gen_ai.conversation.id": session,
        "pi.content.kind": kind,
        "pi.content.bytes": content.bytes,
        trace_id: sc.traceId,
        span_id: sc.spanId,
      },
    });
  }
  usage(usage: Usage | null | undefined, attrs: Record<string, string>) {
    const tokenAttrs = {
      "gen_ai.operation.name": "chat",
      "gen_ai.token.modality": "unknown",
      ...attrs,
    };
    for (const { name, value } of usageMetrics(usage)) {
      let counter = this.tokenCounters.get(name);
      if (!counter)
        this.tokenCounters.set(
          name,
          (counter = this.adapter.metrics!.counter(name, { unit: "{token}" })),
        );
      counter.add(value, tokenAttrs);
    }
    const { cost } = usageMeasurements(usage);
    if (cost) this.costCounter.add(cost.value, { ...attrs, "pi.cost.source": cost.source });
  }
  close() {
    return (this.closing ??= this.shutdown());
  }
  private async shutdown() {
    this.stopStallWatch();
    const held = [...this.held];
    for (const span of held) span.finish("interrupted");
    const work = Promise.allSettled(held.map((span) => span.done)).then(() =>
      Promise.allSettled([this.traces.shutdown(), this.logs.shutdown(), this.metrics.shutdown()]),
    );
    void work.finally(() => this.worker.close());
    try {
      // Timeout interrupts the waiter, not SDK work. allSettled observes late rejections.
      const result = await Effect.runPromise(
        Effect.tryPromise(() => work).pipe(Effect.timeout("4 seconds")),
      );
      this.failures += result.filter((r) => r.status === "rejected").length;
    } catch {
      this.failures++;
    }
  }
}
