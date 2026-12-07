# SDK basics

Small, self-contained scripts that show one SDK feature each. They import the SDK from `../../src`, so run them from a clone of this repo.

| Example | What it shows |
|---|---|
| [`01_tracing_basics.ts`](01_tracing_basics.ts) | `observe()`, `withObserve()`, `enrich()` |
| [`02_scoring.ts`](02_scoring.ts) | `score()` on a span, a trace, and standalone |
| [`03_aws_sigv4.ts`](03_aws_sigv4.ts) | SigV4 export to OpenSearch Ingestion pipelines |
| [`04_async_tracing.ts`](04_async_tracing.ts) | Async functions, async generators, nested spans |
| [`05_openai_auto_instrument.ts`](05_openai_auto_instrument.ts) | `register()` auto-instrumentation |
| [`06_retrieval_and_eval.ts`](06_retrieval_and_eval.ts) | `evaluate()`, then `OpenSearchTraceRetriever` reads recent traces back and `score()` writes results (with `OPENSEARCH_PASSWORD` set) |
| [`07_benchmarks.ts`](07_benchmarks.ts) | `Benchmark`, and `evaluate()` with sync and async tasks and scorers; the `scored` status and `passRate` |
| [`08_upload_benchmark_results.ts`](08_upload_benchmark_results.ts) | `Benchmark.log()` for results computed elsewhere, with trace links, and `Benchmark.case()` |
| [`09_multi_agent_planner.ts`](09_multi_agent_planner.ts) | A simulated multi-agent trace (`invoke_agent`, `chat`, `execute_tool`) |

## Run

```bash
pnpm install
# start a local stack first: see ../runbooks/tracing.md
npx tsx examples/basics/01_tracing_basics.ts
```

`register()` sends to `http://localhost:4318` by default. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to point somewhere else. `03_aws_sigv4.ts` needs AWS credentials and two OpenSearch Ingestion pipeline URLs (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `AWS_REGION`). The second part of `06_retrieval_and_eval.ts` reads OpenSearch: `OPENSEARCH_PASSWORD`, and `OPENSEARCH_URL` (default `https://localhost:9200`), `OPENSEARCH_USER` (default `admin`), `OPENSEARCH_VERIFY_CERTS`.

Type-check the basics with `pnpm typecheck:examples`.
