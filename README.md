# pi-opentelemetry

![Illustrative Pi interaction trace with model and tool spans, correlated content logs, and token and cost metrics exported over OTLP.](assets/overview.svg)

Traces, logs and metrics for Pi 1.6.0 (Node 22.19+). Send OTLP HTTP/protobuf to your receiver, including [sigiro](https://sigiro.com).

## Install

Load pi-opentelemetry only once per session to avoid duplicate telemetry.

```sh
pi install npm:pi-opentelemetry
```

pi-opentelemetry ships as compiled JavaScript from npm only. A `git:` install has no `dist/` and fails to load. To run a checkout, run `pnpm install && pnpm build` in it and add its path to Pi's `packages`; rebuild after each change.

Create `pi-opentelemetry.json` in Pi's agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when set), protect it with `chmod 600`, then start a new session:

```json
{
  "endpoint": "http://127.0.0.1:4318",
  "content": false
}
```

**Content is off by default.** Setting `"content": true` exports full prompts, assistant content (including exposed reasoning), preflight tool arguments and results/details. These may contain secrets or personal data. There is **no content redaction or extension-level truncation**.

Use `/otel-status` to check enablement, privacy and diagnostic failures without exposing endpoint, headers or content.

## What you get

| Signal | Captures |
| --- | --- |
| Traces | Interaction → model → tool spans, outcomes and durations |
| Logs | Opt-in content with actual OTLP trace/span correlation |
| Metrics | Disjoint token/cache buckets and Pi-reported USD cost |

Illustration above, not a dashboard screenshot. Delivery is bounded and best-effort, not durable.

<details>
<summary>Configuration & privacy</summary>

The endpoint is a base URL; `/v1/traces`, `/v1/logs`, `/v1/metrics` are appended. No endpoint means disabled. Configuration is read at session start. Environment overrides: `PI_OTEL_ENDPOINT`, `PI_OTEL_CONTENT` (`true` or `false`), `PI_OTEL_HEADERS` (JSON string-to-string object), `PI_OTEL_SERVICE_NAME` (default `pi`, also configurable as `serviceName`). Remote endpoints are allowed only when explicitly configured; use HTTPS and appropriate authentication.

JSON bodies have UTF-8 byte counts. Cyclic/non-JSON-serializable values are omitted and counted as diagnostic failures. Tool output keeps only the content the model sees (not Pi's duplicated `details`/`structuredContent`). Assistant thinking keeps its text but drops opaque provider signatures. With content on, failed model spans also carry the provider error text as status and `exception.message`. Pi itself may already have truncated tool output. Provider request histories and system prompts are not captured.

</details>

<details>
<summary>Technical contract & delivery limits</summary>

Uses official OpenTelemetry JS SDKs. No global providers, context managers or tool overrides. Provider payloads are read (to fingerprint them as digests), never modified or exported.

- One interaction root until `agent_settled`, including retries; `agent_end` does not close it. Child model failures remain errors even after recovery. A successful final model response makes the interaction successful; failed tools remain independently marked.
- Model spans cover Pi assistant message lifecycle, not individual HTTP attempts. Provider/model are taken from Pi. Finish reasons, generic error types and GenAI usage attributes (`gen_ai.usage.input_tokens` including cached input, `output_tokens`, `cache_read.input_tokens`, `cache_write.input_tokens`) are recorded; raw provider error strings only when content capture is on. Each model span also records the call's `pi.cost.usd` and `pi.cost.source` (`provider` or `estimated`), Pi's thinking level as `gen_ai.request.reasoning.level`, and `pi.cache.miss` (`true` when the call read nothing from the prompt cache but wrote to it). `pi.cache.idle_ms` is the gap since the session's previous successful call. A miss adds `pi.cache.miss.reason`, a client-side inference from Pi's pre-transport payload, not a provider diagnosis: `first_call`, `model_changed`, `system_changed`, `tools_changed`, `compacted`, `history_changed` (an earlier message changed), `idle` (longer than the cache lifetime: 5 minutes, or 1 hour with `PI_CACHE_RETENTION=long`) or `unknown`. Only truncated SHA-256 digests of the payload are kept, in memory. Cache breakpoints and empty Anthropic effort markers are ignored; mid-conversation system messages are compared in transcript order, not as part of the leading instructions. What the provider itself reported is kept apart from that inference: `pi.provider.thread.fallback_reason` when Pi had to replay an Anthropic message thread (for example `thread_not_found`), and `pi.provider.thinking_dropped.count` when Anthropic dropped earlier thinking blocks because the replayed prefix no longer matched. Only Pi's known fallback codes (anything else becomes `other`) and counts are recorded; diagnostic messages, paths and IDs never are.
- Compactions get a `pi.compaction` span under the interaction (a root span for a manual `/compact` outside a turn) with `pi.compaction.reason` (`manual`, `threshold`, `overflow`), `pi.compaction.will_retry`, `pi.compaction.tokens_before`, and the summarising call's usage and cost. Its tokens and cost count in the token counters and `pi.cost` with `pi.operation=compaction`.
- One span per tool call, including blocked/invalid calls. Tool spans keep the name `pi.tool` (GenAI conventions let frameworks name their own spans) and carry the GenAI `execute_tool` attributes: `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name` and `gen_ai.tool.call.id`. Parallel calls use independent contexts; nested calls use `parentToolCallId`. Tool spans parent to the originating model span (which may already have ended). `pi.tool.execution.duration_ms` is Pi's supplied execution duration; wall span duration includes preflight/scheduling. Tool spans record `pi.tool.input.bytes` and `pi.tool.output.bytes` (the JSON the model receives) even when content capture is off. Shell tools add `process.exit.code`; any non-zero exit is still marked as an error. Skill use is recorded as `gen_ai.skill.name` even when content capture is off: on the interaction span for `/skill:<name>` prompts, and on tool spans that use a skill Pi loaded for the run: a `read` of its skill file or of another file in its folder, or a `bash` command naming a file in its folder (`~/` expanded; commands that `cd` there and use relative paths are not seen). Files other than the skill file add `gen_ai.skill.resource.name`, the skill-relative path such as `scripts/run` or `references/perf.md`. Single-file skills own no folder, and files named `SKILL.md` that Pi did not load are not counted. With content capture on, these spans also carry `gen_ai.skill.description` and `gen_ai.skill.source.uri` (`file://` + the skill folder), which the GenAI conventions mark as sensitive. `tool.preflight.input` precedes later input-mutating hooks and is not claimed to be the executed input.
- Subagents join their parent's trace. Extensions such as pi-optchat run each subagent as another Pi session in the same process; a `spawn` or `tell` tool call offers its span context with the text it sends, and a session whose next prompt contains that text starts its interaction as a child of that tool span, with `pi.parent.conversation.id`. Unclaimed offers expire after 10 minutes. A Pi started with `TRACEPARENT` (and optional `TRACESTATE`) in its environment parents its other interactions there.
- Cancellation has `pi.outcome=cancelled`, not ERROR. Pending spans close on settlement or session shutdown. Reload/new/resume/fork recreate the runtime; tree navigation does not.
- Content logs carry explicit OTel context, producing actual OTLP `traceId`/`spanId`, plus readable correlation attributes. Conversation identity appears only on spans/logs, never metric dimensions.
- Token usage uses the GenAI semconv counters `gen_ai.client.inference.usage.input_tokens` (including cached input), `output_tokens` (including reasoning), `cache_read.input_tokens` and `cache_write.input_tokens`, with the same totals as the model span. Points carry `gen_ai.operation.name=chat`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `error.type` for failed calls, and `gen_ai.token.modality=unknown` because Pi does not split usage by modality. Only strictly positive counts are recorded. Usage is recorded once per assistant `message_end`; failed requests contribute only usage Pi actually reports.
- `pi.cost` sums Pi's reported USD total, labeled `pi.cost.source=provider` when `totalFromProvider` is true, otherwise `estimated`. Never sums the total plus its components. Dimensions are provider/model and bucket/source, not session/tool IDs. Random `service.instance.id` isolates counter lifetimes across processes and replacement runtimes; no session-history replay. `service.version` is the host Pi version. The resource also carries `host.name`, `host.arch`, and `os.type` and `os.version` from the OTel OS detector, plus anything in `OTEL_RESOURCE_ATTRIBUTES`. It never carries `host.id`, the machine's hardware UUID.

`/otel-status` reports enablement/privacy, pending tools and diagnostic failures without exposing endpoints, headers or content. Diagnostic failures include exporter errors and serialization failures. After 3 failed exports in a row (any signal), Pi shows one warning naming the signal and the reason, with the endpoint removed; the next successful export shows a recovery notice. Failed batches are dropped, not retried. `/otel-status` also shows the current run of failed exports. The extension does not install a global diagnostic logger.

Shutdown is idempotent and awaits exporters for at most four seconds (transport timeout two seconds). SDK batch queues are bounded; saturation, receiver rejection, shutdown timeout, or abrupt process termination can lose telemetry. This is not durable delivery or zero-overhead instrumentation. Receiver-side payload limits still apply.

</details>

## Library use

`pi-opentelemetry/adapter` exports `OTelTelemetryAdapter`, a `@earendil-works/pi-telemetry` adapter. Pass it your own OTel tracer and, optionally, a meter. It registers no global providers and captures no content.

`pi-opentelemetry/host` exports `startHostTelemetry({ name, version })` for other Pi hosts such as [Ultimate](https://github.com/HazAT/ultimate). It reads the same configuration as the extension and returns a `context` to pass to Pi Durable's `Harness.open`, so the host's own Pi Durable and Pi AI spans and metrics are exported under its own `service.name`. Content is never captured. It returns `undefined` when no endpoint is configured. For the host's own status display, `receiver` is the endpoint's host and port, and `health()` returns `{ failures, lastOk?, lastFailure? }`: failed exports since the last success, when an export last succeeded, and the newest failure's signal and reason. Neither carries the endpoint's path or the headers.

## Development

```sh
pnpm install --frozen-lockfile
pi -e ./src/index.ts      # try a local checkout
pnpm check && pnpm build && pnpm test
```

Tests use synthetic data only and run against the real Pi 1.6.0 extension loader. They do not call a live model.
