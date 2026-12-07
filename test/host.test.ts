import { test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { startHostTelemetry } from "../src/host.ts";
import { decode } from "./wire.ts";

const missing = "/nonexistent/pi-opentelemetry.json";

test("a host without an endpoint exports nothing", async () => {
  assert.equal(await startHostTelemetry({ name: "ultimate" }, {}, missing), undefined);
});

test("a host's native spans export under its own service name, without content", async () => {
  const payloads: Record<string, Buffer[]> = {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      (payloads[req.url!] ??= []).push(Buffer.concat(chunks));
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const env = {
    PI_OTEL_ENDPOINT: `http://127.0.0.1:${(server.address() as any).port}`,
    PI_OTEL_CONTENT: "true",
    PI_OTEL_SERVICE_NAME: "pi",
  };
  const host = await startHostTelemetry({ name: "ultimate", version: "9d1c228" }, env, missing);
  assert.ok(host);
  await host.context.startSpan({ name: "pi.durable.submit" }, (submit) =>
    submit.startSpan({ name: "pi.ai.request", attributes: { provider: "faux" } }, () => {}),
  );
  await host.close();
  server.close();

  const [resource] = decode("Traces", payloads["/v1/traces"][0]).resources;
  const attr = (key: string) =>
    resource.resource.attributes.find((a: any) => a.key === key)?.value.stringValue;
  assert.equal(attr("service.name"), "ultimate");
  assert.equal(attr("service.version"), "9d1c228");
  const spans = resource.scopes.flatMap((s: any) => s.spans);
  const submit = spans.find((s: any) => s.name === "pi.durable.submit");
  const request = spans.find((s: any) => s.name === "pi.ai.request");
  assert.equal(request.parentSpanId, submit.spanId);
  assert.equal(payloads["/v1/logs"], undefined);
});

test("Node loads the host entry without a TypeScript loader", () => {
  const out = execFileSync(
    process.execPath,
    ["-e", "import('./src/host.ts').then((m) => console.log(typeof m.startHostTelemetry))"],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "function");
});
