import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EXPORT_WARN_AFTER, Telemetry, exportReason } from "../src/telemetry.ts";
import { exportHealthMessage, type ExportHealth } from "../src/domain.ts";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { decode } from "./wire.ts";

/**
 * A collector on its own thread, like sigiro in its own process: it keeps answering while the
 * test stalls the main thread. It posts each request's path and body, answers metrics at once
 * and traces per `traces`: "ok" answers, "hang" never does.
 */
async function threadCollector(traces: "ok" | "hang") {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const server = require("node:http").createServer((req, res) => {
       const chunks = [];
       req.on("data", (c) => chunks.push(c));
       req.on("end", () => {
         parentPort.postMessage({ path: req.url, body: Buffer.concat(chunks) });
         if (req.url === "/v1/traces" && workerData === "hang") return;
         res.end();
       });
     });
     server.listen(0, "127.0.0.1", () => parentPort.postMessage({ port: server.address().port }));`,
    { eval: true, workerData: traces },
  );
  const [{ port }] = await once(worker, "message");
  return { endpoint: `http://127.0.0.1:${port}`, worker, close: () => worker.terminate() };
}

test("warns once per failing streak and reports recovery", async () => {
  let status = 404;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  const telemetry = new Telemetry({ endpoint, content: false, headers: {} });
  const seen: ExportHealth[] = [];
  telemetry.onExportHealth = (health) => seen.push(health);
  const exportSpan = async () => {
    const span = telemetry.span("pi.tool", "conversation");
    span.finish("ok");
    await span.done;
    await telemetry.traces.forceFlush().catch(() => {});
  };
  for (let i = 0; i < EXPORT_WARN_AFTER + 2; i++) await exportSpan();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].state, "failing");
  assert.equal(seen[0].failures, EXPORT_WARN_AFTER);
  assert.equal(telemetry.exportFailures, EXPORT_WARN_AFTER + 2);
  const failing = seen[0] as Extract<ExportHealth, { state: "failing" }>;
  assert.equal(failing.signal, "traces");
  assert.ok(!failing.reason.includes(endpoint));

  status = 200;
  await exportSpan();
  assert.deepEqual(seen[1], { state: "recovered", failures: EXPORT_WARN_AFTER + 2 });
  assert.equal(telemetry.exportFailures, 0);
  await telemetry.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("a reply that arrives while Pi's event loop is stalled still counts as a success", async () => {
  const collector = await threadCollector("ok");
  const telemetry = new Telemetry({ endpoint: collector.endpoint, content: false, headers: {} });
  // Stall the main thread past the 2 s timeout as soon as the collector has the batch,
  // inside an I/O callback as Pi's renders and stream handlers do.
  collector.worker.once("message", () => {
    const end = Date.now() + 2500;
    while (Date.now() < end);
  });
  const span = telemetry.span("pi.tool", "conversation");
  span.finish("ok");
  await span.done;
  await telemetry.traces.forceFlush();
  assert.equal(telemetry.exportFailures, 0);
  await telemetry.close();
  await collector.close();
}, 10_000);

test("a collector that never replies times out at 2 s and is counted by error type", async () => {
  const collector = await threadCollector("hang");
  const telemetry = new Telemetry({ endpoint: collector.endpoint, content: false, headers: {} });
  const metrics: Buffer[] = [];
  collector.worker.on("message", (m) => m.path === "/v1/metrics" && metrics.push(m.body));
  const started = Date.now();
  const span = telemetry.span("pi.tool", "conversation");
  span.finish("ok");
  await span.done;
  await telemetry.traces.forceFlush().catch(() => {});
  assert.equal(telemetry.exportFailures, 1);
  assert.ok(Date.now() - started < 4000, "the 2 s export timeout still applies");

  await telemetry.metrics.forceFlush();
  const points = metrics
    .flatMap((body) => decode("Metrics", body).resources)
    .flatMap((r: any) => r.scopes.flatMap((s: any) => s.metrics))
    .filter((m: any) => m.name === "otel.sdk.exporter.span.exported")
    .flatMap((m: any) => m.sum.dataPoints);
  const errorType = (p: any) =>
    p.attributes.find((a: any) => a.key === "error.type")?.value.stringValue;
  assert.deepEqual(points.map(errorType), ["TimeoutError"]);
  await telemetry.close();
  await collector.close();
}, 10_000);

test("a throwing listener does not break exports", async () => {
  const telemetry = new Telemetry({ endpoint: "http://127.0.0.1:1", content: false, headers: {} });
  telemetry.onExportHealth = () => {
    throw new Error("listener broke");
  };
  for (let i = 0; i < EXPORT_WARN_AFTER; i++) {
    const span = telemetry.span("pi.tool", "conversation");
    span.finish("ok");
    await span.done;
    await telemetry.traces.forceFlush().catch(() => {});
  }
  assert.equal(telemetry.exportFailures, EXPORT_WARN_AFTER);
  await telemetry.close();
});

test("export reasons and messages never carry the endpoint", () => {
  const reason = exportReason(new Error("connect ECONNREFUSED http://user:pw@host:14318/v1/logs"));
  assert.equal(reason, "connect ECONNREFUSED <endpoint>");
  assert.equal(exportReason(undefined), "unknown error");
  assert.deepEqual(
    exportHealthMessage({ state: "failing", failures: 3, signal: "logs", reason: "Not Found" }),
    {
      message:
        "pi-opentelemetry: 3 telemetry exports failed in a row (logs: Not Found); data is being dropped",
      level: "warning",
    },
  );
  assert.equal(exportHealthMessage({ state: "recovered", failures: 7 }).level, "info");
});
