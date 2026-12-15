import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { decode } from "./wire.ts";

test("Pi loader lifecycle: retries, parallel/nested/failing tools, cancellation and privacy", async () => {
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
  process.env.PI_OTEL_ENDPOINT = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PI_OTEL_CONTENT = "true";
  const { loadExtensions } =
    await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([resolve("src/index.ts")], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const handlers = loaded.extensions[0].handlers;
  const ctx: any = {
    sessionManager: { getSessionId: () => "session-private" },
    cwd: "/work",
    model: { provider: "synthetic", id: "test" },
    signal: new AbortController().signal,
  };
  const emit = async (name: string, event = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
  };
  const assistant = (stopReason: string, errorMessage?: string) => ({
    message: {
      role: "assistant",
      provider: "synthetic",
      model: "test",
      stopReason,
      errorMessage,
      content: [
        { type: "thinking", thinking: "plan", thinkingSignature: "opaque-cipher" },
        { type: "text", text: "answer-secret" },
      ],
      usage: {
        input: 300,
        cacheRead: 600,
        cacheWrite: 100,
        output: 80,
        cost: { total: 0.2 },
      },
    },
  });
  try {
    await emit("session_start");
    await emit("before_agent_start", {
      messageType: "user",
      prompt: "prompt-secret",
      // The name comes from Pi's loaded skill, not the folder.
      systemPromptOptions: { skills: [{ name: "draw", filePath: "/skills/tldraw/SKILL.md" }] },
    });
    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_end", assistant("error", "token expired"));
    await emit("agent_end");
    await emit("agent_start");
    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_end", assistant("toolUse"));
    for (const id of ["a", "b"])
      await emit("tool_execution_start", {
        toolCallId: id,
        toolName: "bash",
        // `b` runs a script bundled with the loaded skill.
        args: { command: id === "b" ? "/skills/tldraw/scripts/run b" : id },
      });
    await emit("tool_execution_start", {
      toolCallId: "a/1",
      parentToolCallId: "a",
      toolName: "read",
      args: { path: "/skills/tldraw/SKILL.md" },
    });
    await emit("tool_execution_end", {
      toolCallId: "b",
      toolName: "bash",
      result: { content: "failed-secret", structuredContent: { exit_code: 2 } },
      isError: true,
      durationMs: 5,
    });
    const circular: any = {};
    circular.self = circular;
    await emit("tool_execution_end", {
      toolCallId: "a/1",
      parentToolCallId: "a",
      toolName: "read",
      result: circular,
      isError: false,
      durationMs: 2,
    });
    await emit("tool_execution_end", {
      toolCallId: "a",
      toolName: "bash",
      result: {
        content: [{ type: "text", text: "ok-output" }],
        details: { duplicate: "details-copy" },
        structuredContent: { output: "structured-copy", exit_code: 0 },
      },
      isError: false,
      durationMs: 10,
    });
    await emit("tool_execution_end", {
      toolCallId: "unknown",
      toolName: "unknown",
      result: { content: "invalid" },
      isError: true,
    });
    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_end", assistant("stop"));
    await emit("session_before_compact", {
      reason: "threshold",
      willRetry: false,
      preparation: { tokensBefore: 180000 },
    });
    await emit("session_compact", {
      reason: "threshold",
      willRetry: false,
      fromExtension: false,
      compactionEntry: {
        tokensBefore: 180000,
        usage: { input: 900, output: 70, cost: { total: 0.03 } },
      },
    });
    const payload = { model: "test", system: "rules", tools: [], messages: [{ role: "user" }] };
    await emit("before_provider_request", { payload });
    await emit("message_start", { message: { role: "assistant" } });
    const miss: any = assistant("stop");
    miss.message.diagnostics = [
      {
        type: "anthropic_thread_fallback",
        timestamp: 1,
        error: { message: "secret request text" },
        details: { reason: "thread_not_found" },
      },
      {
        type: "anthropic_input_transformations",
        timestamp: 2,
        details: {
          transformations: [
            {
              type: "thinking_dropped",
              path: "messages.4.content.0",
              reason: "prefix_binding_mismatch",
            },
          ],
        },
      },
    ];
    miss.message.usage = { ...miss.message.usage, cacheRead: 0, cacheWrite: 900 };
    await emit("message_end", miss);
    await emit("agent_settled", { aborted: false });
    await emit("before_agent_start", {
      messageType: "user",
      prompt:
        '<skill name="gridlines" location="/skills/gridlines/SKILL.md">\nbody\n</skill>\n\ncancel',
    });
    await emit("tool_execution_start", {
      toolCallId: "pending",
      toolName: "bash",
      args: {},
    });
    await emit("agent_settled", { aborted: true });
    await emit("session_shutdown");
    const spans = payloads["/v1/traces"].flatMap((b) =>
      decode("Traces", b).resources.flatMap((r: any) => r.scopes.flatMap((s: any) => s.spans)),
    );
    const resource = decode("Traces", payloads["/v1/traces"][0]).resources[0].resource;
    const version = resource.attributes.find((a: any) => a.key === "service.version");
    assert.match(version?.value.stringValue ?? "", /^\d+\.\d+\.\d+/);
    const attr = (s: any, k: string) => s.attributes?.find((a: any) => a.key === k)?.value;
    const interactions = spans.filter((s: any) => s.name === "pi.interaction");
    assert.equal(interactions.length, 2);
    assert.equal(attr(interactions[0], "pi.outcome").stringValue, "ok");
    assert.equal(attr(interactions[1], "pi.outcome").stringValue, "cancelled");
    assert.equal(attr(interactions[0], "gen_ai.skill.name"), undefined);
    assert.equal(attr(interactions[1], "gen_ai.skill.name").stringValue, "gridlines");
    const skillRead = spans.find((s: any) => attr(s, "gen_ai.tool.call.id")?.stringValue === "a/1");
    assert.equal(attr(skillRead, "gen_ai.skill.name").stringValue, "draw");
    assert.equal(attr(skillRead, "gen_ai.tool.name").stringValue, "read");
    assert.equal(attr(skillRead, "gen_ai.operation.name").stringValue, "execute_tool");
    assert.equal(attr(skillRead, "gen_ai.tool.call.id").stringValue, "a/1");
    assert.equal(attr(skillRead, "gen_ai.skill.resource.name"), undefined);
    const script = spans.find((s: any) => attr(s, "gen_ai.tool.call.id")?.stringValue === "b");
    assert.equal(attr(script, "gen_ai.skill.name").stringValue, "draw");
    assert.equal(attr(script, "gen_ai.skill.resource.name").stringValue, "scripts/run");
    assert.equal(spans.filter((s: any) => s.name === "pi.tool").length, 5);
    const compacted = spans.find((s: any) => s.name === "pi.compaction");
    assert.equal(compacted.parentSpanId, interactions[0].spanId);
    assert.equal(attr(compacted, "pi.compaction.reason").stringValue, "threshold");
    assert.equal(Number(attr(compacted, "pi.compaction.tokens_before").intValue), 180000);
    assert.equal(attr(compacted, "pi.cost.usd").doubleValue, 0.03);
    assert.equal(attr(compacted, "pi.outcome").stringValue, "ok");
    const missed = spans.find((s: any) => attr(s, "pi.cache.miss")?.boolValue === true);
    // The calls before it were never fingerprinted, so the cause cannot be named.
    assert.equal(attr(missed, "pi.cache.miss.reason").stringValue, "unknown");
    assert.equal(
      attr(missed, "pi.provider.thread.fallback_reason").stringValue,
      "thread_not_found",
    );
    assert.equal(Number(attr(missed, "pi.provider.thinking_dropped.count").intValue), 1);
    assert.doesNotMatch(JSON.stringify(missed.attributes), /secret request text|messages\.4/);
    assert.ok(attr(missed, "pi.cache.idle_ms"));
    for (const span of spans.filter((s: any) => s.name !== "pi.interaction"))
      assert.ok(spans.some((s: any) => s.spanId === span.parentSpanId));
    const errors = spans.filter((s: any) => s.status?.code === 2);
    assert.equal(errors.length, 3);
    const failedModel = spans.find(
      (s: any) => s.name === "pi.model" && attr(s, "pi.outcome")?.stringValue === "error",
    );
    const failedTool = spans.find((s: any) => s.name === "pi.tool" && attr(s, "process.exit.code"));
    assert.equal(Number(attr(failedTool, "process.exit.code").intValue), 2);
    const okTool = spans.find(
      (s: any) => s.name === "pi.tool" && attr(s, "process.exit.code")?.intValue === 0,
    );
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    assert.equal(Number(attr(okTool, "pi.tool.input.bytes").intValue), bytes({ command: "a" }));
    assert.equal(
      Number(attr(okTool, "pi.tool.output.bytes").intValue),
      bytes([{ type: "text", text: "ok-output" }]),
    );
    assert.equal(Number(attr(failedModel, "gen_ai.usage.input_tokens").intValue), 1000);
    assert.equal(attr(failedModel, "pi.cost.usd").doubleValue, 0.2);
    assert.equal(attr(failedModel, "pi.cost.source").stringValue, "estimated");
    assert.equal(attr(failedModel, "pi.cache.miss").boolValue, false);
    assert.equal(failedModel.status.message, "token expired");
    assert.equal(attr(failedModel, "exception.message").stringValue, "token expired");
    const logs = payloads["/v1/logs"].flatMap((b) =>
      decode("Logs", b).resources.flatMap((r: any) => r.scopes.flatMap((s: any) => s.logs)),
    );
    const bodies = logs.map((log: any) => log.body?.stringValue ?? "");
    assert.ok(bodies.some((b: string) => b.includes("ok-output")));
    assert.ok(bodies.some((b: string) => b.includes("answer-secret")));
    assert.ok(!bodies.some((b: string) => b.includes("opaque-cipher")));
    assert.ok(
      !bodies.some((b: string) => b.includes("details-copy") || b.includes("structured-copy")),
    );
    for (const log of logs)
      assert.ok(spans.some((s: any) => s.spanId === log.spanId && s.traceId === log.traceId));
    process.env.PI_OTEL_CONTENT = "false";
    const before = payloads["/v1/logs"].length;
    await emit("session_start");
    await emit("before_agent_start", {
      messageType: "user",
      prompt: "never-export",
    });
    await emit("session_shutdown");
    assert.equal(payloads["/v1/logs"].length, before);
  } finally {
    delete process.env.PI_OTEL_ENDPOINT;
    delete process.env.PI_OTEL_CONTENT;
    await new Promise<void>((r) => server.close(() => r()));
  }
});
