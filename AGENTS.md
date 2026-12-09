# Agent Instructions

## If you are helping someone use this SDK

Follow this section when you instrument someone's agent app with this SDK, so every run shows up in OpenSearch Agent Traces and its quality scores in Agent Evaluations. Use the OpenTelemetry GenAI semantic conventions. Before you write code, read [README.md](README.md), [docs/api-reference.md](docs/api-reference.md) and [docs/agent-evaluations.md](docs/agent-evaluations.md), and copy patterns from [examples/](examples/README.md). Use only APIs that exist in the installed version.

Values to get from the user or the app's config: OTLP endpoint `<OTLP_ENDPOINT>` (a base URL, for example `http://localhost:4318`), service `<SERVICE_NAME>`, agent `<AGENT_NAME>`, version `<AGENT_VERSION>`, test suite `<SUITE_NAME>`.

### 1. Install and register

- Install the latest release: `npm install @opensearch-project/genai-observability-sdk-ts@latest @opentelemetry/api`. This guide follows the code in this repository. If a name below is missing from the installed release, it is newer: check the [release notes](https://github.com/opensearch-project/genai-observability-sdk-ts/releases), or build from this repository.
- This repository is on OpenTelemetry JS 2.x; until the next release, the published package still depends on 1.x and npm can report `ERESOLVE` next to a framework on 2.x (for example Strands).
- Call `register()` once at startup, before the agent is built: `const provider = await register({ serviceName: "<SERVICE_NAME>", agentName: "<AGENT_NAME>", agentVersion: "<AGENT_VERSION>" })`. On Node it also installs an async context manager when none is set, so spans nest across `await`.
- Take the endpoint from the environment, never hardcode it: `OTEL_EXPORTER_OTLP_ENDPOINT=<OTLP_ENDPOINT>` (the SDK appends `/v1/traces` and `/v1/logs`). For separate pipelines set both URLs: `tracesEndpoint` and `logsEndpoint`, or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (Data Prepper defaults: ports 21890 and 21892).
- Protocol: `http/protobuf` (the default) or `grpc`, set with `OTEL_EXPORTER_OTLP_PROTOCOL` or `protocol: "http"` / `protocol: "grpc"`. Do not use `http/json`: Data Prepper and OpenSearch Ingestion decode OTLP/JSON trace and span ids as base64, so the ids break. An unsupported value in an env var is ignored with one warning; passed in code it throws. Details: [docs/configuration.md](docs/configuration.md).
- Amazon OpenSearch Ingestion (OSIS): HTTPS only (no gRPC), `sigv4: { service: "osis", region }` behind a config switch, and `compression` equal to the pipeline's.
- Evaluation results travel as OTLP logs, so the logs path must work too.
- Do not call the framework's own exporter setup (Strands `setupTracer()`): `register()` owns the global tracer provider.
- Flush before a script exits: `await provider.forceFlush()`.

### 2. Traces, spans and sessions

- One trace per agent turn (one user request). Its root span is the agent span: `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `gen_ai.agent.version`, `gen_ai.conversation.id` (stable for the whole conversation; it builds Sessions), `gen_ai.input.messages` (this turn's user message), `gen_ai.output.messages` and the token usage of this turn only.
- Messages use the GenAI parts format; pass objects and the SDK serializes them: `[{ role: "user", parts: [{ type: "text", content: "..." }] }]`.
- Wrap each turn: `withObserve("<AGENT_NAME>", { op: Op.INVOKE_AGENT }, async (span) => ...)`, or `observe({ name: "<AGENT_NAME>", op: Op.INVOKE_AGENT }, fn)` on the function that takes the user input. Inside it call `markAgentRoot()` and `enrich({ sessionId: <conversation id>, inputMessages, outputMessages, "gen_ai.agent.version": "<AGENT_VERSION>" })`.
- Return the agent span's hex trace id and span id with the answer, for evaluations.
- Let framework auto-instrumentation produce the inner spans: Strands, LangChain, OpenAI and others emit `invoke_agent`, `chat` (with `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.request.model`) and `execute_tool` spans through the global provider. Give the framework agent the same name `<AGENT_NAME>` and pass it the conversation id.
- Wrap with `observe({ op: Op.EXECUTE_TOOL }, fn)` or `observe({ op: Op.CHAT }, fn)` plus `enrich({ model, inputTokens, outputTokens })` only what is not traced already.
- Strands: pass the conversation id in `traceAttributes: { "gen_ai.conversation.id": ... }`. Set `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental,gen_ai_span_attributes_only` before the first agent is built (set it in code at import, so every entry point, including the CI runner, gets it). Strands reports lifetime token totals, so set this turn's usage on your agent span: `enrich({ inputTokens, outputTokens })` from `result.metrics.agentInvocations.at(-1).usage`.
- Root rules: if the agent runs inside an HTTP handler or job span, `markAgentRoot()` marks the agent span (`derived.gen_ai.is_root=true`). Never continue an incoming `traceparent` whose parent span is not exported to the same OpenSearch: start a new root instead (run the turn inside `context.with(ROOT_CONTEXT, ...)`), or the trace has no root.
- Never put secrets or credentials in attributes.

### 3. Evaluations

Each score is one `gen_ai.evaluation.result` OTLP log event. Guide: [docs/getting-started-evaluations.md](docs/getting-started-evaluations.md).

- Online (live traffic, after each turn or in a sampled job): `score({ name, value, traceId, spanId, conversationId, evaluator, evaluatorType: "code" | "llm_judge" | "human", evaluatorDescription, threshold, direction, scoreMin, scoreMax })`, with the ids of the agent span. Give a verdict with `threshold` and `direction`, or `label: "pass"` / `"fail"`.
- LLM judges: add `judgeModel`, `judgePromptName` and `judgePromptVersion`. Never put the judge's system prompt on results. Tracing the judge is optional; if you trace it, never as your agent (no `invoke_agent`, not `<AGENT_NAME>`), and pass its trace id as `judgeTraceId`.
- Imported results: pass `timestamp` (a `Date`) to `score()` or `Benchmark.log()` so the result keeps the time it was produced.
- Offline suite: a dataset file of cases with a stable case id, case name, input and expected output. Run it with `evaluate({ name: "<SUITE_NAME>", task, data: [{ caseId, caseName, input, expected }], scores: [...], runName, runDescription, agentName, agentVersion })`. Declare scorers with `defineScorer({ name, evaluatorType, evaluatorDescription, threshold, scoreMin, scoreMax, judgeModel, judgePromptName, judgePromptVersion }, fn)`. The task and scorers may be async; then `evaluate()` returns a promise.
- Your own loop (custom runners, concurrency, results from another tool): `new Benchmark("<SUITE_NAME>", { runName, agentName, agentVersion })`. Run each case's agent call as `const output = await bench.case({ caseId, caseName }, () => agent(input))`. It stamps the agent spans with the case ids and parents the results to the case's root span, so you pass no trace or span ids. Then `bench.log({ caseId, input, output, expected, scores })`, or the handle's `log()` inside the callback. Finish with `bench.close()`.
- Evaluator failures: return or log `{ name, errorType: "TimeoutError" }` as that score's `EvalScore`. It is sent as an error result while the case's other scores keep their values, and the case status is `error`.
- Offline results get `test.suite.name`, `test.suite.run.id`, `test.case.id`, `test.case.name` and `opensearch.test.case.expected`.
- CI: expose the suite as one command that exits non-zero when an evaluation's mean is below its bar or a case errors. For GitHub Actions, copy [examples/github-action](examples/github-action/README.md) (`action.yml`, `run_suite.ts`, `example-workflow.yml`): the suite is a function that returns the result of `evaluate()` or the `Benchmark` it logged to (the runner reads `bench.cases`), and `fail-on-regression` sets each evaluation's bar. The SDK adds `cicd.pipeline.*` in CI itself.

### 4. Verify, then report

Run a two-turn conversation (score each turn online) and one offline suite run, flush, then poll for up to 2 minutes: spans and evaluation events are indexed separately and either can lag.

- Read back with the SDK: `const retriever = new OpenSearchTraceRetriever({ host, auth })`. Reads use PPL by default; pass `queryLanguage: "dsl"` for a cluster without the SQL plugin.
- List reads cover the last 15 minutes unless you pass `fromTime` and `toTime`. Trace and session reads and `listRootSpans()` leave out offline runs by default; pass `excludeTestRuns: false` to see them.
- Spans (`otel-v1-apm-span-*`): `getTrace(traceId)` or `listSpans({ traceIds })`. Each trace has one root, your `invoke_agent` span with agent name, version, conversation id, input and output messages, `gen_ai.usage.*` and `derived.gen_ai.is_root`. The `chat` spans (with `gen_ai.usage.*`) and `execute_tool` spans are in the same trace.
- Sessions: `listSessions()` or `getSession(conversationId)`. Both turns share one conversation id, and turn 2's root tokens are not turn 1 plus turn 2.
- Agent roots: `listRootSpans({ agentName: "<AGENT_NAME>" })` lists the turns online evaluation would pick.
- Evaluation results (`otel-v1-genai-evaluation*`): `findEvaluatedTraceIds(traceIds, { evaluator, evaluationName })` returns the traces that have results. To inspect the results, query the index with `_plugins/_ppl` or `_search`: `eventName = gen_ai.evaluation.result`, online results without `test.suite.run.id`, offline results with `test.suite.name`, `test.suite.run.id` and `test.case.id`, `traceId` and `spanId` of agent root spans, and no `gen_ai.system_instructions`. Results in `logs-otel-v1-*` mean the pipeline lacks the `eventName` route.
- If OpenSearch Dashboards is reachable: Agent Traces (Traces, Spans and Sessions tabs) and Agent Traces > Evaluations.

Checklist (confirm each with evidence):

- [ ] SDK installed; `register()` called once before the agent is built; endpoint from env; flush on exit.
- [ ] Each turn is one trace whose root is the `invoke_agent` agent span, marked as agent root, with agent name, version, conversation id, input and output messages and per-turn tokens.
- [ ] Framework `chat` and `execute_tool` spans nest under it, with token usage and model.
- [ ] Online `score()` results attached to the agent span, with evaluator name, type, description and rule.
- [ ] Offline run with suite name, run id, stable case ids and names and expected output; judge model and prompt name and version, no judge system prompt.
- [ ] A CI command or workflow that runs the suite and fails on regression.
- [ ] Spans and evaluation events confirmed in OpenSearch; app behavior unchanged.

## Before committing

- Run `pnpm lint` (ESLint over `src/`, `tests/`, `examples/` and `integration/`)
- Run `pnpm typecheck` and `pnpm typecheck:examples` for type checking
- Run `pnpm check:scenarios`: every id in `tests/SCENARIOS.md` and `integration/SCENARIOS.md` has a test, and tests name only listed ids
- Run `pnpm test:coverage` to verify the unit tests pass at 100% line, branch, function and statement coverage of `src/`
- Run `pnpm build` to check the ESM, CJS and type declaration build
- For changes to export, ingestion or retrieval, also run the integration tests against the local stack (see "Integration tests" in CONTRIBUTING.md)

## Code style

- TypeScript strict mode (configured in tsconfig.json), ES2022 modules
- Linter: ESLint with typescript-eslint recommended rules (eslint.config.js); prefix unused names with `_`
- Put a scenario id at the start of each test name, and add a new scenario to both SDKs with the same id and wording (see "Test scenarios" in CONTRIBUTING.md). `tests/SCENARIOS.md`, `integration/SCENARIOS.md` and `scripts/scenario-exemptions.json` are identical in both repositories.

## Git

- Always sign off commits (DCO): `git commit -s`
- Never push to `upstream` remote (opensearch-project). Only push to `origin` (fork).
- Keep PRs small and incremental. One logical change per PR.

## Documentation

- When changing public API (function signatures, options, exports), cross-check the examples in README.md and docs/api-reference.md still work.
- Verify any code snippets in README.md and docs/ reflect current API before submitting PR.
- When adding new APIs or functionality, include a concise usage example in docs/api-reference.md (and in the README quick start only if it is a core path). No boilerplate or filler.
