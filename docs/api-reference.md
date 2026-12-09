# API reference

Every public API of `@opensearch-project/genai-observability-sdk-ts`. For endpoints, environment variables and auto-instrumentation, see [Configuration](configuration.md). For what an evaluation result contains and how it is stored, see [Agent evaluations](agent-evaluations.md).

- [`register()`](#register)
- [`observe()`](#observe)
- [`withObserve()`](#withobserve)
- [`Op`](#op)
- [`enrich()`](#enrich)
- [`markAgentRoot()`](#markagentroot)
- [`propagateAttributes()`](#propagateattributes)
- [`score()`](#score)
- [`evaluate()`](#evaluate)
- [`Benchmark`](#benchmark)
- [`OpenSearchTraceRetriever`](#opensearchtraceretriever)
- [`AWSSigV4OTLPExporter`](#awssigv4otlpexporter)

## `register()`

Configures the OTel tracing pipeline and the logs pipeline that carries evaluation events from `score()`. Call once at startup.

It resolves to the tracer provider: an OpenTelemetry JS 2.x `TracerProvider` (`getTracer()`, `forceFlush()`, `shutdown()`) that also keeps the members of the 1.x `BasicTracerProvider` it returned before: `addSpanProcessor()` (a processor added later sees the spans started from then on), `getActiveSpanProcessor()`, `register()` and `resource`.

**Calling it again.** `register()` follows OpenTelemetry's "first wins" for globals. While the provider of the first global `register()` is still the global tracer provider, another `register()` with `setGlobal: true` (the default) replaces nothing: it builds no exporters, sets no agent defaults, turns on no instrumentations, logs `register() was already called; the first setup stays active. Call shutdown() on the returned provider and trace.disable() first to replace it, or use setGlobal: false for a separate pipeline.` once per process, and returns the first provider. `register({ setGlobal: false })` always builds a separate pipeline. To replace the first setup, call `shutdown()` on the provider it returned: shutdown also removes it as the global tracer provider, so the next `register()` counts as first and the auto-instrumentations move to its provider (`trace.disable()` as well is harmless). Invalid options throw on a second call too, before the first setup is returned. **Changed:** a second global `register()` replaced the logs pipeline and the agent defaults (the tracer provider stayed the first, as OpenTelemetry keeps a global it already has).

```typescript
await register({
  endpoint: "http://my-collector:4318",  // base URL for traces and logs, or use env vars
  serviceName: "my-app",
  batch: true,            // BatchSpanProcessor (true) or Simple (false)
  autoInstrument: true,   // turn on the installed OpenAI instrumentation ({ awsSdk: true } adds the AWS SDK)
  agentName: "travel_planner", // optional: the agent this process evaluates
  agentVersion: "v3",          // optional: its version
});
```

### Agent identity

`agentName` / `agentVersion` are stamped as `gen_ai.agent.name` and `gen_ai.agent.version` on every `gen_ai.evaluation.result` event the SDK emits. OpenSearch Dashboards uses them to scope the Evaluations page to one agent and to compare runs version to version. Both are OpenTelemetry GenAI attributes (`gen_ai.agent.name`, `gen_ai.agent.version`).

Per field, the SDK uses the first of:

1. the explicit option (`score({ agentName, agentVersion })`, `evaluate({...})`, `new Benchmark(name, {...})`);
2. the evaluated span's own attribute: the active span for inline `score()`, the agent root span for `evaluate()`;
3. the default of the first `register()` with `setGlobal` (the default): a later global call returns the first setup and does not change it (see [Calling it again](#register)). A `register({ setGlobal: false })` side pipeline leaves it unchanged.

An unknown agent is left out, never invented. `evaluate()` also stamps the agent on the agent root spans where the span names none itself, so traces can be filtered by agent version.

**Parameters:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `endpoint` | `string` | `http://localhost:4318` (see [Endpoints](configuration.md#endpoints-traces-and-evaluation-logs)) | OTLP base URL for all signals, port included (same as `OTEL_EXPORTER_OTLP_ENDPOINT`). A path ending in `/v1/traces` or `/v1/logs` throws |
| `tracesEndpoint` | `string` | none | Full traces URL, used as-is. Pass with `logsEndpoint` (or `logExporter`) |
| `logsEndpoint` | `string` | none | Full logs URL for evaluation events, used as-is. Pass with `tracesEndpoint` (or `exporter`) |
| `protocol` | `"http" \| "http/protobuf" \| "grpc"` | Auto-detected per signal | Export protocol for all signals. HTTP is always protobuf; `"http/json"` or an unknown value throws (in an env var it is ignored with one warning, see [`http/json`](configuration.md#httpjson-otlpjson)). A protocol that contradicts the URL scheme (`"http"` with a `grpc://` / `grpcs://` URL) throws `Conflicting protocol: ...` |
| `compression` | `"none" \| "gzip"` | `OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION`, else `OTEL_EXPORTER_OTLP_COMPRESSION`, else `"none"` | Request compression for every exporter (OTLP/HTTP, SigV4, gRPC). Must match the pipeline's `compression` |
| `timeoutMillis` | `number` | `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`, else `OTEL_EXPORTER_OTLP_TIMEOUT`, else `10000` | Timeout of each export request |
| `sigv4` | `true \| { service?, region? }` | none | Sign traces and logs with AWS SigV4 (OTLP/HTTP protobuf only). `true` uses the defaults; another value, or other keys, throw at setup |
| `serviceName` | `string` | `projectName`, else `OTEL_SERVICE_NAME`, else `OPENSEARCH_PROJECT`, else `"unknown_service"` | `service.name` resource attribute |
| `serviceVersion` | `string` | `OTEL_SERVICE_VERSION`, else none | `service.version` resource attribute |
| `batch` | `boolean` | `true` | Use BatchSpanProcessor when true |
| `autoInstrument` | `boolean \| { openai?: boolean; awsSdk?: boolean }` | `true` (OpenAI on, AWS SDK off) | Turn on the installed instrumentations listed in [Auto-instrumentation](configuration.md#auto-instrumentation), with this provider. `{ awsSdk: true }` adds the AWS SDK instrumentation; `false` turns on none. `OTEL_NODE_ENABLED_INSTRUMENTATIONS` / `OTEL_NODE_DISABLED_INSTRUMENTATIONS` apply where the option sets nothing explicitly (see [Auto-instrumentation](configuration.md#auto-instrumentation)) |
| `exporter` | `SpanExporter` | none | Custom span exporter, used as given (traces only). Without a logs destination, no logs pipeline is set up (see [Endpoints](configuration.md#endpoints-traces-and-evaluation-logs)) |
| `headers` | `Record<string, string>` | none | Headers for every export (traces and logs). Over gRPC they are sent as gRPC metadata with lowercased keys (gRPC rejects uppercase keys) |
| `logs` | `boolean` | `true` | Set up a LoggerProvider for evaluation events |
| `logExporter` | `LogRecordExporter` | none | Custom log exporter, used as given (logs only) |
| `setGlobal` | `boolean` | `true` | Register the tracer provider and LoggerProvider as the OTel globals and, on Node, install `AsyncLocalStorageContextManager` when no context manager is set. A second global call returns the first setup (see Calling it again above). With `false` and no earlier `register()` logs pipeline, `score()` emits through this `register()`'s LoggerProvider. With `false` next to an earlier `register()`, its LoggerProvider and agent defaults are left in place, `score()` and `evaluate()` results go there, and this call builds no logs pipeline: a `logExporter` or `logsEndpoint` passed to it is not used (warned once). For results to a separate destination, export them from your own LoggerProvider |
| `agentName` | `string` | none | Default `gen_ai.agent.name` of evaluation results (see [Agent identity](#agent-identity)) |
| `agentVersion` | `string` | none | Default `gen_ai.agent.version` of evaluation results |
| `baggageKeyPredicate` | `(key: string) => boolean` | none: no baggage is copied | Copy incoming W3C baggage entries onto every span for the keys this accepts (OTel's `BaggageSpanProcessor` key predicate). Off by default because any caller can set baggage; accept only keys you trust from your own services (see [`propagateAttributes()`](#propagateattributes)). A key the span already has keeps its value |

**Logs pipeline.** `register()` also creates a `LoggerProvider` with a batch processor (simple when `batch: false`) and a log exporter for evaluation events, over the same protocol rules as traces. `provider.forceFlush()` and `provider.shutdown()` flush and shut down both pipelines. If a global `LoggerProvider` is already registered (for example by `NodeSDK`), `register()` (with `setGlobal`, the default) leaves it in place, creates none, and `score()` emits through it.

**Endpoints and auto-instrumentation.** Where traces and evaluation logs go (endpoint and protocol resolution, errors, compression, SigV4) is in [Endpoints: traces and evaluation logs](configuration.md#endpoints-traces-and-evaluation-logs). Which libraries `autoInstrument` turns on, their supported versions and the ESM load order are in [Auto-instrumentation](configuration.md#auto-instrumentation).

## `observe()`

Function wrapper that creates OTel spans with GenAI semantic convention attributes. Supports three calling styles:

```typescript
// 1. Bare: uses the function name, no op
const fn = observe(function myFunc(x: number) { return x * 2; });

// 2. With options and function
const agent = observe(
  { name: "planner", op: Op.INVOKE_AGENT },
  (query: string) => {
    enrich({ model: "gpt-4.1" });
    return callLlm(query);
  },
);

// 3. Options only: returns a wrapper (decorator factory pattern)
const withTracing = observe({ op: Op.INVOKE_AGENT });
const tracedAgent = withTracing(myAgentFunction);
```

**Span name.** The entity name is `name`, else the function's name, else `"anonymous"` (an inline arrow function such as `observe(() => ...)` has an empty name). An empty `name` counts as unset. With `op`, the span is named `<op> <entity name>`.

**Parameters:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `name` | `string` | Function name | Span name |
| `op` | `string` | none | `gen_ai.operation.name` value. Use `Op` constants or any custom string |
| `kind` | `SpanKind` | `INTERNAL` | OTel span kind |
| `nameFrom` | `string` | none | Resolve span name dynamically from a function parameter, else from that property of an object first argument (own or inherited, such as a class getter; never an `Object.prototype` key) |

**Span naming:** When `op` is a well-known value, the span name is `"{op} {name}"` (e.g. `"invoke_agent planner"`).

**Attributes set automatically:**

| Attribute | When set |
|---|---|
| `gen_ai.operation.name` | When `op` is provided |
| `gen_ai.agent.name` | `op` is `invoke_agent` or `create_agent` only (a `chat` span, such as a traced LLM judge call, is not an agent) |
| `gen_ai.tool.name` | When `op=Op.EXECUTE_TOOL` |
| `gen_ai.tool.type` | When `op=Op.EXECUTE_TOOL` (set to `"function"`) |
| `gen_ai.input.messages` / `gen_ai.output.messages` | All ops except `execute_tool` |
| `gen_ai.tool.call.arguments` / `gen_ai.tool.call.result` | When `op=Op.EXECUTE_TOOL` |

**Changed in 0.2.0.** Without `op`, `observe()` / `withObserve()` set no GenAI attributes (no `gen_ai.operation.name`, no `gen_ai.agent.name`), as in the Python SDK, and only `invoke_agent` / `create_agent` name an agent. So a root span from `observe(fn)` no longer names the agent that `evaluate()` and inline `score()` group results under, and `listRootSpans()` does not list it. Trace the agent's entry point with `op: Op.INVOKE_AGENT`, call `markAgentRoot()` in it, or pass `agentName` to `evaluate()` / `score()` / `register()`.

Inputs are recorded as an object keyed by the function's parameter names (read from its source, so arrows compiled by tsx/esbuild such as `city=>...` work too); destructured or extra arguments are keyed `arg0`, `arg1`, ... (`_arg1` if a parameter is itself named `arg1`). The return value becomes `gen_ai.output.messages` (or `gen_ai.tool.call.result`) only when the function did not set it itself: messages set with `enrich({ outputMessages })` inside the function are kept. Values are JSON (a `bigint` as its digits); an input or output JSON cannot represent (a circular value, a function) is skipped, never recorded as `[object Object]`, and the call is never affected.

**Dynamic naming with `nameFrom`:**

```typescript
const dispatch = observe(
  { op: Op.EXECUTE_TOOL, nameFrom: "toolName" },
  (toolName: string, args: Record<string, unknown>) => { /* ... */ },
);

dispatch("web_search", { q: "hello" });
// Creates span: "execute_tool web_search"
```

**Supported function types:** sync, async, generators, async generators. Errors are captured as span status + exception events and re-thrown.

## `withObserve()`

Block-level tracing: the TypeScript equivalent of Python's `with observe(...)` context manager. Gives direct access to the span.

```typescript
const result = withObserve("thinking", { op: Op.CHAT }, (span) => {
  span.setAttribute("custom.step", "reasoning");
  enrich({ model: "gpt-4.1", inputTokens: 1500 });
  return callLlm(prompt);
});

// Async version
const data = await withObserve("fetch-data", async (span) => {
  return await fetchFromApi();
});
```

## `Op`

Constants for well-known `gen_ai.operation.name` values. Any custom string is also accepted.

| Constant | Value | Use for |
|---|---|---|
| `Op.CHAT` | `"chat"` | LLM chat completions |
| `Op.INVOKE_AGENT` | `"invoke_agent"` | Agent invocations |
| `Op.CREATE_AGENT` | `"create_agent"` | Agent creation/setup |
| `Op.EXECUTE_TOOL` | `"execute_tool"` | Tool/function calls |
| `Op.RETRIEVAL` | `"retrieval"` | RAG retrieval steps |
| `Op.EMBEDDINGS` | `"embeddings"` | Embedding generation |
| `Op.GENERATE_CONTENT` | `"generate_content"` | Content generation |
| `Op.TEXT_COMPLETION` | `"text_completion"` | Text completions |

## `enrich()`

Add GenAI semantic convention attributes to the currently active span. Call from inside an `observe()`-wrapped function or a `withObserve()` block.

```typescript
const chat = observe({ name: "chat", op: Op.CHAT }, (prompt: string) => {
  const result = callLlm(prompt);
  enrich({
    model: "gpt-4.1",
    provider: "openai",
    inputTokens: 150,
    outputTokens: 50,
    temperature: 0.7,
  });
  return result;
});
```

**Parameters:**

| Parameter | Attribute | Description |
|---|---|---|
| `model` | `gen_ai.request.model` | Model name |
| `provider` | `gen_ai.provider.name` | Provider name (openai, anthropic, etc.) |
| `inputTokens` | `gen_ai.usage.input_tokens` | Input token count |
| `outputTokens` | `gen_ai.usage.output_tokens` | Output token count |
| `totalTokens` | `gen_ai.usage.total_tokens` | Total token count |
| `responseId` | `gen_ai.response.id` | Response/completion ID |
| `finishReason` | `gen_ai.response.finish_reasons` | Finish reason(s) |
| `temperature` | `gen_ai.request.temperature` | Temperature setting |
| `maxTokens` | `gen_ai.request.max_tokens` | Max tokens setting |
| `sessionId` | `gen_ai.conversation.id` | Session/conversation ID |
| `agentId` | `gen_ai.agent.id` | Agent ID |
| `agentDescription` | `gen_ai.agent.description` | Agent description |
| `systemInstructions` | `gen_ai.system_instructions` | System prompt |
| `inputMessages` | `gen_ai.input.messages` | Input messages in the GenAI format, JSON-serialized |
| `outputMessages` | `gen_ai.output.messages` | Output messages in the GenAI format, JSON-serialized |
| `toolDefinitions` | `gen_ai.tool.definitions` | Tool definitions (array), JSON-serialized |
| `[extra: string]` | As provided | Any additional key-value attributes |

## `markAgentRoot()`

Mark the active span as its trace's agent root. OpenSearch Agent Traces lists a trace by the span marked with `derived.gen_ai.is_root`. Data Prepper marks the outermost GenAI span of each trace for you (the root when it is a GenAI span, or the agent span below an HTTP handler), so you only need this to choose the span yourself. A span marked at the source wins.

```typescript
const plan = observe({ name: "planner", op: Op.INVOKE_AGENT }, async (query: string) => {
  markAgentRoot();
  // ...
});
```

Without the SDK, set the span attribute `derived.gen_ai.is_root` to `true` on the agent's span.

## `propagateAttributes()`

Runs a function with attributes that every span started inside it gets: the agent span, its tool and LLM spans, spans of third-party instrumentations, nested and across `await`. Returns what the function returns.

```typescript
import { propagateAttributes } from "@opensearch-project/genai-observability-sdk-ts";

const answer = await propagateAttributes(
  { sessionId: conversationId, userId: "u-42", version: "v3", metadata: { "app.channel": "web" } },
  () => agent(question),
);
```

| Option | Span attribute | Notes |
|---|---|---|
| `sessionId` | `gen_ai.conversation.id` (`SESSION_ID_KEY`) | Groups the traces into a session: `retriever.getSession(sessionId)` reads them |
| `userId` | `user.id` (`USER_ID_KEY`) | |
| `version` | `gen_ai.agent.version` | The version of the independently versioned part of the application, such as an agent (Langfuse's `version`) |
| `metadata` | the keys as given | Values are strings, numbers or booleans, stamped as strings. The three keys above cannot be set here: use the options |
| `asBaggage` | none | `true` also writes the attributes to W3C baggage, for downstream services (default `false`: in-process only) |

- **Validation.** A value must be 1 to 200 US-ASCII characters (a number or boolean is converted first), a metadata key a non-empty US-ASCII string. An invalid value or key is dropped with a warning once per key and reason, and the call goes on; only a `fn` that is not a function throws.
- **Scope.** An inner call overrides the keys it sets and keeps the others. Spans started before the call, or after it returns, do not get the attributes. When `fn` is a generator function (sync or async), the call returns a generator of the same kind whose every step runs in the scope too (the body between `yield`s, and `return()` / `throw()`), in the body's own context, carried from step to step: the first step layers the scope on the context active then, so the consumer's active span at the first step is the starting parent of the spans the body starts, at every step; the consumer's code between items is outside the scope. Across `await` the scope follows through the context manager that `register()` installs (with `setGlobal: true`, the default); with `setGlobal: false` install one yourself.
- **Mechanism.** In-process the attributes ride on an OpenTelemetry context value, never on the wire; `register()` adds a span processor that copies them onto each span when it starts. A key the span already has when it starts (in its `startSpan` attributes) keeps its own value.
- **Across services: opt-in on both sides.** Incoming W3C baggage is not copied by default, because any caller can set it: a client could otherwise forge `user.id` or `gen_ai.conversation.id` on your spans. Langfuse (`propagate_attributes(as_baggage=False)` by default) and Strands Agents (an explicit baggage span processor) make the same choice. To carry the attributes to a service you call, pass `asBaggage: true` on the calling side; baggage then goes to every service the application calls with context propagation on, so do not put secrets in it. On the receiving side, pass `register({ baggageKeyPredicate })` with the keys you trust from your callers, for example `(key) => [SESSION_ID_KEY, USER_ID_KEY, "gen_ai.agent.version"].includes(key)`. Baggage set directly (`propagation.setBaggage`, as Strands Agents' `baggage_attributes` does) is stamped under the same predicate.

## `score()`

Records one evaluation result as an OTel log event with event name `gen_ai.evaluation.result`, following the [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-events/). The event carries the trace and span id of the **evaluated** span, so it joins to the trace without adding spans to it. It is exported over OTLP logs (`/v1/logs`). Data Prepper routes these events to the `otel-v1-genai-evaluation` index.

```typescript
// Inline: the evaluated span is the active span. Needs an OTel context
// manager (register() installs one on Node); otherwise pass traceId and spanId.
withObserve("answer", { op: Op.CHAT }, () => {
  score({ name: "relevance", value: 0.92, label: "relevant", evaluator: "relevance_judge" });
});

// Offline: score a stored span by id
score({
  name: "accuracy",
  value: 0.95,
  traceId: "6ebb9835f43af1552f2cebb9f5165e39",
  spanId: "89829115c2128845",
  explanation: "Weather data matches ground truth",
  evaluator: "accuracy_judge",
  evaluatorVersion: "1.2.0",
  evaluatorType: "llm_judge",
  direction: "maximize",
  scoreMin: 0,
  scoreMax: 1,
});

// Trace-level: only a trace id is known. The event carries it as its own trace
// id, with no span id, and opensearch.gen_ai.evaluation.level=trace.
score({ name: "task_success", value: 1, traceId: "6ebb9835f43af1552f2cebb9f5165e39" });
```

The instrumentation scope is the library that emitted the event: every SDK event (`gen_ai.evaluation.result`) has scope `opensearch-genai-observability-sdk-ts` with the SDK version, and no scope attributes. The evaluator is data about the result and goes in `opensearch.gen_ai.evaluation.evaluator.*`. The timestamp is the time `score()` is called.

**Scores are doubles.** `gen_ai.evaluation.score.value` is a double in the OTel semantic conventions, but OTel JS encodes any whole JS number (for example `1`) as an OTLP `intValue`, and the logs API has no way to request a double. The log exporters `register()` uses re-encode whole-number `gen_ai.evaluation.score.value`, `opensearch.gen_ai.evaluation.score.min` / `.max` / `.threshold` as `doubleValue`: the OTLP/HTTP and gRPC exporters it creates, `AWSSigV4OTLPLogExporter`, and an OpenTelemetry OTLP exporter (protobuf or gRPC) you pass as `logExporter`. An OTLP/HTTP JSON exporter (`@opentelemetry/exporter-logs-otlp-http`) is left as is. With a global `LoggerProvider` you configured yourself, call `sendScoresAsDouble(exporter)` on its OTLP log exporter; otherwise whole numbers are sent as `intValue`, and an index that maps the score dynamically can store it as an integer.

```typescript
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { sendScoresAsDouble } from "@opensearch-project/genai-observability-sdk-ts";

const exporter = new OTLPLogExporter({ url: "http://localhost:4317" });
sendScoresAsDouble(exporter); // returns false, and changes nothing, for a JSON or custom exporter
```

**Parameters:**

| Parameter | Type | Attribute | Description |
|---|---|---|---|
| `name` | `string` | `gen_ai.evaluation.name` | Metric name (required) |
| `value` | `number` | `gen_ai.evaluation.score.value` | Numeric score |
| `label` | `string` | `gen_ai.evaluation.score.label` | Low-cardinality label (`"relevant"`). `"pass"` / `"fail"` (any case, stored lowercase) is the verdict. A non-verdict label with a threshold verdict goes to `opensearch.gen_ai.evaluation.judge_label`. A `pass` / `fail` label wins over a threshold that disagrees, with a warning once per evaluation name |
| `explanation` | `string` | `gen_ai.evaluation.explanation` | Evaluator rationale (truncated to 500 chars) |
| `responseId` | `string` | `gen_ai.response.id` | Evaluated completion id, if known |
| `traceId` | `string` | event trace id | Trace of the evaluated span |
| `spanId` | `string` | event span id | Evaluated span. Needs `traceId`: without it both ids are ignored (no trace context) and `score()` warns once per process; it never throws |
| `level` | `"span" \| "trace" \| "session" \| "tool_call"` | `opensearch.gen_ai.evaluation.level` | Defaults to `"span"` for a result on an evaluated span (given ids, or the active span), `"trace"` for a trace id alone, and `"session"` for a `conversationId` with neither |
| `evaluator` | `string` | `opensearch.gen_ai.evaluation.evaluator.name` | Evaluator identity |
| `evaluatorVersion` | `string` | `opensearch.gen_ai.evaluation.evaluator.version` | Evaluator version |
| `evaluatorType` | `"llm_judge" \| "code" \| "human" \| "external"` | `opensearch.gen_ai.evaluation.evaluator.type` | Kind of evaluator |
| `direction` | `"maximize" \| "minimize"` | `opensearch.gen_ai.evaluation.score.direction` | Whether higher is better |
| `scoreMin` / `scoreMax` | `number` | `opensearch.gen_ai.evaluation.score.min` / `.max` | Scale bounds |
| `threshold` | `number` | `opensearch.gen_ai.evaluation.score.threshold` | Pass threshold. `direction` defaults to `maximize` (recorded) |
| `conversationId` | `string` | `gen_ai.conversation.id` | Session id for session-scoped evaluations |
| `agentName` | `string` | `gen_ai.agent.name` | Evaluated agent. Default: the active span's, else `register({ agentName })` |
| `agentVersion` | `string` | `gen_ai.agent.version` | Its version. Default: the active span's, else `register({ agentVersion })` |
| `errorType` | `string` | `error.type` | Set when the evaluator failed |
| `judgeTraceId` | `string` | `opensearch.gen_ai.evaluation.judge.trace_id` | The judge's own trace |
| `timestamp` | `Date` | the log record `timestamp` | When the result was produced, for results imported from another tool. Default: now. The observed timestamp stays the time the SDK records it. A value that is not a valid `Date` throws a `TypeError` |
| `evaluatorDescription` | `string` | `opensearch.gen_ai.evaluation.evaluator.description` | What the evaluator checks (criteria or rubric summary). Truncated to 1024 characters |
| `judgeModel` | `string` | `gen_ai.request.model` | Model used by the LLM judge |
| `judgePromptName` | `string` | `gen_ai.prompt.name` | Name of the judge prompt template |
| `judgePromptVersion` | `string` | `gen_ai.prompt.version` | Version of the judge prompt |
| `attributes` | `Record<string, unknown>` | | Extra string, number, or boolean attributes. SDK keys (`gen_ai.evaluation.*`, `opensearch.gen_ai.evaluation.*`, `error.type`, `gen_ai.response.id`, `gen_ai.conversation.id`, `gen_ai.agent.*`, `gen_ai.system_instructions`) are dropped, with one warning per key per process; the options win. The judge keys `gen_ai.request.model` and `gen_ai.prompt.*` pass through; `judgeModel` / `judgePrompt*` win over them |

`opensearch.gen_ai.evaluation.*` attributes are OpenSearch extensions for fields that are still proposals in the GenAI semantic conventions. They will move to `gen_ai.*` names when those proposals merge.

A trace-level score (only `traceId`) is never attached to a span id derived from the trace id. The OTel JS SDK only takes a trace id from a valid span context, so `register()` adds `TraceOnlyContextProcessor` to its LoggerProvider to set it; if you configure your own LoggerProvider, add `new TraceOnlyContextProcessor()` to its processors (the SDK warns once when it is missing).

**Verdicts.** OpenSearch Dashboards shows pass/fail only for a declared rule; a result without one is neutral ("Scored"). Declare the rule with `label: "pass"` / `"fail"` (explicit verdict) or `threshold` (+ `direction`). The verdict is `gen_ai.evaluation.score.label` = `pass` / `fail`, as in OTel's own examples. When `value` and `threshold` are given without a `label`, the SDK computes it: `pass` if `value >= threshold` (`maximize`) or `value <= threshold` (`minimize`), else `fail`. A `"pass"` / `"fail"` `label` wins over a computed verdict and is stored lowercase. Any other `label` (for example `"relevant"`) is stored as the label only when there is no verdict; with a threshold verdict the verdict is the label and your label is kept as `opensearch.gen_ai.evaluation.judge_label`, with a warning.

```typescript
score({ name: "answer_quality", value: 3, threshold: 4, scoreMin: 1, scoreMax: 5 }); // label=fail
score({ name: "latency_s", value: 9.2, threshold: 12, direction: "minimize" });      // label=pass
score({ name: "tool_selection", value: 1, label: "pass" });
```

## `evaluate()`

Run a task against a dataset, score outputs, and record each score as an OTel `gen_ai.evaluation.result` log event. The SDK creates no spans of its own: each case's agent run is its own trace, exactly like production.

```typescript
import { evaluate } from "@opensearch-project/genai-observability-sdk-ts";
import type { EvalScore } from "@opensearch-project/genai-observability-sdk-ts";

function accuracy(input: unknown, output: unknown, expected: unknown): EvalScore {
  return {
    name: "accuracy",
    value: String(output).includes(String(expected)) ? 1.0 : 0.0,
  };
}

const result = await evaluate({
  name: "rag-agent",
  task: (input) => callMyAgent(input),
  data: [
    { input: "What is Python?", expected: "programming language" },
    { input: "What causes rain?", expected: "water vapor" },
  ],
  scores: [accuracy],
  metadata: { "app.variant": "v2" },
});

console.log(result.summary); // { totalCases: 2, passCount: 0, scoredCount: 2, errorCount: 0, scores: { accuracy: { avg: 1.0 } } }
// accuracy declares no rule, so both cases are scored (no verdict). defineScorer({ threshold }) gives verdicts.
```

**Async agents and judges.** `task` and the scorers may be async. Once a task or scorer call returns a Promise (an async function, an `observe()`-wrapped one, or any function returning a thenable), `evaluate()` awaits it and returns a `Promise<BenchmarkResult>`; when all calls return plain values it returns the result directly, as above. `await evaluate(...)` works either way. Cases still run one at a time, and the scorers of a case run in order after its task.

```typescript
const judge = defineScorer(
  { name: "answer_quality", threshold: 4, scoreMin: 1, scoreMax: 5, evaluatorType: "llm_judge" },
  async (input, output): Promise<EvalScore> => {
    const { score, reason } = await callJudgeModel(input, output); // its own trace, not stamped
    return { name: "answer_quality", value: score, explanation: reason };
  },
);

const result = await evaluate({
  name: "rag-agent",
  task: async (input) => myAsyncAgent(String(input)), // e.g. withObserve(..., { op: Op.INVOKE_AGENT }, async () => ...)
  data: [{ input: "What is Python?", expected: "programming language" }],
  scores: [accuracy, judge], // sync and async mixed
});
```

A task or judge that rejects is handled like one that throws (below). The return type follows the types of `task` and `scores`: `BenchmarkResult` when all are typed synchronous, else `BenchmarkResult | Promise<BenchmarkResult>` (also for an async task, since with no data or a task that throws before it awaits there is nothing to await); `await` it, or type synchronous scorers as `SyncScorerFn`. Invalid options (an empty `runId`, a `runName` or `runDescription` that is not a string, `data` or `scores` that is not a list) throw at the call, before any task runs, also for an async task: the call throws, it does not return a rejected Promise. The Python SDK's `evaluate()` and `aevaluate()` raise at the call the same way.

Produces:
```
trace (one per case)                        the agent run, unchanged
└── root span                               + test.suite.name, test.suite.run.id, test.case.id, test.case.name
    (event) gen_ai.evaluation.result        one per score, parented to the root span, test.* ids copied
```

Each `gen_ai.evaluation.result` carries `test.suite.name`, `test.suite.run.id`, `test.case.id`, `test.case.name`, `gen_ai.agent.name` / `gen_ai.agent.version` when known, `opensearch.test.case.expected` when the case has an `expected`, and the run `metadata` (reserved keys are dropped; the score's own `metadata` and the SDK attributes win). Pass/fail/error counts are not sent: readers derive them from the results of a run. The summary `evaluate()` returns is computed locally.

**Expected output.** When a case has `expected`, every result of the case (including error results) carries it as `opensearch.test.case.expected`, cut at 8192 characters. Pass `recordExpected: false` to `evaluate()` or `new Benchmark()` to leave it out. Encoding, truncation and request size are in [Expected output](agent-evaluations.md#expected-output).

`test.suite.run.id` and `test.case.id` are proposed OTel attributes ([semantic-conventions#1262](https://github.com/open-telemetry/semantic-conventions/issues/1262), [semantic-conventions-genai#79](https://github.com/open-telemetry/semantic-conventions-genai/issues/79)); the other `test.*` names are OTel's.

**CI/CD.** Inside CI, every evaluation result (and, with `evaluate()`, the agent root spans it starts) carries the OTel `cicd.pipeline.name`, `cicd.pipeline.run.id` and `cicd.pipeline.run.url.full`, read from GitHub Actions, GitLab CI or Jenkins. Pass `ciPipeline` to set or override them. The variables read per CI system are in [CI pipeline attributes](agent-evaluations.md#ci-pipeline-attributes).

A case whose task throws (or rejects) is not scored: each declared scorer emits one error result instead, named after the scorer (its `defineScorer()` `name`, else the function name), with `error.type` set to the exception class name, no score value and no label (the exception message is not sent). The run continues. When the task creates no span, the results have no trace context. All events go to the OTLP logs endpoint; Data Prepper routes them to `otel-v1-genai-evaluation-*`, distinguished by `eventName`.

**How root spans are found.** `evaluate()` runs each task in an OTel context that carries the current case, so with a context manager (`register()` installs `AsyncLocalStorageContextManager` on Node) the case follows the task across `await`, and overlapping `evaluate()` runs stay apart. A span started in a context without a case (an in-process HTTP handler under `propagation.extract(ROOT_CONTEXT, headers)`, `context.with(ROOT_CONTEXT, ...)`, a stream or queue callback bound before the case) is attached to the case only while exactly one case runs and only when it has no local parent (no parent, or a remote one): then it is stamped and can be the case root. With overlapping runs the SDK does not guess, so start the agent inside the task's context. A background span with no parent that starts while a lone case runs (a timer) is stamped too, but a root started in the task's context wins the case trace, and children of a local span (a poller under its own span) are never stamped. When no context manager is set (for example with `setGlobal: false` and your own setup), `evaluate()` installs `AsyncLocalStorageContextManager` on Node; where none can be installed, every span is parentless, so the same rule stamps a lone run and stamps nothing for overlapping runs. `TestCaseSpanProcessor` reads the case in `onStart`: every span of the case without a parent from the same case (no parent, or a remote parent) is stamped with the `test.*` ids, and the first one becomes the trace context for that case's events. Spans started by scorers (LLM judges) are outside the case and are not stamped. `register()` adds the processor to its provider, and `evaluate()` adds it to a global tracer provider that has `addSpanProcessor()` (the one `register()` returns, or an OTel JS 1.x `BasicTracerProvider`) if missing. With a provider that only takes processors at construction (the OTel JS 2.x `TracerProvider`), add it yourself:

```typescript
import { TestCaseSpanProcessor } from "@opensearch-project/genai-observability-sdk-ts";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

const provider = new TracerProvider({
  spanProcessors: [new TestCaseSpanProcessor(), new BatchSpanProcessor(exporter)],
});
```

Without it, the first `evaluate()` or `Benchmark.case()` on such a global provider warns once per process: `evaluate(): the global TracerProvider has no addSpanProcessor; agent spans will not be stamped with test.* attributes`. With no SDK tracer provider at all (the OTel no-op one) there are no spans to stamp, and nothing is logged.

**Parameters:**

| Parameter | Type | Description |
|---|---|---|
| `name` | `string` | Benchmark name (`test.suite.name`). Stable across runs |
| `task` | `(input: unknown) => unknown` | Function that takes input and returns output, or a Promise of it (then `evaluate()` returns a Promise) |
| `data` | `Array<{ input, expected?, caseId?, caseName? }>` | Test cases |
| `scores` | `Array<ScorerFn \| Scorer>` | Scorer functions: `(input, output, expected)` returning, or resolving to, `EvalScore`, `EvalScore[]`, a finite `number`, or `boolean`. Anything else logs a warning and emits an error result. Sync and async scorers can be mixed. Optionally wrapped with `defineScorer()` |
| `metadata` | `Record<string, unknown>` | Copied to every `gen_ai.evaluation.result` of the run. Reserved keys are filtered, with one warning per key per process. The judge keys `gen_ai.request.model` and `gen_ai.prompt.*` are allowed; `defineScorer()` judge fields win over them |
| `runName` | `string` | `opensearch.test.suite.run.name` on every result: a readable run name, for example `"v5 with shorter prompt"`. Also a `new Benchmark()` option |
| `runDescription` | `string` | `opensearch.test.suite.run.description` on every result (cut at 1024 characters). Also a `new Benchmark()` option |
| `runId` | `string` | `test.suite.run.id` (default: generated). Use the same id from every CI shard so they report into one run, or an existing run's id to re-score it (send new results with the same run id). Empty or whitespace-only throws |
| `ciPipeline` | `Record<string, string>` | Set or override `cicd.pipeline.name` / `.run.id` / `.run.url.full` (read from the CI environment by default; nothing outside CI). Also a `new Benchmark()` option |
| `recordExpected` | `boolean` | Export each case's `expected` as `opensearch.test.case.expected` (default `true`). Pass `false` if test sets hold sensitive data. Also a `new Benchmark()` option |
| `agentName` / `agentVersion` | `string` | The agent under test (`gen_ai.agent.name` / `.version`), on every result and on the agent root spans that name none. When omitted: the agent each case's root span names, else `register({ agentName, agentVersion })`. Also `new Benchmark()` options (without root spans: the `register()` default) |

Each `TestCaseResult` has `status` (`pass` when `resultStatus` is `pass`, else `fail`), `resultStatus` (`pass` | `fail` | `error` | `scored`), `errorType`, `durationMs`, `scores` and `verdicts` (evaluation name to value and to verdict), and the `traceId` / `spanId` of the agent root span when the task created one. The keys are evaluation names; when results of different evaluators share a name, the other evaluators' results are keyed `"<name> (<evaluator>)"`, so no result hides another and a failing result always fails the case; the summary uses the same keys. Each scorer's own results always keep the plain name. The full key rules are in [Results](agent-evaluations.md#local-summary).

**Declaring rules.** Wrap a scorer with `defineScorer(spec, fn)` to declare its evaluation name and pass rule up front. A scorer may also return a `boolean` (a verdict) or an `EvalScore` with `label` (`"pass"` / `"fail"`), `passed`, `threshold`, `direction`, `scoreMin`, `scoreMax`, `judgeTraceId` (the LLM judge's own trace, sent as `opensearch.gen_ai.evaluation.judge.trace_id`); fields set on the `EvalScore` win over the declaration. The declaration (rule, `evaluatorType`, description and judge fields) fills only the scorer's own results: an `EvalScore` whose `evaluator` is unset (or `""`) or equals the scorer's evaluator (the declared `evaluator`, else the function name, used for ownership only and not sent). A result naming any other evaluator (for example `{ name: "faithfulness", evaluator: "deepeval.faithfulness" }`) gets none of it, whatever its `name` (see [Judge context](agent-evaluations.md#judge-context)). When a scorer declares a rule (`threshold`, `direction` or bounds), `evaluatorType`, a description or a judge field and returns results in a run but none of them, in any case, are its own, `evaluate()` warns at the end of the run, once per process per evaluation name and evaluator, listing the fields declared (a `direction` defaulted from `threshold` is not listed). A scorer with an own result in any case of the run does not warn. `defineScorer()` and `EvalScore` also take the judge context of `score()`: `evaluatorDescription`, `judgeModel`, `judgePromptName` and `judgePromptVersion`; `defineScorer()` throws on a non-string one. A scorer wrapping another `defineScorer()` scorer without declaring an `evaluator` takes the inner scorer's evaluator.

**Judge prompt.** Results identify the judge prompt by `gen_ai.prompt.name` + `gen_ai.prompt.version` (`name@version`) and link the judge's run by `judgeTraceId`. The full prompt text is never put on a result event: it belongs on the judge's own LLM span as `gen_ai.system_instructions`, recorded by the judge's instrumentation or by `enrich({ systemInstructions })` inside a `withObserve()` / `observe()` judge call. See [Judge prompt](agent-evaluations.md#judge-prompt).

**Case identity.** Across runs a case is `test.suite.name` + `test.case.id`. The default case id is a hash of the input, so pass `caseId` for a stable identity. See [Data model](agent-evaluations.md#data-model) for the full suite, run, case and evaluator tree.

```typescript
import { defineScorer } from "@opensearch-project/genai-observability-sdk-ts";

const quality = defineScorer(
  { name: "answer_quality", threshold: 4, scoreMin: 1, scoreMax: 5, evaluatorType: "llm_judge" },
  (input, output) => judge(input, output), // number: named "answer_quality", verdict from threshold
);
const latency = defineScorer(
  { name: "latency_budget", direction: "minimize", threshold: 12 },
  () => secondsTaken, // pass when <= 12
);
const tools = defineScorer({ name: "tool_selection" }, () => ({
  name: "tool_selection", value: hitRate, passed: hitRate === 1,
}));
```

`ScorerSpec` fields: `name` (evaluation name of number/boolean results and of the error grade; default the function name), `threshold`, `direction` (default `maximize` with a threshold), `scoreMin` / `scoreMax`, `evaluator` (`opensearch.gen_ai.evaluation.evaluator.name`), `evaluatorType`. A scorer that throws or rejects, or returns (or resolves to) something other than a finite number, a boolean, an `EvalScore` or an `EvalScore[]` (for example `undefined`, `null`, `NaN` or an object without a `name`, with a warning and `error.type` = `TypeError`), emits a grade with `error.type` and no value, label or explanation under the declared `name` (else the function name): the same evaluation name as its successful results, with the scorer's own evaluator and declaration. For a wrapper whose results name another evaluator, declare that evaluator, for example `defineScorer({ name: 'faithfulness', evaluator: 'deepeval.faithfulness', threshold: 0.7 }, ...)`: its results are then the scorer's own and get the rule, and the error grade names the same evaluator. The exception message stays in the local `scorerErrors`. A `null` field of a returned `EvalScore` (for example `"explanation": null` in parsed judge JSON) counts as unset, and the fields are read by name, so a class instance with getters (a framework's score object) works too.

**Case status** (local `resultStatus`, not sent), the same rule as OpenSearch Dashboards: `error` if the task threw or rejected, or any result errored; else `fail` if any score of the case has a `fail` verdict (a `pass` / `fail` `label`, `passed`, or `threshold` + `direction`); else `pass` if any score has a `pass` verdict; else `scored`: the case has scores but no verdict, so it is neither passed nor failed. Scores with no declared rule never pass or fail a case. The summary keeps `passCount`, `failCount`, `scoredCount` and `errorCount`, and `passRate` = `passCount / (passCount + failCount)` (unset when no case has a verdict); score averages include every case. **Changed:** before, a case without a verdict counted as `pass`; a CI gate on `passCount` now counts only judged cases.

## `Benchmark`

Upload pre-computed evaluation results from any framework. Each `log()` emits one `gen_ai.evaluation.result` event per score, parented to the evaluated agent span when `traceId` and `spanId` are given, else to the agent root span that `case()` captured for the same `caseId`. With only `traceId`, scores are trace-level; with neither, the events have no trace context. Each result carries the `test.*` ids, the agent, `cicd.pipeline.*` in CI, and the run `metadata` plus the case `metadata` passed to `log()` (reserved keys are dropped; the score's own `metadata` and the SDK attributes win). `scores` is `{ name: value }` or an `EvalScore[]` (to declare `label` / `threshold` / bounds / `judgeTraceId`, the `evaluator` / `evaluatorType`, and the judge context: `evaluatorDescription`, `judgeModel`, `judgePromptName`, `judgePromptVersion`). `log({ evaluator, evaluatorType })` sets the default evaluator (`opensearch.gen_ai.evaluation.evaluator.name` / `.type`) for the scores of the call whose `evaluator` is unset (or `""`) or equals it; an `EvalScore` that sets its own `evaluatorType` wins, and one that names a different evaluator keeps it and gets no default type. If `evaluatorType` is given and every score logged with that `evaluator` and `evaluatorType` during the `Benchmark` run names another evaluator, it applies to no score and `close()` warns once per evaluator and type per process. Evaluator names (`EvalScore.evaluator`, `defineScorer({ evaluator })`, `log({ evaluator })`) are trimmed, and a blank one is unset; `defineScorer()` throws on a non-string `evaluator`. Scores are checked like the scores a scorer returns in `evaluate()` (`null` fields count as unset): an invalid score, `evaluator` or `evaluatorType` throws a `TypeError` and nothing of the call is emitted or recorded in the local summary. With `errorType` (an errored case, for example a metric that timed out) the values are not sent, so `value`, `label` and `passed` are not checked: `log({ errorType: "TimeoutError", scores: { faithfulness: NaN } })` logs the error result. `log()` stamps `test.*` and `cicd.pipeline.*` on the results; run the agent call in `case()` to stamp its root spans too (below). `expected` is sent on every result of the case as `opensearch.test.case.expected` (see [Expected output](agent-evaluations.md#expected-output)).

`timestamp` (a `Date`, default now) is the time of every result of the call, for results imported from another tool (as in `score()`); a value that is not a valid `Date` throws a `TypeError` before anything is sent. One score of a case can be an evaluator error while the others carry values: an `EvalScore` with `errorType` (for example `{ name: "faithfulness", errorType: "TimeoutError" }`) is sent as an error result (`error.type`, no value or label, the explanation kept; its `value`, `label` and `passed` are not checked), the other scores keep their values, and the case status is `error`. The same holds for an `EvalScore` with `errorType` that a scorer returns in `evaluate()`. A blank or non-string `errorType`, of a score or of `log()`, throws a `TypeError`; returned by a scorer, it gives that scorer an invalid-result error result.

`error`, `errorType` and `status` set the local result: `error`, `errorType` or a score's `errorType` marks the case `error`; otherwise the case status rule of `evaluate()` applies (`fail`, `pass`, else `scored`); `status` sets `pass`, `fail`, `error` or `scored` explicitly. With `errorType`, every score in `scores` is emitted as an evaluator error result: `error.type` = `errorType`, no score value and no label (explanations are kept). `close()` returns the local summary and sends nothing; it is idempotent (a second call returns the same summary without printing it again), and `log()` after it throws. `bench.cases` returns the per-case results logged so far (`TestCaseResult[]`, the shape of `evaluate()`'s `result.cases`), as a new array, before and after `close()`. `traceId` / `spanId` that are not hex are ignored with a warning (once per process); the results are still sent, without trace context. No spans are created.

**`case({ caseId, caseName }, (c) => ...)`** runs one case's agent call in the same case scope `evaluate()` runs its task in: the agent root span(s) `fn` starts get `test.suite.name`, `test.suite.run.id`, `test.case.id`, `test.case.name`, `cicd.pipeline.*` in CI and the declared agent (where the span names none), so `Benchmark` runs can be filtered by suite, run, case and CI run in Agent Traces, and `listRootSpans()` skips them by default. It returns what `fn` returns; for an async agent the case lasts until the Promise settles, so `await` it. Each call is its own trace. A throw or rejection is passed on after the case ends, and the root captured so far is kept. `fn` gets the case's `BenchmarkCase`: `c.caseId`, `c.caseName`, and `c.traceId` / `c.spanId`, the hex ids of the case's root span (undefined before one started). Log the case's result with `c.log({ ... })` (the `log()` options without `caseId` / `caseName`), with `bench.log()` inside `fn` (the case id and name default to the case's), or with `bench.log({ caseId })` after it; without `traceId` / `spanId` the results are parented to the captured root. When the same `caseId` runs twice, its latest run is used. The span rules are those of `evaluate()`: a span started outside `fn`'s context (an HTTP handler with a remote parent) is attached only while one case runs.

```typescript
const bench = new Benchmark("travel-agent-suite");
for (const item of dataset) {
  await bench.case({ caseId: item.id, caseName: item.title }, async (c) => {
    const output = await agent(item.input);
    c.log({ input: item.input, output, scores: { accuracy: await judge(item, output) } });
  });
}
bench.close();
```

Pass `runId` to set `test.suite.run.id` (default: generated): use the same id from every CI shard so they report into one run, or an existing run's id to re-score it (send the new results with the same run id). An empty or whitespace-only `runId` throws.

```typescript
import { Benchmark } from "@opensearch-project/genai-observability-sdk-ts";

const bench = new Benchmark("nightly-eval", {
  metadata: { model: "gpt-4" },
  agentName: "travel_planner",
  agentVersion: "v3",
});

bench.log({
  input: "What is Python?",
  output: "A language",
  scores: { accuracy: 1.0 },
});

// Link to existing agent traces
bench.log({
  input: "query",
  output: "answer",
  scores: { accuracy: 0.9 },
  traceId: "6ebb9835f43af1552f2cebb9f5165e39",
  spanId: "89829115c2128845",
});

// The evaluator failed: each score is sent as an error result (error.type, no value)
bench.log({
  input: "query",
  scores: [{ name: "answer_quality" }],
  errorType: "TimeoutError",
});

// Declare verdicts: the case fails because answer_quality is below its threshold
bench.log({
  input: "query",
  output: "answer",
  scores: [
    { name: "answer_quality", value: 3, threshold: 4, scoreMin: 1, scoreMax: 5 },
    { name: "tool_selection", value: 1, label: "pass" },
  ],
});

const summary = bench.close();
```

## `OpenSearchTraceRetriever`

Retrieves GenAI trace spans from OpenSearch. Requires `@opensearch-project/opensearch` package. Every way to authenticate is in [Authentication](configuration.md#authentication).

```typescript
import { OpenSearchTraceRetriever } from "@opensearch-project/genai-observability-sdk-ts";

const retriever = new OpenSearchTraceRetriever({
  host: "https://localhost:9200",
  auth: { username: "admin", password: "admin" },
  verifyCerts: false,
});

// Amazon OpenSearch Service or Serverless: SigV4 with the AWS SDK's default credentials
const aws = new OpenSearchTraceRetriever({
  host: "https://search-my-domain.us-east-1.es.amazonaws.com",
  auth: "awsSigV4",
  requestTimeout: 60_000,
  // Reads through PPL by default; pass queryLanguage: "dsl" for a cluster without the SQL/PPL plugin.
});

// One trace, one session (every span of its traces), or a flat list of spans
const trace = await retriever.getTrace("6ebb9835f43af1552f2cebb9f5165e39");
const session = await retriever.getSession("my-conversation-id");
const toolCalls = await retriever.listSpans({ services: "my-agent", operationName: "execute_tool", fromTime: new Date(Date.now() - 3600_000) });
const failing = await retriever.listTraces({ services: "my-agent", hasError: true }); // whole traces, last 15 minutes
for (const trace of session?.traces ?? []) {
  for (const span of trace.spans) {
    console.log(`${span.operationName}: ${span.name} (${span.model})`);
  }
}

// List the agent roots of recent traces (for discovering traces to evaluate)
// Filtered on the server: this agent's online traffic, offline evaluation runs left out.
const roots = await retriever.listRootSpans({
  services: ["my-agent"],
  agentName: "travel_planner",
  maxResults: 10,
});
for (const root of roots) console.log(root.traceId, root.agentName, root.agentVersion);

// Check which traces already have evaluation results
const evaluated = await retriever.findEvaluatedTraceIds(["trace-id-1", "trace-id-2"]);
// ... only results of one evaluator (and/or one evaluation name)
const mine = await retriever.findEvaluatedTraceIds(["trace-id-1"], { evaluator: "answer_quality_judge" });
```

- `getTrace(traceId, { maxSpans = 10000, fromTime, toTime, timeField })`: one whole trace (every span, earliest first), or `undefined`.
- `getSession(sessionId, { maxSpans = 10000, maxTraces = 1000, fromTime, toTime, timeField })`: the whole traces of a session (`gen_ai.conversation.id`, or the `conversation_id` / `gen_ai.conversation_id` attributes older SDK versions wrote), earliest first, or `undefined`. Its traces are counted and fit `maxSpans` by start time (earliest first, to the millisecond, ties by trace id): the first that does not fit gets what is left of the budget, `truncated: true`, and the traces after it are left out. When spans that arrived after the count cut the read, the traces are kept up to the first one (by start) left unread, and no more is read. `undefined` when none of the session's traces has spans. `truncated` is `true` when a limit was reached.
- `listSpans({ ...filters, fromTime, toTime, timeField, maxResults = 1000, sort })`: the spans matching every filter, earliest first by default (`sort: { field: 'startTime' | 'endTime', order: 'asc' | 'desc' }`; ties by trace and span id). `excludeTestRuns` defaults to `false` here. No `sessionId` filter: a session id is on one span of a trace, so it filters traces (as Phoenix `get_spans` and LangSmith `list_runs` have none); use `listTraces({ sessionId })` or `getSession()`.
- `pageTraces({ ...filters, sessionId, fromTime, toTime, timeField, sort, pageSize = 50, maxSpans = 10000, cursor })`: one page of whole traces, `{ traces, nextCursor }`. The candidates are the traces with at least one matching span: a span whose `timeField` is in the window and that passes every filter. A trace's sort key is the earliest start of its matching spans (`sort.field: 'startTime'`, the default, newest first) or their latest end (`'endTime'`), to the millisecond (what both engines aggregate times to), ties by trace id in the same direction. With filters, traces are selected and ordered by their matching spans in the window, and each is returned whole (every span, earliest first). `excludeTestRuns` (default `true`) leaves out traces of offline runs (a span with `test.suite.run.id`). The page's spans are counted per trace first, and the page holds the traces that fit `maxSpans` by their counts, in result order: the first that does not fit ends the page, and the next page reads it with a fresh budget. A first trace over the budget is returned with its first `maxSpans` spans (by start time) and `truncated: true`, and the next page moves past it; gone by then, it is skipped and the page goes on. The fitted traces are read in one read sorted by trace id (then start time and span id), at most `maxSpans + 1` spans: when spans arrived after the count overflow it, only the trace read last by id is cut (returned `truncated: true`), and the page ends before the first trace the overflow left unread (first on the page, it is read alone; gone, it is skipped). A trace gone since it was found is skipped. Trace ids are sent 1000 per request. A trace whose spans have no value of the sort field has no key and is left out. `nextCursor` is set when there may be more (a full page, or a cut one): pass it as `cursor`, with the same query options, for the next page; it is absent on the last page. Each page is one aggregation for the candidates (PPL: `stats min(startTime) by traceId` with a keyset condition; DSL: a `terms` aggregation with a `bucket_selector` keyset and a `bucket_sort`), one span count per trace, and one read of the page's spans. DSL aggregates every candidate trace of the window in one request, so a window with more than 10000 matching traces throws (`the time range holds more than 10000 matching traces: narrow the time range or add filters (or read with queryLanguage: 'ppl')`); PPL pages any number. An index pattern that matches nothing gives an empty page. Paging over a window that is still receiving spans can repeat or skip a trace whose spans arrive late; page over a window that ended a few minutes ago for stable results.
- `listTraces({ ..., maxTraces = 50 })`: the first page of `pageTraces()` with `maxTraces` as its page size, the traces only.
- `pageSessions({ ...filters, sessionId, fromTime, toTime, timeField, sort, pageSize = 50, maxTraces = 1000, maxSpans = 10000, cursor })`: one page of sessions, `{ sessions, nextCursor }`. A candidate trace (as `pageTraces()`) belongs to the session of its earliest span that carries one (`gen_ai.conversation.id`, else an older SDK's attribute; ties at the millisecond by the smaller value; an empty value is no session). A session's key is the earliest of its traces' keys (by start) or the latest (by end); sessions are ordered by it, ties by session id. Each session holds its candidate traces, ordered by start time (earliest first) whatever the sort, whole, at most `maxTraces`, within `maxSpans` spans for the page; `truncated` when a limit cut it. The page's sessions fit the same way, by their traces' span counts in result order, and are read in one read: the first session that does not fit ends the page (the next page reads it with a fresh budget); a first session over the budget fits its traces as `getSession()` does (by start time, the next one with what is left of the budget, marked `truncated`), and the session is `truncated`. A trace cut by spans that arrived after the count is `truncated`, with its session, and the page ends before the first session with a trace the overflow left unread; when that is the first session, it is read again as a first session over the budget. A session whose traces are all gone is skipped and the page goes on with the next. A page places at most 10000 candidate traces and throws past them in both languages (`the time range holds more than 10000 matching traces: narrow the time range or add filters`). Every candidate trace of the window is read (by aggregation) to place the sessions exactly.
- `listSessions({ ..., maxSessions = 50 })`: the first page of `pageSessions()` with `maxSessions` as its page size.
- **Cursors.** A cursor is opaque: base64url of the JSON `{"v":1,"kind":"traces"|"sessions","sort":[field,order],"time_field":...,"window":[from|null,to|null],"key":[iso,id],"q":hash}`. The next page holds the items strictly after `key` in the sort order; there is no server state (no point in time, no scroll, no PPL cursor). The default window is `[now - 15 minutes, now)` of the first page, kept in the cursor, so later pages read the same window. The query hash does not depend on the order of filter values or attribute names. A cursor used with other query options throws `cursor does not match this query; start without a cursor`; a malformed one throws `cursor is not a valid page cursor: pass the nextCursor of a previous page`.
- `getTraces(identifier, maxSpans = 10000, { maxTraces = 1000 })`: **deprecated** (warns once per process); use `getSession()` or `getTrace()`. Same results as before.
- **Filters** (one shared set, for `listSpans`, `listTraces`, `listSessions` and `listRootSpans`): `traceIds`, `spanIds`, `sessionId` (trace and session reads only), `parentSpanId`, `isRoot`, `name`, `operationName`, `hasError` (`status.code` 2), `minDurationMs` / `maxDurationMs` (`durationInNanos`; milliseconds, as the OpenSearch and OpenTelemetry JS clients take their timeouts), `services`, `agentName`, `agentVersion`, `model` (`gen_ai.request.model`), `environment` (resource `deployment.environment.name`), `userId` (`user.id`), `attributes` (equality on span attributes, by name; a blank name throws), `excludeTestRuns` and `pplFilter` (a PPL boolean expression ANDed with the rest; a leading `where` / `| where` is dropped, another `|` outside quotes, or parentheses that do not balance outside quotes, throw; PPL only, it throws with `queryLanguage: 'dsl'`). String filters take one value or a list (duplicates and blank values dropped). Each filter is a plain match on a span field and all must match the same span; trace and session reads return, whole, the traces with such a span. A filter on a field the index does not map matches nothing.
- **Time ranges.** Every read takes `fromTime` (inclusive) and `toTime` (exclusive), with `fromTime` before `toTime`, and `timeField: 'startTime' | 'endTime'` (default `startTime`; the span document's field names, as OpenSearch Dashboards index patterns name a time field). Span reads (`listSpans`, `listRootSpans`) bound each span's own field. The reads by id (`getTrace`, `getSession`) bound the whole trace: its start (earliest span start) or end (latest span end) must be in the range, and its spans are never cut (as Phoenix `get_traces` bounds trace start times). The page and list reads of traces and sessions select a trace by a matching span in the window and return it whole. `findEvaluatedTraceIds()` bounds the result's `@timestamp`. The list reads read the last 15 minutes when no bound is given (**changed**: `listRootSpans()` read all time); the reads by id have no default window. On `listRootSpans()`, `since` is a deprecated alias of `fromTime` (warned once; both together throw).
- **Paging.** Every read is paged, `pageSize` rows per request (default 1000), on the key (`startTime`, `traceId`, `spanId`): `search_after` over DSL, and a keyset condition over PPL, which has no cursor and silently returns at most the cluster's `plugins.query.size_limit` rows per query. A short page can be that cap, so only an empty page ends a read; the caller's limits (`maxSpans`, `maxTraces`, `maxResults`, the `traceIds` given) are never passed. PPL compares a timestamp with a literal to the millisecond only, so the PPL key is the start time cast to a string, which compares to the nanosecond. Each span is returned once. Trace and session pages have a cursor (see Cursors); one call returns at most 10000 traces, spans or roots; `listRootSpans()` reads at most 100000 matching spans to pick the roots.
- `listRootSpans({ ...filters, fromTime, toTime, timeField, maxResults })`: the agent roots of recent traces, newest first (by the newest matching span of each trace, to the nanosecond, ties by trace id), one per trace (up to `maxResults` traces: default 50, capped at 10000, 0 or less returns nothing). A root is a trace root (no parent) whose `gen_ai.operation.name` is `invoke_agent`, `invoke_workflow` or `create_agent`, or a span marked `derived.gen_ai.is_root` (for example the agent span below an HTTP server span) that is one of those operations or has no operation. A judge's own `chat` span is not listed, also when Data Prepper marks it. A trace with no parentless agent root is listed by its earliest marked span. Every filter runs on the server, before `maxResults`: `services` (`serviceName`), `since` (`startTime`), `agentName` (one name or a list: `gen_ai.agent.name` of the root; for `agentName` and `services`, duplicates and blank names are dropped, and a list that is empty then is no filter) and `excludeTestRuns` (default `true`: roots that carry `test.suite.run.id`, the agent runs of `evaluate()` and `Benchmark.case()`, are left out; pass `false` to list them). Experiment traces are kept out of production listings by default in Langfuse (environment `sdk-experiment`), Phoenix (a separate project) and LangSmith too. When nothing matches, the rule is logged once (`console.info`). Indices where the marker is not mapped yet are fine.
- **Query language.** The retriever reads through PPL (`POST /_plugins/_ppl`) by default, the query language of the Agent Traces and Evaluations pages, which also works on domains that serve trace data through PPL only (such as the optimized engine). `queryLanguage: "dsl"` reads through `_search` instead, for a cluster without the SQL/PPL plugin; when the PPL endpoint is missing, the first read throws `OpenSearch has no PPL endpoint (/_plugins/_ppl). Install the SQL plugin, or pass queryLanguage: 'dsl'` (the response error is its `cause`). Both return the same records: PPL rows are mapped back to the span document shape (flat attribute keys, ISO timestamps). PPL rejects a query that names an unmapped field, so in PPL mode the retriever first checks the optional fields it filters on (the root marker, `test.suite.run.id`, the agent name, the evaluator fields) with one-row queries, remembers the mapped ones and checks unmapped ones again after a minute. **Changed:** DSL was the only query language before; pass `queryLanguage: "dsl"` to keep it.
- Each `SpanRecord` carries `agentName` and `agentVersion` (`gen_ai.agent.name`, `gen_ai.agent.version`). Pass both to `score()` when you post a result for a retrieved trace, or the result is grouped under "(no version)" on the agent page.

`findEvaluatedTraceIds()` returns the trace ids that already have a `gen_ai.evaluation.result` event in the evaluation index. Without a filter, a result from any evaluator counts; `{ evaluator }` / `{ evaluationName }` count only that evaluator's (`opensearch.gen_ai.evaluation.evaluator.name`) or that evaluation's (`gen_ai.evaluation.name`) results. A missing evaluation index (nothing sent yet) returns an empty set; any other error (auth, connection, mapping) is thrown, so a failed lookup never looks like "nothing evaluated" and never makes you re-run judges and write duplicate results.

**Constructor:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `host` | `string` | `"https://localhost:9200"` | OpenSearch endpoint |
| `index` | `string` | `"otel-v1-apm-span-*"` | Index pattern for span data |
| `evaluationIndex` | `string` | `"otel-v1-genai-evaluation*"` | Index pattern for evaluation results, used by `findEvaluatedTraceIds()` |
| `auth` | `{ username, password } \| "awsSigV4" \| { type: "awsSigV4", region?, service?, credentials? }` | none | Basic auth, or AWS SigV4 signing of every request (with `AwsSigv4Signer` of `@opensearch-project/opensearch/aws`). SigV4 defaults: the region from `AWS_DEFAULT_REGION`, else `AWS_REGION`, else the profile's `region` in the AWS shared config file (none of them throws `No AWS region found. ...` at construction); the service `aoss` for a `*.aoss.amazonaws.com` or `*.aoss-fips.amazonaws.com` host, else `es`; the credentials from the AWS SDK's default chain (`fromNodeProviderChain()` of `@aws-sdk/credential-providers`, refreshed when they expire; when it finds none, the read throws `No AWS credentials found. ...` with the chain's error as `cause`; any other chain failure, such as an expired SSO session, AccessDenied on an assumed role or an IMDS timeout, throws `Loading AWS credentials failed: <the chain's message>` with the chain's error as `cause`). The object form overrides each: `credentials` is an `AwsCredentials` object or a function returning a Promise of one |
| `verifyCerts` | `boolean` | `true` | Verify TLS certificates |
| `requestTimeout` | `number` | client default (30000) | Milliseconds to wait for each request; greater than 0. Raise it for a slow backend, such as a Serverless collection that is scaling up |
| `maxRetries` | `number` | client default (3) | Retries per request on a connection error or timeout; an integer, 0 or more |
| `retryOnTimeout` | `boolean` | `true` | Retry a request that timed out, up to `maxRetries` times, as the client does. `false` fails at the first timeout, while connection errors are still retried |
| `pageSize` | `number` | `1000` | Rows per request of a paged read (an integer from 1 to 10000); a PPL page is also bounded by the cluster's `plugins.query.size_limit` |
| `headers` | `Record<string, string> \| () => Record<string, string> \| Promise<...>` | none | Headers on every request: a bearer token (JWT, OIDC), an API key, a proxy's auth header. A function is called for every request, so a short-lived token can refresh. An `Authorization` header with `auth` (basic or SigV4) throws; with SigV4 the other headers are signed too |
| `caCerts` | `string` | none | Path of a PEM bundle of CA certificates that verify the server (a private CA). Read at construction (an unreadable file throws). Not with `verifyCerts: false` |
| `clientCert` / `clientKey` | `string` | none | Paths of a PEM client certificate and its key, for TLS client authentication (mTLS). Given together; read at construction |
| `clientOptions` | `Record<string, unknown>` | none | Other `@opensearch-project/opensearch` `Client` options, passed through (for example `{ compression: "gzip" }`). `node`, `nodes`, `ssl`, `auth`, `requestTimeout`, `maxRetries`, `Connection`, `Transport` and `headers` are set by the retriever and throw here |
| `client` | `Client` | none | An `@opensearch-project/opensearch` client to use as is. Combining it with `host`, `auth`, `verifyCerts`, `requestTimeout`, `maxRetries`, `retryOnTimeout`, `clientOptions`, `headers`, `caCerts`, `clientCert` or `clientKey` throws: configure those on the client |
| `queryLanguage` | `"ppl" \| "dsl"` | `"ppl"` | `"ppl"` reads through `POST /_plugins/_ppl`; `"dsl"` through `_search`, for a cluster without the SQL/PPL plugin (same results) |

### Timeouts and retries

The retriever sets no timeout or retry count of its own: unset, the `@opensearch-project/opensearch` client's defaults apply as they are. All times are in milliseconds.

| Option | Unit | Default (from) | Validation | Meaning |
|---|---|---|---|---|
| `requestTimeout` | ms | 30000 (opensearch-js) | a number greater than 0, not `Infinity`; else the constructor throws `requestTimeout must be a number of milliseconds greater than 0; got ...` | How long each request (each page of a paged read) may take |
| `maxRetries` | retries | 3 (opensearch-js) | an integer, 0 or more; else `maxRetries must be an integer, 0 or more; got ...` | Retries per request on a connection error or a timeout |
| `retryOnTimeout` | boolean | `true` (this SDK, matching the client's behavior) | a boolean; else `retryOnTimeout must be a boolean; got ...` | `false` fails at the first timeout; connection errors are still retried up to `maxRetries` |

With `client`, none of the three can be set: configure them on the client. For an OpenSearch Serverless collection that may take longer to answer while it scales up (a cold start), raise both:

```typescript
const retriever = new OpenSearchTraceRetriever({
  host: "https://abc123.us-east-1.aoss.amazonaws.com",
  auth: "awsSigV4",
  requestTimeout: 60000,
  maxRetries: 5,
});
```

**Export side** (`register()`): each OTLP export request times out after `timeoutMillis` ms, else `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`, else `OTEL_EXPORTER_OTLP_TIMEOUT` (both in ms), else 10000. The option must be a positive number (else it throws); an invalid env value is ignored with a warning. Retries of the OpenTelemetry OTLP exporters are their own; the SigV4 exporters retry as described under [`AWSSigV4OTLPExporter`](#awssigv4otlpexporter): 408, 429, 5xx, network errors and timeouts, up to 3 attempts in all, with exponential backoff from 1 s (at most 5 s, with jitter, honoring `Retry-After`), each attempt re-signed and bounded by `timeoutMillis`.

## `AWSSigV4OTLPExporter`

OTLP trace exporter with AWS SigV4 request signing. Use with `register()` for AWS-hosted endpoints.

```typescript
import { AWSSigV4OTLPExporter } from "@opensearch-project/genai-observability-sdk-ts";

const exporter = new AWSSigV4OTLPExporter({
  endpoint: "https://pipeline.us-east-1.osis.amazonaws.com/v1/traces",
  service: "osis",       // "osis" for OSIS pipelines, "es" for OpenSearch Service
  region: "us-east-1",   // or AWS_DEFAULT_REGION / AWS_REGION, else the shared config file's region
});
```

`AWSSigV4OTLPLogExporter` takes the same options and signs OTLP/HTTP protobuf log exports (evaluation events). Both send `Content-Type: application/x-protobuf` and sign exactly the bytes sent. Other options:

- `compression`: `"none"` or `"gzip"` (default from `OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION` / `OTEL_EXPORTER_OTLP_COMPRESSION`, else none). With gzip the protobuf body is gzipped first, sent with `Content-Encoding: gzip`, and the signature's payload hash is the SHA-256 of the gzip bytes. Match the pipeline's `compression`.
- `headers`: merged over `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS` and signed. `Content-Type`, `Content-Encoding`, `Host`, `Authorization` and `X-Amz-*` are set by the exporter.
- `timeoutMillis`: per attempt (default `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT` / `OTEL_EXPORTER_OTLP_TIMEOUT`, else 10 s).
- Retries: 408, 429 and 5xx (507 included), network errors and timeouts are retried with exponential backoff (honoring `Retry-After`), up to 3 attempts. 400, 401, 403, 413 and 415 are not retried; a 413 logs a hint about the pipeline's `max_request_length`. `register({ sigv4 })` creates both for you; construct them yourself only to pass as `exporter` / `logExporter`.

Requires `@aws-sdk/credential-providers` and `aws4` packages.
