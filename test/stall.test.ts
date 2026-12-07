import { test } from "vitest";
import assert from "node:assert/strict";
import { Telemetry } from "../src/telemetry.ts";
import { decode } from "./wire.ts";
import { threadCollector } from "./collector.ts";

const block = (ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end);
};
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function exported(fn: (telemetry: Telemetry) => Promise<void>) {
  const collector = await threadCollector("ok");
  const bodies: { path: string; body: Buffer }[] = [];
  collector.worker.on("message", (m) => m.path && bodies.push(m));
  const telemetry = new Telemetry({ endpoint: collector.endpoint, content: false, headers: {} });
  await fn(telemetry);
  await telemetry.traces.forceFlush();
  await telemetry.metrics.forceFlush();
  await telemetry.close();
  await collector.close();
  const signal = (path: string, kind: string) =>
    bodies
      .filter((b) => b.path === path)
      .flatMap((b) => decode(kind, b.body).resources)
      .flatMap((r: any) => r.scopes);
  return {
    spans: signal("/v1/traces", "Traces").flatMap((s: any) => s.spans),
    metrics: signal("/v1/metrics", "Metrics").flatMap((s: any) => s.metrics),
  };
}

const attr = (span: any, key: string) => span.attributes.find((a: any) => a.key === key)?.value;
const ms = (span: any) => (span.endTimeUnixNano - span.startTimeUnixNano) / 1e6;

test("a stall during a tool becomes a pi.stall span under that tool", async () => {
  const { spans, metrics } = await exported(async (telemetry) => {
    const tool = telemetry.span("pi.tool", "conversation");
    await tick(300);
    block(700);
    await tick(300); // let the watchdog see it
    tool.finish("ok");
    await tool.done;
  });
  const tool = spans.find((s: any) => s.name === "pi.tool");
  const stalls = spans.filter((s: any) => s.name === "pi.stall");
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].parentSpanId, tool.spanId);
  assert.equal(stalls[0].traceId, tool.traceId);
  // Under-measured by at most one 100 ms watchdog interval.
  assert.ok(ms(stalls[0]) >= 590 && ms(stalls[0]) < 800, `stall of ${ms(stalls[0])} ms`);
  assert.equal(attr(stalls[0], "pi.stall.state").stringValue, "busy");
  assert.deepEqual(
    attr(stalls[0], "pi.stall.open_spans").arrayValue.values.map((v: any) => v.stringValue),
    ["pi.tool"],
  );
  const histogram = metrics.find((m: any) => m.name === "pi.event_loop.stall.duration");
  assert.equal(histogram.unit, "s");
  assert.equal(histogram.histogram.dataPoints[0].count, 1);
}, 10_000);

test("a stall while Pi is idle is a root pi.stall span; short pauses are not stalls", async () => {
  const { spans } = await exported(async () => {
    await tick(300);
    block(100);
    await tick(300);
    block(600);
    await tick(300);
  });
  const stalls = spans.filter((s: any) => s.name === "pi.stall");
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].parentSpanId ?? "", "");
  assert.equal(attr(stalls[0], "pi.stall.state").stringValue, "idle");
}, 10_000);
