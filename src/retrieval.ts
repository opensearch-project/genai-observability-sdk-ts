// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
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
function namesOf(value: string | string[]): string[] {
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
  /**
   * True when `maxSpans` cut this trace's spans. In listTraces() it is the last trace returned:
   * the traces after it were not read. Absent otherwise.
   */
  truncated?: true;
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
    // The Data Prepper span document fields (camelCase); the reads query these fields only.
    traceId: String(doc['traceId'] ?? ''),
    spanId: String(doc['spanId'] ?? ''),
    parentSpanId: String(doc['parentSpanId'] ?? ''),
    name: String(doc['name'] ?? ''),
    startTime: String(doc['startTime'] ?? ''),
    endTime: String(doc['endTime'] ?? ''),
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

/**
 * @internal The SigV4 service of a host: `aoss` for OpenSearch Serverless (also its FIPS
 * endpoints, `*.aoss-fips.amazonaws.com`), else `es`.
 */
export function sigV4ServiceForHost(host: string): 'es' | 'aoss' {
  let hostname: string;
  try {
    hostname = new URL(host).hostname;
  } catch {
    hostname = host;
  }
  return /\.aoss(?:-fips)?\.amazonaws\.com\.?$/i.test(hostname) ? 'aoss' : 'es';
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
  /** Resolve the client package without loading it: throws when it is not installed. */
  resolveOpensearch: (): string => createRequire(import.meta.url).resolve('@opensearch-project/opensearch'),
  opensearch: (): Promise<unknown> => import('@opensearch-project/opensearch'),
  opensearchAws: (): Promise<unknown> => import('@opensearch-project/opensearch/aws'),
  credentialProviders: (): Promise<unknown> => import('@aws-sdk/credential-providers'),
};

const MISSING_CLIENT_MESSAGE =
  "Package '@opensearch-project/opensearch' is required for OpenSearchTraceRetriever. " +
  'Install it with: npm install @opensearch-project/opensearch';

/** Throws the install hint when the client package is not installed, at construction. */
function requireClientPackage(): void {
  try {
    optionalModules.resolveOpensearch();
  } catch (error) {
    throw new Error(MISSING_CLIENT_MESSAGE, { cause: error });
  }
}

async function loadClientClass(): Promise<ClientConstructor> {
  try {
    const mod = (await optionalModules.opensearch()) as Record<string, unknown>;
    return mod['Client'] as ClientConstructor;
  } catch (error) {
    // Installed (checked at construction) but it cannot be loaded: a broken install.
    throw new Error(MISSING_CLIENT_MESSAGE, { cause: error });
  }
}

async function loadSigner(): Promise<SignerFactory> {
  const mod = (await optionalModules.opensearchAws()) as Record<string, unknown>;
  const signer = mod['AwsSigv4Signer'] ?? (mod['default'] as Record<string, unknown> | undefined)?.['AwsSigv4Signer'];
  return signer as SignerFactory;
}

/**
 * Whether `error` from the AWS SDK's default chain means that no provider found credentials:
 * the chain's own error ("Could not load credentials from any providers"), a CredentialsProviderError.
 */
function isNoCredentialsError(error: unknown): boolean {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return /Could not load credentials from any providers/i.test(String(message));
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
      // Only "no provider has credentials" is that: an expired SSO token, AccessDenied on an
      // assumed role or an IMDS timeout keeps its own message.
      if (isNoCredentialsError(error)) throw new Error(NO_CREDENTIALS_MESSAGE, { cause: error });
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Loading AWS credentials failed: ${message}`, { cause: error });
    }
  };
}

// ---------------------------------------------------------------------------
// PPL
// ---------------------------------------------------------------------------

/** A PPL field name, back-quoted (a backtick in it is dropped: it would end the name). */
const fld = (field: string) => `\`${field.replace(/`/g, '')}\``;

/** `source=` of an index, pattern or comma-separated list, each back-quoted. */
const pplSource = (index: string) =>
  `source=${index
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map(fld)
    .join(',')}`;

/** @internal A PPL string literal: a backslash and a quote are each escaped by a backslash, as in Python. */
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
const DEFAULT_SORT: ListSort = { field: 'startTime', order: 'asc' };
/** Span order of a whole-trace read: by trace id first, then start time and span id. */
const BY_TRACE: ListSort & { traceFirst: true } = { field: 'startTime', order: 'asc', traceFirst: true };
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
/** The session value column of a PPL session aggregation. */
const PPL_SESSION = 'sdk_session';
/** The most session values a PPL session read takes per trace (DSL takes the first one only). */
const MAX_SESSIONS_PER_TRACE = 100;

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
 * A time range: `fromTime` inclusive, `toTime` exclusive. Either may be left out; `fromTime`
 * must be before `toTime`. `timeField` is the span field the bounds apply to, `startTime`
 * (default) or `endTime` (the span document's field names, as OpenSearch Dashboards index
 * patterns name a time field). Span reads bound each span's own field; trace and session reads
 * bound the whole trace: its start (earliest span start) or its end (latest span end).
 */
export interface TimeRange {
  fromTime?: Date;
  toTime?: Date;
  timeField?: TimeField;
}

/** The span field a time range applies to. */
export type TimeField = 'startTime' | 'endTime';
const TIME_FIELDS: readonly TimeField[] = ['startTime', 'endTime'];

/** A checked time range, with the field it applies to. */
interface Range {
  fromTime?: Date;
  toTime?: Date;
  field: string;
}
const NO_RANGE: Range = { field: 'startTime' };

/**
 * The time window listRootSpans() and getSpans() use when neither `fromTime` nor `toTime` is
 * given: the last 15 minutes, in milliseconds back from now (undefined would be all time). Reads
 * by id (getTrace, getSession, findEvaluatedTraceIds) have no default window.
 */
export const DEFAULT_TIME_WINDOW_MS: number | undefined = 15 * 60 * 1000;

/**
 * Options of listRootSpans(): the shared filters (applied to the root spans), the time range on
 * each root's own time field, and `maxResults`.
 */
export type ListRootSpansOptions = TimeRange &
  SpanOnlyFilters & {
    /**
     * @deprecated Use `fromTime`. Only traces with an agent root started at or after this time.
     * Cannot be combined with `fromTime`.
     */
    since?: Date;
    /** Maximum number of traces (root spans) to return. Default 50. */
    maxResults?: number;
  };

/** A string filter: one value or a list (duplicates and blank values are dropped). */
export type OneOrMany = string | string[];

/**
 * Filters shared by the list reads (listSpans, listTraces, listSessions, listRootSpans), named
 * in one place. Each is a plain match on a span field, and all of them must match the same
 * span (no joins): span reads return the matching spans; trace and session reads return, whole,
 * the traces with at least one span that matches them all. A filter on a field the index does
 * not map matches nothing.
 */
export interface SpanFilters {
  /** Trace ids. */
  traceIds?: OneOrMany;
  /** Span ids. */
  spanIds?: OneOrMany;
  /**
   * Session ids (`gen_ai.conversation.id`, or the attribute older SDKs wrote). Trace and
   * session reads only: the traces with a span that carries one of them.
   */
  sessionId?: OneOrMany;
  /** Parent span ids. */
  parentSpanId?: OneOrMany;
  /** true: only spans without a parent; false: only spans with one. */
  isRoot?: boolean;
  /** Span names. */
  name?: OneOrMany;
  /** `gen_ai.operation.name`. */
  operationName?: OneOrMany;
  /** true: only spans with an error status (`status.code` 2); false: only spans without. */
  hasError?: boolean;
  /** Only spans that took at least this long, in milliseconds (`durationInNanos`). */
  minDurationMs?: number;
  /** Only spans that took at most this long, in milliseconds. */
  maxDurationMs?: number;
  /** Services (`serviceName`). */
  services?: OneOrMany;
  /** `gen_ai.agent.name`. */
  agentName?: OneOrMany;
  /** `gen_ai.agent.version`. */
  agentVersion?: OneOrMany;
  /** `gen_ai.request.model`. */
  model?: OneOrMany;
  /** `deployment.environment.name` (a resource attribute). */
  environment?: OneOrMany;
  /** `user.id`. */
  userId?: OneOrMany;
  /** Span attributes equal to these values, by attribute name (`{ 'gen_ai.provider.name': 'openai' }`). */
  attributes?: Record<string, string | number | boolean>;
  /**
   * Leave out offline runs (`test.suite.run.id`): for span reads, the spans that carry it; for
   * trace and session reads, the traces with a span that carries it.
   */
  excludeTestRuns?: boolean;
  /**
   * A PPL boolean expression, ANDed with the other filters (a leading `where` or `| where` is
   * dropped; another `|` outside quotes is rejected). PPL only: with `queryLanguage: 'dsl'` it
   * throws.
   */
  pplFilter?: string;
}

/** The order of a list read: by `startTime` or `endTime`, ascending or descending. */
export interface ListSort {
  field: TimeField;
  order: 'asc' | 'desc';
}

/** Options of listSpans(). */
/**
 * The filters of the span reads (listSpans, listRootSpans): every shared filter but `sessionId`.
 * A session id is on one span of a trace, so it is a trace and session filter only (as in
 * Phoenix get_spans and LangSmith list_runs, which have none); use listTraces() or getSession().
 */
export type SpanOnlyFilters = Omit<SpanFilters, 'sessionId'>;

export interface ListSpansOptions extends TimeRange, SpanOnlyFilters {
  /** Maximum number of spans. A positive integer, at most 10000. Default 1000. */
  maxResults?: number;
  /** Span order. Default `{ field: 'startTime', order: 'asc' }`; ties by trace and span id. */
  sort?: ListSort;
}

/** Options of listTraces(). */
export interface ListTracesOptions extends TimeRange, SpanFilters {
  /** Maximum number of traces. A positive integer, at most 10000. Default 50. */
  maxTraces?: number;
  /**
   * Trace order: by the earliest start (`startTime`) or the latest end (`endTime`) of the
   * trace's matching spans, to the millisecond. Default `{ field: 'startTime', order: 'desc' }`;
   * ties by trace id in the same direction.
   */
  sort?: ListSort;
  /** Maximum number of spans, over all traces. A positive integer, at most 10000. Default 10000. */
  maxSpans?: number;
}

/** Options of listSessions(). */
export interface ListSessionsOptions extends TimeRange, SpanFilters {
  /** Maximum number of sessions. A positive integer, at most 10000. Default 50. */
  maxSessions?: number;
  /**
   * Session order: by the session's key, the earliest (`startTime`) or latest (`endTime`) key of
   * its traces (see listTraces()), ties by session id. Default `{ field: 'startTime', order: 'desc' }`.
   */
  sort?: ListSort;
  /** Maximum number of traces per session. A positive integer, at most 10000. Default 1000. */
  maxTraces?: number;
  /** Maximum number of spans, over all sessions. A positive integer, at most 10000. Default 10000. */
  maxSpans?: number;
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
  sessionIds?: string[];
  /** Field equality filters: a span matches when the field has one of the values. */
  terms?: Array<[string, Array<string | number | boolean>]>;
  isRoot?: boolean;
  hasError?: boolean;
  minDurationNanos?: number;
  maxDurationNanos?: number;
  pplFilter?: string;
  range: Range;
  excludeTestRuns?: boolean;
  /** Only spans that carry a test run id. */
  testRunsOnly?: boolean;
}

/** A candidate trace of a page read and its sort key (ISO time, to the millisecond). */
interface TraceKey {
  traceId: string;
  key: string;
}

/** Options of pageTraces(): listTraces() options with a page size and a cursor. */
export interface PageTracesOptions extends Omit<ListTracesOptions, 'maxTraces'> {
  /** Traces per page. A positive integer, at most 10000. Default 50. */
  pageSize?: number;
  /** The `nextCursor` of the previous page, with the same query options. */
  cursor?: string;
}

/** A page of pageTraces(). */
export interface TracePage {
  traces: TraceRecord[];
  /** Set when there may be more traces: pass it as `cursor` for the next page. */
  nextCursor?: string;
}

/** Options of pageSessions(): listSessions() options with a page size and a cursor. */
export interface PageSessionsOptions extends Omit<ListSessionsOptions, 'maxSessions'> {
  /** Sessions per page. A positive integer, at most 10000. Default 50. */
  pageSize?: number;
  /** The `nextCursor` of the previous page, with the same query options. */
  cursor?: string;
}

/** A page of pageSessions(). */
export interface SessionPage {
  sessions: SessionRecord[];
  /** Set when there may be more sessions: pass it as `cursor` for the next page. */
  nextCursor?: string;
}

type CursorKind = 'traces' | 'sessions';

/** Ids per request (DSL terms, PPL in lists). */
const ID_CHUNK = 1000;

/** `ids` in chunks of ID_CHUNK. */
function chunksOf(ids: string[]): string[][] {
  return Array.from({ length: Math.ceil(ids.length / ID_CHUNK) }, (_, i) => ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK));
}

/** What `read` gives for the chunks of `ids`, one request at a time, `limit` rows in all. */
async function readChunks<T>(ids: string[], limit: number, read: (chunk: string[], left: number) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (const chunk of chunksOf(ids)) {
    if (out.length >= limit) break;
    out.push(...(await read(chunk, limit - out.length)));
  }
  return out;
}

/** Ascending string order. */
function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Ascending by key, then id. */
function compareKeys(x: TraceKey, y: TraceKey): number {
  return byString(x.key, y.key) || byString(x.traceId, y.traceId);
}

/** The most candidate traces one page read aggregates (DSL: one terms bucket each). */
const MAX_PAGED_TRACES = 10000;

/** @internal Thrown when a cursor does not belong to the query it is used with. */
export const CURSOR_MISMATCH_MESSAGE = 'cursor does not match this query; start without a cursor';

/** @internal Thrown by a DSL page read whose window holds more candidate traces than it aggregates. */
export const TOO_MANY_TRACES_MESSAGE =
  `the time range holds more than ${MAX_PAGED_TRACES} matching traces: narrow the time range or add filters (or read with queryLanguage: 'ppl')`;

/** @internal Thrown by a session page whose window holds more candidate traces than it places (both languages). */
export const TOO_MANY_SESSION_TRACES_MESSAGE = `the time range holds more than ${MAX_PAGED_TRACES} matching traces: narrow the time range or add filters`;

/** The decoded cursor (see encodeCursor()). */
interface Cursor {
  v: 1;
  kind: CursorKind;
  sort: [TimeField, 'asc' | 'desc'];
  time_field: TimeField;
  window: [string | null, string | null];
  key: [string, string];
  q: string;
}

/**
 * @internal A page cursor: base64url of the JSON
 * `{"v":1,"kind":...,"sort":[field,order],"time_field":...,"window":[from|null,to|null],"key":[iso,id],"q":hash}`,
 * keys in that order, no spaces. `window` is the resolved time range (the default window frozen on
 * the first page); `key` the last item's sort key (ISO, to the millisecond) and trace or session
 * id; `q` the query hash (queryHash()).
 */
export function encodeCursor(c: { kind: CursorKind; sort: ListSort; timeField: TimeField; range: Range; key: [string, string]; q: string }): string {
  const cursor: Cursor = {
    v: 1,
    kind: c.kind,
    sort: [c.sort.field, c.sort.order],
    time_field: c.timeField,
    window: [c.range.fromTime?.toISOString() ?? null, c.range.toTime?.toISOString() ?? null],
    key: c.key,
    q: c.q,
  };
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** @internal The cursor of encodeCursor(); throws a clear error for anything else. */
export function decodeCursor(text: unknown): Cursor {
  let c: Partial<Cursor> | undefined;
  try {
    c = typeof text === 'string' ? (JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as Partial<Cursor>) : undefined;
  } catch {
    c = undefined;
  }
  const isTime = (v: unknown) => v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)));
  const valid =
    c !== undefined &&
    c !== null &&
    c.v === 1 &&
    (c.kind === 'traces' || c.kind === 'sessions') &&
    Array.isArray(c.sort) &&
    TIME_FIELDS.includes(c.sort[0]) &&
    (c.sort[1] === 'asc' || c.sort[1] === 'desc') &&
    TIME_FIELDS.includes(c.time_field as TimeField) &&
    Array.isArray(c.window) &&
    c.window.length === 2 &&
    c.window.every(isTime) &&
    Array.isArray(c.key) &&
    c.key.length === 2 &&
    typeof c.key[0] === 'string' &&
    !Number.isNaN(Date.parse(c.key[0])) &&
    typeof c.key[1] === 'string' &&
    typeof c.q === 'string';
  if (!valid) throw new Error('cursor is not a valid page cursor: pass the nextCursor of a previous page');
  return c as Cursor;
}

/**
 * @internal The query hash of a cursor: the first 16 hex digits of the SHA-256 of the JSON of
 * `parts` (index, query language, time field, sort field and order, the given time range,
 * the filters). A cursor works only with the query it came from.
 */
export function queryHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * The filters of a span query as plain JSON, without the time range, in one canonical form:
 * object keys sorted, and every list (term filters, their values, ids) sorted, recursively, so
 * the same filters in another order hash alike.
 */
function canonicalFilters(q: SpanQuery): unknown {
  const { range: _range, ...filters } = q;
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon).sort((a, b) => byString(JSON.stringify(a), JSON.stringify(b)));
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)]));
    }
    return v;
  };
  return canon(filters);
}

/** The string filters and the span fields they match, in one place. */
const TERM_FILTERS: ReadonlyArray<[keyof SpanFilters, string]> = [
  ['spanIds', 'spanId'],
  ['parentSpanId', 'parentSpanId'],
  ['name', 'name'],
  ['operationName', OPERATION_FIELD],
  ['services', SERVICE_FIELD],
  ['agentName', AGENT_NAME_FIELD],
  ['agentVersion', 'attributes.gen_ai.agent.version'],
  ['model', 'attributes.gen_ai.request.model'],
  ['environment', 'resource.attributes.deployment.environment.name'],
  ['userId', 'attributes.user.id'],
];

/** The error status code of a span (OTLP STATUS_CODE_ERROR). */
const ERROR_STATUS = 2;
const STATUS_FIELD = 'status.code';
const DURATION_FIELD = 'durationInNanos';

const UNBALANCED_PARENS = (name: string) => `${name} has unbalanced parentheses outside quotes`;

/** A PPL expression of `pplFilter`: a leading `where` dropped; no other command. */
function pplFilterOf(expression: unknown): string {
  if (typeof expression !== 'string') throw new Error('pplFilter must be a string');
  const body = expression.trim().replace(/^\|?\s*where(\s+|$)/i, '').trim();
  if (body === '') throw new Error('pplFilter must be a boolean expression');
  // Quotes as PPL reads them: a backslash escapes the next character in a '...' or "..." string
  // (so \' does not end it), and a doubled quote is one quote character (the string goes on).
  // Parentheses outside quotes must balance: the expression is wrapped as `(...)` and ANDed
  // with the SDK's own conditions, which an early `)` would close.
  let quote: string | undefined;
  let escaped = false;
  let depth = 0;
  for (const ch of body) {
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\' && quote !== '`') escaped = true;
      else if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '|') {
      throw new Error('pplFilter must be one boolean expression: a | outside quotes would start another command');
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')' && --depth < 0) {
      throw new Error(UNBALANCED_PARENS('pplFilter'));
    }
  }
  if (quote) throw new Error(`pplFilter has an unterminated ${quote} quote`);
  if (depth !== 0) throw new Error(UNBALANCED_PARENS('pplFilter'));
  return body;
}

/** A filter's values: one or a list, duplicates and blanks dropped (an empty list is no filter). */
function valuesOf(name: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' && !(Array.isArray(value) && value.every((v) => typeof v === 'string'))) {
    throw new Error(`${name} must be a string or a list of strings`);
  }
  const list = namesOf(value as OneOrMany);
  return list.length > 0 ? list : undefined;
}

function boolOf(name: string, value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
  return value as boolean | undefined;
}

function durationOf(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a number of milliseconds, 0 or more`);
  }
  return Math.round(value * 1_000_000);
}

/** The span query of the shared filters (see `SpanFilters`), checked. */
function queryOf(
  filters: SpanFilters,
  range: Range,
  excludeTestRunsDefault: boolean,
  language: QueryLanguage,
  spanRead = false,
): SpanQuery {
  if (spanRead && filters.sessionId !== undefined) {
    throw new Error('sessionId is not a span filter: use listTraces({ sessionId }) or getSession()');
  }
  const terms: Array<[string, Array<string | number | boolean>]> = [];
  for (const [key, field] of TERM_FILTERS) {
    const values = valuesOf(key, filters[key]);
    if (values) terms.push([field, values]);
  }
  if (filters.attributes !== undefined) {
    if (filters.attributes === null || typeof filters.attributes !== 'object' || Array.isArray(filters.attributes)) {
      throw new Error('attributes must be an object of attribute names to values');
    }
    for (const [key, value] of Object.entries(filters.attributes)) {
      if (!key.trim()) throw new Error(`attributes: ${JSON.stringify(key)} is not an attribute name`);
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        throw new Error(`attributes: the value of ${JSON.stringify(key)} must be a string, number or boolean`);
      }
      terms.push([`attributes.${key}`, [value]]);
    }
  }
  const minDurationNanos = durationOf('minDurationMs', filters.minDurationMs);
  const maxDurationNanos = durationOf('maxDurationMs', filters.maxDurationMs);
  if (minDurationNanos !== undefined && maxDurationNanos !== undefined && minDurationNanos > maxDurationNanos) {
    throw new Error('minDurationMs must not be greater than maxDurationMs');
  }
  let pplFilter: string | undefined;
  if (filters.pplFilter !== undefined) {
    if (language !== 'ppl') throw new Error("pplFilter needs queryLanguage: 'ppl'");
    pplFilter = pplFilterOf(filters.pplFilter);
  }
  return {
    traceIds: valuesOf('traceIds', filters.traceIds),
    sessionIds: valuesOf('sessionId', filters.sessionId),
    terms,
    isRoot: boolOf('isRoot', filters.isRoot),
    hasError: boolOf('hasError', filters.hasError),
    minDurationNanos,
    maxDurationNanos,
    pplFilter,
    range,
    excludeTestRuns: boolOf('excludeTestRuns', filters.excludeTestRuns) ?? excludeTestRunsDefault,
  };
}

/** The DSL filter and must_not clauses of a span query. */
function dslFilters(q: SpanQuery): { filter: Record<string, unknown>[]; mustNot: Record<string, unknown>[] } {
  const filter: Record<string, unknown>[] = [];
  const mustNot: Record<string, unknown>[] = [];
  if (q.traceIds) {
    filter.push(q.traceIds.length === 1 ? { term: { traceId: q.traceIds[0] } } : { terms: { traceId: q.traceIds } });
  }
  if (q.sessionIds) {
    filter.push({
      bool: {
        should: [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS].map((field) => ({ terms: { [field]: q.sessionIds } })),
        minimum_should_match: 1,
      },
    });
  }
  if (q.testRunsOnly) filter.push({ exists: { field: TEST_RUN_FIELD } });
  for (const [field, values] of q.terms ?? []) filter.push({ terms: { [field]: values } });
  if (q.isRoot === true) filter.push({ term: { parentSpanId: '' } });
  if (q.isRoot === false) mustNot.push({ term: { parentSpanId: '' } });
  if (q.hasError === true) filter.push({ term: { [STATUS_FIELD]: ERROR_STATUS } });
  if (q.hasError === false) mustNot.push({ term: { [STATUS_FIELD]: ERROR_STATUS } });
  if (q.minDurationNanos !== undefined || q.maxDurationNanos !== undefined) {
    filter.push({
      range: {
        [DURATION_FIELD]: {
          ...(q.minDurationNanos !== undefined ? { gte: q.minDurationNanos } : {}),
          ...(q.maxDurationNanos !== undefined ? { lte: q.maxDurationNanos } : {}),
        },
      },
    });
  }
  filter.push(...dslRange(q.range));
  if (q.excludeTestRuns) mustNot.push({ exists: { field: TEST_RUN_FIELD } });
  return { filter, mustNot };
}

/** A checked sort, with the default order. */
function sortOf(sort: unknown, order: 'asc' | 'desc'): ListSort {
  if (sort === undefined) return { field: 'startTime', order };
  const s = sort as Partial<ListSort>;
  if (typeof sort !== 'object' || sort === null || !TIME_FIELDS.includes(s.field as TimeField) || !['asc', 'desc'].includes(s.order as string)) {
    throw new Error("sort must be { field: 'startTime' | 'endTime', order: 'asc' | 'desc' }");
  }
  return { field: s.field as TimeField, order: s.order as 'asc' | 'desc' };
}

/**
 * A PPL number literal: `String(v)`, or plain decimal for the exponent form (`1e-7`, `1e+21`),
 * which PPL does not parse, with a point so a large value is a decimal literal, not an integer
 * over a long.
 */
function pplNumber(v: number): string {
  const text = String(v);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!m) return text;
  const [, sign, lead, fraction = '', exponent] = m;
  const digits = lead + fraction;
  const e = Number(exponent);
  // String() uses the exponent form from 1e21 up, where every digit is before the point.
  return e >= 0 ? `${sign}${digits.padEnd(e + 1, '0')}.0` : `${sign}0.${'0'.repeat(-e - 1)}${digits}`;
}

/** A PPL literal of a filter value. */
const pplValue = (v: string | number | boolean) => (typeof v === 'string' ? pplQuote(v) : typeof v === 'number' ? pplNumber(v) : String(v));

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
function rangeOf(options: TimeRange & { since?: Date }, defaultWindow = false, field?: string): Range {
  let fromTime = checkDate('fromTime', options.fromTime);
  const since = checkDate('since', options.since);
  const toTime = checkDate('toTime', options.toTime);
  const timeField = options.timeField ?? 'startTime';
  if (!TIME_FIELDS.includes(timeField)) {
    throw new Error(`timeField must be 'startTime' or 'endTime'; got ${JSON.stringify(timeField)}`);
  }
  if (since !== undefined) {
    if (fromTime !== undefined) throw new Error('pass fromTime or since (deprecated), not both');
    warnOnce('since', 'listRootSpans({ since }) is deprecated: pass fromTime (the same, inclusive) instead');
    fromTime = since;
  }
  if (fromTime && toTime && fromTime.getTime() >= toTime.getTime()) {
    throw new Error(`fromTime must be before toTime; got ${fromTime.toISOString()} and ${toTime.toISOString()}`);
  }
  if (defaultWindow && !fromTime && !toTime && DEFAULT_TIME_WINDOW_MS !== undefined) {
    fromTime = new Date(Date.now() - DEFAULT_TIME_WINDOW_MS);
  }
  return { fromTime, toTime, field: field ?? timeField };
}

/** Whether a range bounds anything. */
const bounded = (range: Range) => range.fromTime !== undefined || range.toTime !== undefined;

/** DSL range filters of a time range. */
function dslRange(range: Range): Record<string, unknown>[] {
  if (!bounded(range)) return [];
  return [
    {
      range: {
        [range.field]: {
          ...(range.fromTime ? { gte: range.fromTime.toISOString() } : {}),
          ...(range.toTime ? { lt: range.toTime.toISOString() } : {}),
        },
      },
    },
  ];
}

/**
 * PPL conditions of a time range. Dates have milliseconds and PPL compares a field with a
 * literal to the millisecond, so the bounds are exact.
 */
function pplRange(range: Range): string[] {
  // A plain name as is (`startTime`); one with other characters back-quoted (`@timestamp`).
  const name = /^\w+$/.test(range.field) ? range.field : fld(range.field);
  return [
    ...(range.fromTime ? [`${name} >= ${pplTimestamp(range.fromTime)}`] : []),
    ...(range.toTime ? [`${name} < ${pplTimestamp(range.toTime)}`] : []),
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
    // Checked now, so a missing client package throws here rather than on the first query.
    requireClientPackage();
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
    const present = this._ppl(`${pplSource(index)} | fields ${fld(field)} | head 1`).then(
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
   * One whole trace: every span, earliest first (ties by span id), or undefined when it has no
   * span. With a time range, the trace is returned only when its start (earliest span start) or,
   * with `timeField: 'endTime'`, its end (latest span end) is in the range; its spans are never
   * cut by the range.
   */
  async getTrace(traceId: string, options: GetTraceOptions = {}): Promise<TraceRecord | undefined> {
    if (typeof traceId !== 'string' || traceId === '') throw new Error('traceId must be a non-empty string');
    const size = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const range = rangeOf(options);
    if (bounded(range) && !(await this._tracesInRange([traceId], range)).has(traceId)) return undefined;
    const { byTrace, cut } = await this._readTraces([traceId], size);
    const spans = byTrace.get(traceId);
    if (!spans) return undefined;
    return cut ? { traceId, spans: spans.slice(0, size), truncated: true } : { traceId, spans };
  }

  /**
   * The whole traces of a session (`gen_ai.conversation.id`, or the attribute older SDK
   * versions wrote): the traces with a span of the session, earliest first (at most
   * `maxTraces`), each with every span, or undefined when there is none. With a time range,
   * only the traces whose start (or, with `timeField: 'endTime'`, end) is in the range. The
   * traces fit `maxSpans` by start time (see `_tracesByStart()`): the first that does not fit
   * gets what is left, truncated, and the ones after it are left out. `truncated` is true when
   * `maxSpans` or `maxTraces` was reached.
   */
  async getSession(sessionId: string, options: GetSessionOptions = {}): Promise<SessionRecord | undefined> {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId must be a non-empty string');
    const size = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const maxTraces = limitOf('maxTraces', options.maxTraces, DEFAULT_MAX_CONVERSATION_TRACES);
    return this._session(sessionId, rangeOf(options), maxTraces, size);
  }

  /** A session's whole traces in the range (see getSession()), or undefined. */
  private async _session(
    sessionId: string,
    range: Range,
    maxTraces: number,
    size: number,
  ): Promise<SessionRecord | undefined> {
    let { traceIds, more } = await this._conversationTraceIds(
      sessionId,
      bounded(range) ? MAX_ROWS_PER_CALL : maxTraces,
    );
    if (bounded(range)) {
      const inRange = await this._tracesInRange(traceIds, range);
      traceIds = traceIds.filter((id) => inRange.has(id));
      more = traceIds.length > maxTraces;
      traceIds = traceIds.slice(0, maxTraces);
    }
    if (traceIds.length === 0) return undefined;
    const { traces, truncated } = await this._tracesByStart(traceIds, size);
    if (traces.length === 0) return undefined;
    return { sessionId, traces, truncated: more || truncated };
  }

  /**
   * Traces within `budget` spans, by start time (earliest first, to the millisecond, ties by
   * trace id): their span counts, the traces that fit in that order, read in one read limited to
   * the spans they count, then the first that does not fit with what is left of the budget,
   * truncated. Spans arriving after the count can cut the trace read last by id (truncated): then
   * the traces are kept up to the first one, by start, the overflow left unread, and no more is
   * read. `truncated` when the budget cut a trace or left one out. Gone traces are skipped.
   */
  private async _tracesByStart(ids: string[], budget: number): Promise<{ traces: TraceRecord[]; truncated: boolean }> {
    const counts = await this._spanCounts(ids);
    const live = ids.filter((id) => counts.has(id)).sort((a, b) => byString(counts.get(a)!.start, counts.get(b)!.start) || byString(a, b));
    let used = 0;
    let k = 0;
    while (k < live.length && used + counts.get(live[k])!.spans <= budget) used += counts.get(live[k++])!.spans;
    const fit = live.slice(0, k);
    const read = await this._readTraces(fit, used);
    const unread = fit.findIndex((id) => read.unread.has(id));
    const traces = (unread < 0 ? fit : fit.slice(0, unread))
      .filter((id) => read.byTrace.has(id))
      .map((id): TraceRecord => (id === read.cut ? { traceId: id, spans: read.byTrace.get(id)!, truncated: true } : { traceId: id, spans: read.byTrace.get(id)! }));
    if (read.cut === undefined && k < live.length && budget > used) {
      const spans = (await this._spanDocs({ traceIds: [live[k]], range: NO_RANGE }, budget - used)).map(mapSpanDoc);
      if (spans.length > 0) traces.push({ traceId: live[k], spans, truncated: true });
    }
    return { traces, truncated: read.cut !== undefined || k < live.length };
  }

  /**
   * The traces of `traceIds` whose start (earliest span `startTime`) or end (latest span
   * `endTime`, with `range.field` endTime) is in the range, decided on span fields so the bounds
   * are exact to the nanosecond: a trace starts at or after `fromTime` when no span starts
   * before it, and before `toTime` when some span does; it ends at or after `fromTime` when some
   * span ends at or after it, and before `toTime` when none does.
   */
  private async _tracesInRange(traceIds: string[], range: Range): Promise<Set<string>> {
    const kept = new Set(traceIds);
    const withSpans = (bound: Range) => this._traceIdsWithSpans(traceIds, bound);
    const field = range.field;
    if (field === 'startTime') {
      if (range.fromTime) for (const id of await withSpans({ field, toTime: range.fromTime })) kept.delete(id);
      if (range.toTime) {
        const started = await withSpans({ field, toTime: range.toTime });
        for (const id of [...kept]) if (!started.has(id)) kept.delete(id);
      }
    } else {
      if (range.fromTime) {
        const ended = await withSpans({ field, fromTime: range.fromTime });
        for (const id of [...kept]) if (!ended.has(id)) kept.delete(id);
      }
      if (range.toTime) for (const id of await withSpans({ field, fromTime: range.toTime })) kept.delete(id);
    }
    return kept;
  }

  /** The traces of `traceIds` with a span in the range, `pageSize` ids at a time. */
  private _traceIdsWithSpans(traceIds: string[], range: Range): Promise<Set<string>> {
    return this._traceIdsWhere(traceIds, { range });
  }

  /**
   * The traces with a span matching `q`, among `traceIds` (`pageSize` ids at a time) or, without
   * them, in the whole index (at most `limit`), each once.
   */
  private async _traceIdsWhere(traceIds: string[] | undefined, q: SpanQuery, limit = MAX_ROWS_PER_CALL): Promise<Set<string>> {
    const found = new Set<string>();
    const chunks = traceIds ? Array.from({ length: Math.ceil(traceIds.length / this._pageSize) }, (_, i) => traceIds.slice(i * this._pageSize, (i + 1) * this._pageSize)) : [undefined];
    for (const chunk of chunks) {
      const query: SpanQuery = chunk ? { ...q, traceIds: chunk } : q;
      const size = chunk ? chunk.length : limit;
      if (this._queryLanguage === 'dsl') {
        const { client, search } = await this._search();
        const response = await search.call(client, {
          index: this._index,
          body: { size: 0, query: this._dslSpanQuery(query), aggs: { by_trace: { terms: { field: TRACE_ID_FIELD, size } } } },
        });
        const aggs = responseBody(response)['aggregations'] as Record<string, unknown> | undefined;
        const buckets = ((aggs?.['by_trace'] as Record<string, unknown> | undefined)?.['buckets'] as Record<string, unknown>[]) ?? [];
        for (const b of buckets) found.add(String(b['key']));
      } else {
        const where = await this._pplSpanWhere(query);
        if (where === undefined) continue;
        const rows = await this._pplKeyset(
          `${pplSource(this._index)}${where === null ? '' : ` | where ${where}`} | stats count() as spans by traceId`,
          [{ field: TRACE_ID_FIELD }],
          size,
        );
        for (const row of rows) found.add(String(row[TRACE_ID_FIELD] ?? ''));
      }
    }
    found.delete('');
    return found;
  }

  /**
   * The candidate traces of a query, in sort order after `after` (keyset on the trace key and
   * trace id), at most `limit`. A candidate has at least one matching span (the window and every
   * filter); its key is the earliest start (sort field `startTime`) or latest end (`endTime`) of
   * its matching spans, to the millisecond, the precision both engines aggregate times to. One
   * aggregation per request, in both languages; with `excludeTestRuns`, the traces of offline
   * runs are left out, and the read asks again after the last one when that left the page short.
   */
  private async _candidates(q: SpanQuery, sort: ListSort, limit: number, after?: TraceKey): Promise<TraceKey[]> {
    const matching: SpanQuery = { ...q, excludeTestRuns: false };
    const found: TraceKey[] = [];
    let last = after;
    for (;;) {
      const want = limit - found.length;
      const batch = await this._candidateBatch(matching, sort, want, last);
      const runs =
        q.excludeTestRuns && batch.length > 0
          ? await this._traceIdsWhere(batch.map((c) => c.traceId), { range: NO_RANGE, testRunsOnly: true })
          : new Set<string>();
      for (const c of batch) if (!runs.has(c.traceId)) found.push(c);
      if (batch.length < want || found.length >= limit) return found;
      last = batch[batch.length - 1];
    }
  }

  /**
   * One DSL candidate aggregation: the traces of `query` as terms buckets with their key, those
   * the `selector` script keeps (on the key and `k0`), sorted by key then trace id, `limit` at
   * most. Every candidate is one bucket, so the selector and the sort see them all; past
   * MAX_PAGED_TRACES it throws rather than read a part.
   */
  private async _dslCandidates(query: Record<string, unknown>, sort: ListSort, limit: number, selector?: string, k0?: number): Promise<TraceKey[]> {
    const { client, search } = await this._search();
    const fn = sort.field === 'startTime' ? 'min' : 'max';
    const response = await search.call(client, {
      index: this._index,
      body: {
        size: 0,
        query,
        aggs: {
          by_trace: {
            terms: { field: TRACE_ID_FIELD, size: MAX_PAGED_TRACES },
            aggs: {
              k: { [fn]: { field: sort.field } },
              ...(selector ? { after: { bucket_selector: { buckets_path: { k: 'k' }, script: { source: selector, params: { k0 } } } } } : {}),
              page: { bucket_sort: { sort: [{ k: { order: sort.order } }, { _key: { order: sort.order } }], size: limit } },
            },
          },
        },
      },
    });
    // No index matches (a wildcard over nothing): no aggregation, no candidates.
    const byTrace = (responseBody(response)['aggregations'] as Record<string, unknown> | undefined)?.['by_trace'] as Record<string, unknown> | undefined;
    if (!byTrace) return [];
    if (Number(byTrace['sum_other_doc_count']) > 0) throw new Error(TOO_MANY_TRACES_MESSAGE);
    // A trace whose spans have no value of the sort field has no key (null) and cannot be
    // ordered: bucket_sort and bucket_selector skip it (their default gap_policy).
    return (byTrace['buckets'] as Record<string, unknown>[]).map((b) => ({
      traceId: String(b['key']),
      key: new Date((b['k'] as { value: number }).value).toISOString(),
    }));
  }

  /** One request of `_candidates()`: at most `limit` candidate traces after `after`. */
  private async _candidateBatch(q: SpanQuery, sort: ListSort, limit: number, after?: TraceKey): Promise<TraceKey[]> {
    const desc = sort.order === 'desc';
    const fn = sort.field === 'startTime' ? 'min' : 'max';
    if (this._queryLanguage === 'dsl') {
      const query = this._dslSpanQuery(q);
      if (!after) return this._dslCandidates(query, sort, limit);
      // A bucket_selector can test only numbers, not the trace id, so the keyset is two requests:
      // the traces tied with the last key and after its trace id (a span-level range on traceId,
      // exact: every span of a trace has its id), then the traces with a key past it.
      const k0 = Date.parse(after.key);
      const range = desc ? { lt: after.traceId } : { gt: after.traceId };
      const ties = await this._dslCandidates({ bool: { filter: [query, { range: { [TRACE_ID_FIELD]: range } }] } }, sort, limit, 'params.k == params.k0', k0);
      if (ties.length >= limit) return ties;
      const past = await this._dslCandidates(query, sort, limit - ties.length, desc ? 'params.k < params.k0' : 'params.k > params.k0', k0);
      return [...ties, ...past];
    }
    const where = await this._pplSpanWhere(q, sort.field);
    if (where === undefined) return [];
    const order = desc ? '- sdk_key, - traceId' : 'sdk_key, traceId';
    const keys: TraceKey[] = [];
    // PPL returns at most plugins.query.size_limit rows: ask again after the last row until the
    // page is full or a request returns nothing.
    await this._paged<TraceKey>(
      limit,
      async (size, row) => {
        const from = row ?? after;
        const op = desc ? '<' : '>';
        const at = from ? pplQuote(from.key.replace('T', ' ').slice(0, 23)) : '';
        const keyset = from ? ` | where sdk_key ${op} ${at} or (sdk_key = ${at} and traceId ${op} ${pplQuote(from.traceId)})` : '';
        const rows = pplRows(
          await this._ppl(
            `${pplSource(this._index)}${where === null ? '' : ` | where ${where}`} | stats ${fn}(${sort.field}) as sdk_raw by traceId | where isnotnull(sdk_raw)` +
              // The key at the millisecond, as a fixed-width string (so the keyset, the sort and the
              // cursor agree also when the engine aggregates below the millisecond).
              ` | eval sdk_key = substring(date_format(sdk_raw, '%Y-%m-%d %H:%i:%s.%f'), 1, 23)${keyset} | sort ${order} | head ${size}`,
          ),
        );
        return rows.map((r) => ({ traceId: String(r[TRACE_ID_FIELD]), key: `${String(r['sdk_key']).replace(' ', 'T')}Z` }));
      },
      (page) => {
        keys.push(...page);
        return limit - keys.length;
      },
    );
    return keys;
  }

  /**
   * A page of whole traces: the candidates (see `_candidates()`) after the cursor, in sort order,
   * each with all its spans, within `maxSpans` spans in all (see `_pageOfTraces()`): the traces
   * that fit by their span counts, in result order; the first that does not fit ends the page
   * (the next page reads it with a fresh budget), and a first one over the budget is returned
   * with `maxSpans` spans, `truncated: true`, and the next page moves past it. `nextCursor` is set
   * when there may be more traces. The default window is `[now - 15 minutes, now)` of the first
   * page, kept for the later pages.
   *
   * Paging over a window that is still receiving spans can repeat or skip a trace whose spans
   * arrive late (its key moves); page over a window that ended a few minutes ago for stable
   * results.
   */
  async pageTraces(options: PageTracesOptions = {}): Promise<TracePage> {
    const pageSize = limitOf('pageSize', options.pageSize, 50);
    const maxSpans = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const sort = sortOf(options.sort, 'desc');
    const { range, after, hash } = this._pageStart('traces', options, sort);
    const q = queryOf(options, range, true, this._queryLanguage);
    const page = await this._candidates(q, sort, pageSize + 1, after);
    const ids = page.slice(0, pageSize).map((c) => c.traceId);
    const { traces, upTo } = await this._pageOfTraces(ids, maxSpans);
    // More when the page had more candidates, or when the read stopped before its last one.
    const more = page.length > pageSize || (ids.length > 0 && upTo !== ids[ids.length - 1]);
    const last = page.find((c) => c.traceId === upTo);
    return {
      traces,
      ...(more && last ? { nextCursor: encodeCursor({ kind: 'traces', sort, timeField: range.field as TimeField, range, key: [last.key, last.traceId], q: hash }) } : {}),
    };
  }

  /**
   * Whole traces, newest first by default: the first page of pageTraces() with `maxTraces` as
   * its page size (see pageTraces()). A trace cut by `maxSpans` has `truncated: true`.
   */
  async listTraces(options: ListTracesOptions = {}): Promise<TraceRecord[]> {
    const { maxTraces, ...rest } = options;
    return (await this.pageTraces({ ...rest, pageSize: limitOf('maxTraces', maxTraces, 50) })).traces;
  }

  /**
   * The time range, the keyset start and the query hash of a page read: from the cursor when
   * given (its window was resolved, and frozen, on the first page), else from the options.
   */
  private _pageStart(
    kind: CursorKind,
    options: TimeRange & SpanFilters & { cursor?: string },
    sort: ListSort,
  ): { range: Range; after?: TraceKey; hash: string } {
    // Checked first: invalid dates throw before anything else is computed from them.
    const resolved = rangeOf(options, true);
    // The default window ends now: frozen into the cursor, later pages read the same window.
    if (options.fromTime === undefined && options.toTime === undefined && resolved.fromTime && !resolved.toTime) {
      resolved.toTime = new Date(resolved.fromTime.getTime() + DEFAULT_TIME_WINDOW_MS!);
    }
    const hash = queryHash([
      this._index,
      this._queryLanguage,
      options.timeField ?? 'startTime',
      sort.field,
      sort.order,
      options.fromTime?.toISOString?.() ?? null,
      options.toTime?.toISOString?.() ?? null,
      canonicalFilters(queryOf(options, NO_RANGE, true, this._queryLanguage)),
    ]);
    if (options.cursor === undefined) return { range: resolved, hash };
    const cursor = decodeCursor(options.cursor);
    if (cursor.kind !== kind || cursor.q !== hash) throw new Error(CURSOR_MISMATCH_MESSAGE);
    const range: Range = {
      field: cursor.time_field,
      ...(cursor.window[0] ? { fromTime: new Date(cursor.window[0]) } : {}),
      ...(cursor.window[1] ? { toTime: new Date(cursor.window[1]) } : {}),
    };
    return { range, after: { key: cursor.key[0], traceId: cursor.key[1] }, hash };
  }

  /**
   * The number of spans and the start (earliest span `startTime`, a `timeKey()` cut to the
   * millisecond, in both languages) of each trace of `traceIds` that has any (one aggregation per ID_CHUNK ids). A
   * trace with none (gone since it was found) is absent.
   */
  private async _spanCounts(traceIds: string[]): Promise<Map<string, { spans: number; start: string }>> {
    const counts = new Map<string, { spans: number; start: string }>();
    // PPL: not a span index, no spans (as _pplSpanWhere()).
    if (this._queryLanguage === 'ppl' && !(await this._mapped(this._index, 'startTime'))) return counts;
    for (const chunk of chunksOf(traceIds)) {
      if (this._queryLanguage === 'dsl') {
        const { client, search } = await this._search();
        const response = await search.call(client, {
          index: this._index,
          body: {
            size: 0,
            query: { terms: { [TRACE_ID_FIELD]: chunk } },
            aggs: { by_trace: { terms: { field: TRACE_ID_FIELD, size: chunk.length }, aggs: { trace_start: { min: { field: 'startTime' } } } } },
          },
        });
        type Bucket = { key: unknown; doc_count: unknown; trace_start: { value: number | null } };
        const aggs = responseBody(response)['aggregations'] as { by_trace?: { buckets: Bucket[] } } | undefined;
        for (const b of aggs?.by_trace?.buckets ?? []) {
          counts.set(String(b.key), { spans: Number(b.doc_count), start: b.trace_start.value === null ? '' : timeKey(new Date(b.trace_start.value).toISOString()).slice(0, 23) });
        }
      } else {
        const rows = await this._pplKeyset(
          `${pplSource(this._index)} | where ${pplIn(TRACE_ID_FIELD, chunk)} | stats count() as spans, min(startTime) as trace_start by traceId`,
          [{ field: TRACE_ID_FIELD }],
          chunk.length,
        );
        // To the millisecond, as DSL aggregates it, so both order alike.
        for (const row of rows) counts.set(String(row[TRACE_ID_FIELD]), { spans: Number(row['spans']), start: timeKey(row['trace_start']).slice(0, 23) });
      }
    }
    return counts;
  }

  /**
   * One read of the spans of `traceIds`, sorted by trace id, then start time and span id (ID_CHUNK
   * ids per request, in id order; paged under the cluster's row cap), at most `maxSpans + 1`,
   * grouped by trace. More than `maxSpans` spans (spans that arrived after a count) can only cut
   * the trace read last, by id: `cut`, its spans up to `maxSpans` in all. `unread` are the traces
   * the overflow left out: those after `cut` by id, and `cut` itself when none of its spans fit.
   */
  private async _readTraces(traceIds: string[], maxSpans: number): Promise<{ byTrace: Map<string, SpanRecord[]>; cut?: string; unread: Set<string> }> {
    const byTrace = new Map<string, SpanRecord[]>();
    if (traceIds.length === 0) return { byTrace, unread: new Set() };
    let docs = await readChunks([...traceIds].sort(), maxSpans + 1, (chunk, left) => this._spanDocs({ traceIds: chunk, range: NO_RANGE }, left, BY_TRACE));
    const cut = docs.length > maxSpans ? String(docs[maxSpans][TRACE_ID_FIELD]) : undefined;
    docs = docs.slice(0, maxSpans);
    for (const doc of docs) {
      const span = mapSpanDoc(doc);
      byTrace.set(span.traceId, [...(byTrace.get(span.traceId) ?? []), span]);
    }
    const unread = new Set(cut === undefined ? [] : traceIds.filter((id) => id >= cut && !byTrace.has(id)));
    return { byTrace, cut, unread };
  }

  /**
   * A page of whole traces in result order (`ids`): their span counts, the traces that fit
   * `maxSpans` in result order, then one read of those. The first trace that does not fit ends
   * the page (the next page starts with it); a first trace over the budget is read alone, up to
   * `maxSpans` spans, truncated. Spans arriving after the count can overflow the read: the trace
   * read last by id is returned truncated, and the page ends before the first trace in result
   * order the overflow left unread. A trace gone since it was found is skipped. `upTo` is the
   * last id the page covers.
   */
  private async _pageOfTraces(ids: string[], maxSpans: number): Promise<{ traces: TraceRecord[]; upTo?: string }> {
    // A trace read alone, up to maxSpans spans (truncated when over), or undefined when it is gone.
    const alone = async (id: string) => {
      const { byTrace, cut } = await this._readTraces([id], maxSpans);
      const spans = byTrace.get(id);
      return spans && { traces: [cut ? { traceId: id, spans, truncated: true as const } : { traceId: id, spans }], upTo: id };
    };
    const counts = await this._spanCounts(ids);
    const fit: string[] = [];
    let used = 0;
    let upTo: string | undefined;
    for (const id of ids) {
      const n = counts.get(id)?.spans;
      if (n !== undefined && used + n > maxSpans) {
        if (fit.length > 0) break;
        // A first trace over the whole budget: its earliest spans, truncated; gone, the walk goes on.
        const one = await alone(id);
        if (one) return one;
      }
      upTo = id;
      if (n === undefined || used + n > maxSpans) continue;
      fit.push(id);
      used += n;
    }
    const { byTrace, cut, unread } = await this._readTraces(fit, maxSpans);
    // The page ends before the first trace the overflow left unread. First, it is read alone;
    // gone, it is skipped and the page keeps the traces read.
    while (fit.length > 0 && unread.has(fit[0])) {
      const one = await alone(fit[0]);
      if (one) return one;
      fit.shift();
    }
    const at = fit.findIndex((id) => unread.has(id));
    if (at > 0) {
      fit.splice(at);
      upTo = fit[at - 1];
    }
    const traces = fit
      .filter((id) => byTrace.has(id))
      .map((id): TraceRecord => (id === cut ? { traceId: id, spans: byTrace.get(id)!, truncated: true } : { traceId: id, spans: byTrace.get(id)! }));
    return { traces, upTo };
  }

  /**
   * One session id per trace of `traceIds`, by one rule in both languages: the session value of
   * the trace's earliest span that carries one (`gen_ai.conversation.id`, else an older SDK's
   * attribute; among `sessionIds` when given), earliest at the millisecond the aggregations give,
   * ties by the smaller value. Read by aggregation, `pageSize` traces at a time.
   */
  private async _sessionIdsOf(traceIds: string[], sessionIds?: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const fields = [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS];
    for (let i = 0; i < traceIds.length; i += this._pageSize) {
      const chunk = traceIds.slice(i, i + this._pageSize);
      for (const field of fields) {
        const todo = chunk.filter((id) => !found.has(id));
        if (todo.length === 0) break;
        // Per trace, each session value with its earliest span start.
        // A missing first start (no time on the spans) sorts last.
        const firsts: Array<{ traceId: string; session: string; first: string }> = [];
        const LAST = '~';
        if (this._queryLanguage === 'dsl') {
          const { client, search } = await this._search();
          const filter: Record<string, unknown>[] = [{ terms: { [TRACE_ID_FIELD]: todo } }, { exists: { field } }];
          if (sessionIds) filter.push({ terms: { [field]: sessionIds } });
          const response = await search.call(client, {
            index: this._index,
            body: {
              size: 0,
              query: { bool: { filter } },
              aggs: {
                by_trace: {
                  terms: { field: TRACE_ID_FIELD, size: todo.length },
                  // The session with the earliest span first (ties by value): one bucket is enough.
                  aggs: {
                    session: {
                      terms: { field, size: 1, order: [{ first: 'asc' }, { _key: 'asc' }] },
                      aggs: { first: { min: { field: 'startTime' } } },
                    },
                  },
                },
              },
            },
          });
          type Bucket = { key: unknown; session: { buckets: Array<{ key: unknown; first: { value: number | null } }> } };
          // No aggregations (no index matches): no session ids.
          const aggs = responseBody(response)['aggregations'] as { by_trace?: { buckets: Bucket[] } } | undefined;
          for (const b of aggs?.by_trace?.buckets ?? []) {
            for (const v of b.session.buckets) {
              const value = v.first.value;
              const first = typeof value === 'number' ? timeKey(new Date(value).toISOString()) : LAST;
              firsts.push({ traceId: String(b.key), session: String(v.key), first });
            }
          }
        } else {
          if (!(await this._mapped(this._index, field))) continue;
          const match = sessionIds ? pplEq(field, sessionIds) : `isnotnull(${fld(field)})`;
          const rows = await this._pplKeyset(
            `${pplSource(this._index)} | where ${pplIn(TRACE_ID_FIELD, todo)} and ${match}` +
              ` | stats min(startTime) as first by traceId, ${fld(field)} | eval ${PPL_SESSION} = ${fld(field)}`,
            [{ field: TRACE_ID_FIELD }, { field: PPL_SESSION }],
            // Every (trace, session) pair of the chunk.
            todo.length * MAX_SESSIONS_PER_TRACE,
          );
          for (const row of rows) {
            const first = row['first'] === null || row['first'] === undefined ? LAST : timeKey(pplTimeToIso(row['first']));
            firsts.push({ traceId: String(row[TRACE_ID_FIELD]), session: String(row[PPL_SESSION]), first });
          }
        }
        const best = new Map<string, { session: string; first: string }>();
        for (const f of firsts) {
          // An empty value is no session.
          if (f.session === '') continue;
          const b = best.get(f.traceId);
          const ms = f.first.slice(0, 23);
          if (!b || ms < b.first.slice(0, 23) || (ms === b.first.slice(0, 23) && f.session < b.session)) best.set(f.traceId, f);
        }
        for (const [traceId, b] of best) found.set(traceId, b.session);
      }
    }
    return found;
  }

  /**
   * A page of sessions, in the sort order of their key (the earliest start, or latest end, of
   * their candidate traces' keys; see `_candidates()`), ties by session id. A trace belongs to the
   * session of its earliest span that carries one (see `_sessionIdsOf()`). Each session holds its
   * candidate traces, earliest first, whole, at most `maxTraces` each and `maxSpans` spans in all;
   * `truncated` when a limit cut it. Sessions fit by their traces' span counts, in result order,
   * as `pageTraces()` traces; a first session over the budget keeps its traces by start while they
   * fit, then the next one with what is left of the budget, truncated. Every candidate trace of the window is read (by aggregation)
   * to place each session exactly.
   *
   * Paging over a window that is still receiving spans can repeat or skip a session whose spans
   * arrive late; page over a window that ended a few minutes ago for stable results.
   */
  async pageSessions(options: PageSessionsOptions = {}): Promise<SessionPage> {
    const pageSize = limitOf('pageSize', options.pageSize, 50);
    const maxTraces = limitOf('maxTraces', options.maxTraces, DEFAULT_MAX_CONVERSATION_TRACES);
    const budget = limitOf('maxSpans', options.maxSpans, MAX_ROWS_PER_CALL);
    const sort = sortOf(options.sort, 'desc');
    const { range, after, hash } = this._pageStart('sessions', options, sort);
    const q = queryOf(options, range, true, this._queryLanguage);
    // Every candidate is read to place the sessions: past MAX_PAGED_TRACES it throws, as DSL.
    let candidates: TraceKey[];
    try {
      candidates = await this._candidates(q, sort, MAX_PAGED_TRACES + 1);
    } catch (error) {
      // DSL's own message suggests PPL, which cannot place more either.
      if (error instanceof Error && error.message === TOO_MANY_TRACES_MESSAGE) throw new Error(TOO_MANY_SESSION_TRACES_MESSAGE);
      throw error;
    }
    if (candidates.length > MAX_PAGED_TRACES) throw new Error(TOO_MANY_SESSION_TRACES_MESSAGE);
    const sessionOf = await this._sessionIdsOf(
      candidates.map((c) => c.traceId),
      q.sessionIds,
    );
    // Each session's traces (the candidates it holds) and its key: the earliest of its traces'
    // keys by start, the latest by end.
    const bySession = new Map<string, TraceKey[]>();
    for (const c of candidates) {
      const id = sessionOf.get(c.traceId);
      if (id !== undefined) bySession.set(id, [...(bySession.get(id) ?? []), c]);
    }
    // The traces of a session, earliest key first: its key is the first (start) or the last (end).
    const keyOf = (traces: TraceKey[]) => {
      const keys = traces.map((t) => t.key).sort();
      return sort.field === 'startTime' ? keys[0] : keys[keys.length - 1];
    };
    const desc = sort.order === 'desc';
    const order = (x: TraceKey, y: TraceKey) => (desc ? -1 : 1) * compareKeys(x, y);
    const sorted = [...bySession].map(([id, traces]) => ({ traceId: id, key: keyOf(traces) })).sort(order);
    const rest = after ? sorted.filter((x) => order(x, after) > 0) : sorted;
    // The page's sessions, each with its traces earliest key first (at most maxTraces): their span
    // counts, the sessions that fit maxSpans in result order, then one read of their traces. A
    // session whose traces are all gone is skipped and the walk goes on (counted pageSize at a time).
    const held = (x: TraceKey) => {
      const ids = [...bySession.get(x.traceId)!].sort(compareKeys).map((t) => t.traceId);
      return { x, held: ids.slice(0, maxTraces), total: ids.length };
    };
    let fitted: Array<ReturnType<typeof held> & { through: number }> = [];
    let used = 0;
    let consumed = 0;
    let cut = false;
    let partial: { x: TraceKey; traces: TraceRecord[]; truncated: boolean } | undefined;
    walk: while (consumed < rest.length && fitted.length < pageSize && !cut && !partial) {
      const page = rest.slice(consumed, consumed + pageSize - fitted.length).map(held);
      const counts = await this._spanCounts(page.flatMap((p) => p.held));
      for (const p of page) {
        const live = p.held.filter((id) => counts.has(id));
        const size = live.reduce((n, id) => n + counts.get(id)!.spans, 0);
        if (live.length > 0 && used + size > budget) {
          if (fitted.length > 0) {
            cut = true;
            break walk;
          }
          // A first session over the budget: its traces by start while they fit, then the next one
          // with what is left of the budget, truncated.
          consumed += 1;
          const over = await this._tracesByStart(live, budget);
          partial = { x: p.x, traces: over.traces, truncated: p.total > maxTraces || over.truncated };
          break walk;
        }
        consumed += 1;
        // A session whose traces are all gone is skipped.
        if (live.length === 0) continue;
        fitted.push({ ...p, held: live, through: consumed });
        used += size;
      }
    }
    const read = await this._readTraces(fitted.flatMap((p) => p.held), budget);
    // The page ends before the first session with a trace the overflow left unread. First, its
    // traces are read alone, by start, as a first session over the budget.
    const at = fitted.findIndex((p) => p.held.some((id) => read.unread.has(id)));
    if (at === 0) {
      const p = fitted[0];
      const alone = await this._tracesByStart(p.held, budget);
      partial = { x: p.x, traces: alone.traces, truncated: alone.truncated || p.total > maxTraces };
      consumed = p.through;
      fitted = [];
    } else if (at > 0) {
      fitted = fitted.slice(0, at);
      consumed = fitted[at - 1].through;
      cut = true;
    }
    const byStart = (a: TraceRecord, b: TraceRecord) => byString(timeKey(a.spans[0].startTime), timeKey(b.spans[0].startTime)) || byString(a.traceId, b.traceId);
    const sessions: SessionRecord[] = [];
    let last: TraceKey | undefined;
    for (const p of fitted) {
      last = p.x;
      const traces = p.held
        .filter((id) => read.byTrace.has(id))
        .map((id): TraceRecord => (id === read.cut ? { traceId: id, spans: read.byTrace.get(id)!, truncated: true } : { traceId: id, spans: read.byTrace.get(id)! }))
        .sort(byStart);
      if (traces.length === 0) continue;
      sessions.push({ sessionId: p.x.traceId, traces, truncated: p.total > maxTraces || traces.some((t) => t.truncated === true) });
    }
    if (partial) {
      last = partial.x;
      if (partial.traces.length > 0) sessions.push({ sessionId: partial.x.traceId, traces: partial.traces.sort(byStart), truncated: partial.truncated });
    }
    // The last consumed session, also one skipped as gone.
    if (!partial && consumed > 0) last = rest[consumed - 1];
    const more = cut || rest.length > consumed;
    return {
      sessions,
      ...(more && last ? { nextCursor: encodeCursor({ kind: 'sessions', sort, timeField: range.field as TimeField, range, key: [last.key, last.traceId], q: hash }) } : {}),
    };
  }

  /** Sessions: the first page of pageSessions() with `maxSessions` as its page size. */
  async listSessions(options: ListSessionsOptions = {}): Promise<SessionRecord[]> {
    const { maxSessions, ...rest } = options;
    return (await this.pageSessions({ ...rest, pageSize: limitOf('maxSessions', maxSessions, 50) })).sessions;
  }

  /**
   * Spans matching every filter given, earliest first (ties by trace and span id), each span's
   * own `startTime` (or `endTime`, per `timeField`) in the time range (default: the last 15
   * minutes), at most `maxResults` (default 1000). `excludeTestRuns` (default false) leaves out
   * spans that carry a test run id. A filter on a field the index does not map matches nothing.
   */
  async listSpans(options: ListSpansOptions = {}): Promise<SpanRecord[]> {
    const limit = limitOf('maxResults', options.maxResults, 1000);
    const docs = await this._spanDocs(
      queryOf(options, rangeOf(options, true), false, this._queryLanguage, true),
      limit,
      sortOf(options.sort, 'asc'),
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
    const { traceIds, more } = await this._conversationTraceIds(identifier, maxTraces);
    const docs = await this._spanDocs({ traceIds: traceIds.length > 0 ? traceIds : [identifier], range: NO_RANGE }, size + 1);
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
  private async _conversationTraceIds(id: string, maxTraces: number): Promise<{ traceIds: string[]; more: boolean }> {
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
    const where = match;
    // Traces by their first span, earliest first; ties by trace id, as the DSL terms order.
    const rows = await this._pplKeyset(
      `${pplSource(index)} | where ${where}` +
        ` | stats min(startTime) as first_start by traceId | eval ${PPL_KEY} = cast(first_start as string)`,
      [{ field: PPL_KEY }, { field: TRACE_ID_FIELD }],
      maxTraces + 1,
    );
    // Each trace once: a trace whose first start moved between two pages (a span added) can come
    // back on the next page under its new key.
    const traceIds = [...new Set(rows.map((row) => String(row[TRACE_ID_FIELD] ?? '')).filter(Boolean))];
    return { traceIds: traceIds.slice(0, maxTraces), more: traceIds.length > maxTraces };
  }

  /** The spans a query matches, `limit` at most, earliest first, in pages, each once. */
  private async _spanDocs(q: SpanQuery, limit: number, sort: ListSort = DEFAULT_SORT): Promise<Record<string, unknown>[]> {
    if (this._queryLanguage === 'dsl') return this._dslSpans(this._dslSpanQuery(q), limit, sort);
    const where = await this._pplSpanWhere(q, sort.field);
    return where === undefined ? [] : this._pplSpans(where, limit, sort);
  }

  private _dslSpanQuery(q: SpanQuery): Record<string, unknown> {
    const { filter, mustNot } = dslFilters(q);
    return { bool: mustNot.length > 0 ? { filter, must_not: mustNot } : { filter } };
  }

  /**
   * The PPL condition of a span query (null: no condition), naming only mapped fields;
   * undefined when nothing can match (a filter on a field the index does not map).
   */
  private async _pplSpanWhere(q: SpanQuery, sortField: TimeField = 'startTime'): Promise<string | null | undefined> {
    if (!(await this._mapped(this._index, sortField))) return undefined;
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
    // Every field a filter names must be mapped: PPL rejects an unmapped field (DSL matches nothing).
    const need = async (field: string) => this._mapped(index, field);
    const conditions: string[] = [];
    if (q.traceIds) conditions.push(pplEq(TRACE_ID_FIELD, q.traceIds));
    if (q.sessionIds) {
      const sessionIds = q.sessionIds;
      const fields = [...(await this._mappedFields(index, [CONVERSATION_FIELD, ...LEGACY_CONVERSATION_FIELDS]))];
      if (fields.length === 0) return undefined;
      conditions.push(`(${fields.map((f) => pplEq(f, sessionIds)).join(' or ')})`);
    }
    if (q.testRunsOnly) {
      if (!(await need(TEST_RUN_FIELD))) return undefined;
      conditions.push(`isnotnull(${fld(TEST_RUN_FIELD)})`);
    }
    for (const [field, values] of q.terms ?? []) {
      if (!(await need(field))) return undefined;
      conditions.push(`${fld(field)} in (${values.map(pplValue).join(', ')})`);
    }
    if (q.isRoot !== undefined) conditions.push(q.isRoot ? "parentSpanId = ''" : "parentSpanId != ''");
    if (q.hasError !== undefined) {
      const mapped = await need(STATUS_FIELD);
      if (q.hasError) {
        if (!mapped) return undefined;
        conditions.push(`${fld(STATUS_FIELD)} = ${ERROR_STATUS}`);
      } else if (mapped) {
        conditions.push(`(isnull(${fld(STATUS_FIELD)}) or ${fld(STATUS_FIELD)} != ${ERROR_STATUS})`);
      }
    }
    if (q.minDurationNanos !== undefined || q.maxDurationNanos !== undefined) {
      if (!(await need(DURATION_FIELD))) return undefined;
      if (q.minDurationNanos !== undefined) conditions.push(`${DURATION_FIELD} >= ${q.minDurationNanos}`);
      if (q.maxDurationNanos !== undefined) conditions.push(`${DURATION_FIELD} <= ${q.maxDurationNanos}`);
    }
    if (q.pplFilter !== undefined) conditions.push(`(${q.pplFilter})`);
    if (q.excludeTestRuns && (await need(TEST_RUN_FIELD))) {
      conditions.push(`isnull(${fld(TEST_RUN_FIELD)})`);
    }
    if (bounded(q.range)) {
      if (!(await need(q.range.field))) return undefined;
      conditions.push(...pplRange(q.range));
    }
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
  private async _dslSpans(
    query: Record<string, unknown>,
    limit: number,
    sort: ListSort = DEFAULT_SORT,
  ): Promise<Record<string, unknown>[]> {
    const docs = new SpanList();
    const time = { [sort.field]: { order: sort.order, unmapped_type: 'date' } };
    const id = { traceId: { order: sort.order } };
    const order = [...('traceFirst' in sort ? [id, time] : [time, id]), { spanId: { order: sort.order } }];
    await this._dslPages(this._index, query, order, limit, (page) => {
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
  private async _pplSpans(where: string | null, limit: number, sort: ListSort = DEFAULT_SORT): Promise<Record<string, unknown>[]> {
    const desc = sort.order === 'desc';
    const rows = await this._pplKeyset(
      `${pplSource(this._index)}${where === null ? '' : ` | where ${where}`} | eval ${PPL_KEY} = cast(${sort.field} as string)`,
      'traceFirst' in sort
        ? [{ field: TRACE_ID_FIELD, desc }, { field: PPL_KEY, desc }, { field: 'spanId', desc }]
        : [{ field: PPL_KEY, desc }, { field: TRACE_ID_FIELD, desc }, { field: 'spanId', desc }],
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
      query: queryOf(options, rangeOf(options, true), true, this._queryLanguage, true),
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
    const anyTime = dslFilters({ ...f.query, range: NO_RANGE });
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
      await readChunks(traceIds, Infinity, (chunk) => this._dslSpans(bool([agentRootQuery(), { terms: { [TRACE_ID_FIELD]: chunk } }, ...anyTime.filter]), MAX_CANDIDATES)),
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
    const filters = await this._pplConditions({ ...f.query, range: NO_RANGE });
    if (filters === undefined) return undefined;
    const where = [root, ...filters].join(' and ');
    if (bounded(f.query.range) && !(await this._mapped(index, f.query.range.field))) return undefined;
    const since = pplRange(f.query.range).map((c) => ` and ${c}`).join('');

    // 1. Up to maxResults distinct traces with an agent root (since `since`), newest first.
    // PPL aggregates timestamps to the millisecond: when the page is full, the traces tied with
    // the last one at that millisecond are read too, and ordered to the nanosecond below.
    const traces =
      `${pplSource(index)} | where ${where}${since} | stats max(startTime) as latest by traceId` +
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
    // Each chunk up to MAX_CANDIDATES spans, one chunk at a time.
    const spansOf = (condition: string) => readChunks(traceIds, Infinity, (chunk) => this._pplSpans(`${condition} and ${pplIn(TRACE_ID_FIELD, chunk)}`, MAX_CANDIDATES));
    const byTrace = pickRoots(await spansOf(where));
    // The order is by the newest matching span in the range, as step 1 and DSL pick them: with
    // a range, a span after it must not move (or cut) a trace.
    // (List reads are always bounded: by the range, else the default window.)
    const inRange = pickRoots(await spansOf(`${where}${since}`));
    // Step 1 picked each trace by a matching span in the range, which this read normally finds
    // again; past the read's cap, or after a deletion between the reads, the newest at any time.
    const newest = (id: string) => (inRange.get(id) ?? byTrace.get(id)!).newest;
    const ordered = traceIds
      .filter((id) => byTrace.has(id))
      .sort((x, y) => compareDesc(newest(x), newest(y)) || compareDesc(x, y));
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
    options?: Omit<TimeRange, 'timeField'> & {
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
    const range = rangeOf({ fromTime: options?.fromTime, toTime: options?.toTime }, false, RESULT_TIME_FIELD);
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
    range: Range,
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
    filter.push(...dslRange(range));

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
    range: Range,
  ): Promise<string[] | undefined> {
    const index = this._evaluationIndex;
    const filters: Array<[string, string]> = [['eventName', EVALUATION_RESULT_EVENT]];
    if (options.evaluator) filters.push([EVALUATOR_NAME_FIELD, options.evaluator]);
    if (options.evaluationName) filters.push([EVALUATION_NAME_FIELD, options.evaluationName]);
    // A missing index, or one without a filtered field, has no matching result.
    const needed = [TRACE_ID_FIELD, ...filters.map(([field]) => field)];
    if (bounded(range)) needed.push(RESULT_TIME_FIELD);
    const mapped = await this._mappedFields(index, needed);
    if (mapped.size < needed.length) return undefined;
    const where = [
      ...filters.map(([field, value]) => `${fld(field)} = ${pplQuote(value)}`),
      pplIn(TRACE_ID_FIELD, traceIds),
      ...pplRange(range),
    ].join(' and ');
    const rows = await this._pplKeyset(
      `${pplSource(index)} | where ${where} | stats count() as results by traceId`,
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
      const id = JSON.stringify([doc[TRACE_ID_FIELD], doc['spanId']]);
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
