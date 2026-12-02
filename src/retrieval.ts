// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { readFileSync } from 'node:fs';
import { AGENT_ROOT_ATTRIBUTE } from './enrich.js';
import { resolveRegion } from './exporters.js';
import { EVALUATION_RESULT_EVENT } from './score.js';

/**
 * `listRootSpans()` lists a trace by its agent root: a parentless span of an agent operation
 * (`invoke_agent`, `invoke_workflow`, `create_agent`), or a span marked `derived.gen_ai.is_root`
 * (by Data Prepper, an SDK or the user) that is an agent operation or has no operation, for
 * example the agent span below an HTTP server span. A judge's own `chat` span is never an agent
 * root, also when Data Prepper marks it.
 */
const AI_ROOT_FIELD = `attributes.${AGENT_ROOT_ATTRIBUTE}`;
const OPERATION_FIELD = 'attributes.gen_ai.operation.name';
const AGENT_NAME_FIELD = 'attributes.gen_ai.agent.name';
/** `test.suite.run.id`, stamped on the agent root spans of `evaluate()` and `Benchmark.case()`. */
const TEST_RUN_FIELD = 'attributes.test.suite.run.id';
const AGENT_OPERATIONS = ['invoke_agent', 'invoke_workflow', 'create_agent'];
const CONVERSATION_FIELD = 'attributes.gen_ai.conversation.id';
/** Conversation id attribute names written by older SDK versions. */
const LEGACY_CONVERSATION_FIELDS = ['attributes.conversation_id', 'attributes.gen_ai.conversation_id'];
const EVALUATOR_NAME_FIELD = 'attributes.opensearch.gen_ai.evaluation.evaluator.name';
const EVALUATION_NAME_FIELD = 'attributes.gen_ai.evaluation.name';
const TRACE_ID_FIELD = 'traceId';
/** The time of an evaluation result event (Data Prepper copies the OTel time into it). */
const RESULT_TIME_FIELD = '@timestamp';
const SERVICE_FIELD = 'serviceName';

/**
 * One name or a list of names, without duplicates or blank ones, in order: a list that is
 * empty then is no filter (the rule of the Python SDK).
 */
function namesOf(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const items = (Array.isArray(value) ? value : [value]).map(String);
  return [...new Set(items)].filter((n) => n.trim() !== '');
}

/** Logged once per process when `listRootSpans()` finds nothing. */
export const ROOT_RULE_HINT =
  'listRootSpans() found no agent roots. A root is a span without a parent whose ' +
  'gen_ai.operation.name is invoke_agent, invoke_workflow or create_agent, or a span marked ' +
  'derived.gen_ai.is_root that is not an LLM or tool call. ' +
  "Call markAgentRoot() in the agent's span, or trace the agent with observe({ op: Op.INVOKE_AGENT }).";
let rootHintLogged = false;

function logRootHintOnce(): void {
  if (rootHintLogged) return;
  rootHintLogged = true;
  console.info(ROOT_RULE_HINT);
}

/** For tests: log the no-roots hint again. */
export function resetRootHint(): void {
  rootHintLogged = false;
}

/**
 * A parentless span of an agent operation, or a marked span that is an agent operation or has
 * no operation (not a marked `chat`, tool or other model call).
 */
function agentRootQuery(): Record<string, unknown> {
  return {
    bool: {
      should: [
        {
          bool: {
            filter: [
              { term: { parentSpanId: '' } },
              { terms: { [OPERATION_FIELD]: AGENT_OPERATIONS } },
            ],
          },
        },
        {
          bool: {
            filter: [{ term: { [AI_ROOT_FIELD]: true } }],
            should: [
              { terms: { [OPERATION_FIELD]: AGENT_OPERATIONS } },
              { bool: { must_not: [{ exists: { field: OPERATION_FIELD } }] } },
            ],
            minimum_should_match: 1,
          },
        },
      ],
      minimum_should_match: 1,
    },
  };
}

/** Upper bound on the traces `getTraces()` collects for one conversation. */
export const DEFAULT_MAX_CONVERSATION_TRACES = 1000;

type SearchFn = (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;

function responseBody(response: Record<string, unknown>): Record<string, unknown> {
  return (response['body'] as Record<string, unknown>) ?? response;
}

export interface Message {
  role: string;
  content: string;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  startTime: string;
  endTime: string;
  operationName: string;
  agentName: string;
  /** `gen_ai.agent.version`; empty when the span has none. */
  agentVersion: string;
  model: string;
  inputMessages: Message[];
  outputMessages: Message[];
  toolName: string;
  toolCallArguments: string;
  toolCallResult: string;
  inputTokens: number;
  outputTokens: number;
  raw: Record<string, unknown>;
}

export interface TraceRecord {
  traceId: string;
  spans: SpanRecord[];
}

export interface SessionRecord {
  sessionId: string;
  traces: TraceRecord[];
  truncated: boolean;
}

/**
 * Parse GenAI semantic convention message format.
 * Handles JSON strings, arrays of message objects, or null.
 */
export function parseMessages(raw: string | unknown[] | null): Message[] {
  if (raw == null) return [];

  if (typeof raw === 'string' && raw.length === 0) return [];

  let items: unknown[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  } else {
    items = raw;
  }

  const messages: Message[] = [];
  for (const item of items) {
    if (item == null || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const role = String(obj['role'] ?? 'unknown');

    // GenAI semconv format: { role, parts: [{ type: "text", content: "..." }] }
    const parts = obj['parts'];
    if (Array.isArray(parts)) {
      const textParts = parts
        .filter((p: unknown) => p && typeof p === 'object' && (p as Record<string, unknown>)['type'] === 'text')
        .map((p: unknown) => String((p as Record<string, unknown>)['content'] ?? ''));
      if (textParts.length > 0) {
        messages.push({ role, content: textParts.join('\n') });
      }
    } else if (obj['content'] !== undefined) {
      // Simple format: { role, content }
      messages.push({ role, content: String(obj['content']) });
    }
  }
  return messages;
}

/**
 * Extract input/output messages from an OpenSearch span document.
 * Tries span events first (gen_ai.content.prompt / gen_ai.content.completion),
 * then falls back to span attributes.
 */
export function extractMessagesFromDoc(doc: Record<string, unknown>): {
  inputMessages: Message[];
  outputMessages: Message[];
} {
  const attrs =
    (doc['attributes'] as Record<string, unknown> | undefined) ?? {};
  const events = (doc['events'] as unknown[] | undefined) ?? [];

  let inputMessages: Message[] = [];
  let outputMessages: Message[] = [];

  // Try events first (latest GenAI conventions)
  for (const evt of events) {
    if (evt == null || typeof evt !== 'object') continue;
    const event = evt as Record<string, unknown>;
    const eventAttrs =
      (event['attributes'] as Record<string, unknown> | undefined) ?? {};

    if (inputMessages.length === 0 && eventAttrs['gen_ai.input.messages']) {
      inputMessages = parseMessages(eventAttrs['gen_ai.input.messages'] as string | unknown[] | null);
    }
    if (outputMessages.length === 0 && eventAttrs['gen_ai.output.messages']) {
      outputMessages = parseMessages(eventAttrs['gen_ai.output.messages'] as string | unknown[] | null);
    }
  }

  // Fall back to span attributes
  if (inputMessages.length === 0) {
    inputMessages = parseMessages(attrs['gen_ai.input.messages'] as string | unknown[] | null);
  }
  if (outputMessages.length === 0) {
    outputMessages = parseMessages(attrs['gen_ai.output.messages'] as string | unknown[] | null);
  }

  return { inputMessages, outputMessages };
}

/**
 * Convert a raw OpenSearch span document into a SpanRecord.
 */
export function mapSpanDoc(doc: Record<string, unknown>): SpanRecord {
  const attrs =
    (doc['attributes'] as Record<string, unknown> | undefined) ?? {};
  const { inputMessages, outputMessages } = extractMessagesFromDoc(doc);

  return {
    traceId: String(doc['traceId'] ?? doc['trace_id'] ?? ''),
    spanId: String(doc['spanId'] ?? doc['span_id'] ?? ''),
    parentSpanId: String(
      doc['parentSpanId'] ?? doc['parent_span_id'] ?? '',
    ),
    name: String(doc['name'] ?? ''),
    startTime: String(doc['startTime'] ?? doc['start_time'] ?? ''),
    endTime: String(doc['endTime'] ?? doc['end_time'] ?? ''),
    operationName: String(attrs['gen_ai.operation.name'] ?? ''),
    agentName: String(attrs['gen_ai.agent.name'] ?? ''),
    agentVersion: String(attrs['gen_ai.agent.version'] ?? ''),
    model: String(
      attrs['gen_ai.response.model'] ??
        attrs['gen_ai.request.model'] ??
        '',
    ),
    inputMessages,
    outputMessages,
    toolName: String(attrs['gen_ai.tool.name'] ?? ''),
    toolCallArguments: String(attrs['gen_ai.tool.call.arguments'] ?? ''),
    toolCallResult: String(attrs['gen_ai.tool.call.result'] ?? ''),
    inputTokens: Number(attrs['gen_ai.usage.input_tokens'] ?? 0),
    outputTokens: Number(attrs['gen_ai.usage.output_tokens'] ?? 0),
    raw: doc,
  };
}


// ---------------------------------------------------------------------------
// Options and client
// ---------------------------------------------------------------------------

/** AWS credentials for SigV4 signing (the shape `@aws-sdk/credential-providers` returns). */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** When the credentials expire; the signer fetches new ones before then. */
  expiration?: Date;
}

/** SigV4 signing of the retriever's requests, for Amazon OpenSearch Service and Serverless. */
export interface RetrieverSigV4Auth {
  type: 'awsSigV4';
  /** AWS region. Default: AWS_DEFAULT_REGION, else AWS_REGION. */
  region?: string;
  /**
   * Service to sign for: `aoss` for OpenSearch Serverless, `es` for OpenSearch Service.
   * Default: `aoss` when the host ends in `.aoss.amazonaws.com`, else `es`.
   */
  service?: 'es' | 'aoss';
  /**
   * Credentials, or a function returning them (called again when they expire). Default: the
   * AWS SDK's default chain, `fromNodeProviderChain()` from `@aws-sdk/credential-providers`
   * (environment, shared config and SSO, web identity, ECS and EC2 roles).
   */
  credentials?: AwsCredentials | (() => Promise<AwsCredentials>);
}

/** `"ppl"` (default): `POST /_plugins/_ppl`. `"dsl"`: the `_search` API, for clusters without the SQL/PPL plugin. */
export type QueryLanguage = 'dsl' | 'ppl';
const QUERY_LANGUAGES: readonly QueryLanguage[] = ['dsl', 'ppl'];

export interface OpenSearchTraceRetrieverOptions {
  /** OpenSearch URL. Default `https://localhost:9200`. */
  host?: string;
  /** Index pattern for span data. Default `otel-v1-apm-span-*`. */
  index?: string;
  /**
   * Index pattern for evaluation results (`gen_ai.evaluation.result` events
   * routed by Data Prepper). Default `otel-v1-genai-evaluation*`.
   */
  evaluationIndex?: string;
  /**
   * Basic auth (`{ username, password }`), or SigV4: `'awsSigV4'` with the defaults of
   * `RetrieverSigV4Auth`, or a `RetrieverSigV4Auth` to set the region, service or credentials.
   */
  auth?: { username: string; password: string } | 'awsSigV4' | RetrieverSigV4Auth;
  /** Verify the server's TLS certificate. Default true. */
  verifyCerts?: boolean;
  /**
   * Milliseconds to wait for each request (the client's `requestTimeout`). Must be greater
   * than 0. Default: the client's, 30000. Raise it for a backend that can be slow to answer,
   * such as an OpenSearch Serverless collection that is scaling up.
   */
  requestTimeout?: number;
  /** Retries per request on a connection error or timeout. 0 or more. Default: the client's, 3. */
  maxRetries?: number;
  /**
   * Other options of the `@opensearch-project/opensearch` `Client`, for example
   * `{ compression: 'gzip' }`. `node`, `nodes`, `ssl`, `auth`, `requestTimeout`, `maxRetries`,
   * `Connection` and `Transport` are set from the options above and cannot be given here.
   */
  clientOptions?: Record<string, unknown>;
  /**
   * An `@opensearch-project/opensearch` `Client` to use as is, for full control. When given,
   * `host`, `auth`, `verifyCerts`, `requestTimeout`, `maxRetries` and `clientOptions` cannot be
   * set: configure them on the client.
   */
  client?: unknown;
  /**
   * How the retriever reads: `"ppl"` (default) through `POST /_plugins/_ppl`, the query
   * language of the Agent Traces and Evaluations pages, which every backend serves (also
   * OpenSearch domains on the optimized engine); or `"dsl"` through `_search`, for a cluster
   * without the SQL/PPL plugin. Both return the same records.
   */
  queryLanguage?: QueryLanguage;
  /**
   * Retry a request that timed out (`requestTimeout`), up to `maxRetries` times. Default true,
   * as the client does. Pass false to fail at the first timeout, for example when a slow query
   * would only time out again; connection errors are still retried.
   */
  retryOnTimeout?: boolean;
  /**
   * Rows per request when a read is paged: spans, roots and trace ids are read `pageSize` at a
   * time (also bounded by the cluster's PPL row cap, `plugins.query.size_limit`) until the
   * call's limit is reached. A positive integer, at most 10000. Default 1000.
   */
  pageSize?: number;
  /**
   * Headers sent with every request, for bearer tokens (JWT, OIDC), API keys or a proxy's
   * auth header: an object, or a function returning one (or a Promise of one), called for
   * every request so a short-lived token can be refreshed. An `Authorization` header cannot be
   * combined with `auth` (basic or SigV4); with SigV4 the other headers are signed too.
   */
  headers?: RetrieverHeaders;
  /** Path of a PEM file of CA certificates that verify the server's certificate (a private CA). */
  caCerts?: string;
  /** Path of a PEM client certificate, for TLS client authentication (mTLS). With `clientKey`. */
  clientCert?: string;
  /** Path of the PEM private key of `clientCert`. */
  clientKey?: string;
}

/** Request headers: an object, or a function returning one per request (see `headers`). */
export type RetrieverHeaders =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

/** @internal Client options the retriever sets itself (see `clientOptions`). */
export const RESERVED_CLIENT_OPTIONS: readonly string[] = [
  'node',
  'nodes',
  'ssl',
  'auth',
  'requestTimeout',
  'maxRetries',
  'Connection',
  'Transport',
  'headers',
];

/** Options that configure the client the retriever builds: not allowed with `client`. */
const CONNECTION_OPTIONS = [
  'host',
  'auth',
  'verifyCerts',
  'requestTimeout',
  'maxRetries',
  'retryOnTimeout',
  'clientOptions',
  'headers',
  'caCerts',
  'clientCert',
  'clientKey',
] as const;

const DEFAULT_HOST = 'https://localhost:9200';
/** @internal The error of a PPL read on a cluster without the SQL/PPL plugin (the same in both SDKs). */
export const MISSING_PPL_MESSAGE =
  "OpenSearch has no PPL endpoint (/_plugins/_ppl). Install the SQL plugin, or pass queryLanguage: 'dsl'";

/** @internal The error when the AWS SDK's default chain finds no credentials (the same in both SDKs). */
export const NO_CREDENTIALS_MESSAGE =
  'No AWS credentials found. Configure credentials via environment variables ' +
  '(AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY), ~/.aws/credentials, or an IAM role.';

/** The client's default `maxRetries`. */
const CLIENT_MAX_RETRIES = 3;

/** @internal The SigV4 service of a host: `aoss` for OpenSearch Serverless, else `es`. */
export function sigV4ServiceForHost(host: string): 'es' | 'aoss' {
  let hostname: string;
  try {
    hostname = new URL(host).hostname;
  } catch {
    hostname = host;
  }
  return /\.aoss\.amazonaws\.com\.?$/i.test(hostname) ? 'aoss' : 'es';
}

function sigV4Of(auth: OpenSearchTraceRetrieverOptions['auth']): RetrieverSigV4Auth | undefined {
  if (auth === 'awsSigV4') return { type: 'awsSigV4' };
  if (auth && typeof auth === 'object' && 'type' in auth && auth.type === 'awsSigV4') return auth;
  return undefined;
}

/** Throw for options that cannot be used, before anything is created. */
function checkOptions(options: OpenSearchTraceRetrieverOptions): void {
  const { pageSize } = options;
  if (pageSize !== undefined && !(Number.isInteger(pageSize) && pageSize > 0 && pageSize <= MAX_ROWS_PER_CALL)) {
    throw new Error(`pageSize must be an integer from 1 to ${MAX_ROWS_PER_CALL}; got ${String(pageSize)}`);
  }
  const language = options.queryLanguage;
  if (language !== undefined && !QUERY_LANGUAGES.includes(language)) {
    throw new Error(`queryLanguage must be one of ${QUERY_LANGUAGES.join(', ')}; got ${JSON.stringify(language)}`);
  }
  if (options.client !== undefined) {
    const conflicts = CONNECTION_OPTIONS.filter((key) => options[key] !== undefined);
    if (conflicts.length > 0) {
      throw new Error(
        `OpenSearchTraceRetriever({ client }) uses the client as is; set ${conflicts.join(', ')} on the client instead`,
      );
    }
    if (options.client === null || typeof options.client !== 'object') {
      throw new Error('client must be an @opensearch-project/opensearch Client');
    }
    return;
  }
  const { requestTimeout, maxRetries, clientOptions, auth } = options;
  if (requestTimeout !== undefined && !(typeof requestTimeout === 'number' && requestTimeout > 0 && requestTimeout !== Infinity)) {
    throw new Error(`requestTimeout must be a number of milliseconds greater than 0; got ${String(requestTimeout)}`);
  }
  if (maxRetries !== undefined && !(Number.isInteger(maxRetries) && maxRetries >= 0)) {
    throw new Error(`maxRetries must be an integer, 0 or more; got ${String(maxRetries)}`);
  }
  if (options.retryOnTimeout !== undefined && typeof options.retryOnTimeout !== 'boolean') {
    throw new Error(`retryOnTimeout must be a boolean; got ${String(options.retryOnTimeout)}`);
  }
  if (clientOptions !== undefined) {
    if (clientOptions === null || typeof clientOptions !== 'object' || Array.isArray(clientOptions)) {
      throw new Error('clientOptions must be an object');
    }
    const reserved = Object.keys(clientOptions).filter((key) => RESERVED_CLIENT_OPTIONS.includes(key));
    if (reserved.length > 0) {
      throw new Error(
        `clientOptions cannot set ${reserved.join(', ')}; use the OpenSearchTraceRetriever option of the same purpose instead`,
      );
    }
  }
  checkTls(options);
  if (typeof options.headers !== 'function' && options.headers !== undefined) {
    checkHeaders(options.headers, auth);
  }
  if (auth !== undefined && typeof auth === 'object' && auth !== null && 'type' in auth) {
    if (auth.type !== 'awsSigV4') {
      throw new Error(`auth.type must be "awsSigV4"; got ${JSON.stringify(auth.type)}`);
    }
    if (auth.service !== undefined && auth.service !== 'es' && auth.service !== 'aoss') {
      throw new Error(`auth.service must be "es" or "aoss"; got ${JSON.stringify(auth.service)}`);
    }
  } else if (auth !== undefined && auth !== 'awsSigV4' && !(typeof auth === 'object' && auth !== null && 'username' in auth)) {
    throw new Error('auth must be { username, password }, "awsSigV4" or { type: "awsSigV4", ... }');
  }
}

/** Throw for headers that are not an object of strings, or that set Authorization next to `auth`. */
function checkHeaders(headers: unknown, auth: OpenSearchTraceRetrieverOptions['auth']): asserts headers is Record<string, string> {
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('headers must be an object of string values, or a function returning one');
  }
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw new Error(`headers: the value of ${JSON.stringify(name)} must be a string`);
  }
  if (auth !== undefined && Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')) {
    throw new Error(
      'headers cannot set Authorization together with auth (basic or SigV4): use one authentication method',
    );
  }
}

/** Throw for TLS options that cannot be used together. */
function checkTls(options: OpenSearchTraceRetrieverOptions): void {
  for (const key of ['caCerts', 'clientCert', 'clientKey'] as const) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      throw new Error(`${key} must be the path of a PEM file`);
    }
  }
  if ((options.clientCert === undefined) !== (options.clientKey === undefined)) {
    throw new Error('clientCert and clientKey must be given together');
  }
  if (options.caCerts !== undefined && options.verifyCerts === false) {
    throw new Error('caCerts cannot be combined with verifyCerts: false (a CA is for verifying the server certificate)');
  }
}

/** The contents of a PEM file option, read now, or a clear error. */
function readPem(option: string, path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${option} ${JSON.stringify(path)}: ${(error as Error).message}`, { cause: error });
  }
}

type ClientConstructor = new (opts: Record<string, unknown>) => unknown;
type SignerFactory = (opts: {
  region: string;
  service: 'es' | 'aoss';
  getCredentials: () => Promise<AwsCredentials>;
}) => Record<string, unknown>;

/**
 * @internal The optional dependencies, imported on first use. Replaced in tests to simulate a
 * missing package or another module shape.
 */
export const optionalModules = {
  opensearch: (): Promise<unknown> => import('@opensearch-project/opensearch'),
  opensearchAws: (): Promise<unknown> => import('@opensearch-project/opensearch/aws'),
  credentialProviders: (): Promise<unknown> => import('@aws-sdk/credential-providers'),
};

async function loadClientClass(): Promise<ClientConstructor> {
  try {
    const mod = (await optionalModules.opensearch()) as Record<string, unknown>;
    return mod['Client'] as ClientConstructor;
  } catch {
    throw new Error(
      "Package '@opensearch-project/opensearch' is required for OpenSearchTraceRetriever. " +
        'Install it with: npm install @opensearch-project/opensearch',
    );
  }
}

async function loadSigner(): Promise<SignerFactory> {
  const mod = (await optionalModules.opensearchAws()) as Record<string, unknown>;
  const signer = mod['AwsSigv4Signer'] ?? (mod['default'] as Record<string, unknown> | undefined)?.['AwsSigv4Signer'];
  return signer as SignerFactory;
}

/** The credentials function of a SigV4 config: the given ones, else the AWS SDK's default chain. */
async function credentialsFunction(sigV4: RetrieverSigV4Auth): Promise<() => Promise<AwsCredentials>> {
  const given = sigV4.credentials;
  if (typeof given === 'function') return given;
  if (given) return () => Promise.resolve(given);
  let mod: Record<string, unknown>;
  try {
    mod = (await optionalModules.credentialProviders()) as Record<string, unknown>;
  } catch {
    throw new Error(
      "Package '@aws-sdk/credential-providers' is required for SigV4 auth in OpenSearchTraceRetriever " +
        "(or pass auth.credentials). Install it with: npm install @aws-sdk/credential-providers",
    );
  }
  const fromNodeProviderChain = mod['fromNodeProviderChain'] as () => () => Promise<AwsCredentials>;
  const chain = fromNodeProviderChain();
  return async () => {
    try {
      return await chain();
    } catch (error) {
      throw new Error(NO_CREDENTIALS_MESSAGE, { cause: error });
    }
  };
}

// ---------------------------------------------------------------------------
// PPL
// ---------------------------------------------------------------------------

/** A PPL field name, back-quoted. */
const fld = (field: string) => `\`${field}\``;

/** @internal A PPL string literal. */
export function pplQuote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

const pplIn = (field: string, values: string[]) => `${fld(field)} in (${values.map(pplQuote).join(', ')})`;

/** A PPL timestamp literal (UTC, no zone) for a Date. */
function pplTimestamp(date: Date): string {
  return pplQuote(date.toISOString().replace('T', ' ').replace('Z', ''));
}

/** @internal The most traces, spans or roots one retriever call returns (`maxResults`, `maxSpans`, `maxTraces`, `pageSize`). */
export const MAX_ROWS_PER_CALL = 10000;
/** The most matching spans read to pick the roots of one listRootSpans() call. */
const MAX_CANDIDATES = 100_000;
/** Default rows per request (`pageSize`). */
const DEFAULT_PAGE_SIZE = 1000;
/** DSL span order: earliest first, ties by trace and span id (the PPL key order). */
const SPAN_ORDER = [
  { startTime: { order: 'asc', unmapped_type: 'date' } },
  { traceId: { order: 'asc' } },
  { spanId: { order: 'asc' } },
];
/** DSL order of listRootSpans(): newest first, ties by trace and span id. */
const NEWEST_FIRST = [
  { startTime: { order: 'desc', unmapped_type: 'date' } },
  { traceId: { order: 'desc' } },
  { spanId: { order: 'desc' } },
];

/** A limit option: a positive integer, at most MAX_ROWS_PER_CALL. */
function limitOf(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer; got ${String(value)}`);
  }
  return Math.min(value, MAX_ROWS_PER_CALL);
}

/** Attribute maps of a span document: their keys are attribute names, kept flat as in `_source`. */
const ATTRIBUTE_MAPS = ['attributes', 'resource.attributes', 'instrumentationScope.attributes'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Nested objects as flat dotted keys (`{ gen_ai: { agent: { name } } }` to `gen_ai.agent.name`). */
function flattenInto(target: Record<string, unknown>, value: Record<string, unknown>, prefix = ''): void {
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue;
    if (isPlainObject(v)) flattenInto(target, v, `${prefix}${key}.`);
    else target[`${prefix}${key}`] = v;
  }
}

function objectAt(doc: Record<string, unknown>, path: string[]): Record<string, unknown> {
  let current = doc;
  for (const part of path) {
    const next = current[part];
    if (isPlainObject(next)) {
      current = next;
    } else {
      const created: Record<string, unknown> = {};
      current[part] = created;
      current = created;
    }
  }
  return current;
}

/** @internal A PPL timestamp (`2026-10-30 23:27:07.09215`, UTC) as the ISO form of `_source`. */
export function pplTimeToIso(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(value);
  if (!m) return value;
  // PPL trims trailing zeros (`.87`); `_source` has 3, 6 or 9 digits (`.870`), as Data Prepper writes them.
  const fraction = m[3] ? `.${m[3].padEnd(Math.ceil(m[3].length / 3) * 3, '0')}` : '';
  return `${m[1]}T${m[2]}${fraction}Z`;
}

/** Span event attributes as flat keys, like `_source`. */
function normalizeEvents(events: unknown): unknown {
  if (!Array.isArray(events)) return events;
  return events.map((event) => {
    if (!isPlainObject(event) || !isPlainObject(event['attributes'])) return event;
    const attributes: Record<string, unknown> = {};
    flattenInto(attributes, event['attributes']);
    return { ...event, attributes };
  });
}

/** Set one PPL column on a document (see `pplRowToDoc`). */
function setColumn(doc: Record<string, unknown>, path: string, value: unknown): void {
  if (value === null || value === undefined) return;
  const map = ATTRIBUTE_MAPS.find((m) => path === m || path.startsWith(`${m}.`));
  if (map) {
    const target = objectAt(doc, map.split('.'));
    const key = path === map ? '' : `${path.slice(map.length + 1)}`;
    if (isPlainObject(value)) flattenInto(target, value, key ? `${key}.` : '');
    else if (key) target[key] = value;
    return;
  }
  // A struct holding an attribute map (`resource`): its members are set one by one.
  if (isPlainObject(value) && ATTRIBUTE_MAPS.some((m) => m.startsWith(`${path}.`))) {
    for (const [key, v] of Object.entries(value)) setColumn(doc, `${path}.${key}`, v);
    return;
  }
  const parts = path.split('.');
  const leaf = parts.pop() as string;
  objectAt(doc, parts)[leaf] = path === 'events' ? normalizeEvents(value) : value;
}

/**
 * @internal A PPL result row as a span document of the same shape as its `_source`: attribute maps keep
 * flat keys (`attributes['gen_ai.agent.name']`, `resource.attributes['service.name']`), other
 * dotted columns nest, null columns (fields the document does not have) are left out, and
 * timestamps are ISO strings.
 */
export function pplRowToDoc(
  schema: Array<{ name: string; type?: string }>,
  row: unknown[],
): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  schema.forEach(({ name, type }, i) => {
    setColumn(doc, name, type === 'timestamp' ? pplTimeToIso(row[i]) : row[i]);
  });
  return doc;
}

/** The column a PPL read sorts and pages on: a timestamp cast to a string (see `_pplKeyset`). */
const PPL_KEY = 'sdk_page_key';

/**
 * The PPL condition for the rows after `row` in the order of `keys`:
 * `k1 > v1 or (k1 = v1 and (k2 > v2 or ...))`, with `<` for a descending key.
 */
function keysetAfter(keys: Array<{ field: string; desc?: boolean }>, row: Record<string, unknown>): string {
  const [first, ...rest] = keys;
  const value = pplQuote(String(row[first.field] ?? ''));
  const after = `${first.field} ${first.desc ? '<' : '>'} ${value}`;
  return rest.length === 0 ? after : `(${after} or (${first.field} = ${value} and ${keysetAfter(rest, row)}))`;
}

/**
 * A timestamp (`_source` ISO or PPL form) as a string that sorts like the time, to the
 * nanosecond: `2026-01-01 00:00:00.870000000`.
 */
function timeKey(value: unknown): string {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(String(value ?? ''));
  return m ? `${m[1]} ${m[2]}.${(m[3] ?? '').padEnd(9, '0')}` : String(value ?? '');
}

function compareDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

interface PplResult {
  schema: Array<{ name: string; type?: string }>;
  datarows: unknown[][];
}

function pplRows(result: PplResult): Record<string, unknown>[] {
  return (result.datarows ?? []).map((row) => pplRowToDoc(result.schema ?? [], row));
}

/** Text of an error and of the response body it carries, for classifying PPL errors. */
function errorText(error: unknown): string {
  const e = error as { message?: unknown; meta?: { body?: unknown } };
  const body = e?.meta?.body;
  return `${String(e?.message ?? error)} ${typeof body === 'string' ? body : JSON.stringify(body ?? '')}`;
}

function statusOf(error: unknown): number | undefined {
  return (error as { meta?: { statusCode?: number } })?.meta?.statusCode;
}

/** The index (pattern) does not exist, or matches no index. */
function isMissingIndexError(error: unknown): boolean {
  return /index_not_found|no such index|IndexNotFoundException/i.test(errorText(error));
}

/**
 * The cluster has no PPL endpoint: OpenSearch answers `no handler found for uri
 * [/_plugins/_ppl]` (400 or 405), a proxy or a service without the route answers 404.
 */
function isMissingPplError(error: unknown): boolean {
  const status = statusOf(error);
  if (status === undefined || ![400, 404, 405].includes(status)) return false;
  const text = errorText(error);
  if (/no handler found for uri/i.test(text)) return true;
  // A 404 that is not about an index (a missing index is an empty answer).
  return status === 404 && !isMissingIndexError(error);
}

/** PPL rejected a query that names a field the index does not map. */
function isUnknownFieldError(error: unknown): boolean {
  return (
    statusOf(error) === 400 &&
    /FIELD_NOT_FOUND|can't resolve symbol|field \[[^\]]*\] not found/i.test(errorText(error))
  );
}

/** How long a field found unmapped is remembered before it is checked again. */
const UNMAPPED_RECHECK_MS = 60_000;

// ---------------------------------------------------------------------------
// Retriever
// ---------------------------------------------------------------------------

/**
 * A time range on span start (or, for findEvaluatedTraceIds(), result) times: `startTime`
 * inclusive, `endTime` exclusive. Either may be left out; `startTime` must be before `endTime`.
 */
export interface TimeRange {
  startTime?: Date;
  endTime?: Date;
}

/**
 * The time window listRootSpans() and getSpans() use when neither `startTime` nor `endTime` is
 * given: the last 15 minutes, in milliseconds back from now (undefined would be all time). Reads
 * by id (getTrace, getSession, findEvaluatedTraceIds) have no default window.
 */
export const DEFAULT_TIME_WINDOW_MS: number | undefined = 15 * 60 * 1000;

export type ListRootSpansOptions = TimeRange & {
  /** Only spans of these services (the span index's `serviceName`). */
  services?: string[];
  /**
   * @deprecated Use `startTime`. Only traces with an agent root started at or after this time.
   * Cannot be combined with `startTime`.
   */
  since?: Date;
  /** Maximum number of traces (root spans) to return. Default 50. */
  maxResults?: number;
  /** Only roots of this agent, or of these agents (`gen_ai.agent.name` of the root span). */
  agentName?: string | string[];
  /**
   * Leave out roots that carry `test.suite.run.id`: the agent runs of offline evaluations
   * (`evaluate()`, `Benchmark.case()`). Default true. Pass false to list them too.
   */
  excludeTestRuns?: boolean;
};

/** Options of getSpans(). */
export interface GetSpansOptions extends TimeRange {
  /** Only spans of this trace. */
  traceId?: string;
  /**
   * Only spans that carry this session id (`gen_ai.conversation.id`, or the attribute older SDKs
   * wrote). For every span of the session's traces, use getSession().
   */
  sessionId?: string;
  /** Only spans of these services (`serviceName`). */
  services?: string[];
  /** Only spans of this agent, or of these agents (`gen_ai.agent.name`). */
  agentName?: string | string[];
  /** Only spans of this operation, or of these operations (`gen_ai.operation.name`). */
  operationName?: string | string[];
  /** Maximum number of spans. A positive integer, at most 10000. Default 1000. */
  maxResults?: number;
  /** Leave out spans that carry `test.suite.run.id` (the root spans of offline runs). Default false. */
  excludeTestRuns?: boolean;
}

/** Options of getTrace(). */
export interface GetTraceOptions extends TimeRange {
  /** Maximum number of spans. A positive integer, at most 10000. Default 10000. */
  maxSpans?: number;
}

/** Options of getSession(). */
export interface GetSessionOptions extends TimeRange {
  /** Maximum number of spans, over all traces. A positive integer, at most 10000. Default 10000. */
  maxSpans?: number;
  /** Maximum number of traces. A positive integer, at most 10000. Default 1000. */
  maxTraces?: number;
}

/** What spans to read (see `_spanDocs`). */
interface SpanQuery {
  traceIds?: string[];
  sessionId?: string;
  services?: string[];
  agents?: string[];
  operations?: string[];
  range: TimeRange;
  excludeTestRuns?: boolean;
}

/**
 * The name filters of a span query and the span fields they match, in one place: the DSL and
 * PPL readers, getSpans() and listRootSpans() all use this list.
 */
const SPAN_FILTERS = [
  { key: 'services', field: SERVICE_FIELD },
  { key: 'agents', field: AGENT_NAME_FIELD },
  { key: 'operations', field: OPERATION_FIELD },
] as const;

/** The DSL filter and must_not clauses of a span query. */
function dslFilters(q: SpanQuery): { filter: Record<string, unknown>[]; mustNot: Record<string, unknown>[] } {
  const filter: Record<string, unknown>[] = [];
  if (q.traceIds) {
    filter.push(q.traceIds.length === 1 ? { term: { traceId: q.traceIds[0] } } : { terms: { traceId: q.traceIds } });
  }
  if (q.sessionId !== undefined) {
    filter.push({
      bool: {
        should: [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS].map((field) => ({ term: { [field]: q.sessionId } })),
        minimum_should_match: 1,
      },
    });
  }
  for (const { key, field } of SPAN_FILTERS) {
    const values = q[key];
    if (values?.length) filter.push({ terms: { [field]: values } });
  }
  filter.push(...dslRange('startTime', q.range));
  return { filter, mustNot: q.excludeTestRuns ? [{ exists: { field: TEST_RUN_FIELD } }] : [] };
}

/** Warnings logged once per process. */
const warnedOnce = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  console.warn(message);
}

/** @internal For tests: log the once-per-process warnings again. */
export function resetRetrieverWarnings(): void {
  warnedOnce.clear();
}

function checkDate(name: string, value: unknown): Date | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`${name} must be a valid Date; got ${String(value)}`);
  }
  return value;
}

/** The time range of a read's options: checked, with the default window when none is given. */
function rangeOf(options: TimeRange & { since?: Date }, defaultWindow = false): TimeRange {
  let startTime = checkDate('startTime', options.startTime);
  const since = checkDate('since', options.since);
  const endTime = checkDate('endTime', options.endTime);
  if (since !== undefined) {
    if (startTime !== undefined) throw new Error('pass startTime or since (deprecated), not both');
    warnOnce('since', 'listRootSpans({ since }) is deprecated: pass startTime (the same, inclusive) instead');
    startTime = since;
  }
  if (startTime && endTime && startTime.getTime() >= endTime.getTime()) {
    throw new Error(`startTime must be before endTime; got ${startTime.toISOString()} and ${endTime.toISOString()}`);
  }
  if (defaultWindow && !startTime && !endTime && DEFAULT_TIME_WINDOW_MS !== undefined) {
    return { startTime: new Date(Date.now() - DEFAULT_TIME_WINDOW_MS) };
  }
  return { startTime, endTime };
}

/** DSL range filters of a time range on `field`. */
function dslRange(field: string, range: TimeRange): Record<string, unknown>[] {
  if (!range.startTime && !range.endTime) return [];
  return [
    {
      range: {
        [field]: {
          ...(range.startTime ? { gte: range.startTime.toISOString() } : {}),
          ...(range.endTime ? { lt: range.endTime.toISOString() } : {}),
        },
      },
    },
  ];
}

/**
 * PPL conditions of a time range on `field`. Dates have milliseconds and PPL compares a field
 * with a literal to the millisecond, so the bounds are exact.
 */
function pplRange(field: string, range: TimeRange): string[] {
  // A plain name as is (`startTime`); one with other characters back-quoted (`@timestamp`).
  const name = /^\w+$/.test(field) ? field : fld(field);
  return [
    ...(range.startTime ? [`${name} >= ${pplTimestamp(range.startTime)}`] : []),
    ...(range.endTime ? [`${name} < ${pplTimestamp(range.endTime)}`] : []),
  ];
}

const pplEq = (field: string, values: string[]) =>
  values.length === 1 ? `${fld(field)} = ${pplQuote(values[0])}` : pplIn(field, values);

/** Spans grouped by trace, traces in order of their first span. */
function groupByTrace(docs: Record<string, unknown>[]): TraceRecord[] {
  const traceMap = new Map<string, SpanRecord[]>();
  for (const doc of docs) {
    const span = mapSpanDoc(doc);
    const existing = traceMap.get(span.traceId);
    if (existing) existing.push(span);
    else traceMap.set(span.traceId, [span]);
  }
  return [...traceMap].map(([traceId, spans]) => ({ traceId, spans }));
}

export class OpenSearchTraceRetriever {
  private _clientPromise: Promise<unknown>;
  private _index: string;
  private _evaluationIndex: string;
  private _queryLanguage: QueryLanguage;
  private _pageSize: number;
  /** The `headers` function, called per request. */
  private _headers: (() => Record<string, string> | Promise<Record<string, string>>) | undefined;
  private _auth: OpenSearchTraceRetrieverOptions['auth'];
  /** With `retryOnTimeout: false`: the retries the SDK makes itself (the client makes none). */
  private _ownRetries: number | undefined;
  /** PPL: per index and field, whether the index maps it (see `_mapped`). */
  private _fieldChecks = new Map<string, { present: Promise<boolean>; checkedAt: number }>();

  constructor(options: OpenSearchTraceRetrieverOptions = {}) {
    checkOptions(options);
    this._index = options.index ?? 'otel-v1-apm-span-*';
    this._evaluationIndex = options.evaluationIndex ?? 'otel-v1-genai-evaluation*';
    this._queryLanguage = options.queryLanguage ?? 'ppl';
    this._pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this._ownRetries = options.retryOnTimeout === false ? options.maxRetries ?? CLIENT_MAX_RETRIES : undefined;

    if (options.client !== undefined) {
      this._clientPromise = Promise.resolve(options.client);
      return;
    }
    const host = options.host ?? DEFAULT_HOST;
    // Read now, so an unreadable file throws here rather than on the first query.
    const tls = {
      ...(options.caCerts !== undefined ? { ca: readPem('caCerts', options.caCerts) } : {}),
      ...(options.clientCert !== undefined ? { cert: readPem('clientCert', options.clientCert) } : {}),
      ...(options.clientKey !== undefined ? { key: readPem('clientKey', options.clientKey) } : {}),
    };
    this._headers = typeof options.headers === 'function' ? options.headers : undefined;
    this._auth = options.auth;
    const sigV4 = sigV4Of(options.auth);
    // Resolved now, so a missing region throws here rather than on the first query.
    const region = sigV4 ? resolveRegion(sigV4.region) : undefined;
    this._clientPromise = this._createClient(host, options, sigV4, region, tls);
    // Rejections reach the caller of the first query; do not also report them as unhandled.
    this._clientPromise.catch(() => {});
  }

  /** `"dsl"` or `"ppl"`: how this retriever reads. */
  get queryLanguage(): QueryLanguage {
    return this._queryLanguage;
  }

  private async _createClient(
    host: string,
    options: OpenSearchTraceRetrieverOptions,
    sigV4: RetrieverSigV4Auth | undefined,
    region: string | undefined,
    tls: Record<string, string>,
  ): Promise<unknown> {
    const Client = await loadClientClass();
    const clientOpts: Record<string, unknown> = { ...(options.clientOptions ?? {}), node: host };

    if (sigV4) {
      const AwsSigv4Signer = await loadSigner();
      const signer = AwsSigv4Signer({
        region: region as string,
        service: sigV4.service ?? sigV4ServiceForHost(host),
        getCredentials: await credentialsFunction(sigV4),
      });
      clientOpts['Connection'] = signer['Connection'];
      clientOpts['Transport'] = signer['Transport'];
    } else if (options.auth && typeof options.auth === 'object' && 'username' in options.auth) {
      clientOpts['auth'] = {
        username: options.auth.username,
        password: options.auth.password,
      };
    }

    // opensearch-js names these ssl.ca / ssl.cert / ssl.key / ssl.rejectUnauthorized.
    const ssl: Record<string, unknown> = { ...tls };
    if (options.verifyCerts === false) ssl['rejectUnauthorized'] = false;
    if (Object.keys(ssl).length > 0) clientOpts['ssl'] = ssl;
    if (options.headers !== undefined && typeof options.headers !== 'function') {
      clientOpts['headers'] = { ...options.headers };
    }
    if (options.requestTimeout !== undefined) clientOpts['requestTimeout'] = options.requestTimeout;
    if (options.maxRetries !== undefined) clientOpts['maxRetries'] = options.maxRetries;

    return new Client(clientOpts);
  }

  private async _search(): Promise<{ client: Record<string, unknown>; search: SearchFn }> {
    const client = (await this._clientPromise) as Record<string, unknown>;
    const search = client['search'] as (params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    return {
      client,
      search: (params) => this._send(async () => search.call(client, params, ...(await this._requestOptions()))),
    };
  }

  /**
   * Per-request client options: with `retryOnTimeout: false` the client does not retry; with a
   * `headers` function, its headers of this request.
   */
  private async _requestOptions(): Promise<Array<Record<string, unknown>>> {
    const options: Record<string, unknown> = {};
    if (this._ownRetries !== undefined) options['maxRetries'] = 0;
    if (this._headers) {
      const headers = await this._headers();
      checkHeaders(headers, this._auth);
      options['headers'] = { ...headers };
    }
    return Object.keys(options).length > 0 ? [options] : [];
  }

  /**
   * Send a request. With `retryOnTimeout: false` the SDK retries it itself, up to `maxRetries`
   * times, on a connection error but not on a timeout (the client retries both alike).
   */
  private async _send<T>(request: () => Promise<T>, attempt = 0): Promise<T> {
    try {
      return await request();
    } catch (error) {
      const connectionError = error instanceof Error && error.name === 'ConnectionError';
      if (connectionError && this._ownRetries !== undefined && attempt < this._ownRetries) {
        return this._send(request, attempt + 1);
      }
      throw error;
    }
  }


  /**
   * Run a PPL query (`POST /_plugins/_ppl`). A cluster without the SQL/PPL plugin has no such
   * endpoint: that error is thrown with a hint to read with `queryLanguage: 'dsl'`.
   */
  private async _ppl(query: string): Promise<PplResult> {
    const client = (await this._clientPromise) as {
      transport: { request: (p: Record<string, unknown>, o?: Record<string, unknown>) => Promise<unknown> };
    };
    let response: Record<string, unknown>;
    try {
      response = (await this._send(async () =>
        client.transport.request({ method: 'POST', path: '/_plugins/_ppl', body: { query } }, ...(await this._requestOptions())),
      )) as Record<string, unknown>;
    } catch (error) {
      if (isMissingPplError(error)) {
        throw new Error(MISSING_PPL_MESSAGE, { cause: error },
        );
      }
      throw error;
    }
    return responseBody(response) as unknown as PplResult;
  }

  /**
   * Whether `index` maps `field`. PPL rejects a query that names an unmapped field (DSL matches
   * nothing), so optional fields (the root marker, the test run id) are checked first: a
   * one-row query on the field fails while it is unmapped. A mapped field is remembered; an
   * unmapped one is checked again after a minute. A missing index maps nothing. Other errors
   * (auth, connection) are thrown.
   */
  private async _mapped(index: string, field: string): Promise<boolean> {
    const key = JSON.stringify([index, field]);
    const known = this._fieldChecks.get(key);
    if (known && Date.now() - known.checkedAt < UNMAPPED_RECHECK_MS) return known.present;
    if (known && (await known.present)) return true;
    const present = this._ppl(`source=${index} | fields ${fld(field)} | head 1`).then(
      () => true,
      (error: unknown) => {
        if (isUnknownFieldError(error) || isMissingIndexError(error)) return false;
        throw error;
      },
    );
    this._fieldChecks.set(key, { present, checkedAt: Date.now() });
    try {
      return await present;
    } catch (error) {
      this._fieldChecks.delete(key);
      throw error;
    }
  }

  /** The fields of `fields` that `index` maps. */
  private async _mappedFields(index: string, fields: string[]): Promise<Set<string>> {
    const present = await Promise.all(fields.map((f) => this._mapped(index, f)));
    return new Set(fields.filter((_, i) => present[i]));
  }

  /**
   * The spans of one trace, earliest first (ties by span id), or undefined when it has none
   * (in the time range, when given).
   */
  async getTrace(traceId: string, options: GetTraceOptions = {}): Promise<TraceRecord | undefined> {
    if (typeof traceId !== 'string' || traceId === '') throw new Error('traceId must be a non-empty string');
    const size = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const docs = await this._spanDocs({ traceIds: [traceId], range: rangeOf(options) }, size);
    return groupByTrace(docs)[0];
  }

  /**
   * The traces of a session (`gen_ai.conversation.id`, or the attribute older SDK versions
   * wrote): the traces with a span of the session, earliest first (at most `maxTraces`), each
   * with every span of the trace (in the time range, when given), or undefined when no span has
   * that session id. `truncated` is true when `maxSpans` or `maxTraces` was reached.
   */
  async getSession(sessionId: string, options: GetSessionOptions = {}): Promise<SessionRecord | undefined> {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId must be a non-empty string');
    const size = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const maxTraces = limitOf('maxTraces', options.maxTraces, DEFAULT_MAX_CONVERSATION_TRACES);
    const range = rangeOf(options);
    const { traceIds, more } = await this._conversationTraceIds(sessionId, maxTraces, range);
    if (traceIds.length === 0) return undefined;
    const docs = await this._spanDocs({ traceIds, range }, size + 1);
    return {
      sessionId,
      traces: groupByTrace(docs.slice(0, size)),
      truncated: more || docs.length > size,
    };
  }

  /**
   * Spans matching every filter given, earliest first (ties by trace and span id), at most
   * `maxResults` (default 1000). Filters on fields an index does not map match nothing.
   */
  async getSpans(options: GetSpansOptions = {}): Promise<SpanRecord[]> {
    const limit = limitOf('maxResults', options.maxResults, 1000);
    for (const key of ['traceId', 'sessionId'] as const) {
      const v = options[key];
      if (v !== undefined && (typeof v !== 'string' || v === '')) throw new Error(`${key} must be a non-empty string`);
    }
    const docs = await this._spanDocs(
      {
        traceIds: options.traceId !== undefined ? [options.traceId] : undefined,
        sessionId: options.sessionId,
        services: namesOf(options.services),
        agents: namesOf(options.agentName),
        operations: namesOf(options.operationName),
        range: rangeOf(options, true),
        excludeTestRuns: options.excludeTestRuns ?? false,
      },
      limit,
    );
    return docs.map(mapSpanDoc);
  }

  /**
   * All spans of a conversation's traces, or of one trace, grouped by trace.
   *
   * @deprecated Use `getSession(sessionId)` or `getTrace(traceId)`. Looks up the traces whose
   * spans carry `gen_ai.conversation.id` = `identifier` (earliest first, at most `maxTraces`),
   * then fetches every span of those traces. If no span has that conversation id, `identifier`
   * is treated as a `traceId`. `truncated` is `true` when `maxSpans` (default 10000) or
   * `maxTraces` (default 1000) was reached. Warns once per process.
   */
  async getTraces(
    identifier: string,
    maxSpans?: number,
    options?: { maxTraces?: number },
  ): Promise<SessionRecord> {
    warnOnce('getTraces', 'getTraces() is deprecated: use getSession(sessionId) or getTrace(traceId)');
    const size = limitOf('maxSpans', maxSpans, MAX_ROWS_PER_CALL);
    const maxTraces = limitOf('maxTraces', options?.maxTraces, DEFAULT_MAX_CONVERSATION_TRACES);
    const { traceIds, more } = await this._conversationTraceIds(identifier, maxTraces, {});
    const docs = await this._spanDocs({ traceIds: traceIds.length > 0 ? traceIds : [identifier], range: {} }, size + 1);
    return {
      sessionId: identifier,
      traces: groupByTrace(docs.slice(0, size)),
      truncated: docs.length > 0 && (more || docs.length > size),
    };
  }

  /**
   * The traces with a span of a conversation (in the time range), by their first span, earliest
   * first, ties by trace id, at most `maxTraces`; `more` when there are more.
   */
  private async _conversationTraceIds(
    id: string,
    maxTraces: number,
    range: TimeRange,
  ): Promise<{ traceIds: string[]; more: boolean }> {
    if (this._queryLanguage === 'dsl') {
      const { client, search } = await this._search();
      const lookup = await search.call(client, {
        index: this._index,
        body: {
          size: 0,
          query: {
            bool: {
              should: [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS].map((field) => ({ term: { [field]: id } })),
              minimum_should_match: 1,
              ...(range.startTime || range.endTime ? { filter: dslRange('startTime', range) } : {}),
            },
          },
          aggs: {
            by_trace: {
              terms: { field: 'traceId', size: maxTraces, order: [{ first_start: 'asc' }, { _key: 'asc' }] },
              aggs: { first_start: { min: { field: 'startTime' } } },
            },
          },
        },
      });
      const aggs = responseBody(lookup)['aggregations'] as Record<string, unknown> | undefined;
      const byTrace = aggs?.['by_trace'] as Record<string, unknown> | undefined;
      const traceIds = ((byTrace?.['buckets'] as Record<string, unknown>[]) ?? []).map((b) => String(b['key']));
      return { traceIds, more: Number(byTrace?.['sum_other_doc_count'] ?? 0) > 0 };
    }
    const index = this._index;
    // Not a span index (or a missing one): no spans, as with DSL.
    if (!(await this._mapped(index, 'startTime'))) return { traceIds: [], more: false };
    const fields = [...(await this._mappedFields(index, [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS]))];
    if (fields.length === 0) return { traceIds: [], more: false };
    const match = fields.map((f) => `${fld(f)} = ${pplQuote(id)}`).join(' or ');
    const bounds = pplRange('startTime', range);
    const where = bounds.length > 0 ? [`(${match})`, ...bounds].join(' and ') : match;
    // Traces by their first span, earliest first; ties by trace id, as the DSL terms order.
    const rows = await this._pplKeyset(
      `source=${index} | where ${where}` +
        ` | stats min(startTime) as first_start by traceId | eval ${PPL_KEY} = cast(first_start as string)`,
      [{ field: PPL_KEY }, { field: TRACE_ID_FIELD }],
      maxTraces + 1,
    );
    const traceIds = rows.map((row) => String(row[TRACE_ID_FIELD] ?? '')).filter(Boolean);
    return { traceIds: traceIds.slice(0, maxTraces), more: traceIds.length > maxTraces };
  }

  /** The spans a query matches, `limit` at most, earliest first, in pages, each once. */
  private async _spanDocs(q: SpanQuery, limit: number): Promise<Record<string, unknown>[]> {
    if (this._queryLanguage === 'dsl') return this._dslSpans(this._dslSpanQuery(q), limit);
    const where = await this._pplSpanWhere(q);
    return where === undefined ? [] : this._pplSpans(where, limit);
  }

  private _dslSpanQuery(q: SpanQuery): Record<string, unknown> {
    const { filter, mustNot } = dslFilters(q);
    return { bool: mustNot.length > 0 ? { filter, must_not: mustNot } : { filter } };
  }

  /**
   * The PPL condition of a span query (null: no condition), naming only mapped fields;
   * undefined when nothing can match (a filter on a field the index does not map).
   */
  private async _pplSpanWhere(q: SpanQuery): Promise<string | null | undefined> {
    if (!(await this._mapped(this._index, 'startTime'))) return undefined;
    const conditions = await this._pplConditions(q);
    if (conditions === undefined) return undefined;
    return conditions.length > 0 ? conditions.join(' and ') : null;
  }

  /**
   * The PPL conditions of a span query's filters (see `SPAN_FILTERS`), naming only mapped
   * fields; undefined when nothing can match (a filter on a field the index does not map).
   */
  private async _pplConditions(q: SpanQuery): Promise<string[] | undefined> {
    const index = this._index;
    const conditions: string[] = [];
    if (q.traceIds) conditions.push(pplEq(TRACE_ID_FIELD, q.traceIds));
    if (q.sessionId !== undefined) {
      const fields = [...(await this._mappedFields(index, [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS]))];
      if (fields.length === 0) return undefined;
      conditions.push(`(${fields.map((f) => `${fld(f)} = ${pplQuote(q.sessionId!)}`).join(' or ')})`);
    }
    for (const { key, field } of SPAN_FILTERS) {
      const values = q[key];
      if (!values?.length) continue;
      // No span has the field yet: nothing matches (DSL matches nothing on an unmapped field).
      if (!(await this._mapped(index, field))) return undefined;
      conditions.push(pplIn(field, values));
    }
    if (q.excludeTestRuns && (await this._mapped(index, TEST_RUN_FIELD))) {
      conditions.push(`isnull(${fld(TEST_RUN_FIELD)})`);
    }
    conditions.push(...pplRange('startTime', q.range));
    return conditions;
  }


  /**
   * Read in pages: `fetch(size, after)` returns the next page of at most `size` rows after the
   * row `after`. `take(page)` keeps what it needs and returns how many rows are still wanted.
   * Only an empty page ends the read early: a short page can be the cluster's row cap.
   */
  private async _paged<R>(
    wanted: number,
    fetch: (size: number, after: R | undefined) => Promise<R[]>,
    take: (page: R[]) => number,
  ): Promise<void> {
    let after: R | undefined;
    while (wanted > 0) {
      const page = await fetch(Math.min(wanted, this._pageSize), after);
      if (page.length === 0) return;
      wanted = take(page);
      after = page[page.length - 1];
    }
  }

  /** `_search` pages sorted by `sort` (`search_after` the last hit's sort values). */
  private async _dslPages(
    index: string,
    query: Record<string, unknown>,
    sort: Record<string, unknown>[],
    wanted: number,
    take: (docs: Record<string, unknown>[]) => number,
  ): Promise<void> {
    const { client, search } = await this._search();
    await this._paged<Record<string, unknown>>(
      wanted,
      async (size, after) => {
        const response = await search.call(client, {
          index,
          body: {
            size,
            query,
            sort,
            ...(after ? { search_after: after['sort'] } : {}),
          },
        });
        const hits = responseBody(response)['hits'] as Record<string, unknown> | undefined;
        return (hits?.['hits'] as Record<string, unknown>[]) ?? [];
      },
      (hits) => take(hits.map((hit) => (hit['_source'] as Record<string, unknown>) ?? hit)),
    );
  }

  /** The spans matching a DSL query, `limit` at most, earliest first, in pages, each once. */
  private async _dslSpans(query: Record<string, unknown>, limit: number): Promise<Record<string, unknown>[]> {
    const docs = new SpanList();
    await this._dslPages(this._index, query, SPAN_ORDER, limit, (page) => {
      docs.add(page);
      return limit - docs.length;
    });
    return docs.items.slice(0, limit);
  }

  /**
   * Rows of a PPL read, `limit` at most, in pages of `pageSize`: PPL returns at most the
   * cluster's `plugins.query.size_limit` rows per query, without an error or a cursor. `prefix`
   * is the query up to its sort; `keys` are its sort columns, unique together, and each page
   * reads the rows after the last one (keyset paging), until a page is empty or `limit` is
   * reached. The key columns must compare exactly: a timestamp is cast to a string, because PPL
   * compares a timestamp with a literal to the millisecond only.
   */
  private async _pplKeyset(
    prefix: string,
    keys: Array<{ field: string; desc?: boolean }>,
    limit: number,
    start?: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> {
    const sort = keys.map((k) => `${k.desc ? '- ' : ''}${k.field}`).join(', ');
    const rows: Record<string, unknown>[] = [];
    await this._paged<Record<string, unknown>>(
      limit,
      async (size, after) => {
        const last = after ?? start;
        const where = last ? ` | where ${keysetAfter(keys, last)}` : '';
        return pplRows(await this._ppl(`${prefix}${where} | sort ${sort} | head ${size}`));
      },
      (page) => {
        rows.push(...page);
        return limit - rows.length;
      },
    );
    return rows;
  }

  /**
   * The spans matching a PPL condition, `limit` at most, earliest first (ties by trace and span
   * id), as span documents: read in keyset pages (see `_pplKeyset`), each span once.
   */
  private async _pplSpans(where: string | null, limit: number): Promise<Record<string, unknown>[]> {
    const rows = await this._pplKeyset(
      `source=${this._index}${where === null ? '' : ` | where ${where}`} | eval ${PPL_KEY} = cast(startTime as string)`,
      [{ field: PPL_KEY }, { field: TRACE_ID_FIELD }, { field: 'spanId' }],
      limit,
    );
    const docs = new SpanList();
    docs.add(rows.map(({ [PPL_KEY]: _key, ...doc }) => doc));
    return docs.items;
  }

  /**
   * The agent roots of recent traces, newest first, one per trace.
   *
   * A span is an agent root when it has no parent and its `gen_ai.operation.name` is
   * `invoke_agent`, `invoke_workflow` or `create_agent`, or when it is marked
   * `derived.gen_ai.is_root` (by Data Prepper, `markAgentRoot()` or the user) and is one of
   * those operations or has no operation. A traced LLM judge's own `chat` span is not listed,
   * also when Data Prepper marks it. For an agent behind an HTTP handler this returns the
   * marked agent span (with its messages and agent name), not the HTTP server span.
   *
   * The filters run on the server, before `maxResults`: `services`, `since`, `agentName`
   * (`gen_ai.agent.name` of the root) and `excludeTestRuns` (default true: roots carrying
   * `test.suite.run.id`, the agent runs of `evaluate()` and `Benchmark.case()`, are left out).
   *
   * Each trace is listed once: by its parentless agent root when it has one, else by its
   * earliest marked span (for example when the agents of several services in one trace are
   * marked). Traces are picked by their newest matching span since `since`, to the
   * nanosecond, ties by trace id; the returned root may have started earlier. `maxResults`
   * (default 50) is at most 10000; 0 or less returns nothing.
   *
   * When nothing matches, one `console.info` line per process names this rule. Indices where the
   * marker is not mapped yet (no marked span so far) are fine: the marker condition matches
   * nothing there.
   */
  async listRootSpans(options: ListRootSpansOptions = {}): Promise<SpanRecord[]> {
    const maxResults = options.maxResults ?? 50;
    if (typeof maxResults !== 'number' || Number.isNaN(maxResults)) {
      throw new Error(`maxResults must be a number; got ${String(maxResults)}`);
    }
    if (maxResults <= 0) return [];
    const filters: RootFilters = {
      query: {
        services: namesOf(options.services),
        agents: namesOf(options.agentName),
        range: rangeOf(options, true),
        excludeTestRuns: options.excludeTestRuns ?? true,
      },
      maxResults: Math.min(Math.floor(maxResults), MAX_ROWS_PER_CALL) || 1,
    };
    const roots =
      this._queryLanguage === 'ppl' ? await this._listRootDocsPpl(filters) : await this._listRootDocsDsl(filters);
    if (roots === undefined) {
      logRootHintOnce();
      return [];
    }
    return roots.map(mapSpanDoc);
  }

  /** The roots, in order, or undefined when no trace has one. */
  private async _listRootDocsDsl(f: RootFilters): Promise<Record<string, unknown>[] | undefined> {
    const inRange = dslFilters(f.query);
    const anyTime = dslFilters({ ...f.query, range: {} });
    const bool = (filters: Record<string, unknown>[]) => ({
      bool: inRange.mustNot.length > 0 ? { filter: filters, must_not: inRange.mustNot } : { filter: filters },
    });

    // 1. Up to maxResults distinct traces with an agent root (since `since`), by their newest
    // matching span, newest first; ties by trace id.
    const traceIds: string[] = [];
    const seen = new Set<string>();
    await this._dslPages(
      this._index,
      bool([agentRootQuery(), ...inRange.filter]),
      NEWEST_FIRST,
      f.maxResults,
      (docs) => {
        for (const d of docs) {
          const id = String(d[TRACE_ID_FIELD] ?? '');
          if (id && !seen.has(id) && traceIds.length < f.maxResults) {
            seen.add(id);
            traceIds.push(id);
          }
        }
        return f.maxResults - traceIds.length;
      },
    );
    if (traceIds.length === 0) return undefined;

    // 2. The root of each of those traces, at any time: the parentless agent root, else the
    // earliest marked span.
    const byTrace = pickRoots(
      await this._dslSpans(bool([agentRootQuery(), { terms: { [TRACE_ID_FIELD]: traceIds } }, ...anyTime.filter]), MAX_CANDIDATES),
    );
    return traceIds.filter((id) => byTrace.has(id)).map((id) => byTrace.get(id)!.doc);
  }

  /** The PPL agent root condition, naming only mapped fields; undefined when nothing can match. */
  private async _pplRootCondition(): Promise<string | undefined> {
    const mapped = await this._mappedFields(this._index, [OPERATION_FIELD, AI_ROOT_FIELD]);
    const agentOp = pplIn(OPERATION_FIELD, AGENT_OPERATIONS);
    const branches: string[] = [];
    if (mapped.has(OPERATION_FIELD)) branches.push(`(parentSpanId = '' and ${agentOp})`);
    if (mapped.has(AI_ROOT_FIELD)) {
      const notAModelCall = mapped.has(OPERATION_FIELD) ? ` and (isnull(${fld(OPERATION_FIELD)}) or ${agentOp})` : '';
      branches.push(`(${fld(AI_ROOT_FIELD)} = true${notAModelCall})`);
    }
    return branches.length > 0 ? `(${branches.join(' or ')})` : undefined;
  }

  private async _listRootDocsPpl(f: RootFilters): Promise<Record<string, unknown>[] | undefined> {
    const index = this._index;
    const root = await this._pplRootCondition();
    if (root === undefined) return undefined;
    const filters = await this._pplConditions({ ...f.query, range: {} });
    if (filters === undefined) return undefined;
    const where = [root, ...filters].join(' and ');
    const since = pplRange('startTime', f.query.range).map((c) => ` and ${c}`).join('');

    // 1. Up to maxResults distinct traces with an agent root (since `since`), newest first.
    // PPL aggregates timestamps to the millisecond: when the page is full, the traces tied with
    // the last one at that millisecond are read too, and ordered to the nanosecond below.
    const traces =
      `source=${index} | where ${where}${since} | stats max(startTime) as latest by traceId` +
      ` | eval ${PPL_KEY} = cast(latest as string)`;
    const keys = [{ field: PPL_KEY, desc: true }, { field: TRACE_ID_FIELD, desc: true }];
    const rows = await this._pplKeyset(traces, keys, f.maxResults);
    if (rows.length === f.maxResults) {
      const last = rows[rows.length - 1];
      const tied = `${traces} | where ${PPL_KEY} = ${pplQuote(String(last[PPL_KEY]))}`;
      rows.push(...(await this._pplKeyset(tied, keys, MAX_ROWS_PER_CALL, last)));
    }
    const traceIds = [...new Set(rows.map((row) => String(row[TRACE_ID_FIELD] ?? '')))].filter(Boolean);
    if (traceIds.length === 0) return undefined;

    // 2. The matching spans of those traces, at any time. The root of each is its parentless
    // agent root, else its earliest marked span; the traces are ordered by their newest matching
    // span, to the nanosecond, then by trace id, as DSL orders them.
    const byTrace = pickRoots(await this._pplSpans(`${where} and ${pplIn(TRACE_ID_FIELD, traceIds)}`, MAX_CANDIDATES));
    const ordered = traceIds
      .filter((id) => byTrace.has(id))
      .sort((x, y) => compareDesc(byTrace.get(x)!.newest, byTrace.get(y)!.newest) || compareDesc(x, y));
    return ordered.slice(0, f.maxResults).map((id) => byTrace.get(id)!.doc);
  }

  /**
   * The subset of `traceIds` that already has an evaluation result: a
   * `gen_ai.evaluation.result` event with that `traceId` in the evaluation
   * index. A missing evaluation index means none are evaluated; any other
   * error (auth, connection, mapping) is thrown, so callers do not re-run
   * judges and write duplicate results. The trace ids are looked up `pageSize` at a time.
   *
   * Without a filter, a result from any evaluator counts. Pass `evaluator`
   * and/or `evaluationName` so a job skips only the traces it scored itself.
   */
  async findEvaluatedTraceIds(
    traceIds: string[],
    options?: TimeRange & {
      /**
       * Only count results of this evaluator (`opensearch.gen_ai.evaluation.evaluator.name`,
       * the `evaluator` of `score()`).
       */
      evaluator?: string;
      /** Only count results with this name (`gen_ai.evaluation.name`, the `score()` name). */
      evaluationName?: string;
    },
  ): Promise<Set<string>> {
    // Only results emitted in the range count (the result's @timestamp), when given.
    const range = rangeOf(options ?? {});
    if (!Array.isArray(traceIds)) throw new Error('traceIds must be an array of trace ids');
    const wanted = [...new Set(traceIds.filter((id) => typeof id === 'string' && id !== ''))];
    const found = new Set<string>();
    for (let i = 0; i < wanted.length; i += this._pageSize) {
      const chunk = wanted.slice(i, i + this._pageSize);
      const ids =
        this._queryLanguage === 'ppl'
          ? await this._evaluatedPpl(chunk, options ?? {}, range)
          : await this._evaluatedDsl(chunk, options ?? {}, range);
      if (ids === undefined) break;
      for (const id of ids) if (chunk.includes(id)) found.add(id);
    }
    return found;
  }

  private async _evaluatedDsl(
    traceIds: string[],
    options: { evaluator?: string; evaluationName?: string },
    range: TimeRange,
  ): Promise<string[]> {
    const { client, search } = await this._search();
    const filter: Record<string, unknown>[] = [
      { term: { eventName: EVALUATION_RESULT_EVENT } },
      { terms: { traceId: traceIds } },
    ];
    if (options.evaluator) filter.push({ term: { [EVALUATOR_NAME_FIELD]: options.evaluator } });
    if (options.evaluationName) {
      filter.push({ term: { [EVALUATION_NAME_FIELD]: options.evaluationName } });
    }
    filter.push(...dslRange(RESULT_TIME_FIELD, range));

    const response = await search.call(client, {
      index: this._evaluationIndex,
      // A missing index (no results sent yet) is an empty answer, not an error.
      ignore_unavailable: true,
      allow_no_indices: true,
      body: {
        size: 0,
        query: { bool: { filter } },
        aggs: {
          by_trace: { terms: { field: 'traceId', size: traceIds.length } },
        },
      },
    });

    const aggs = responseBody(response)['aggregations'] as Record<string, unknown> | undefined;
    const byTrace = aggs?.['by_trace'] as Record<string, unknown> | undefined;
    const buckets = (byTrace?.['buckets'] as Record<string, unknown>[]) ?? [];
    return buckets.map((b) => String(b['key']));
  }

  /** The evaluated ids among `traceIds`, or undefined when the index cannot have any. */
  private async _evaluatedPpl(
    traceIds: string[],
    options: { evaluator?: string; evaluationName?: string },
    range: TimeRange,
  ): Promise<string[] | undefined> {
    const index = this._evaluationIndex;
    const filters: Array<[string, string]> = [['eventName', EVALUATION_RESULT_EVENT]];
    if (options.evaluator) filters.push([EVALUATOR_NAME_FIELD, options.evaluator]);
    if (options.evaluationName) filters.push([EVALUATION_NAME_FIELD, options.evaluationName]);
    // A missing index, or one without a filtered field, has no matching result.
    const needed = [TRACE_ID_FIELD, ...filters.map(([field]) => field)];
    if (range.startTime || range.endTime) needed.push(RESULT_TIME_FIELD);
    const mapped = await this._mappedFields(index, needed);
    if (mapped.size < needed.length) return undefined;
    const where = [
      ...filters.map(([field, value]) => `${fld(field)} = ${pplQuote(value)}`),
      pplIn(TRACE_ID_FIELD, traceIds),
      ...pplRange(RESULT_TIME_FIELD, range),
    ].join(' and ');
    const rows = await this._pplKeyset(
      `source=${index} | where ${where} | stats count() as results by traceId`,
      [{ field: TRACE_ID_FIELD }],
      traceIds.length,
    );
    return rows.map((row) => String(row[TRACE_ID_FIELD] ?? ''));
  }
}

interface RootFilters {
  query: SpanQuery;
  maxResults: number;
}

/** Spans read in pages, each once (a safety net: pages do not overlap). */
class SpanList {
  readonly items: Record<string, unknown>[] = [];
  private readonly seen = new Set<string>();

  get length(): number {
    return this.items.length;
  }

  add(docs: Record<string, unknown>[]): void {
    for (const doc of docs) {
      const id = JSON.stringify([doc[TRACE_ID_FIELD] ?? doc['trace_id'], doc['spanId'] ?? doc['span_id']]);
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      this.items.push(doc);
    }
  }
}

/**
 * The root of each trace among its matching spans (earliest first): the parentless agent root,
 * else the earliest marked span; and the newest matching span's start (see `timeKey`).
 */
function pickRoots(docs: Record<string, unknown>[]): Map<string, { doc: Record<string, unknown>; newest: string }> {
  const byTrace = new Map<string, { doc: Record<string, unknown>; newest: string }>();
  for (const doc of docs) {
    const traceId = String(doc[TRACE_ID_FIELD] ?? '');
    const time = timeKey(doc['startTime']);
    const picked = byTrace.get(traceId);
    if (!picked) {
      byTrace.set(traceId, { doc, newest: time });
      continue;
    }
    if (time > picked.newest) picked.newest = time;
    // Earliest first (sorted): replaced only by a parentless root.
    if (picked.doc['parentSpanId'] && !doc['parentSpanId']) picked.doc = doc;
  }
  return byTrace;
}
