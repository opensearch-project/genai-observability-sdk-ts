// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { diag, trace, type ProxyTracerProvider, type TracerProvider } from "@opentelemetry/api";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { SimpleSpanProcessor, BatchSpanProcessor, type SpanExporter } from "@opentelemetry/sdk-trace";

/**
 * SimpleSpanProcessor whose forceFlush() does not reject for a span export that failed, as with
 * OpenTelemetry JS 1.x: the failure is reported to the OTel error handler when it happens.
 * OpenTelemetry JS 2.x rethrows it from forceFlush(); a failing exporter.forceFlush() still does.
 */
class SettledSimpleSpanProcessor extends SimpleSpanProcessor {
  override async forceFlush(): Promise<void> {
    // The 2.x processor's set of in-flight exports (tests/provider.test.ts pins it).
    const pending = (this as unknown as { _pendingExports: Set<Promise<unknown>> })._pendingExports;
    await Promise.allSettled(Array.from(pending));
    await super.forceFlush();
  }
}
import { logs } from "@opentelemetry/api-logs";
import {
  LoggerProvider,
  BatchLogRecordProcessor,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
} from "@opentelemetry/sdk-logs";
import { BasicTracerProvider } from "./provider.js";
import { LegacySpanFieldsProcessor } from "./span_compat.js";
import { AWSSigV4OTLPExporter, AWSSigV4OTLPLogExporter, sendScoresAsDouble } from "./exporters.js";
import {
  resolveCompression,
  resolveTimeoutMillis,
  type OtlpCompression,
  type OtlpSignal,
} from "./otlp-env.js";
import { installTestCaseProcessor } from "./testcase.js";
import { PropagatedAttributesProcessor } from "./propagate.js";
import { ensureContextManager, firstWarnings, setAgentDefaults } from "./internal.js";
import {
  hasGlobalLoggerProvider,
  getSdkLoggerProvider,
  setSdkLoggerProvider,
  TraceOnlyContextProcessor,
} from "./logs.js";

/**
 * OTLP/HTTP base URL used when no endpoint is configured: the OTel standard
 * `http://localhost:4318` (an OTel Collector, such as the one in the
 * OpenSearch observability stack).
 */
export const DEFAULT_BASE_ENDPOINT = "http://localhost:4318";

/** OTLP/gRPC URL used when no endpoint is configured and the protocol is gRPC. */
export const DEFAULT_GRPC_ENDPOINT = "http://localhost:4317";

/** Default OTLP/HTTP traces URL: DEFAULT_BASE_ENDPOINT + `/v1/traces`. */
export const DEFAULT_ENDPOINT = `${DEFAULT_BASE_ENDPOINT}/v1/traces`;

/** Default OTLP/HTTP logs URL: DEFAULT_BASE_ENDPOINT + `/v1/logs`. */
export const DEFAULT_LOGS_ENDPOINT = `${DEFAULT_BASE_ENDPOINT}/v1/logs`;

export type OtlpProtocol = "http" | "grpc";

/**
 * Values accepted for the `protocol` option: `"http"` and `"http/protobuf"`
 * both mean OTLP/HTTP with binary protobuf. `"http/json"` is rejected in code;
 * in an env var it is ignored with one warning.
 */
export type OtlpProtocolOption = OtlpProtocol | "http/protobuf";

export type { OtlpSignal, OtlpCompression } from "./otlp-env.js";

/** Sign OTLP/HTTP requests with AWS SigV4 (for example an OSIS pipeline). */
export interface SigV4Options {
  /** AWS service name to sign for. Default `"osis"`. */
  service?: string;
  /** AWS region. Default: AWS_DEFAULT_REGION, else AWS_REGION. */
  region?: string;
}

export interface RegisterOptions {
  /**
   * OTLP base URL for all signals (same meaning as OTEL_EXPORTER_OTLP_ENDPOINT),
   * port included, for example `http://localhost:4318` or
   * `https://<host>/<pipeline>`. Over HTTP the SDK appends `/v1/traces` and
   * `/v1/logs`; over gRPC the URL is used as-is for both. A path ending in
   * `/v1/traces` or `/v1/logs` throws: pass the base, or `tracesEndpoint` and
   * `logsEndpoint`.
   */
  endpoint?: string;
  /**
   * Full OTLP traces URL, port included, used as-is. Overrides `endpoint` and
   * every OTEL_EXPORTER_OTLP_* endpoint env var for traces. Pass it together
   * with `logsEndpoint` (or `logExporter`, or `logs: false`), else register()
   * throws.
   */
  tracesEndpoint?: string;
  /**
   * Full OTLP logs URL for evaluation events, port included, used as-is.
   * Overrides `endpoint` and every OTEL_EXPORTER_OTLP_* endpoint env var for
   * logs. Pass it together with `tracesEndpoint` (or `exporter`), else
   * register() throws.
   */
  logsEndpoint?: string;
  /**
   * Protocol for every signal. Default per signal: a `grpc://` / `grpcs://`
   * scheme on the URL passed in code, else OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL,
   * else OTEL_EXPORTER_OTLP_PROTOCOL, else the URL scheme, else HTTP.
   * `"http"` (or `"http/protobuf"`) is OTLP/HTTP with binary protobuf
   * (`application/x-protobuf`). The SDK never sends OTLP/JSON, because Data
   * Prepper and OSIS decode its hex trace and span ids as base64 and corrupt
   * them: `"http/json"` or an unknown value throws here, while in an env var it
   * is ignored with one warning. `"grpc"` is for a local
   * OTel Collector (`localhost:4317`) or a self-hosted Data Prepper, whose
   * OTLP sources accept framed gRPC natively; OSIS does not support gRPC.
   */
  protocol?: OtlpProtocolOption;
  /**
   * OTLP request compression for every exporter register() builds (OTLP/HTTP,
   * SigV4 and gRPC): `"none"` or `"gzip"`. Default per signal:
   * OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION, else
   * OTEL_EXPORTER_OTLP_COMPRESSION, else `"none"`. It must match the receiving
   * pipeline: OSIS accepts only none or gzip, and the client must use the
   * pipeline's `compression`.
   */
  compression?: OtlpCompression;
  /**
   * Timeout of each export request, in milliseconds. Default per signal:
   * OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT, else OTEL_EXPORTER_OTLP_TIMEOUT,
   * else 10000.
   */
  timeoutMillis?: number;
  /**
   * Sign both signals with AWS SigV4: register() creates an
   * AWSSigV4OTLPExporter for traces and an AWSSigV4OTLPLogExporter for logs.
   * OTLP/HTTP (protobuf) only, which is all OSIS accepts (it has no gRPC
   * endpoint): register() throws if a signal it builds an exporter for
   * resolves to gRPC. `true` signs with the defaults; an object may set
   * `service` and `region` only (other keys, or a value that is neither,
   * throw).
   */
  sigv4?: SigV4Options | boolean;
  /** Alias of `serviceName`. */
  projectName?: string;
  /**
   * `service.name`. Default: `projectName`, else OTEL_SERVICE_NAME, else OPENSEARCH_PROJECT,
   * else `"unknown_service"`.
   */
  serviceName?: string;
  serviceVersion?: string;
  batch?: boolean;
  /**
   * Turn on installed instrumentations with this provider. `true` (the
   * default) turns on `@opentelemetry/instrumentation-openai`; pass
   * `{ awsSdk: true }` to also turn on `@opentelemetry/instrumentation-aws-sdk`,
   * which traces every AWS SDK v3 client call (S3, DynamoDB, SQS, ...), not
   * only Bedrock, so it is off by default. `false` (or another falsy value
   * such as `null` from a JSON config) turns on none.
   *
   * They patch the library when it is loaded, so register() must finish
   * before `openai` or the AWS SDK is imported; in an ES module app, call
   * register() in a module loaded with `node --import` after registering the
   * `@opentelemetry/instrumentation/hook.mjs` loader hook (see https://github.com/opensearch-project/genai-observability-sdk-ts/blob/main/docs/configuration.md#load-order).
   * Turn one off when you register it yourself. A function another
   * instrumentation already patched (your own `OpenAIInstrumentation`
   * enabled before register()) is left to it, with one warning; one you
   * enable after register() takes the patch over, so a call is traced once. The instrumentations are process-wide and the first wins: they send to the
   * provider of the register() that turned them on first (a `setGlobal: false` one included),
   * and a later register() leaves them there until that provider is shut down. A package that is
   * not installed is skipped with an OTel `diag` debug message; one that fails to load or to
   * instrument logs one error (with the error and its stack) and is skipped: register() still
   * resolves.
   */
  autoInstrument?: boolean | AutoInstrumentOptions;
  /**
   * Custom span exporter. Replaces the traces endpoint, protocol and sigv4 for
   * traces only. With `exporter` and no logs destination (`logExporter`,
   * `logsEndpoint`, `endpoint`, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT or
   * OTEL_EXPORTER_OTLP_ENDPOINT), register() does not set up the logs pipeline
   * and warns once: evaluation events then go to the global LoggerProvider
   * (a no-op unless you registered one).
   */
  exporter?: SpanExporter;
  /**
   * Register the tracer provider and the LoggerProvider as the OTel globals (default true).
   * OpenTelemetry's "first wins": while the provider of a first global register() is still the
   * global one, another global register() builds nothing, warns once per process
   * ("register() was already called; the first setup stays active. ...") and returns that first
   * provider unchanged (invalid options still throw). To replace it, call `shutdown()` on it,
   * which also removes it as the global tracer provider; the next register() then counts as
   * first (the instrumentations move to it). Pass `setGlobal: false` for a separate pipeline.
   */
  setGlobal?: boolean;
  /**
   * Headers sent with every export (traces and logs). Over gRPC they are sent
   * as gRPC metadata, with lowercased keys (gRPC rejects uppercase keys).
   */
  headers?: Record<string, string>;
  /**
   * Set up a LoggerProvider for `gen_ai.evaluation.result` events emitted by
   * score(). Default true. Skipped when a global LoggerProvider is already
   * registered (it is never replaced; score() then uses it).
   */
  logs?: boolean;
  /**
   * Custom log exporter. Replaces the logs endpoint, protocol and sigv4 for logs only.
   * An OpenTelemetry OTLP log exporter (protobuf or gRPC) is made to send
   * whole-number scores as `doubleValue` (see `sendScoresAsDouble`); any other
   * exporter is used as is.
   */
  logExporter?: LogRecordExporter;
  /**
   * Name of the agent this process evaluates. Stamped as `gen_ai.agent.name` on
   * every evaluation result event the SDK emits, unless a
   * call names its own agent or the evaluated span carries one.
   */
  agentName?: string;
  /** Version of that agent (`gen_ai.agent.version`), stamped the same way. */
  agentVersion?: string;
  /**
   * Copy incoming W3C baggage entries onto every span, for the keys this accepts (OTel's
   * BaggageSpanProcessor `keyPredicate`, Strands Agents' `baggage_key_predicate`). Off by
   * default: any caller can set baggage, so trust only keys you expect from your own services,
   * for example the ones a caller's `propagateAttributes({ ..., asBaggage: true })` writes:
   * `(key) => [SESSION_ID_KEY, USER_ID_KEY, "gen_ai.agent.version"].includes(key)`. A key the
   * span already has keeps its value.
   */
  baggageKeyPredicate?: (key: string) => boolean;
}

/** Which instrumentations `register({ autoInstrument })` turns on, when installed. */
export interface AutoInstrumentOptions {
  /** `@opentelemetry/instrumentation-openai` (`OpenAIInstrumentation`). Default true. */
  openai?: boolean;
  /**
   * `@opentelemetry/instrumentation-aws-sdk` (`AwsInstrumentation`): Bedrock Runtime
   * calls become chat spans, and every other AWS SDK v3 client call is traced too.
   * Default false.
   */
  awsSdk?: boolean;
}

/** An OpenTelemetry JS instrumentation package register() turns on when it is installed. */
export interface AutoInstrumentationSpec {
  /** Package (or module URL) to import. */
  packageName: string;
  /** Name of the exported Instrumentation class. */
  exportName: string;
  /** Versions of the package that work with this SDK (OTel JS API 1.9), shown in warnings. */
  supported: string;
}

// The supported ranges are the releases built on `@opentelemetry/instrumentation` 0.2xx:
// later ones are on the OTel JS 3.x line (`@opentelemetry/instrumentation` 0.300, `@opentelemetry/api`
// 1.10, Node 22.15), and this SDK is on OTel JS 2.x (`@opentelemetry/api` 1.9).

/** Chat Completions, Responses and Embeddings of the `openai` package (>=4.19 <7). */
export const OPENAI_INSTRUMENTATION: AutoInstrumentationSpec = {
  packageName: "@opentelemetry/instrumentation-openai",
  exportName: "OpenAIInstrumentation",
  supported: ">=0.14.0 <0.22.0",
};

/**
 * AWS SDK for JavaScript v3: Bedrock Runtime calls (Converse, InvokeModel) become chat spans.
 * It traces every AWS SDK client, so register() turns it on only with `autoInstrument: { awsSdk: true }`.
 */
export const AWS_SDK_INSTRUMENTATION: AutoInstrumentationSpec = {
  packageName: "@opentelemetry/instrumentation-aws-sdk",
  exportName: "AwsInstrumentation",
  supported: ">=0.50.0 <0.79.0",
};

/** Instrumentations `autoInstrument: true` (the default) turns on, when installed. */
export const AUTO_INSTRUMENTATIONS: readonly AutoInstrumentationSpec[] = [OPENAI_INSTRUMENTATION];

/** The prefix OTEL_NODE_ENABLED_INSTRUMENTATIONS / OTEL_NODE_DISABLED_INSTRUMENTATIONS names drop. */
const INSTRUMENTATION_PREFIX = "@opentelemetry/instrumentation-";

/**
 * The package names an OTEL_NODE_*_INSTRUMENTATIONS value lists, as
 * `@opentelemetry/auto-instrumentations-node` reads it: comma-separated names without the
 * `@opentelemetry/instrumentation-` prefix, each trimmed. Unset or empty is undefined.
 */
function instrumentationsFromEnv(name: string): string[] | undefined {
  const value = process.env[name];
  if (!value) return undefined;
  return value.split(",").map((item) => `${INSTRUMENTATION_PREFIX}${item.trim()}`);
}

/**
 * @internal The instrumentations a `register({ autoInstrument })` value turns on, with the
 * environment. `false` (or another falsy value such as `null`, `0`, `""` from a JS or JSON
 * config) turns all off; `undefined`, `true` or any other non-object value is the default set.
 * Per instrumentation, as `getNodeAutoInstrumentations()` of
 * `@opentelemetry/auto-instrumentations-node` decides:
 *
 * 1. an explicit `{ openai, awsSdk }` boolean wins;
 * 2. else a name in OTEL_NODE_DISABLED_INSTRUMENTATIONS turns it off;
 * 3. else, when OTEL_NODE_ENABLED_INSTRUMENTATIONS is set, it is on only when listed there
 *    (an allowlist, which also turns on the AWS SDK instrumentation, off by default);
 * 4. else the default: OpenAI on, the AWS SDK off.
 */
export function instrumentationsFor(
  option: boolean | AutoInstrumentOptions | null | undefined,
): AutoInstrumentationSpec[] {
  if (option !== undefined && !option) return [];
  const explicit: AutoInstrumentOptions = typeof option === "object" && option !== null ? option : {};
  const enabledFromEnv = instrumentationsFromEnv("OTEL_NODE_ENABLED_INSTRUMENTATIONS");
  const disabledFromEnv = instrumentationsFromEnv("OTEL_NODE_DISABLED_INSTRUMENTATIONS") ?? [];
  const on = (spec: AutoInstrumentationSpec, setting: boolean | undefined, byDefault: boolean): boolean => {
    if (typeof setting === "boolean") return setting;
    if (disabledFromEnv.includes(spec.packageName)) {
      diag.debug(`Disabling instrumentation for ${spec.packageName} - disabled by env var`);
      return false;
    }
    if (enabledFromEnv !== undefined) {
      const listed = enabledFromEnv.includes(spec.packageName);
      if (!listed) diag.debug(`Disabling instrumentation for ${spec.packageName} - not in enabled env var list`);
      return listed;
    }
    return byDefault;
  };
  return [
    ...(on(OPENAI_INSTRUMENTATION, explicit.openai, true) ? [OPENAI_INSTRUMENTATION] : []),
    ...(on(AWS_SDK_INSTRUMENTATION, explicit.awsSdk, false) ? [AWS_SDK_INSTRUMENTATION] : []),
  ];
}

const SIGNAL_PATH_RE = /\/v1\/(traces|logs)$/;

/**
 * Throw when a base URL (`endpoint` or OTEL_EXPORTER_OTLP_ENDPOINT) has a path
 * ending in `/v1/traces` or `/v1/logs`: that is a signal URL, not a base.
 */
function assertBaseUrl(url: string, source: string): void {
  const path = url.trim().split(/[?#]/)[0].replace(/\/+$/, "");
  const match = SIGNAL_PATH_RE.exec(path);
  if (!match) return;
  throw new Error(
    `register(): ${source} "${url}" ends in /v1/${match[1]}. ` +
      `endpoint is the OTLP base URL (e.g. http://host:4318). ` +
      `Remove '/v1/${match[1]}', or pass tracesEndpoint and logsEndpoint.`,
  );
}

/**
 * Throw when only one of `tracesEndpoint` / `logsEndpoint` is passed and the
 * other signal has no destination of its own in code. `exporter` stands in for
 * `tracesEndpoint`; `logExporter` (or `logs: false`) for `logsEndpoint`.
 */
function assertSignalEndpointsPaired(options: RegisterOptions): void {
  const tracesSet = Boolean(options.tracesEndpoint || options.exporter);
  const logsSet = Boolean(options.logsEndpoint || options.logExporter || options.logs === false);
  const missing =
    options.tracesEndpoint && !logsSet ? "logsEndpoint" : options.logsEndpoint && !tracesSet ? "tracesEndpoint" : null;
  if (!missing) return;
  const given = missing === "logsEndpoint" ? "tracesEndpoint" : "logsEndpoint";
  throw new Error(
    `register(): ${given} was passed without ${missing}. tracesEndpoint and logsEndpoint ` +
      `must be passed together (logExporter can stand in for logsEndpoint, exporter for ` +
      `tracesEndpoint). Or pass endpoint, the OTLP base URL for both signals.`,
  );
}

function rejectJson(source: string): never {
  throw new Error(
    `register(): ${source}="http/json" is not supported. OTLP/JSON sends hex trace and span ids ` +
      `that Data Prepper and OSIS read as base64, corrupting them. Use "http/protobuf" (or "http") or "grpc".`,
  );
}

/**
 * A protocol env var, normalized. An unsupported value (`http/json` or an unknown one) is
 * ignored with one warning per variable and value, so the next variable or the default
 * applies, as the OTel spec asks of an invalid enum value. The same value in code throws.
 */
function parseProtocol(value: string | undefined, source: string): OtlpProtocol | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "grpc") return "grpc";
  if (v === "http" || v === "http/protobuf") return "http";
  if (firstWarnings("bad-otel-env", [`${source}=${value}`]).length > 0) {
    console.warn(
      `[opensearch-genai-observability-sdk-ts] register(): ignoring ${source}="${value}" ` +
        `(expected grpc or http/protobuf)`,
    );
  }
  return undefined;
}

/** The `protocol` option, normalized. Throws on http/json or an unknown value (env vars warn). */
function protocolOption(value: string | undefined): OtlpProtocol | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "grpc") return "grpc";
  if (v === "http" || v === "http/protobuf") return "http";
  if (v === "http/json") rejectJson("protocol");
  throw new Error(`register(): protocol must be "http", "http/protobuf" or "grpc"; got "${value}"`);
}

const SIGV4_KEYS = ["service", "region"];

/**
 * `sigv4` as exporter options, or undefined for unsigned: `true` is the defaults, `false` or
 * unset is unsigned, an object may set `service` and `region` only (the Python SDK's rule and
 * messages).
 */
export function sigV4Options(sigv4: RegisterOptions["sigv4"]): SigV4Options | undefined {
  if (sigv4 === undefined || sigv4 === false) return undefined;
  if (sigv4 === true) return {};
  if (sigv4 === null || typeof sigv4 !== "object" || Array.isArray(sigv4)) {
    throw new Error("sigv4 must be true or an object with 'service' and/or 'region'.");
  }
  const unknown = Object.keys(sigv4).filter((k) => !SIGV4_KEYS.includes(k)).sort();
  if (unknown.length > 0) {
    throw new Error(`Unknown sigv4 keys ${JSON.stringify(unknown)}. Supported keys: 'service', 'region'.`);
  }
  const out: SigV4Options = {};
  if (sigv4.service) out.service = String(sigv4.service);
  if (sigv4.region) out.region = String(sigv4.region);
  return out;
}

function schemeProtocol(url: string): OtlpProtocol {
  return /^grpcs?:\/\//i.test(url.trim()) ? "grpc" : "http";
}

/**
 * Protocol of one signal. Code options win over env vars:
 *
 * 1. `protocol` option
 * 2. a `grpc://` / `grpcs://` scheme on `url`, when `url` came from code
 *    (`fromCode`)
 * 3. OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL, then OTEL_EXPORTER_OTLP_PROTOCOL
 * 4. the scheme of `url` (`grpc://` / `grpcs://` mean gRPC), else HTTP
 *
 * An http:// or https:// scheme does not select HTTP over the env vars: the
 * OTel JS gRPC exporters take http(s):// URLs too.
 */
export function resolveSignalProtocol(
  signal: OtlpSignal,
  options: Pick<RegisterOptions, "protocol">,
  url: string,
  fromCode = false,
): OtlpProtocol {
  const option = protocolOption(options.protocol);
  if (option === "http" && schemeProtocol(url) === "grpc") {
    const scheme = /^(\w+):/.exec(url.trim())![1].toLowerCase();
    throw new Error(
      `Conflicting protocol: endpoint '${url}' (scheme '${scheme}://') implies gRPC but protocol ` +
        `'${options.protocol}' was specified. Either use protocol 'grpc' or change the endpoint scheme ` +
        `to 'http://' or 'https://'.`,
    );
  }
  if (option) return option;
  if (fromCode && schemeProtocol(url) === "grpc") return "grpc";
  const signalEnv = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_PROTOCOL`;
  return (
    parseProtocol(process.env[signalEnv], signalEnv) ??
    parseProtocol(process.env.OTEL_EXPORTER_OTLP_PROTOCOL, "OTEL_EXPORTER_OTLP_PROTOCOL") ??
    schemeProtocol(url)
  );
}

/** Endpoint and protocol of one signal. */
export interface SignalEndpoint {
  url: string;
  protocol: OtlpProtocol;
}

/**
 * Endpoint and protocol of one signal (traces or logs). Code options always
 * win over env vars, as in the OTel SDK exporters:
 *
 * 1. `tracesEndpoint` / `logsEndpoint` (full URL, used as-is)
 * 2. `endpoint` (base URL) + `/v1/<signal>` over HTTP, as-is over gRPC
 * 3. OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT (full URL, used as-is)
 * 4. OTEL_EXPORTER_OTLP_ENDPOINT (base URL, same rule as `endpoint`)
 * 5. DEFAULT_BASE_ENDPOINT (`http://localhost:4318`, same rule), or
 *    DEFAULT_GRPC_ENDPOINT (`http://localhost:4317`) over gRPC
 *
 * A base URL whose path ends in `/v1/traces` or `/v1/logs` throws.
 *
 * The protocol comes from resolveSignalProtocol() on the chosen URL. The
 * returned URL has an http:// or https:// scheme (`grpc://` and `grpcs://`
 * only select the protocol).
 */
export function resolveSignalEndpoint(
  signal: OtlpSignal,
  options: Pick<RegisterOptions, "endpoint" | "tracesEndpoint" | "logsEndpoint" | "protocol">,
): SignalEndpoint {
  const own = signal === "traces" ? options.tracesEndpoint : options.logsEndpoint;
  if (own) return fullUrl(signal, options, own, true);

  if (options.endpoint) {
    assertBaseUrl(options.endpoint, "endpoint");
    return baseUrl(signal, options.endpoint, resolveSignalProtocol(signal, options, options.endpoint, true));
  }

  const envFull = process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`];
  if (envFull) return fullUrl(signal, options, envFull, false);

  const envBase = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (envBase) {
    assertBaseUrl(envBase, "OTEL_EXPORTER_OTLP_ENDPOINT");
    return baseUrl(signal, envBase, resolveSignalProtocol(signal, options, envBase));
  }
  const protocol = resolveSignalProtocol(signal, options, DEFAULT_BASE_ENDPOINT);
  return baseUrl(signal, protocol === "grpc" ? DEFAULT_GRPC_ENDPOINT : DEFAULT_BASE_ENDPOINT, protocol);
}

/** A full signal URL, used as-is. */
function fullUrl(
  signal: OtlpSignal,
  options: Pick<RegisterOptions, "protocol">,
  url: string,
  fromCode: boolean,
): SignalEndpoint {
  return { url: httpScheme(url), protocol: resolveSignalProtocol(signal, options, url, fromCode) };
}

/** A base URL: `/v1/<signal>` appended over HTTP, as-is over gRPC. */
function baseUrl(signal: OtlpSignal, base: string, protocol: OtlpProtocol): SignalEndpoint {
  if (protocol === "grpc") return { url: httpScheme(base), protocol };
  return { url: `${httpScheme(base).replace(/\/+$/, "")}/v1/${signal}`, protocol };
}

/**
 * True when a logs destination is configured, that is when
 * resolveSignalEndpoint("logs") would not fall back to the default: `logsEndpoint`, `endpoint`, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT or
 * OTEL_EXPORTER_OTLP_ENDPOINT (same order).
 */
function hasLogsDestination(options: RegisterOptions): boolean {
  return Boolean(
    options.logsEndpoint ||
      options.endpoint ||
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ||
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  );
}

let warnedNoLogsDestination = false;
let warnedSideLogsUnused = false;

/** Logged once per process for a setGlobal: false register() given its own logs destination. */
export const SIDE_LOGS_UNUSED_MESSAGE =
  "register({ setGlobal: false }): logExporter / logsEndpoint are not used while another register() " +
  "pipeline is set up: score() and evaluate() results go to that pipeline's logs.";

function warnSideLogsUnusedOnce(): void {
  if (warnedSideLogsUnused) return;
  warnedSideLogsUnused = true;
  console.warn(`[opensearch-genai-observability-sdk-ts] ${SIDE_LOGS_UNUSED_MESSAGE}`);
}

function warnNoLogsDestinationOnce(): void {
  if (warnedNoLogsDestination) return;
  warnedNoLogsDestination = true;
  console.warn(
    "[opensearch-genai-observability-sdk-ts] register(): a custom exporter was passed and no " +
      "logs destination is configured, so the SDK does not set up a logs pipeline and " +
      "evaluation events go to the global LoggerProvider (a no-op unless you registered one). " +
      "To export them, pass logsEndpoint or logExporter (or endpoint, or set " +
      "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).",
  );
}

/** Logged once per process when register() is called again for the globals. */
export const SECOND_REGISTER_MESSAGE =
  "register() was already called; the first setup stays active. Call shutdown() on the returned provider and trace.disable() first to replace it, or use setGlobal: false for a separate pipeline.";

let warnedSecondRegister = false;

/**
 * The provider the first global register() made the global one. Weakly held and compared with
 * the live global: once the globals are reset (`trace.disable()`), the next register() is a
 * first one again.
 */
let firstGlobal: WeakRef<BasicTracerProvider> | undefined;

/** The OTel tracer provider behind the global proxy. */
function globalTracerDelegate(): unknown {
  // The API always hands out its ProxyTracerProvider.
  return (trace.getTracerProvider() as ProxyTracerProvider).getDelegate();
}

/** The first global register()'s provider, while it is still the global one. */
function activeFirstGlobal(): BasicTracerProvider | undefined {
  const first = firstGlobal?.deref();
  return first !== undefined && globalTracerDelegate() === first ? first : undefined;
}

/** Test hook: let the next register() warn again (missing logs destination, second register()). */
export function resetRegisterWarnings(): void {
  warnedNoLogsDestination = false;
  warnedSecondRegister = false;
  warnedSideLogsUnused = false;
}

/**
 * The OTel JS exporters take http(s):// URLs (gRPC included): map grpc:// to
 * http:// and grpcs:// to https:// once the protocol is known.
 */
function httpScheme(url: string): string {
  return url.trim().replace(/^grpc:\/\//i, "http://").replace(/^grpcs:\/\//i, "https://");
}

/**
 * gRPC metadata from `headers`. Keys are lowercased: gRPC rejects uppercase
 * metadata keys. Undefined when there are no headers.
 */
export async function grpcMetadata(
  headers: Record<string, string> | undefined,
): Promise<import("@grpc/grpc-js").Metadata | undefined> {
  const entries = Object.entries(headers ?? {});
  if (entries.length === 0) return undefined;
  const { Metadata } = await import("@grpc/grpc-js");
  const metadata = new Metadata();
  for (const [key, value] of entries) metadata.set(key.toLowerCase(), value);
  return metadata;
}

function requireHttpForSigV4(signal: OtlpSignal, endpoint: SignalEndpoint): void {
  if (endpoint.protocol === "grpc") {
    throw new Error(
      `register(): sigv4 signs OTLP/HTTP requests, but ${signal} resolved to gRPC ` +
        `(${endpoint.url}). Use an https:// endpoint or protocol: "http".`,
    );
  }
}

/** Compression and timeout of one signal (code beats env vars). */
interface TransportOptions {
  compression: OtlpCompression;
  timeoutMillis: number;
}

function transportOptions(signal: OtlpSignal, options: RegisterOptions): TransportOptions {
  return {
    compression: resolveCompression(signal, options.compression),
    timeoutMillis: resolveTimeoutMillis(signal, options.timeoutMillis),
  };
}

/**
 * The same settings for the OTel JS exporters. Their CompressionAlgorithm
 * enum has the string values "none" and "gzip"; the enum type is not
 * exported by a package this SDK depends on, hence the cast.
 */
function otelTransport(transport: TransportOptions): { compression: never; timeoutMillis: number } {
  return { compression: transport.compression as never, timeoutMillis: transport.timeoutMillis };
}

/**
 * The setup errors register() throws, without building anything: for a global register() that
 * returns the first setup, so invalid options fail the same way on every call.
 */
function validateOptions(options: RegisterOptions): void {
  assertSignalEndpointsPaired(options);
  const sigv4 = sigV4Options(options.sigv4);
  const check = (signal: OtlpSignal) => {
    const endpoint = resolveSignalEndpoint(signal, options);
    transportOptions(signal, options);
    if (sigv4) requireHttpForSigV4(signal, endpoint);
  };
  if (!options.exporter) check("traces");
  if (options.logs !== false && !options.logExporter && (!options.exporter || hasLogsDestination(options))) {
    check("logs");
  }
}

/** The span exporter register() uses: `exporter`, else one built from the traces endpoint. */
export async function createSpanExporter(options: RegisterOptions): Promise<SpanExporter> {
  if (options.exporter) return options.exporter;
  const endpoint = resolveSignalEndpoint("traces", options);
  const transport = transportOptions("traces", options);
  const sigv4 = sigV4Options(options.sigv4);
  if (sigv4) {
    requireHttpForSigV4("traces", endpoint);
    return new AWSSigV4OTLPExporter({ endpoint: endpoint.url, ...sigv4, ...transport, headers: options.headers });
  }
  if (endpoint.protocol === "grpc") {
    const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-grpc");
    return new OTLPTraceExporter({
      url: endpoint.url,
      metadata: await grpcMetadata(options.headers),
      ...otelTransport(transport),
    });
  }
  // OTLP/HTTP is binary protobuf: OTLP/JSON hex ids are misread as base64 by
  // some receivers (Data Prepper, OSIS), corrupting trace and span ids.
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-proto");
  return new OTLPTraceExporter({ url: endpoint.url, headers: options.headers, ...otelTransport(transport) });
}

/**
 * The log exporter for evaluation events: `logExporter`, else one built from
 * the logs endpoint (resolved like traces, so it always has an endpoint).
 * register() does not call it when `exporter` is set and no logs destination
 * is configured.
 */
export async function createLogExporter(options: RegisterOptions): Promise<LogRecordExporter> {
  if (options.logExporter) {
    sendScoresAsDouble(options.logExporter);
    return options.logExporter;
  }
  const endpoint = resolveSignalEndpoint("logs", options);
  const transport = transportOptions("logs", options);
  const sigv4 = sigV4Options(options.sigv4);
  if (sigv4) {
    requireHttpForSigV4("logs", endpoint);
    return new AWSSigV4OTLPLogExporter({ endpoint: endpoint.url, ...sigv4, ...transport, headers: options.headers });
  }
  if (endpoint.protocol === "grpc") {
    const { OTLPLogExporter } = await import("@opentelemetry/exporter-logs-otlp-grpc");
    const grpcExporter = new OTLPLogExporter({
      url: endpoint.url,
      metadata: await grpcMetadata(options.headers),
      ...otelTransport(transport),
    });
    // Same protobuf serializer as OTLP/HTTP, so the same re-encoding applies.
    sendScoresAsDouble(grpcExporter);
    return grpcExporter;
  }
  const { OTLPLogExporter } = await import("@opentelemetry/exporter-logs-otlp-proto");
  const exporter = new OTLPLogExporter({ url: endpoint.url, headers: options.headers, ...otelTransport(transport) });
  sendScoresAsDouble(exporter);
  return exporter;
}

async function newLoggerProvider(
  options: RegisterOptions,
  resourceAttrs: Record<string, string>,
): Promise<LoggerProvider> {
  const exporter = await createLogExporter(options);
  const processor =
    options.batch === false
      ? new SimpleLogRecordProcessor({ exporter })
      : new BatchLogRecordProcessor({ exporter });
  return new LoggerProvider({
    resource: resourceFromAttributes(resourceAttrs),
    // TraceOnlyContextProcessor first: trace-level events carry their trace id.
    processors: [new TraceOnlyContextProcessor(), processor],
  });
}

async function setupLogs(
  options: RegisterOptions,
  resourceAttrs: Record<string, string>,
  setGlobal: boolean,
): Promise<LoggerProvider | null> {
  if (options.logs === false) return null;
  const previous = getSdkLoggerProvider();
  if (!setGlobal && previous !== undefined) {
    // A side pipeline next to an existing one leaves the SDK's evaluation-result
    // LoggerProvider (and the global one) alone: score() and evaluate() keep emitting through
    // it, as in the Python SDK, where a set_global=False register() sets up no logs pipeline.
    // A LoggerProvider of its own would receive nothing, so none is built.
    if (options.logExporter || options.logsEndpoint) warnSideLogsUnusedOnce();
    return null;
  }
  const globalIsOurs = previous !== undefined && logs.getLoggerProvider() === previous;
  if (setGlobal && hasGlobalLoggerProvider() && !globalIsOurs) {
    // Respect a user-configured global LoggerProvider; score() emits through it.
    return null;
  }

  if (options.exporter && !options.logExporter && !hasLogsDestination(options)) {
    // Do not export evaluation events to the default localhost URL behind a
    // custom span exporter. Drop a provider left over from a previous register().
    warnNoLogsDestinationOnce();
    if (previous instanceof LoggerProvider) {
      await previous.shutdown().catch(() => {});
    }
    if (globalIsOurs) logs.disable();
    setSdkLoggerProvider(undefined);
    return null;
  }

  const loggerProvider = await newLoggerProvider(options, resourceAttrs);

  // Replace a provider left over from a previous register() call.
  if (previous instanceof LoggerProvider) {
    await previous.shutdown().catch(() => {});
  }
  if (globalIsOurs) logs.disable();
  setSdkLoggerProvider(loggerProvider);
  if (setGlobal) {
    logs.setGlobalLoggerProvider(loggerProvider);
  }
  return loggerProvider;
}

/** Make provider.forceFlush()/shutdown() also flush/shut down the logs pipeline. */
function chainLoggerProvider(
  provider: BasicTracerProvider,
  loggerProvider: LoggerProvider,
): void {
  const flushTraces = provider.forceFlush.bind(provider);
  const shutdownTraces = provider.shutdown.bind(provider);

  provider.forceFlush = async () => {
    await Promise.all([flushTraces(), loggerProvider.forceFlush()]);
  };
  provider.shutdown = async () => {
    try {
      await Promise.all([shutdownTraces(), loggerProvider.shutdown()]);
    } finally {
      if (getSdkLoggerProvider() === loggerProvider) setSdkLoggerProvider(undefined);
      if (logs.getLoggerProvider() === loggerProvider) logs.disable();
    }
  };
}

/** The part of the OTel JS `Instrumentation` interface register() uses. */
interface InstrumentationLike {
  setTracerProvider(provider: TracerProvider): void;
  enable(): void;
  isEnabled?(): boolean;
}

/** One instance per package and class for the process: a second register() must not patch twice. */
const instrumentations = new Map<string, InstrumentationLike>();
/** Loads in flight, by package#export key: concurrent calls wait for the same one. */
const loadingInstrumentations = new Map<string, Promise<InstrumentationLike | undefined>>();
/** Package#export keys that failed to load or enable: logged once, not tried again. */
const failedInstrumentations = new Set<string>();
/**
 * The live provider each instrumentation (by package#export key) sends its spans to. First
 * wins: a later call leaves it there, until register()'s provider is shut down.
 */
const instrumentationTargets = new Map<string, TracerProvider>();

/**
 * @internal Whether `err` from importing an instrumentation is a module that was not found
 * (MODULE_NOT_FOUND / ERR_MODULE_NOT_FOUND): the package itself, or a module it imports. Like
 * OpenTelemetry Python's loader, which treats a ModuleNotFoundError as a library that is not
 * installed whichever module it names, this is a debug message, not an error.
 */
export function isNotInstalled(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function instrumentationKey(spec: AutoInstrumentationSpec): string {
  return `${spec.packageName}#${spec.exportName}`;
}

/**
 * An installed instrumentation that failed to load or to instrument: an error, once per process,
 * with the error (and its stack) when there is one. The levels follow OpenTelemetry's
 * auto-instrumentation: a library that is not installed is a debug message, a failure an error.
 */
function instrumentationFailed(spec: AutoInstrumentationSpec, reason: string, error?: unknown): void {
  // Called once per package: autoInstrument() skips one that failed, and concurrent calls
  // share one load.
  failedInstrumentations.add(instrumentationKey(spec));
  const message =
    `[opensearch-genai-observability-sdk-ts] register(): Skipped instrumentor ${spec.packageName}: ${reason}. ` +
    `This SDK supports ${spec.packageName} ${spec.supported} (OpenTelemetry JS API 1.9). ` +
    `Install a supported version, or pass autoInstrument: false and register it yourself.`;
  if (error instanceof Error) console.error(message, error);
  else console.error(message);
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The `register({ autoInstrument })` option that turns `spec` off, for warnings. */
function offOption(spec: AutoInstrumentationSpec): string {
  if (spec.packageName === OPENAI_INSTRUMENTATION.packageName) return "autoInstrument: { openai: false }";
  if (spec.packageName === AWS_SDK_INSTRUMENTATION.packageName) return "autoInstrument: { awsSdk: false }";
  return "autoInstrument: false";
}

/** A function wrapped by shimmer (what `isWrapped()` of `@opentelemetry/instrumentation` checks). */
function isShimmerWrapped(value: unknown): value is object {
  return typeof value === "function" && (value as { __wrapped?: unknown }).__wrapped === true;
}

type WrapFn = (nodule: Record<PropertyKey, unknown>, name: PropertyKey, wrapper: unknown) => unknown;
type UnwrapFn = (nodule: Record<PropertyKey, unknown>, name: PropertyKey) => unknown;

/**
 * Make `instrumentation` leave a function another instrumentation already wrapped (for example
 * an OpenAIInstrumentation the app registered itself, with its own provider and config) as is,
 * with one warning, instead of the InstrumentationBase default of unwrapping it and wrapping it
 * again. It also never unwraps a wrapper that is not its own.
 */
function keepForeignWraps(instrumentation: object, spec: AutoInstrumentationSpec): void {
  const host = instrumentation as { _wrap?: WrapFn; _unwrap?: UnwrapFn };
  const wrap = host._wrap;
  const unwrap = host._unwrap;
  if (typeof wrap !== "function" || typeof unwrap !== "function") return;
  const own = new WeakSet<object>();
  let warned = false;
  const foreign = (nodule: Record<PropertyKey, unknown> | undefined, name: PropertyKey): boolean => {
    const current = nodule?.[name];
    return isShimmerWrapped(current) && !own.has(current);
  };
  host._wrap = (nodule, name, wrapper) => {
    if (foreign(nodule, name)) {
      if (!warned) {
        warned = true;
        console.warn(
          `[opensearch-genai-observability-sdk-ts] register(): ${spec.packageName} found ${String(name)}() ` +
            `already instrumented (for example by an ${spec.exportName} the app registered itself), so ` +
            `register() leaves it to that instrumentation, its provider and its config. ` +
            `Pass ${offOption(spec)} to silence this warning.`,
        );
      }
      return undefined;
    }
    const wrapped = wrap.call(instrumentation, nodule, name, wrapper);
    if (typeof wrapped === "function") own.add(wrapped);
    return wrapped;
  };
  host._unwrap = (nodule, name) => {
    if (foreign(nodule, name)) return undefined;
    return unwrap.call(instrumentation, nodule, name);
  };
}

async function loadInstrumentation(spec: AutoInstrumentationSpec): Promise<InstrumentationLike | undefined> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(spec.packageName)) as Record<string, unknown>;
  } catch (err) {
    if (isNotInstalled(err)) {
      diag.debug(`Skipped instrumentor ${spec.packageName}: library not importable (${reasonOf(err)})`);
    } else {
      instrumentationFailed(spec, `failed to load: ${reasonOf(err)}`, err);
    }
    return undefined;
  }
  const Ctor = mod[spec.exportName] ?? (mod.default as Record<string, unknown> | undefined)?.[spec.exportName];
  if (typeof Ctor !== "function") {
    instrumentationFailed(spec, `failed to load: it has no ${spec.exportName} export`);
    return undefined;
  }
  try {
    const instrumentation = new (Ctor as new () => InstrumentationLike)();
    keepForeignWraps(instrumentation, spec);
    return instrumentation;
  } catch (err) {
    instrumentationFailed(spec, `failed to load: ${reasonOf(err)}`, err);
    return undefined;
  }
}

/**
 * Turn on each installed instrumentation of `specs` (default
 * AUTO_INSTRUMENTATIONS) and point it at `provider`. A package that is not
 * installed is skipped with a debug message (OTel `diag`); one that fails to load
 * (for example a release built for a newer `@opentelemetry/api`) or to instrument
 * logs an error once per process, with the error, naming the supported versions,
 * and never throws. Each package is instantiated once per process, and the first
 * call wins: while the provider it sends to is live (a register() provider not shut
 * down), a later call leaves it there and logs "Already instrumented: <package>" at
 * debug. Returns the package names that are on.
 *
 * Patching happens when the instrumented library is loaded, so this must run
 * before the library is imported (see https://github.com/opensearch-project/genai-observability-sdk-ts/blob/main/docs/configuration.md#load-order).
 */
export async function autoInstrument(
  provider: TracerProvider,
  specs: readonly AutoInstrumentationSpec[] = AUTO_INSTRUMENTATIONS,
): Promise<string[]> {
  const enabled: string[] = [];
  for (const spec of specs) {
    const key = instrumentationKey(spec);
    if (failedInstrumentations.has(key)) continue;
    let instrumentation = instrumentations.get(key);
    if (!instrumentation) {
      // One load per package, shared by concurrent calls, so they never make two instances.
      let loading = loadingInstrumentations.get(key);
      if (!loading) {
        loading = loadInstrumentation(spec).then((loaded) => {
          if (loaded) instrumentations.set(key, loaded);
          return loaded;
        });
        loadingInstrumentations.set(key, loading);
        // The awaiting callers get a rejection; this cleanup must not leave another unhandled.
        loading.finally(() => loadingInstrumentations.delete(key)).catch(() => {});
      }
      instrumentation = await loading;
      if (!instrumentation) continue;
    }
    // Checked after the load: a concurrent call may have turned it on, or failed to, meanwhile.
    if (failedInstrumentations.has(key)) continue;
    if (instrumentation.isEnabled?.() === true && instrumentationTargets.has(key)) {
      // First wins (OTel Python's BaseInstrumentor is a singleton): it keeps its provider.
      diag.debug(`Already instrumented: ${spec.packageName}`);
      enabled.push(spec.packageName);
      continue;
    }
    try {
      // What registerInstrumentations({ instrumentations, tracerProvider }) does.
      instrumentation.setTracerProvider(provider);
      instrumentationTargets.set(key, provider);
      if (instrumentation.isEnabled?.() !== true) instrumentation.enable();
    } catch (err) {
      // A patch error (an incompatible, already loaded library) must not fail register().
      instrumentations.delete(key);
      instrumentationTargets.delete(key);
      instrumentationFailed(spec, `failed to instrument: ${reasonOf(err)}`, err);
      continue;
    }
    enabled.push(spec.packageName);
  }
  return enabled;
}

/**
 * Set up the OTel traces pipeline and the logs pipeline that carries
 * evaluation events (`gen_ai.evaluation.result`).
 *
 * With `setGlobal` (the default) on Node, also installs
 * `AsyncLocalStorageContextManager` when no global context manager is set, so
 * the active span follows `await` and `enrich()` finds it.
 *
 * Endpoint resolution, per signal (traces and logs). Code options always win
 * over env vars, as in the OTel SDK exporters:
 *
 * 1. `tracesEndpoint` / `logsEndpoint`: full URL, used as-is
 * 2. `endpoint`: base URL, `/v1/<signal>` appended over HTTP, as-is over gRPC
 * 3. OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:
 *    full URL, used as-is
 * 4. OTEL_EXPORTER_OTLP_ENDPOINT: base URL, same rule as `endpoint`
 * 5. `http://localhost:4318` (DEFAULT_BASE_ENDPOINT), same rule; over gRPC
 *    `http://localhost:4317`
 *
 * Throws when a base URL (`endpoint` or OTEL_EXPORTER_OTLP_ENDPOINT) has a
 * path ending in `/v1/traces` or `/v1/logs`, and when only one of
 * `tracesEndpoint` / `logsEndpoint` is passed (`exporter` and `logExporter`
 * stand in for them). There are no port options: the port is part of each URL.
 * Also throws when `sigv4` is set and a signal resolves to gRPC: SigV4 signs
 * OTLP/HTTP only, and OSIS accepts OTLP/HTTP only.
 *
 * Protocol, per signal: `protocol`, else a `grpc://` / `grpcs://` scheme on a
 * URL passed in code, else OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL, else
 * OTEL_EXPORTER_OTLP_PROTOCOL, else the URL scheme, else HTTP.
 *
 * @example
 * // (a) Local OTel Collector or the observability stack: nothing to set.
 * await register();                                   // http://localhost:4318/v1/{traces,logs}
 * await register({ endpoint: "http://localhost:4318" }); // the same
 *
 * // (b) One OSIS or Data Prepper `otlp` source serving
 * // /<pipeline>/v1/traces and /<pipeline>/v1/logs:
 * await register({
 *   endpoint: "https://<host>/<pipeline>",
 *   sigv4: { service: "osis", region: "us-east-1" }, // OSIS only
 * });
 *
 * // (c) Separate trace and logs pipelines (otel_trace_source, otel_logs_source):
 * await register({
 *   tracesEndpoint: "http://data-prepper:21890/v1/traces",
 *   logsEndpoint: "http://data-prepper:21892/v1/logs",
 * });
 */
export async function register(
  options: RegisterOptions = {},
): Promise<BasicTracerProvider> {
  if (options.setGlobal ?? true) {
    const first = activeFirstGlobal();
    if (first !== undefined) {
      // Invalid options still throw, as on a first call.
      validateOptions(options);
      // OpenTelemetry's "first wins": nothing new is built, exported or instrumented.
      if (!warnedSecondRegister) {
        warnedSecondRegister = true;
        console.warn(`[opensearch-genai-observability-sdk-ts] ${SECOND_REGISTER_MESSAGE}`);
      }
      return first;
    }
  }
  assertSignalEndpointsPaired(options);
  if (options.endpoint) assertBaseUrl(options.endpoint, "endpoint");
  // Only the global pipeline sets the agent defaults: a setGlobal: false side pipeline keeps them.
  if (options.setGlobal ?? true) setAgentDefaults(options.agentName, options.agentVersion);

  // Config errors fail at setup.
  sigV4Options(options.sigv4);
  const serviceName =
    options.serviceName ??
    options.projectName ??
    (process.env.OTEL_SERVICE_NAME || undefined) ??
    (process.env.OPENSEARCH_PROJECT || undefined) ??
    "unknown_service";
  const resourceAttrs: Record<string, string> = {
    "service.name": serviceName,
  };
  const serviceVersion = options.serviceVersion || process.env.OTEL_SERVICE_VERSION;
  if (serviceVersion) {
    resourceAttrs["service.version"] = serviceVersion;
  }

  // The OTel default resource (telemetry.sdk.*) under ours, as before (OTel JS 1.x merged it).
  const resource = defaultResource().merge(resourceFromAttributes(resourceAttrs));
  const provider = new BasicTracerProvider({ resource });

  const exporter = await createSpanExporter(options);

  const processor =
    options.batch === false
      ? new SettledSimpleSpanProcessor({ exporter })
      : new BatchSpanProcessor({ exporter });
  // Stamps test.* ids on agent root spans while evaluate() runs a test case.
  installTestCaseProcessor(provider);
  // Copies propagateAttributes() attributes (and, opted in, accepted baggage entries) onto spans.
  provider.addSpanProcessor(new PropagatedAttributesProcessor(options.baggageKeyPredicate));
  // A user's exporter may be written for OTel JS 1.x spans: its spans also get the 1.x field names.
  if (options.exporter) provider.addSpanProcessor(new LegacySpanFieldsProcessor());
  provider.addSpanProcessor(processor);

  const setGlobal = options.setGlobal ?? true;
  if (setGlobal) {
    ensureContextManager();
    provider.register();
    // OTel keeps a global it already has (an app's NodeSDK, say): remember ours only when set.
    if (globalTracerDelegate() === provider) firstGlobal = new WeakRef(provider);
  }

  const loggerProvider = await setupLogs(
    options,
    resourceAttrs,
    setGlobal,
  );
  if (loggerProvider) {
    chainLoggerProvider(provider, loggerProvider);
  }

  // Once shut down, the provider no longer holds the instrumentations: the next register() takes them.
  const shutdownProvider = provider.shutdown.bind(provider);
  provider.shutdown = async () => {
    for (const [key, target] of instrumentationTargets) {
      if (target === provider) instrumentationTargets.delete(key);
    }
    // A shut-down provider is no first setup: the next register() builds a new one. Our global
    // is removed too (as the logs pipeline's is), so that one can become the global.
    if (firstGlobal?.deref() === provider) {
      firstGlobal = undefined;
      if (globalTracerDelegate() === provider) trace.disable();
    }
    await shutdownProvider();
  };

  const specs = instrumentationsFor(options.autoInstrument);
  if (specs.length > 0) {
    try {
      // The process-wide instrumentations stay with the live pipeline that turned them on
      // first, also a setGlobal: false one.
      await autoInstrument(provider, specs);
    } catch (err) {
      // autoInstrument() logs per package; this only guards register() itself.
      console.error(
        `[opensearch-genai-observability-sdk-ts] register(): auto-instrumentation failed and was skipped: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return provider;
}
