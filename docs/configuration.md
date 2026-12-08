# Configuration

How `register()` finds its endpoints, the environment variables it reads, AWS SigV4 signing, ingestion pipelines, optional dependencies and auto-instrumentation. The `register()` options themselves are in the [API reference](api-reference.md#register).

- [Environment variables](#environment-variables)
- [Endpoints: traces and evaluation logs](#endpoints-traces-and-evaluation-logs)
- [AWS SigV4](#aws-sigv4)
- [Authentication](#authentication)
- [Ingestion pipelines](#ingestion-pipelines)
- [Optional dependencies](#optional-dependencies)
- [Auto-instrumentation](#auto-instrumentation)

## Environment variables

| Environment Variable | Description | Default |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base OTLP URL for all signals (`/v1/traces` and `/v1/logs` appended over HTTP, as-is over gRPC). `endpoint` wins over it | `http://localhost:4318` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full OTLP traces URL. `tracesEndpoint` and `endpoint` win over it | none |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Full OTLP logs URL for evaluation events. `logsEndpoint` and `endpoint` win over it | none |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Protocol for all signals (`grpc` or `http/protobuf`). Another value, `http/json` included, is ignored with one warning (see [`http/json`](#httpjson-otlpjson)). `protocol` wins over it | none |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | Protocol for traces (same values) | `OTEL_EXPORTER_OTLP_PROTOCOL` |
| `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` | Protocol for evaluation logs (same values) | `OTEL_EXPORTER_OTLP_PROTOCOL` |
| `OTEL_EXPORTER_OTLP_COMPRESSION` / `OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION` | `none` or `gzip`. `compression` wins over them | `none` |
| `OTEL_NODE_ENABLED_INSTRUMENTATIONS` / `OTEL_NODE_DISABLED_INSTRUMENTATIONS` | Instrumentations `register()` turns on: an allowlist / a denylist of names such as `openai`, `aws-sdk` (see [Auto-instrumentation](#auto-instrumentation)). An explicit `autoInstrument` option wins | unset |
| `OTEL_EXPORTER_OTLP_TIMEOUT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT` | Timeout of each export request, in milliseconds. `timeoutMillis` wins over them | `10000` |
| `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS` | Extra headers (`key=value,key2=value2`). `headers` wins per key; the SigV4 exporters sign them | none |
| `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` | Spans per export batch. Lower it when large GenAI spans exceed a pipeline's request limit | `512` |
| `AWS_DEFAULT_REGION` | AWS region for SigV4 signing | none |
| `AWS_REGION` | AWS region for SigV4 signing (fallback) | none |
| `AWS_CONFIG_FILE` / `AWS_PROFILE` | Without a region option or the two variables above, SigV4 signing takes the `region` of the profile (`AWS_PROFILE`, else `default`) in the AWS shared config file (`AWS_CONFIG_FILE`, else `~/.aws/config`), as the AWS SDKs and botocore do | `~/.aws/config`, `default` |

## Endpoints: traces and evaluation logs

Spans and evaluation events (`gen_ai.evaluation.result`) are separate OTLP signals. `register()` resolves each one with the same rule, following the [OTel exporter spec](https://opentelemetry.io/docs/specs/otel/protocol/exporter/). Options passed in code always win over env vars, as in the OTel SDK exporters.

There are no port options: the port is part of each URL (`endpoint`, `tracesEndpoint`, `logsEndpoint`).

### Three setups

**(a) Local OTel Collector or the observability stack.** Nothing to set: the default base is the OTel standard `http://localhost:4318` (`DEFAULT_BASE_ENDPOINT`), so traces go to `/v1/traces` and logs to `/v1/logs`. Over gRPC the default is `http://localhost:4317`.

```typescript
await register({ serviceName: "my-app" });
// the same, explicitly:
await register({ endpoint: "http://localhost:4318", serviceName: "my-app" });
// gRPC: traces and logs both go to localhost:4317
await register({ endpoint: "grpc://localhost:4317", serviceName: "my-app" });
```

or with env vars only: `export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`.

**(b) One OSIS or Data Prepper `otlp` source** that serves both signals at `/<pipeline>/v1/traces` and `/<pipeline>/v1/logs`. Pass the base, path prefix included. For OSIS, sign with SigV4 service `osis`: OSIS accepts OTLP/HTTP only (protobuf), signed with SigV4, and does not support gRPC.

```typescript
await register({
  endpoint: "https://<host>/<pipeline>", // -> /<pipeline>/v1/traces and /<pipeline>/v1/logs
  sigv4: { service: "osis", region: "us-east-1" }, // OSIS only
});
```

**(c) Separate trace and logs pipelines** (`otel_trace_source` and `otel_logs_source`). Pass both full URLs; each is used as-is. On Data Prepper the default ports are 21890 (traces) and 21892 (logs); set `path:` on each source (for example `/v1/traces` and `/v1/logs`) and `unframed_requests: true` so plain OTLP/HTTP requests are accepted. On OSIS, add `sigv4`.

```typescript
await register({
  tracesEndpoint: "http://data-prepper:21890/v1/traces",
  logsEndpoint: "http://data-prepper:21892/v1/logs",
});
```

### Endpoint resolution

Per signal (traces and logs), first match wins:

1. `tracesEndpoint` / `logsEndpoint` parameter: full URL, used as-is
2. `endpoint` parameter: base URL, with `/v1/traces` or `/v1/logs` appended over HTTP, as-is over gRPC
3. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`: full URL, used as-is
4. `OTEL_EXPORTER_OTLP_ENDPOINT`: base URL, same rule as `endpoint`
5. Nothing configured: `http://localhost:4318` (`http://localhost:4317` over gRPC), same rule

For example, with `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://env-logs:4318/v1/logs` set:

```typescript
await register({ endpoint: "http://collector:4318" });
// traces -> http://collector:4318/v1/traces
// logs   -> http://collector:4318/v1/logs   (endpoint beats the env var)
```

### Errors

`register()` throws:

- when `endpoint` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) has a path ending in `/v1/traces` or `/v1/logs`: it is the OTLP base URL. Remove the suffix (`http://host:4318`), or pass `tracesEndpoint` and `logsEndpoint`.
- when only one of `tracesEndpoint` / `logsEndpoint` is passed. `logExporter` (or `logs: false`) stands in for `logsEndpoint`, and `exporter` for `tracesEndpoint`.
- when `sigv4` is set and a signal resolves to gRPC (a `grpc://` / `grpcs://` URL, `protocol: "grpc"`, or a gRPC protocol env var): SigV4 signs OTLP/HTTP only. Use an `https://` endpoint or `protocol: "http"`. A signal with its own `exporter` / `logExporter` is not checked.

### Protocol and URL schemes

Protocol per signal, in priority order:

1. `protocol` parameter: `"http"` or `"grpc"`
2. A `grpc://` or `grpcs://` scheme on the URL passed in code (`tracesEndpoint` / `logsEndpoint` / `endpoint`)
3. `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` / `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`
4. `OTEL_EXPORTER_OTLP_PROTOCOL`
5. URL scheme of that signal's endpoint (`grpc://` or `grpcs://` mean gRPC), else HTTP

Use gRPC with a local OTel Collector (default `localhost:4317`) or a self-hosted Data Prepper, whose OTLP sources accept framed gRPC natively. OSIS does not support gRPC: use `https://` with `sigv4`.

**OTLP/HTTP is binary protobuf** (`Content-Type: application/x-protobuf`), for every exporter `register()` builds, signed or not. `http/protobuf` is the same as `http`.

#### `http/json` (OTLP/JSON)

`http/json` is not supported. Data Prepper and Amazon OpenSearch Ingestion decode the trace and span ids of OTLP/JSON as base64, while OTLP/JSON writes them as hex, so the ids are silently corrupted and spans and evaluation results no longer match their traces. Line 3 of the [Data Prepper `otel_trace_source` README](https://github.com/opensearch-project/data-prepper/blob/main/data-prepper-plugins/otel-trace-source/README.md) states the limit: "Support for OTLP/HTTP+JSON is not complete ... base64 and not HexString".

Sending through an OpenTelemetry Collector is not affected: the Collector decodes OTLP/JSON correctly and forwards protobuf. Still, use `http/protobuf` or `grpc` with these SDKs.

An unsupported protocol (`http/json` or an unknown value) is handled by where it comes from:

- **In code** (`protocol`): it is rejected with an error: `register()` throws.
- **From the environment** (`OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` or `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`): it is ignored with one warning, as if it were not set, and the SDK uses `http/protobuf`. Only another protocol setting changes that, for example a supported `OTEL_EXPORTER_OTLP_PROTOCOL` under an unsupported per-signal value. This follows the [OpenTelemetry environment variable spec](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) (Type-specific guidance, Enum), which says an SDK "MUST generate a warning and gracefully ignore the setting".

`grpc://` and `grpcs://` are mapped to `http://` / `https://` once the protocol is known. An `http://` or `https://` scheme does not select HTTP over the env vars (the OTel JS gRPC exporters take `http(s)://` URLs too).

**Scores over gRPC.** The gRPC log exporter, like the OTLP/HTTP ones, sends whole-number scores as `doubleValue` (see [Scores are doubles](api-reference.md#score)).

### Compression

`compression: "gzip"` (or `OTEL_EXPORTER_OTLP_COMPRESSION=gzip`) compresses every export, gRPC included. It must match the receiving pipeline: OSIS accepts only `none` or `gzip`, and the client must use the pipeline source's `compression` setting. A Data Prepper source with `compression: none` rejects gzip bodies.

### Request size

OSIS `otel_*` sources cap each request at 1 MB to 4 MB (1 MB by default with the persistent buffer), and Data Prepper sources at their `max_request_length`. Large GenAI spans (prompts, completions) can exceed that: lower the batch size with `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`. A rejected request gets a 413, which `AWSSigV4OTLPExporter` logs with this hint.

### Headers

`headers` apply to every export `register()` builds (traces and logs), merged over `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS` (`headers` wins per key). Header names are case-insensitive: `X-Tenant` in the env var and `x-tenant` in `headers` are one header, sent (and signed) once with the later value and spelling. Over gRPC they are sent as gRPC metadata with lowercased keys (gRPC rejects uppercase keys). The SigV4 exporters sign them.

### Custom exporters

`exporter` and `logExporter` are escape hatches: each replaces one signal's exporter and nothing is derived from it. Without `exporter`, every signal has an endpoint (the default at worst). With `exporter` and no logs destination (`logExporter`, or any of steps 1 to 4 above for logs: `logsEndpoint`, `endpoint`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT`), `register()` does not set up a logs pipeline: it warns once, and evaluation events go to the global `LoggerProvider` (a no-op unless you registered one). Pass `logsEndpoint` or `logExporter` to export them.

### Upgrading to 0.2.0

Before 0.2.0 (`@opensearch-project/genai-observability-sdk-ts@<0.2.0`), `endpoint` was the full traces URL and the default was `http://localhost:21890/opentelemetry/v1/traces`. `endpoint` is now always the base URL, and a value ending in `/v1/traces` throws. Pass the base (`http://host:4318`), or `tracesEndpoint` and `logsEndpoint`. To keep sending to a Data Prepper `otlp` source on its old default, pass `endpoint: "http://localhost:21890"` and set `traces_path` / `logs_path` and `unframed_requests: true` on the source (see the [guide](agent-evaluations.md#ingestion)).

## AWS SigV4

`register({ sigv4: { service, region } })` signs traces and logs with AWS SigV4, for Amazon OpenSearch Ingestion (OSIS, service `osis`, the default) and Amazon OpenSearch Service (service `es`). It works over OTLP/HTTP protobuf only; a signal that resolves to gRPC throws (see [Errors](#errors)). The region comes from `sigv4.region`, else `AWS_DEFAULT_REGION`, else `AWS_REGION`. Signing needs the optional dependencies `@aws-sdk/credential-providers` and `aws4` (see [Optional dependencies](#optional-dependencies)).

`register({ sigv4 })` creates the signing exporters for you. To build them yourself and pass them as `exporter` / `logExporter`, see [`AWSSigV4OTLPExporter`](api-reference.md#awssigv4otlpexporter). For the receiving side, see [Ingestion pipelines](#ingestion-pipelines).

## Authentication

**Reading** (`OpenSearchTraceRetriever`, see the [API reference](api-reference.md#opensearchtraceretriever)):

| Method | Options |
|---|---|
| None | `host` only (a local or open cluster) |
| HTTP basic (internal users, fine-grained access control) | `auth: { username, password }` |
| AWS SigV4 (Amazon OpenSearch Service and Serverless) | `auth: "awsSigV4"` or `auth: { type: "awsSigV4", region, service, credentials }` |
| Bearer token: JWT, OIDC access token, API key, a proxy's auth header | `headers: { Authorization: "Bearer <token>" }`, or `headers: async () => ({ Authorization: ... })`, called per request so a short-lived token refreshes |
| TLS client certificate (mTLS) | `clientCert` and `clientKey` (PEM paths), with `caCerts` for a private CA |
| Private CA, no client certificate | `caCerts` (PEM path), with any method above |

`headers` with an `Authorization` header cannot be combined with `auth`. `verifyCerts: false` turns off certificate checks (local stacks only) and cannot be combined with `caCerts`.

The option names map to the clients: `headers`, `caCerts`, `clientCert`, `clientKey` and `verifyCerts` are the Python SDK's `headers`, `ca_certs`, `client_cert`, `client_key` and `verify_certs` (opensearch-py's own names); in TypeScript they become `@opensearch-project/opensearch`'s `headers` and `ssl.ca` / `ssl.cert` / `ssl.key` / `ssl.rejectUnauthorized`.

**Writing** (OTLP export from `register()`):

- Headers: `register({ headers })` or `OTEL_EXPORTER_OTLP_HEADERS` (and per signal `OTEL_EXPORTER_OTLP_TRACES_HEADERS` / `_LOGS_HEADERS`), for a collector or gateway that takes a bearer token or an API key.
- AWS SigV4 (OSIS): `register({ sigv4 })`, see [AWS SigV4](#aws-sigv4).
- Certificates over gRPC: `OTEL_EXPORTER_OTLP_CERTIFICATE` (CA), `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE` and `OTEL_EXPORTER_OTLP_CLIENT_KEY` (mTLS), and their `_TRACES_` / `_LOGS_` forms, read by the OpenTelemetry gRPC exporters.
- Certificates over HTTP: a private CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` (all exporters, SigV4 included). The OTLP/HTTP log exporter also reads the `OTEL_EXPORTER_OTLP_*CERTIFICATE` / `CLIENT_KEY` variables; the trace exporter's version does not, so for mTLS over HTTP pass your own `exporter`.

## Sessions, users and baggage

`propagateAttributes({ sessionId, userId, version, metadata }, fn)` stamps `gen_ai.conversation.id`, `user.id`, `gen_ai.agent.version` and the metadata keys on every span started inside `fn` (see the [API reference](api-reference.md#propagateattributes)). In-process they ride on the OpenTelemetry context; `register()` adds the span processor that copies them onto spans. Incoming baggage is not copied by default, because any caller can set it (it would let a client forge `user.id` or `gen_ai.conversation.id`). To carry the attributes across services, pass `asBaggage: true` to `propagateAttributes()` on the calling side and `register({ baggageKeyPredicate })` with the keys you trust on the receiving side. The global propagator is OpenTelemetry's default (`OTEL_PROPAGATORS`, `tracecontext,baggage`); removing `baggage` from it stops `asBaggage` attributes from reaching downstream services.

## Timeouts and retries

| Side | Option | Unit | Default (from) | Validation |
|---|---|---|---|---|
| Reading | `requestTimeout` | ms | 30000 (opensearch-js; the SDK passes nothing when unset) | greater than 0, finite |
| Reading | `maxRetries` | retries per request | 3 (opensearch-js) | integer, 0 or more |
| Reading | `retryOnTimeout` | boolean | `true` (this SDK) | boolean; `false` fails at the first timeout, connection errors are still retried |
| Writing | `register({ timeoutMillis })`, `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT`, `OTEL_EXPORTER_OTLP_TIMEOUT` | ms, per export request | 10000 (OpenTelemetry) | option: positive number, else throws; env: invalid values ignored with a warning |
| Writing, SigV4 | retry policy | attempts | 3 attempts in all; 408, 429, 5xx, network errors and timeouts; backoff from 1 s to 5 s with jitter, honoring `Retry-After` | none |

For an OpenSearch Serverless collection that is slow to answer while it scales up, read with `new OpenSearchTraceRetriever({ ..., requestTimeout: 60000, maxRetries: 5 })`. Details: [API reference](api-reference.md#timeouts-and-retries).

## Ingestion pipelines

**Self-hosted Data Prepper.** For OTLP/HTTP straight from the SDK, set `unframed_requests: true` and the source paths (`traces_path` / `logs_path` on `otlp`, `path` on `otel_trace_source` / `otel_logs_source`). Use `ssl: false` for plain `http://`, or a certificate your process trusts: for `https://`, add your CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. The source settings per setup are in [Three setups](#three-setups).

The full Data Prepper and Amazon OpenSearch Ingestion pipelines for evaluation events, the evaluation index template and how to verify results are in [Ingestion](agent-evaluations.md#ingestion).

## Optional dependencies

Retrieval (`@opensearch-project/opensearch`) and SigV4 signing (`@aws-sdk/credential-providers`, `aws4`) use optional dependencies, which npm, pnpm and yarn install by default. If you install with `--omit=optional` (or `--no-optional`), add the ones you need:

```bash
# OpenSearch trace retrieval
npm install @opensearch-project/opensearch

# AWS SigV4 for register({ sigv4 }) exports
npm install @aws-sdk/credential-providers aws4

# AWS SigV4 for OpenSearchTraceRetriever({ auth: "awsSigV4" })
npm install @opensearch-project/opensearch @aws-sdk/credential-providers aws4
```

Without `@opensearch-project/opensearch`, `new OpenSearchTraceRetriever()` throws at construction (unless you pass `client`): `Package '@opensearch-project/opensearch' is required for OpenSearchTraceRetriever. Install it with: npm install @opensearch-project/opensearch`. **Changed:** it threw at the first read. The retriever's SigV4 signer (`@opensearch-project/opensearch/aws`) uses `aws4`; `@aws-sdk/credential-providers` is not needed when you pass `auth.credentials`.

The auto-instrumentation packages are optional peer dependencies: install the ones you want (see [Auto-instrumentation](#auto-instrumentation)).

## Auto-instrumentation

`register()` turns on each of these packages that is installed and selected, with its own provider (also with `setGlobal: false`). It needs nothing else from you: no `registerInstrumentations()` call. The instrumentations are process-wide, and the first wins, as in OpenTelemetry Python (an instrumentor is a singleton): they send to the provider of the `register()` that turned them on first, a `setGlobal: false` one included. A later `register()` leaves an instrumentation that is already on with its provider, logs `Already instrumented: <package>` at debug (OTel `diag`), and turns on only the ones not on yet (such as `{ awsSdk: true }` added later). Once that provider is shut down, the next `register()` takes them; to replace the global setup, call `shutdown()` on its provider and `trace.disable()`, then `register()` again. Call the main `register()` first, or pass `autoInstrument: false` to a side pipeline that starts earlier. **Changed:** a later global `register()` took the instrumentations over, and a `setGlobal: false` one took them only when no other live `register()` provider had them. A `setGlobal: false` `register()` also leaves the global evaluation pipeline alone: it does not replace or shut down the LoggerProvider of an earlier global `register()` (so `score()` and `evaluate()` results keep flowing there) and does not change the `register()` agent defaults (see [Agent identity](api-reference.md#agent-identity)).

### Supported libraries

| Package | Instruments | Turned on | Supported versions (tested) |
|---|---|---|---|
| `@opentelemetry/instrumentation-openai` | `openai` >= 4.19 < 7: Chat Completions, Responses, Embeddings become `chat <model>` / `embeddings <model>` spans | by default (`autoInstrument: true`); off with `{ openai: false }` | >= 0.14 < 0.22 (0.21) |
| `@opentelemetry/instrumentation-aws-sdk` | AWS SDK for JavaScript v3; Bedrock Runtime `Converse` / `InvokeModel` become `chat <model>` spans | only with `autoInstrument: { awsSdk: true }` | >= 0.50 < 0.79 (0.78) |

**Environment variables.** `register()` honors the OpenTelemetry JS variables of `@opentelemetry/auto-instrumentations-node`, read the same way: comma-separated names without the `@opentelemetry/instrumentation-` prefix (`openai`, `aws-sdk`), each trimmed, case-sensitive; an empty value counts as unset. Per instrumentation, the first rule that applies decides:

1. an explicit `autoInstrument` option: `{ openai: true / false }`, `{ awsSdk: true / false }`, or `false` for all (it turns every instrumentation off, whatever the variables say);
2. `OTEL_NODE_DISABLED_INSTRUMENTATIONS` lists it: off (disabled wins over enabled);
3. `OTEL_NODE_ENABLED_INSTRUMENTATIONS` is set: on only when listed (an allowlist; listing `aws-sdk` turns the AWS SDK instrumentation on);
4. the default: OpenAI on, the AWS SDK off.

For example `OTEL_NODE_DISABLED_INSTRUMENTATIONS=openai` turns OpenAI off for `register()` and for a `NodeSDK` with `getNodeAutoInstrumentations()` alike, while `register({ autoInstrument: { awsSdk: true } })` keeps the AWS SDK on. Names of other instrumentations (such as `http`) are ignored by `register()`; `getNodeAutoInstrumentations()` reads them.

**The AWS SDK instrumentation is opt-in.** It traces every AWS SDK v3 client call in the process (S3, DynamoDB, SQS, STS, ...), not only Bedrock, so `register()` turns it on only when you ask: `await register({ autoInstrument: { awsSdk: true } })`. To trace only some clients, or to set `preRequestHook` / `responseHook`, register `AwsInstrumentation` yourself (see [Your own setup](#your-own-setup)).

**Logging.** The levels follow OpenTelemetry's auto-instrumentation (`opentelemetry-instrumentation` in Python):

| Case | Level | Message |
|---|---|---|
| The instrumentation package, or a module it imports, is not found (`MODULE_NOT_FOUND` / `ERR_MODULE_NOT_FOUND`, as OTel Python treats `ModuleNotFoundError`) | debug, through OTel `diag` (shown with `diag.setLogger(..., DiagLogLevel.DEBUG)`) | `Skipped instrumentor <package>: library not importable (<error>)` |
| Installed, but it fails to load otherwise (an unsupported release, an error at import, no such export) | `console.error`, once per process, with the error and its stack | `register(): Skipped instrumentor <package>: failed to load: <error>. This SDK supports <package> <range> ...` |
| Loaded, but instrumenting fails (for example a patch error on an incompatible library that is already loaded) | `console.error`, once per process, with the error and its stack | `register(): Skipped instrumentor <package>: failed to instrument: <error>. ...` |

None of them throws: `register()` still resolves. A package that failed is not tried again in the process.

### Versions

This SDK is on OpenTelemetry JS 2.x (`@opentelemetry/sdk-trace` 2.x, `@opentelemetry/sdk-logs` 0.2xx, `@opentelemetry/api` 1.9). `@opentelemetry/instrumentation-openai` 0.22+ and `@opentelemetry/instrumentation-aws-sdk` 0.79+ are built on `@opentelemetry/instrumentation` 0.300, the OpenTelemetry JS 3.x line, which needs `@opentelemetry/api` 1.10 and Node.js 22.15, so pin `~0.21.0` / `~0.78.0`. Both packages are optional peer dependencies with these ranges. An installed package that fails to load logs an error naming the supported versions; one that is not installed is skipped with a debug message.

### Load order

An instrumentation patches its library when the library is loaded, so `register()` must finish before `openai` or the AWS SDK is imported. Static `import`s run before the code of the module, so in the module that imports the library, calling `register()` is too late. In an ES module app:

```typescript
// otel.ts: loaded with `node --import ./otel.js app.js` (or `tsx --import ./otel.ts app.ts`)
import { register as registerHooks } from "node:module";
import { register } from "@opensearch-project/genai-observability-sdk-ts";

// Let the instrumentations patch `import` statements (ESM only).
registerHooks("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

export const provider = await register({ serviceName: "my-agent" });
```

`@opentelemetry/instrumentation` must be resolvable from that file: install it, `~0.223.0`, the same line the instrumentations use. `app.ts` imports `openai` as usual and can import `provider` from `./otel.js` to flush it. In a single file, load the library after `register()` with `await import("openai")` (see [`05_openai_auto_instrument.ts`](../examples/basics/05_openai_auto_instrument.ts)). In CommonJS, `require()` the library after `await register()` resolves; no loader hook is needed.

### Your own setup

To configure an instrumentation (for example `captureMessageContent`, or `preRequestHook` / `responseHook` on `AwsInstrumentation`), turn it off in `autoInstrument` (`false`, or `{ openai: false }`) and register it yourself. If you leave it on, a call is still traced once, not twice: when your instrumentation is enabled before `register()`, `register()` leaves the functions it patched to it (your provider and config) and logs one warning; when it is enabled after, it takes the patch over from the SDK's (OpenTelemetry JS instrumentations unwrap a patched function before patching it):

```typescript
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { OpenAIInstrumentation } from "@opentelemetry/instrumentation-openai";

const provider = await register({ serviceName: "my-agent", autoInstrument: false });
registerInstrumentations({
  instrumentations: [new OpenAIInstrumentation({ captureMessageContent: true })],
  tracerProvider: provider,
});
```

The OpenAI instrumentation records prompts and completions as log events (`gen_ai.user.message`, `gen_ai.choice`), not span attributes, and only with `captureMessageContent: true` (or `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`). To show messages on the span, add them with `enrich({ inputMessages, outputMessages })` in your own `observe()` span.

### Other libraries

The Anthropic SDK (1.x) emits OpenTelemetry spans itself through the global tracer provider, so it needs no instrumentation package. LangChain.js / LangGraph.js and the OpenAI Agents SDK have no OpenTelemetry GenAI instrumentation in OpenTelemetry JS: trace their model and tool calls with `observe()` / `withObserve()`. Any other OpenTelemetry JS instrumentation works with `registerInstrumentations({ instrumentations, tracerProvider: provider })` as above, if it supports `@opentelemetry/api` 1.9.
