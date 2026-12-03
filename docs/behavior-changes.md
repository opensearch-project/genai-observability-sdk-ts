# Behavior changes

Release-notes list for the next release, relative to the previous one. Only one change is breaking: it adds a value to an output type. The others change defaults or behavior and keep every signature.

## Breaking change

- **New `scored` case status.** `TestCaseStatus` (the `resultStatus` of a case in `evaluate()` and `Benchmark` results) has a new value, `"scored"`. A case whose scores carry no pass/fail verdict now has the status `"scored"`, where it was `"pass"`. Code that switches on the status needs a branch for it.

## Behavior changes

### Trace retrieval (`OpenSearchTraceRetriever`)

- **PPL by default.** Reads go through PPL (`POST /_plugins/_ppl`). Pass `queryLanguage: "dsl"` to read through `_search` as before. A cluster without the SQL/PPL plugin fails the first read with `OpenSearch has no PPL endpoint (/_plugins/_ppl). Install the SQL plugin, or pass queryLanguage: 'dsl'`.
- **15-minute default window.** List reads (`listRootSpans()`, `listSpans()`, `listTraces()`, `listSessions()`) without `fromTime` / `toTime` (or `since`) read the last 15 minutes, not all time. Pass `fromTime` for a longer window. Reads by id (`getTrace()`, `getSession()`) have no default window.
- **Offline runs left out by default.** `listRootSpans()` and `listTraces()` leave out traces of offline runs (roots that carry `test.suite.run.id`, from `evaluate()` and `Benchmark.case()`): `excludeTestRuns` defaults to `true`. Pass `excludeTestRuns: false` to list them.
- **Agent roots only.** `listRootSpans()` no longer lists marked model or tool spans as roots, such as a traced judge's `chat` span.
- **Ordering and paging.** `listRootSpans()` orders traces by their newest matching span, to the nanosecond, ties by trace id, in both query languages. Reads page through all rows (PPL with a keyset, DSL with `search_after`), so they are no longer capped by `plugins.query.size_limit` or `index.max_result_window`.
- **Paged trace and session reads.** `pageTraces()` / `pageSessions()` (new) return a page and a `nextCursor`; `listTraces()` / `listSessions()` are their first page. A trace is selected by a span in the window that matches every filter, ordered by the earliest start (or latest end) of its matching spans, and returned whole. Before, a trace's own start (or end) had to be in the window. In DSL, a window with more than 10000 matching traces throws instead of being read partly.
- **`TraceRecord.truncated`.** A trace whose own read reaches the `maxSpans` budget (in `getTrace()`, the pages and the lists) has `truncated: true`; the page ends with it. Before, `listTraces()` cut spans across all traces from the oldest, which could leave out the newest traces.
- **snake_case span fields are not read.** `trace_id`, `span_id`, `parent_span_id`, `start_time`, `end_time` are no longer read as fallbacks: the reads query the Data Prepper (camelCase) fields only.
- **Defaults aligned with the Python SDK.** `getTraces()` reads up to 10000 spans by default (was 1000). Duplicate and blank names in `agentName` and `services` are dropped; a list that is then empty is no filter. A service filter on an index that does not map `serviceName` matches nothing.
- **`clientOptions.headers` rejected.** Pass `headers` to the retriever instead; `clientOptions` also rejects the other options the retriever sets (`node`, `nodes`, `ssl`, `auth`, `requestTimeout`, `maxRetries`, `Connection`, `Transport`).
- **Missing client package fails at construction.** Without `@opensearch-project/opensearch`, `new OpenSearchTraceRetriever()` throws the install hint (unless you pass `client`), where it threw at the first read.
- **`getTraces()` is deprecated.** It still works and warns once; use `getTrace()`, `listSpans()` or `listTraces()`. `since` is a deprecated alias of `fromTime`.

### Setup (`register()`)

- **One global setup ("first wins").** While the provider of the first global `register()` is still the global tracer provider, another `register()` with `setGlobal: true` (the default) replaces nothing: it logs `register() was already called; the first setup stays active. Call shutdown() on the returned provider and trace.disable() first to replace it, or use setGlobal: false for a separate pipeline.` once and returns the first provider. Before, a second call replaced the logs pipeline and the agent defaults while the tracer provider stayed the first one. To replace the setup, call `shutdown()` on the returned provider and `trace.disable()`, then `register()` again; use `setGlobal: false` for a separate pipeline.
- **Config errors fail at setup.** `register()` throws for a `protocol` that contradicts the URL scheme (`Conflicting protocol: ...`) and for `sigv4` values or keys it does not support, which it accepted before.
- **Service identity from the environment.** `service.name` is `serviceName`, else `projectName`, else `OTEL_SERVICE_NAME`, else `OPENSEARCH_PROJECT`, else `"unknown_service"`; `service.version` is `serviceVersion`, else `OTEL_SERVICE_VERSION`.
- **Auto-instrumentation logs at OpenTelemetry's levels.** A package that is not installed, or a module it imports that is not found, is a debug message through OTel `diag` (`Skipped instrumentor <package>: library not importable (...)`). One that fails to load or to instrument is logged with `console.error`, once per process, with the error and its stack, where it was a `console.warn`. Nothing throws.
- **Auto-instrumentation: the first wins.** An instrumentation sends to the provider of the `register()` that turned it on first, a `setGlobal: false` one included. A later `register()` does not repoint it (it logs `Already instrumented: <package>` at debug) and turns on only the instrumentations not on yet. Before, each later global `register()` took them over, and a `setGlobal: false` one never did while another `register()` provider had them. To move them, call `shutdown()` on the first provider (and `trace.disable()` for the global setup) before the next `register()`; or pass `autoInstrument: false` to a side pipeline that starts earlier.
- **No unused logs pipeline for a side setup.** A `register({ setGlobal: false })` next to an earlier `register()` no longer builds a LoggerProvider of its own (nothing emitted through it): results keep going to the earlier pipeline, and a `logExporter` or `logsEndpoint` passed to it is not used, with a warning once.
- **Standard instrumentation env vars.** `register()` honors `OTEL_NODE_ENABLED_INSTRUMENTATIONS` and `OTEL_NODE_DISABLED_INSTRUMENTATIONS` (as `@opentelemetry/auto-instrumentations-node` reads them) where `autoInstrument` sets nothing explicitly. A process that sets them for a `NodeSDK` now also changes what `register()` turns on.
- **Propagated attributes.** `register()` adds a span processor that copies the attributes of `propagateAttributes()` onto the spans of its scope, in-process. Incoming W3C baggage is copied onto spans only for the keys `register({ baggageKeyPredicate })` accepts (none by default, because any caller can set baggage); `propagateAttributes({ ..., asBaggage: true })` writes baggage for downstream services.

### Evaluation and telemetry calls

- **`scored` not counted as passed.** A case with no pass/fail verdict is no longer counted in `passCount`; `BenchmarkSummary` adds `scoredCount` and `passRate` (pass / (pass + fail)).
- **Bad telemetry input warns instead of throwing.** `score()` with a `spanId` and no `traceId` ignores both ids and warns once (it threw). `Benchmark.log()` warns once for trace or span ids that are not hex and sends the results without trace context. `Benchmark.close()` is idempotent: a second call returns the same summary (it threw). `observe()` skips an input or output that JSON cannot represent instead of recording `"[object Object]"`.
- **Anonymous functions.** `observe(() => ...)` (a function with no name) names its span `"anonymous"` (`"<op> anonymous"` with an op), where the name was empty. An empty `name` option falls back the same way.
- **`evaluate()` option checks.** Invalid options throw at the call, before any task runs, also with an async task; no rejected Promise.
- **Default `score()` level.** The level defaults to `"span"` for a result on an evaluated span, then `"trace"` for a trace id alone, then `"session"` for a conversation id alone. An explicit level wins.
- **Pass/fail label over a threshold.** `score()` warns once per evaluation name when a pass/fail label wins over a threshold that disagrees.
- **Shared warning without `addSpanProcessor`.** `evaluate()` and `Benchmark.case()` on a global tracer provider that cannot take span processors (OTel JS 2.x) warn once: `evaluate(): the global TracerProvider has no addSpanProcessor; agent spans will not be stamped with test.* attributes`.
