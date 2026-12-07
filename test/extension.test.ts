import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Telemetry } from "../src/telemetry.ts";
import { decode } from "./wire.ts";

test("official exporters emit correlated full content, hierarchy and cumulative metrics", async () => {
  const payloads: Record<string, Buffer[]> = {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      (payloads[req.url!] ??= []).push(Buffer.concat(chunks));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  const cfg = { endpoint, content: true, headers: {} };
  const telemetry = new Telemetry(cfg);
  const parent = telemetry.span("parent", "conversation");
  const child = telemetry.span("child", "conversation", parent);
  telemetry.content(child, "conversation", "tool.output", "x".repeat(135000));
  telemetry.usage(
    {
      input: 300,
      output: 80,
      cacheRead: 600,
      cacheWrite: 100,
      cost: { total: 0.2 },
    },
    { "gen_ai.provider.name": "synthetic" },
  );
  child.finish("ok");
  parent.finish("ok");
  await Promise.all([child.done, parent.done]);
  await telemetry.metrics.forceFlush();
  await telemetry.metrics.forceFlush();
  await telemetry.close();
  const traceResource = decode("Traces", payloads["/v1/traces"][0]).resources[0];
  const logResource = decode("Logs", payloads["/v1/logs"][0]).resources[0];
  const metricResource = decode("Metrics", payloads["/v1/metrics"][0]).resources[0];
  const identity = (resource: any) =>
    resource.resource.attributes.filter((attr: any) =>
      ["service.name", "service.instance.id"].includes(attr.key),
    );
  assert.equal(identity(traceResource).length, 2);
  assert.deepEqual(identity(traceResource), identity(logResource));
  assert.deepEqual(identity(traceResource), identity(metricResource));
  const hostName = traceResource.resource.attributes.find((a: any) => a.key === "host.name");
  assert.equal(hostName?.value.stringValue, (await import("node:os")).hostname());
  const keys = traceResource.resource.attributes.map((a: any) => a.key);
  assert.ok(keys.includes("host.arch"));
  assert.ok(!keys.includes("host.id"), "the hardware UUID never leaves the machine");
  const spans = traceResource.scopes[0].spans;
  const log = decode("Logs", payloads["/v1/logs"][0]).resources[0].scopes[0].logs[0];
  assert.equal(spans[0].parentSpanId, spans[1].spanId);
  assert.equal(log.traceId, spans[0].traceId);
  assert.equal(log.spanId, spans[0].spanId);
  assert.equal(log.body.stringValue.length, 135000);
  // Pi's own scope; the exporters' otel.sdk.exporter.* metrics arrive in their own scope.
  const piMetrics = (body: Buffer) =>
    decode("Metrics", body).resources[0].scopes.find(
      (s: any) => s.scope.name === "pi-opentelemetry",
    ).metrics;
  const first = piMetrics(payloads["/v1/metrics"][0]);
  const second = piMetrics(payloads["/v1/metrics"][1]);
  for (let i = 0; i < first.length; i++) {
    assert.equal(first[i].name, second[i].name);
    assert.equal(first[i].sum.aggregationTemporality, second[i].sum.aggregationTemporality);
    for (let j = 0; j < first[i].sum.dataPoints.length; j++) {
      const a = first[i].sum.dataPoints[j];
      const b = second[i].sum.dataPoints[j];
      assert.ok(a.timeUnixNano > 0);
      assert.ok(b.timeUnixNano >= a.timeUnixNano);
      assert.equal(a.startTimeUnixNano, b.startTimeUnixNano);
      const { timeUnixNano: _a, ...stableA } = a;
      const { timeUnixNano: _b, ...stableB } = b;
      assert.deepEqual(stableA, stableB);
    }
  }
  assert.equal(first[0].sum.aggregationTemporality, 2);
  // GenAI semconv token counters; input includes cached input, unlike Pi's buckets.
  const sum = (name: string) => first.find((m: any) => m.name === name)?.sum.dataPoints[0];
  const tokens = (name: string) => Number(sum(`gen_ai.client.inference.usage.${name}`)?.asDouble);
  assert.equal(tokens("input_tokens"), 1000);
  assert.equal(tokens("output_tokens"), 80);
  assert.equal(tokens("cache_read.input_tokens"), 600);
  assert.equal(tokens("cache_write.input_tokens"), 100);
  const point = sum("gen_ai.client.inference.usage.input_tokens");
  const label = (key: string) =>
    point.attributes.find((a: any) => a.key === key)?.value.stringValue;
  assert.equal(label("gen_ai.operation.name"), "chat");
  assert.equal(label("gen_ai.token.modality"), "unknown");
  assert.equal(label("gen_ai.provider.name"), "synthetic");
  assert.equal(sum("pi.cost")?.asDouble, 0.2);
  assert.ok(!first.some((m: any) => m.name === "pi.tokens"));
  assert.ok(payloads["/v1/logs"]?.[0].includes(Buffer.from("x".repeat(135000))));
  assert.ok(payloads["/v1/metrics"]?.length >= 2);
  assert.ok(!payloads["/v1/metrics"][0].includes(Buffer.from("conversation")));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
