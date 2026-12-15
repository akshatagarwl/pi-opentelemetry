/** Deterministic decisions over Pi event data; no SDK handles or runtime ownership. */
import { createHash } from "node:crypto";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { Option, Schema } from "effect";

export type Outcome = "ok" | "error" | "cancelled" | "interrupted";

export function modelOutcome(stopReason: string): Outcome {
  return stopReason === "aborted" ? "cancelled" : stopReason === "error" ? "error" : "ok";
}
export function completionOutcome(aborted: boolean, failed: boolean): Outcome {
  return aborted ? "cancelled" : failed ? "error" : "ok";
}
export function requestAttributes(model?: { provider: string; id: string }) {
  return {
    "gen_ai.provider.name": model?.provider ?? "unknown",
    "gen_ai.request.model": model?.id ?? "unknown",
  };
}
export function responseAttributes(provider: string, model: string, stopReason: string) {
  return {
    "gen_ai.provider.name": provider,
    "gen_ai.response.model": model,
    "gen_ai.response.finish_reasons": [stopReason],
    ...(modelOutcome(stopReason) === "error" ? { "error.type": "model_error" } : {}),
  };
}
/** Provider error text for failed model calls; absent when Pi recorded none. */
export function modelError(stopReason: string, errorMessage?: string) {
  return modelOutcome(stopReason) === "error" && errorMessage
    ? { name: "model_error", message: errorMessage }
    : undefined;
}
/** GenAI `execute_tool` attributes; Pi's tool call ids come from the provider. */
export function toolAttributes(name: string, callId?: string) {
  return {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": name,
    ...(callId ? { "gen_ai.tool.call.id": callId } : {}),
  };
}
export interface LoadedSkill {
  name: string;
  filePath: string;
  baseDir?: string;
  description?: string;
}
/**
 * Pi's loaded skills. Only a `SKILL.md` skill owns its folder: a single-file
 * skill's folder is the shared skills directory, which holds other skills too.
 */
export function loadedSkills(skills: readonly LoadedSkill[] = []) {
  return skills.map((skill) => ({
    ...skill,
    folder:
      basename(skill.filePath) === "SKILL.md"
        ? (skill.baseDir ?? dirname(skill.filePath))
        : undefined,
  }));
}
export type Skills = ReturnType<typeof loadedSkills>;
/** The skill that owns `path`, and the file's skill-relative name unless it is the skill file itself. */
function owner(skills: Skills, path: string) {
  const exact = skills.find((skill) => skill.filePath === path);
  if (exact) return { skill: exact };
  // Nested skill folders: the deepest one owns the file.
  const skill = skills
    .filter((s) => s.folder && path.startsWith(s.folder + sep))
    .sort((a, b) => b.folder!.length - a.folder!.length)[0];
  return skill ? { skill, resource: relative(skill.folder!, path) } : undefined;
}
/** A path a shell command names inside a skill folder, with `~/` expanded. */
function commandPath(skills: Skills, command: string, home: string) {
  const expanded = command.replace(/(^|[\s'"=:(])~\//g, `$1${home}/`);
  for (const token of expanded.split(/[\s'"`;|&()<>=]+/)) {
    const found = token.startsWith("/") ? owner(skills, token.replace(/\/+$/, "")) : undefined;
    if (found) return found;
  }
  return undefined;
}
/**
 * Skill use on a tool span: a `read` of a loaded skill's files, or a shell
 * command naming one (usually a bundled script). Skill and skill-relative file
 * names are not content, so they are always recorded; the description and
 * source URI are marked sensitive by the GenAI conventions and follow the
 * content opt-in.
 */
export function skillToolAttributes(
  skills: Skills,
  toolName: string,
  args: unknown,
  { cwd, home, content }: { cwd: string; home: string; content: boolean },
) {
  const { path, command } = (args ?? {}) as { path?: unknown; command?: unknown };
  const found =
    toolName === "read" && typeof path === "string"
      ? owner(skills, resolve(cwd, path))
      : toolName === "bash" && typeof command === "string"
        ? commandPath(skills, command, home)
        : undefined;
  if (!found) return {};
  const { skill, resource } = found;
  return {
    "gen_ai.skill.name": skill.name,
    ...(resource ? { "gen_ai.skill.resource.name": resource } : {}),
    ...(content && skill.description ? { "gen_ai.skill.description": skill.description } : {}),
    ...(content && skill.folder
      ? { "gen_ai.skill.source.uri": pathToFileURL(skill.folder).href }
      : {}),
  };
}
export function toolCompletionAttributes(outcome: Outcome, durationMs?: number) {
  return {
    "pi.tool.executed": durationMs !== undefined,
    ...(durationMs !== undefined ? { "pi.tool.execution.duration_ms": durationMs } : {}),
    ...(outcome === "error" ? { "error.type": "tool_error" } : {}),
  };
}
/** Shell tools report the command's exit code in structuredContent. */
export function toolResultAttributes(result: unknown) {
  const code = (result as { structuredContent?: { exit_code?: unknown } } | null)?.structuredContent
    ?.exit_code;
  return Number.isInteger(code) ? { "process.exit.code": code as number } : {};
}
/** Tool results repeat their text in details/structuredContent; the model sees only content. */
export function toolOutputContent(result: unknown) {
  const content = (result as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? content : result;
}
/**
 * Sizes the model pays for, recorded even when content export is off: they show
 * which tools fill the context window without exporting what they said.
 */
export function toolSizeAttributes(kind: "input" | "output", value: unknown) {
  const content = serializeContent(true, value);
  return content.kind === "content" ? { [`pi.tool.${kind}.bytes`]: content.bytes } : {};
}
/** Thinking signatures are opaque provider ciphertext: useless to readers, costly to store. */
export function assistantContent(content: unknown) {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (block?.type !== "thinking" || !("thinkingSignature" in block)) return block;
    const { thinkingSignature: _signature, ...rest } = block;
    return rest;
  });
}

export interface Usage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cost?: { total?: unknown; totalFromProvider?: unknown };
}
const finiteNonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Pi buckets are disjoint: never add reasoning or cost components a second time. */
export function usageMeasurements(usage: Usage | null | undefined) {
  const tokens = (["input", "output", "cacheRead", "cacheWrite"] as const).flatMap((bucket) => {
    const value = usage?.[bucket];
    return finiteNonnegative(value) ? [{ bucket, value }] : [];
  });
  const total = usage?.cost?.total;
  const cost = finiteNonnegative(total)
    ? { value: total, source: usage?.cost?.totalFromProvider ? "provider" : "estimated" }
    : undefined;
  return { tokens, cost };
}

export type SerializedContent =
  | { kind: "disabled" }
  | { kind: "invalid" }
  | { kind: "content"; body: string; bytes: number };

/** JSON data only: accessors/toJSON supplied by callers may themselves have effects. */
export function serializeContent(enabled: boolean, value: unknown): SerializedContent {
  if (!enabled) return { kind: "disabled" };
  try {
    const body = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
    return { kind: "content", body, bytes: new TextEncoder().encode(body).byteLength };
  } catch {
    return { kind: "invalid" };
  }
}

/** GenAI semconv span usage; input_tokens includes cached input, unlike Pi's disjoint buckets. */
export function usageAttributes(usage: Usage | null | undefined) {
  const tokens = Object.fromEntries(
    usageMeasurements(usage).tokens.map(({ bucket, value }) => [bucket, value]),
  ) as Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
  const attrs: Record<string, number> = {};
  if (
    tokens.input !== undefined ||
    tokens.cacheRead !== undefined ||
    tokens.cacheWrite !== undefined
  )
    attrs["gen_ai.usage.input_tokens"] =
      (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  if (tokens.output !== undefined) attrs["gen_ai.usage.output_tokens"] = tokens.output;
  if (tokens.cacheRead !== undefined)
    attrs["gen_ai.usage.cache_read.input_tokens"] = tokens.cacheRead;
  if (tokens.cacheWrite !== undefined)
    attrs["gen_ai.usage.cache_write.input_tokens"] = tokens.cacheWrite;
  return attrs;
}
/**
 * GenAI semconv token counters (`gen_ai.client.inference.usage.*`): the span usage counts,
 * strictly positive as the conventions require. Pi does not split usage by modality.
 */
export function usageMetrics(usage: Usage | null | undefined) {
  return Object.entries(usageAttributes(usage)).flatMap(([key, value]) =>
    value > 0
      ? [{ name: key.replace("gen_ai.usage.", "gen_ai.client.inference.usage."), value }]
      : [],
  );
}

/**
 * Per-call cost and cache behaviour, so a span says which call was expensive.
 * A cache miss read nothing from the prompt cache but wrote to it: the whole
 * prompt was paid for again.
 */
export function modelCallAttributes(usage: Usage | null | undefined, thinkingLevel?: string) {
  const { tokens, cost } = usageMeasurements(usage);
  const bucket = (name: "cacheRead" | "cacheWrite") =>
    tokens.find((token) => token.bucket === name)?.value;
  const read = bucket("cacheRead");
  const write = bucket("cacheWrite");
  const attrs: Record<string, string | number | boolean> = {};
  if (cost) {
    attrs["pi.cost.usd"] = cost.value;
    attrs["pi.cost.source"] = cost.source;
  }
  if (read !== undefined && write !== undefined) attrs["pi.cache.miss"] = read === 0 && write > 0;
  if (thinkingLevel) attrs["gen_ai.request.reasoning.level"] = thinkingLevel;
  return attrs;
}

// The subset of Pi's assistant diagnostics that says why earlier context was not reused.
// Decoding keeps only these fields, so messages, paths and IDs never reach telemetry.
const ProviderDiagnostics = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      details: Schema.optionalKey(
        Schema.Struct({
          reason: Schema.optionalKey(Schema.String),
          transformations: Schema.optionalKey(
            Schema.Array(Schema.Struct({ type: Schema.optionalKey(Schema.String) })),
          ),
        }),
      ),
    }),
  ),
});
// Pi's own fallback codes; anything else could be free text.
const ThreadFallbackReason = Schema.Literals([
  "thread_not_found",
  "thread_already_continued",
  "thread_continue_in_flight",
  "thread_unsupported_request",
]);

/** What the provider reported about reusing context: a thread replay and dropped thinking. */
export function providerDiagnosticAttributes(message: unknown) {
  const { diagnostics = [] } =
    Option.getOrUndefined(Schema.decodeUnknownOption(ProviderDiagnostics)(message)) ?? {};
  const fallback = diagnostics.findLast((d) => d.type === "anthropic_thread_fallback");
  const reason = Schema.decodeUnknownOption(ThreadFallbackReason)(fallback?.details?.reason);
  const dropped = diagnostics
    .filter((d) => d.type === "anthropic_input_transformations")
    .flatMap((d) => d.details?.transformations ?? [])
    .filter((t) => t.type === "thinking_dropped").length;
  return {
    ...(fallback
      ? { "pi.provider.thread.fallback_reason": Option.getOrElse(reason, () => "other") }
      : {}),
    ...(dropped > 0 ? { "pi.provider.thinking_dropped.count": dropped } : {}),
  };
}

/** What a provider request looked like, as digests: enough to say why its prompt cache missed. */
export interface RequestFingerprint {
  model: string;
  system: string;
  tools: string;
  messages: string[];
}
/** Cache breakpoints move every turn; they are markers, not prompt content. */
const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null, (key, v) => (key === "cache_control" ? undefined : v)))
    .digest("base64url")
    .slice(0, 22);
const isSystem = (message: unknown) =>
  ["system", "developer"].includes((message as { role?: unknown } | null)?.role as string);

// Anthropic puts effort controls in empty system messages, not prompt text.
const isEffortMarker = Schema.is(
  Schema.Struct({
    role: Schema.Literal("system"),
    content: Schema.Tuple([]),
    output_config: Schema.Struct({ effort: Schema.String }),
  }),
);

/** Reads Anthropic, OpenAI chat/responses and Gemini payload shapes; undefined for anything else. */
export function requestFingerprint(payload: unknown): RequestFingerprint | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  const all = p.messages ?? p.input ?? p.contents;
  if (!Array.isArray(all)) return undefined;
  const messages = all.filter((m) => !isEffortMarker(m));
  const firstTurn = messages.findIndex((m) => !isSystem(m));
  const leadingCount = firstTurn === -1 ? messages.length : firstTurn;
  const instructions = p.system ?? p.instructions ?? p.systemInstruction;
  return {
    model: String(p.model ?? ""),
    system: digest([instructions, messages.slice(0, leadingCount)]),
    tools: digest(p.tools),
    messages: messages.slice(leadingCount).map(digest),
  };
}

/** Anthropic's default prompt-cache lifetime. */
export const CACHE_TTL_MS = 5 * 60_000;
/** Pi's `PI_CACHE_RETENTION=long` asks for Anthropic's 1-hour cache. */
export const cacheTtlMs = (retention?: string) =>
  retention === "long" ? 60 * 60_000 : CACHE_TTL_MS;
export type CacheMissReason =
  | "first_call"
  | "model_changed"
  | "system_changed"
  | "tools_changed"
  | "compacted"
  | "history_changed"
  | "idle"
  | "unknown";

/**
 * Why a request missed the cache, judged against the previous successful request
 * of the same session (undefined: there was none). A cached prefix survives only
 * if model, system prompt, tools and every earlier message are unchanged and the
 * cache (lifetime `ttlMs`, default 5 minutes) has not expired.
 */
export function cacheMissReason(
  previous: { fingerprint?: RequestFingerprint } | undefined,
  current: RequestFingerprint | undefined,
  since: { idleMs?: number; compacted: boolean; ttlMs?: number },
): CacheMissReason {
  if (!previous) return "first_call";
  const before = previous.fingerprint;
  if (!before || !current) return "unknown";
  return changed(before, current, since);
}
function changed(
  previous: RequestFingerprint,
  current: RequestFingerprint,
  since: { idleMs?: number; compacted: boolean; ttlMs?: number },
): CacheMissReason {
  if (previous.model !== current.model) return "model_changed";
  if (previous.system !== current.system) return "system_changed";
  if (previous.tools !== current.tools) return "tools_changed";
  if (since.compacted) return "compacted";
  const prefix =
    current.messages.length >= previous.messages.length &&
    previous.messages.every((hash, i) => current.messages[i] === hash);
  if (!prefix) return "history_changed";
  if ((since.idleMs ?? 0) > (since.ttlMs ?? CACHE_TTL_MS)) return "idle";
  return "unknown";
}

export type ExportHealth =
  | { state: "failing"; failures: number; signal: string; reason: string }
  | { state: "recovered"; failures: number };

/** User-facing warning text; never includes the endpoint or credentials. */
export function exportHealthMessage(health: ExportHealth): {
  message: string;
  level: "warning" | "info";
} {
  return health.state === "failing"
    ? {
        message: `pi-opentelemetry: ${health.failures} telemetry exports failed in a row (${health.signal}: ${health.reason}); data is being dropped`,
        level: "warning",
      }
    : {
        message: `pi-opentelemetry: telemetry exports recovered after ${health.failures} failures; data from that window was dropped`,
        level: "info",
      };
}
