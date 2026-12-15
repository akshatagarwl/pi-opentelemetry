import { describe, expect, test } from "vitest";
import {
  CACHE_TTL_MS,
  cacheTtlMs,
  cacheMissReason,
  requestFingerprint,
  completionOutcome,
  assistantContent,
  modelCallAttributes,
  providerDiagnosticAttributes,
  modelError,
  modelOutcome,
  requestAttributes,
  responseAttributes,
  loadedSkills,
  skillToolAttributes,
  toolAttributes,
  toolCompletionAttributes,
  toolResultAttributes,
  toolOutputContent,
  serializeContent,
  usageMeasurements,
  usageAttributes,
} from "../src/domain.ts";
import { resolveConfig } from "../src/config-core.ts";

describe("pure event decisions (no providers or I/O)", () => {
  test("retry recovery has no sticky failure; cancellation outranks tool errors", () => {
    expect(modelOutcome("error")).toBe("error");
    expect(modelOutcome("stop")).toBe("ok");
    expect(modelOutcome("aborted")).toBe("cancelled");
    expect(completionOutcome(true, true)).toBe("cancelled");
    expect(completionOutcome(false, true)).toBe("error");
    expect(completionOutcome(false, false)).toBe("ok");
  });
  test("attribute decisions do not mutate model snapshots", () => {
    const model = Object.freeze({ provider: "synthetic", id: "model" });
    expect(requestAttributes(model)).toEqual({
      "gen_ai.provider.name": "synthetic",
      "gen_ai.request.model": "model",
    });
    expect(requestAttributes()["gen_ai.request.model"]).toBe("unknown");
    expect(responseAttributes("p", "m", "error")["error.type"]).toBe("model_error");
    expect(responseAttributes("p", "m", "stop")["error.type"]).toBeUndefined();
    expect(modelError("error", "token expired")).toEqual({
      name: "model_error",
      message: "token expired",
    });
    expect(modelError("error")).toBeUndefined();
    expect(modelError("stop", "ignored")).toBeUndefined();
    expect(toolResultAttributes({ structuredContent: { exit_code: 1 } })).toEqual({
      "process.exit.code": 1,
    });
    expect(toolResultAttributes({ structuredContent: { exit_code: null } })).toEqual({});
    expect(toolResultAttributes(null)).toEqual({});
    const text = [{ type: "text", text: "out" }];
    expect(toolOutputContent({ content: text, details: { output: "out" } })).toBe(text);
    expect(toolOutputContent({ content: "legacy" })).toEqual({ content: "legacy" });
    const thinking = { type: "thinking", thinking: "plan", thinkingSignature: "cipher" };
    const textBlock = { type: "text", text: "hi" };
    expect(assistantContent([thinking, textBlock])).toEqual([
      { type: "thinking", thinking: "plan" },
      textBlock,
    ]);
    expect(thinking.thinkingSignature).toBe("cipher");
    expect(toolAttributes("read")).toEqual({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "read",
    });
    expect(toolAttributes("read", "toolu_1")["gen_ai.tool.call.id"]).toBe("toolu_1");
    const skills = loadedSkills([
      { name: "draw", filePath: "/s/tldraw/SKILL.md", baseDir: "/s/tldraw", description: "d" },
      { name: "nested", filePath: "/s/tldraw/inner/SKILL.md", baseDir: "/s/tldraw/inner" },
      // A single-file skill's folder is the shared skills directory; it owns no other file.
      { name: "solo", filePath: "/s/solo.md", baseDir: "/s" },
    ]);
    const opts = { cwd: "/s", home: "/h", content: false };
    const read = (tool: string, args: unknown) => skillToolAttributes(skills, tool, args, opts);
    expect(read("read", { path: "/s/tldraw/SKILL.md" })).toEqual({ "gen_ai.skill.name": "draw" });
    expect(read("read", { path: "tldraw/SKILL.md" })).toEqual({ "gen_ai.skill.name": "draw" });
    expect(read("read", { path: "/s/solo.md" })).toEqual({ "gen_ai.skill.name": "solo" });
    // A SKILL.md Pi did not load, e.g. one being edited in a repo, is not a skill use.
    expect(read("read", { path: "/repo/tldraw/SKILL.md" })).toEqual({});
    expect(read("read", { path: "/s/other.md" })).toEqual({});
    expect(read("read", { path: "/s/tldraw/references/perf.md" })).toEqual({
      "gen_ai.skill.name": "draw",
      "gen_ai.skill.resource.name": "references/perf.md",
    });
    expect(read("read", { path: "/s/tldraw/inner/a.md" })).toEqual({
      "gen_ai.skill.name": "nested",
      "gen_ai.skill.resource.name": "a.md",
    });
    expect(read("read", { path: "/s/tldrawx/a.md" })).toEqual({});
    // Shell commands that name a skill's bundled file, with or without `~/`.
    expect(read("bash", { command: "cd /x && /s/tldraw/scripts/run --a 1" })).toEqual({
      "gen_ai.skill.name": "draw",
      "gen_ai.skill.resource.name": "scripts/run",
    });
    const home = loadedSkills([{ name: "j", filePath: "/h/sk/j/SKILL.md", baseDir: "/h/sk/j" }]);
    expect(
      skillToolAttributes(home, "bash", { command: 'X=1 python3 "~/sk/j/s.py" GET' }, opts),
    ).toEqual({ "gen_ai.skill.name": "j", "gen_ai.skill.resource.name": "s.py" });
    expect(read("bash", { command: "ls /repo/tldraw" })).toEqual({});
    expect(read("bash", { path: "/s/tldraw/SKILL.md" })).toEqual({});
    expect(read("edit", { path: "/s/tldraw/SKILL.md" })).toEqual({});
    expect(read("read", null)).toEqual({});
    // Description and source URI are sensitive: only with content on.
    expect(
      skillToolAttributes(
        skills,
        "read",
        { path: "/s/tldraw/SKILL.md" },
        { ...opts, content: true },
      ),
    ).toEqual({
      "gen_ai.skill.name": "draw",
      "gen_ai.skill.description": "d",
      "gen_ai.skill.source.uri": "file:///s/tldraw",
    });
    expect(toolCompletionAttributes("cancelled")["error.type"]).toBeUndefined();
    expect(toolCompletionAttributes("error", 0)).toEqual({
      "pi.tool.executed": true,
      "pi.tool.execution.duration_ms": 0,
      "error.type": "tool_error",
    });
  });
  test("span usage follows GenAI semconv: input includes cached input", () => {
    expect(usageAttributes({ input: 300, output: 80, cacheRead: 600, cacheWrite: 100 })).toEqual({
      "gen_ai.usage.input_tokens": 1000,
      "gen_ai.usage.output_tokens": 80,
      "gen_ai.usage.cache_read.input_tokens": 600,
      "gen_ai.usage.cache_write.input_tokens": 100,
    });
    expect(usageAttributes({ output: 5, input: Number.NaN })).toEqual({
      "gen_ai.usage.output_tokens": 5,
    });
    expect(usageAttributes(undefined)).toEqual({});
  });
  test("model spans carry the call's cost, thinking level and cache miss", () => {
    expect(
      modelCallAttributes(
        { input: 3, output: 80, cacheRead: 0, cacheWrite: 240_000, cost: { total: 1.2 } },
        "medium",
      ),
    ).toEqual({
      "pi.cost.usd": 1.2,
      "pi.cost.source": "estimated",
      "pi.cache.miss": true,
      "gen_ai.request.reasoning.level": "medium",
    });
    expect(
      modelCallAttributes({
        cacheRead: 240_000,
        cacheWrite: 500,
        cost: { total: 0.1, totalFromProvider: true },
      }),
    ).toEqual({ "pi.cost.usd": 0.1, "pi.cost.source": "provider", "pi.cache.miss": false });
    // A call that neither reads nor writes the cache did not miss it.
    expect(modelCallAttributes({ cacheRead: 0, cacheWrite: 0 })).toEqual({
      "pi.cache.miss": false,
    });
    // Unknown buckets or cost stay unset rather than guessed.
    expect(modelCallAttributes({ cacheWrite: 10, cost: { total: Number.NaN } })).toEqual({});
    expect(modelCallAttributes(undefined)).toEqual({});
  });
  test("disjoint finite usage includes zero and ignores totals/reasoning/components", () => {
    const usage = Object.freeze({
      input: 0,
      output: 3,
      cacheRead: 4,
      cacheWrite: 5,
      reasoning: 99,
      totalTokens: 999,
      cost: Object.freeze({ total: 0, input: 5, totalFromProvider: true }),
    });
    const before = JSON.stringify(usage);
    expect(usageMeasurements(usage)).toEqual({
      tokens: [
        { bucket: "input", value: 0 },
        { bucket: "output", value: 3 },
        { bucket: "cacheRead", value: 4 },
        { bucket: "cacheWrite", value: 5 },
      ],
      cost: { value: 0, source: "provider" },
    });
    expect(JSON.stringify(usage)).toBe(before);
    expect(
      usageMeasurements({
        input: NaN,
        output: Infinity,
        cacheRead: -1,
        cacheWrite: "3",
        cost: { total: -1 },
      }),
    ).toEqual({ tokens: [], cost: undefined });
    expect(usageMeasurements(undefined).tokens).toEqual([]);
    expect(usageMeasurements({ cost: { total: 2 } }).cost?.source).toBe("estimated");
  });
  test("content serialization is opt-in, full, UTF-8 and failure-explicit", () => {
    const hostile = {
      toJSON() {
        throw new Error("must not run when disabled");
      },
    };
    expect(serializeContent(false, hostile)).toEqual({ kind: "disabled" });
    expect(serializeContent(true, hostile)).toEqual({ kind: "invalid" });
    expect(serializeContent(true, undefined)).toEqual({ kind: "content", body: "null", bytes: 4 });
    expect(serializeContent(true, "é🙂")).toEqual({ kind: "content", body: "é🙂", bytes: 6 });
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(serializeContent(true, cycle)).toEqual({ kind: "invalid" });
    expect(serializeContent(true, 1n)).toEqual({ kind: "invalid" });
    const value = Object.freeze({ text: "x".repeat(135000) });
    const serialized = serializeContent(true, value);
    expect(serialized.kind === "content" && JSON.parse(serialized.body)).toEqual(value);
  });
});

describe("pure configuration snapshots", () => {
  test("precedence preserves empty endpoint, empty header fallback and false", () => {
    const env = Object.freeze({
      PI_OTEL_ENDPOINT: "",
      PI_OTEL_HEADERS: "",
      PI_OTEL_CONTENT: "false",
    });
    const text = JSON.stringify({
      endpoint: "http://localhost:4318",
      content: true,
      headers: { Example: "synthetic" },
    });
    const result = resolveConfig(env, text);
    expect(result).toEqual({
      endpoint: "",
      content: false,
      headers: { Example: "synthetic" },
      serviceName: "pi",
    });
    result.headers.Example = "changed";
    expect(resolveConfig(env, text).headers.Example).toBe("synthetic");
    expect(env.PI_OTEL_CONTENT).toBe("false");
  });
  test("file schemas retain empty strings and tolerate unrelated keys without coercion", () => {
    expect(resolveConfig({}, '{"endpoint":"","headers":{},"unrelated":42}')).toEqual({
      endpoint: "",
      content: false,
      headers: {},
      serviceName: "pi",
    });
    for (const text of ['{"endpoint":5}', '{"serviceName":false}', '{"content":0}'])
      expect(() => resolveConfig({}, text)).toThrow("Invalid pi-opentelemetry configuration");
    expect(() => resolveConfig({}, '{"serviceName":""}')).toThrow("Invalid service name");
  });
  test("invalid files reject even with complete environment overrides", () => {
    const env = {
      PI_OTEL_ENDPOINT: "http://localhost",
      PI_OTEL_CONTENT: "true",
      PI_OTEL_HEADERS: "{}",
    };
    for (const text of ["{", "null", '{"content":"false"}', '{"headers":{"a":1}}'])
      expect(() => resolveConfig(env, text)).toThrow("Invalid pi-opentelemetry configuration");
    for (const env of [
      { PI_OTEL_CONTENT: "" },
      { PI_OTEL_HEADERS: "{" },
      { PI_OTEL_SERVICE_NAME: " " },
      { PI_OTEL_ENDPOINT: "file:///tmp" },
    ])
      expect(() => resolveConfig(env)).toThrow();
  });
});

describe("provider cache diagnostics", () => {
  test("keeps only known codes and counts", () => {
    const dropped = {
      type: "thinking_dropped",
      path: "messages.1",
      reason: "prefix_binding_mismatch",
    };
    const message = (...diagnostics: unknown[]) => ({ role: "assistant", diagnostics });
    const transformations = [dropped, dropped, { type: "thinking_mismatch_allowed" }];
    expect(
      providerDiagnosticAttributes(
        message(
          { type: "anthropic_thread_fallback", details: { reason: "Thread said: hello" } },
          { type: "anthropic_input_transformations", details: { transformations } },
        ),
      ),
    ).toEqual({
      "pi.provider.thread.fallback_reason": "other",
      "pi.provider.thinking_dropped.count": 2,
    });
    const replay = { type: "anthropic_thread_fallback", details: { reason: "thread_not_found" } };
    expect(providerDiagnosticAttributes(message(replay))).toEqual({
      "pi.provider.thread.fallback_reason": "thread_not_found",
    });
    expect(providerDiagnosticAttributes({ role: "assistant" })).toEqual({});
    expect(providerDiagnosticAttributes(message({ type: "strict_tools_fallback" }))).toEqual({});
  });
});

describe("prompt-cache miss reasons", () => {
  const system = [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }];
  const user = (text: string, marked = false) => ({
    role: "user",
    content: [{ type: "text", text, ...(marked ? { cache_control: { type: "ephemeral" } } : {}) }],
  });
  const request = (messages: unknown[], extra: Record<string, unknown> = {}) =>
    requestFingerprint({ model: "m", system, tools: [{ name: "bash" }], messages, ...extra });
  const quiet = { compacted: false, idleMs: 1000 };

  test("moving cache breakpoints is not a change; appending is a prefix", () => {
    const before = { fingerprint: request([user("a", true)]) };
    const after = request([user("a"), user("b", true)]);
    expect(cacheMissReason(before, after, quiet)).toBe("unknown");
    expect(cacheMissReason(before, after, { ...quiet, idleMs: CACHE_TTL_MS + 1 })).toBe("idle");
    const long = { ...quiet, idleMs: CACHE_TTL_MS + 1, ttlMs: cacheTtlMs("long") };
    expect(cacheMissReason(before, after, long)).toBe("unknown");
  });
  test("names the first thing that broke the cached prefix", () => {
    const before = { fingerprint: request([user("a")]) };
    expect(cacheMissReason(undefined, before.fingerprint, quiet)).toBe("first_call");
    expect(cacheMissReason({}, before.fingerprint, quiet)).toBe("unknown");
    expect(cacheMissReason(before, request([user("a")], { model: "n" }), quiet)).toBe(
      "model_changed",
    );
    expect(cacheMissReason(before, request([user("a")], { system: "other" }), quiet)).toBe(
      "system_changed",
    );
    expect(cacheMissReason(before, request([user("a")], { tools: [] }), quiet)).toBe(
      "tools_changed",
    );
    expect(cacheMissReason(before, request([user("x"), user("b")]), quiet)).toBe("history_changed");
    expect(cacheMissReason(before, request([user("s")]), { ...quiet, compacted: true })).toBe(
      "compacted",
    );
  });
  test("Anthropic effort markers do not make a growing transcript look like a new system prompt", () => {
    const effort = { role: "system", content: [], output_config: { effort: "medium" } };
    const rules = { role: "system", content: [{ type: "text", text: "More rules" }] };
    const before = { fingerprint: request([user("a"), effort]) };
    const next = [user("a"), effort, { role: "assistant", content: "reply" }, user("b")];

    expect(cacheMissReason(before, request([...next, effort]), quiet)).toBe("unknown");
    expect(cacheMissReason(before, request([...next, effort]), { ...quiet, idleMs: 360_000 })).toBe(
      "idle",
    );
    const appended = request([...next, rules, effort]);
    expect(cacheMissReason(before, appended, quiet)).toBe("unknown");
    const removed = request([...next, { role: "assistant", content: "reply again" }, effort]);
    expect(cacheMissReason({ fingerprint: appended }, removed, quiet)).toBe("history_changed");
  });
  test("OpenAI system/developer messages count as the system prompt", () => {
    const chat = (rules: string) =>
      requestFingerprint({
        model: "m",
        messages: [{ role: "developer", content: rules }, user("a")],
      });
    expect(cacheMissReason({ fingerprint: chat("one") }, chat("two"), quiet)).toBe(
      "system_changed",
    );
    expect(requestFingerprint({ model: "m" })).toBeUndefined();
  });
});
