import {
  assistantContent,
  cacheMissReason,
  cacheTtlMs,
  requestFingerprint,
  type RequestFingerprint,
  modelCallAttributes,
  providerDiagnosticAttributes,
  modelError,
  modelOutcome,
  completionOutcome,
  exportHealthMessage,
  requestAttributes,
  responseAttributes,
  loadedSkills,
  skillToolAttributes,
  toolAttributes,
  toolCompletionAttributes,
  toolResultAttributes,
  toolOutputContent,
  toolSizeAttributes,
  usageAttributes,
} from "./domain.ts";
import { parseSkillBlock, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SpanLifetime as Span } from "./lifetime.ts";
import { homedir } from "node:os";
import { config } from "./config.ts";
import { Telemetry } from "./telemetry.ts";
import { startTelemetry } from "./runtime.ts";
import { claim, envCarrier, handoffTexts, offer } from "./handoff.ts";

export default function extension(pi: ExtensionAPI, start = startTelemetry) {
  let telemetry: Telemetry | undefined;
  let runtime: Awaited<ReturnType<typeof startTelemetry>> | undefined;
  let generation = 0;
  const starting = new Set<Promise<void>>();
  let session = "";
  let interaction: Span | undefined;
  let model: Span | undefined;
  let lastModel: Span | undefined;
  let compaction: Span | undefined;
  let skills = loadedSkills();
  // Prompt-cache bookkeeping: the request in flight and the last one that succeeded.
  let pending: { fingerprint?: RequestFingerprint; at: number } | undefined;
  let cached: { fingerprint?: RequestFingerprint; endedAt: number } | undefined;
  let compactedSinceCached = false;
  let failed = false;
  let diagnostic = "disabled: configure an endpoint";
  const tools = new Map<string, Span>();
  // Pi only binds its actions once the session runs; before that the call throws.
  const thinkingLevel = () => {
    try {
      return pi.getThinkingLevel();
    } catch {
      return undefined;
    }
  };
  const ensureInteraction = () => {
    interaction ??= telemetry?.span("pi.interaction", session);
    return interaction;
  };
  const cleanup = (outcome: "cancelled" | "interrupted" | "error" | "ok") => {
    for (const span of tools.values()) span.finish(outcome);
    tools.clear();
    model?.finish(outcome);
    compaction?.finish(outcome);
    interaction?.finish(outcome);
    compaction = undefined;
    model = interaction = lastModel = undefined;
    failed = false;
  };
  pi.on("session_start", async (_event, ctx) => {
    const ownGeneration = ++generation;
    session = ctx.sessionManager.getSessionId();
    cleanup("interrupted");
    pending = cached = undefined;
    compactedSinceCached = false;
    const previous = runtime;
    runtime = undefined;
    telemetry = undefined;
    try {
      await previous?.close();
      if (generation !== ownGeneration) return;
      const cfg = config();
      if (cfg.endpoint) {
        const pending = start({ ...cfg, serviceVersion: VERSION }).then(async (created) => {
          if (generation !== ownGeneration) {
            await created.close();
            return;
          }
          runtime = created;
          telemetry = created.telemetry;
          telemetry.onExportHealth = (health) => {
            const { message, level } = exportHealthMessage(health);
            ctx.ui.notify(message, level);
          };
        });
        starting.add(pending);
        try {
          await pending;
        } finally {
          starting.delete(pending);
        }
      }
      if (generation !== ownGeneration) return;
      diagnostic = cfg.endpoint
        ? `enabled; content=${cfg.content}; OTLP HTTP/protobuf`
        : diagnostic;
    } catch {
      if (generation === ownGeneration) diagnostic = "disabled: configuration invalid";
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    skills = loadedSkills(event.systemPromptOptions?.skills);
    if (!interaction && telemetry) {
      // A subagent's prompt carries the task its parent's spawn/tell sent; join that trace.
      const handoff = event.messageType === "user" ? claim(event.prompt, session) : undefined;
      interaction = telemetry.span(
        "pi.interaction",
        session,
        handoff?.carrier ?? envCarrier(),
        handoff ? { "pi.parent.conversation.id": handoff.session } : {},
      );
    }
    const span = ensureInteraction();
    if (span && event.messageType === "user") {
      // `/skill:<name>` arrives expanded into Pi's skill block.
      const skill = parseSkillBlock(event.prompt)?.name;
      if (skill) span.setAttribute("gen_ai.skill.name", skill);
      telemetry?.content(span, session, "prompt", event.prompt);
    }
  });
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session || !telemetry) return;
    pending = { fingerprint: requestFingerprint(event.payload), at: Date.now() };
  });
  pi.on("message_start", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    if (event.message.role !== "assistant" || !telemetry) return;
    model?.finish("interrupted");
    model = telemetry.span("pi.model", session, ensureInteraction(), requestAttributes(ctx.model));
  });
  pi.on("message_end", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    const message = event.message;
    if (message.role !== "assistant" || !model) return;
    const call = modelCallAttributes(message.usage, thinkingLevel());
    const idleMs = cached && pending ? Math.max(0, pending.at - cached.endedAt) : undefined;
    model.setAttributes({
      ...responseAttributes(message.provider, message.model, message.stopReason),
      ...usageAttributes(message.usage),
      ...call,
      ...providerDiagnosticAttributes(message),
      ...(idleMs !== undefined ? { "pi.cache.idle_ms": idleMs } : {}),
      ...(call["pi.cache.miss"] === true
        ? {
            "pi.cache.miss.reason": cacheMissReason(cached, pending?.fingerprint, {
              idleMs,
              compacted: compactedSinceCached,
              ttlMs: cacheTtlMs(process.env.PI_CACHE_RETENTION),
            }),
          }
        : {}),
    });
    telemetry?.content(model, session, "assistant", assistantContent(message.content));
    telemetry?.usage(message.usage, {
      "gen_ai.provider.name": message.provider,
      "gen_ai.request.model": message.model,
      "gen_ai.response.model": message.model,
      ...(modelOutcome(message.stopReason) === "error" ? { "error.type": "model_error" } : {}),
    });
    const outcome = modelOutcome(message.stopReason);
    failed = outcome === "error";
    if (outcome === "ok") {
      cached = { fingerprint: pending?.fingerprint, endedAt: Date.now() };
      compactedSinceCached = false;
    }
    pending = undefined;
    // Provider error text can echo request content, so it follows the content opt-in.
    const error = telemetry?.cfg.content
      ? modelError(message.stopReason, message.errorMessage)
      : undefined;
    model.finish(outcome, error);
    lastModel = model;
    model = undefined;
  });
  pi.on("tool_execution_start", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    if (!telemetry || tools.has(event.toolCallId)) return;
    const parent = event.parentToolCallId ? tools.get(event.parentToolCallId) : lastModel;
    const span = telemetry.span("pi.tool", session, parent ?? ensureInteraction(), {
      ...toolAttributes(event.toolName, event.toolCallId),
      ...skillToolAttributes(skills, event.toolName, event.args, {
        cwd: ctx.cwd,
        home: homedir(),
        content: telemetry.cfg.content,
      }),
    });
    tools.set(event.toolCallId, span);
    span.setAttributes(toolSizeAttributes("input", event.args));
    telemetry.content(span, session, "tool.preflight.input", event.args);
    const texts = handoffTexts(event.toolName, event.args);
    const carrier = texts.length ? telemetry.carrier(span) : undefined;
    if (carrier) offer(texts, { carrier, session });
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    if (!telemetry) return;
    const parent = event.parentToolCallId ? tools.get(event.parentToolCallId) : lastModel;
    const span =
      tools.get(event.toolCallId) ??
      telemetry.span(
        "pi.tool",
        session,
        parent ?? ensureInteraction(),
        toolAttributes(event.toolName, event.toolCallId),
      );
    const output = toolOutputContent(event.result);
    telemetry.content(span, session, "tool.output", output);
    const outcome = completionOutcome(ctx.signal?.aborted === true, event.isError);
    span.setAttributes({
      ...toolCompletionAttributes(outcome, event.durationMs),
      ...toolResultAttributes(event.result),
      ...toolSizeAttributes("output", output),
    });
    span.finish(outcome);
    tools.delete(event.toolCallId);
  });
  // Compaction is a model call Pi makes outside the turn's message events.
  pi.on("session_before_compact", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session || !telemetry) return;
    compaction?.finish("interrupted");
    compaction = telemetry.span("pi.compaction", session, interaction, {
      "pi.compaction.reason": event.reason,
      "pi.compaction.will_retry": event.willRetry,
      "pi.compaction.tokens_before": event.preparation.tokensBefore,
    });
  });
  pi.on("session_compact", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session || !compaction) return;
    const usage = event.compactionEntry.usage;
    compaction.setAttributes({
      "pi.compaction.from_extension": event.fromExtension,
      ...usageAttributes(usage),
      ...modelCallAttributes(usage),
    });
    telemetry?.usage(usage, { "pi.operation": "compaction" });
    compactedSinceCached = true;
    compaction.finish("ok");
    compaction = undefined;
  });
  pi.on("session_compact_failed", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session || !compaction) return;
    const error =
      telemetry?.cfg.content && event.errorMessage
        ? { name: "compaction_error", message: event.errorMessage }
        : undefined;
    compaction.finish(event.aborted ? "cancelled" : "error", error);
    compaction = undefined;
  });
  pi.on("agent_settled", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    cleanup(completionOutcome(event.aborted, failed));
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== session) return;
    ++generation;
    cleanup("interrupted");
    const previous = runtime;
    runtime = undefined;
    telemetry = undefined;
    await Promise.all([
      previous?.close(),
      ...Array.from(starting, (pending) => pending.catch(() => {})),
    ]);
  });
  pi.registerCommand("otel-status", {
    description: "Show privacy and exporter status without endpoints or credentials",
    handler: async (_args, ctx) =>
      ctx.ui.notify(
        `${diagnostic}; pending tools=${tools.size}; failed exports in a row=${telemetry?.exportFailures ?? 0}; shutdown failures=${telemetry?.failures ?? 0}`,
        "info",
      ),
  });
}
