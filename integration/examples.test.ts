// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * The examples against the integration stack (integration/docker-compose.yml: OTel Collector,
 * Data Prepper, OpenSearch). Each example runs as its README says, in its own install, with
 * real OTLP export to the collector and real OpenSearch reads; only the model is the scripted
 * fake of the smoke tests (tests/helpers/fake_services.ts), so no model is called. What the
 * example sent is read back through the SDK's own retriever and the evaluation index.
 *
 * A case runs only when EXAMPLE names its folder; the Examples workflow runs one folder per job
 * next to the smoke job:
 *
 *   docker compose -p sdkts-it -f integration/docker-compose.yml up -d --wait
 *   cd examples/tracing/strands && npm install && npm install --no-save ../../../<sdk>.tgz && cd -
 *   EXAMPLE=tracing/strands pnpm vitest run --config vitest.integration.config.ts integration/examples.test.ts
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever, type SpanRecord } from '../src/index.js';
import { startFakeServices, type FakeServices } from '../tests/helpers/fake_services.js';
import { attrs, EVALUATION_INDEX, OPENSEARCH_URL, OTLP_HTTP_URL, search, waitFor } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXAMPLES = join(ROOT, 'examples');
const EXAMPLE = process.env.EXAMPLE;
const TIMEOUT = 600_000;
const WAIT = { timeoutMs: 120_000, intervalMs: 2_000 };

type Doc = Record<string, unknown>;

/** The example folders: basics, github-action, and every folder with a package.json under the groups. */
function exampleFolders(): string[] {
  const folders = ['basics', 'github-action'];
  for (const group of ['tracing', 'evals', 'end-to-end']) {
    for (const entry of readdirSync(join(EXAMPLES, group), { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(EXAMPLES, group, entry.name, 'package.json'))) folders.push(`${group}/${entry.name}`);
    }
  }
  return folders.sort();
}

/** The `example:` list of the stack job's matrix in the Examples workflow. */
function stackMatrix(): string[] {
  const text = readFileSync(join(ROOT, '.github/workflows/examples.yml'), 'utf8');
  const job = text.slice(text.indexOf('\n  stack:'));
  const block = /^\s*example:\s*\n((?:\s+- .+\n)+)/m.exec(job);
  return (block?.[1] ?? '').split('\n').map((l) => l.replace(/^\s*- /, '').trim()).filter(Boolean).sort();
}

/** The folders this file has a case for (kept in sync by IT-EXM-001). */
const CASES = [
  'basics',
  'end-to-end/strands-observability-agent',
  'evals/native',
  'github-action',
  'tracing/anthropic',
  'tracing/bedrock',
  'tracing/langgraph',
  'tracing/openai',
  'tracing/openai-agents',
  'tracing/strands',
];

let fake: FakeServices;
const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });

/** The example's environment: telemetry and reads on the stack, the model on the fake. */
function exampleEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(OTEL_|AWS_|OPENAI_|ANTHROPIC_|OPENSEARCH_|MODEL_|VITEST|NODE_ENV$)/.test(key)) delete env[key];
  }
  return {
    ...env,
    OTEL_EXPORTER_OTLP_ENDPOINT: OTLP_HTTP_URL,
    AWS_ENDPOINT_URL: fake.url,
    AWS_ENDPOINT_URL_BEDROCK_RUNTIME: fake.url,
    AWS_ACCESS_KEY_ID: 'AKIAFAKEFAKEFAKEFAKE',
    AWS_SECRET_ACCESS_KEY: 'fake-secret-access-key',
    AWS_REGION: 'us-west-2',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_CONFIG_FILE: '/nonexistent/aws-config',
    AWS_SHARED_CREDENTIALS_FILE: '/nonexistent/aws-credentials',
    OPENAI_BASE_URL: `${fake.url}/v1`,
    OPENAI_API_KEY: 'sk-fake',
    ANTHROPIC_BEDROCK_MANTLE_BASE_URL: `${fake.url}/anthropic`,
    // The stack's OpenSearch has the security plugin off: basic auth is accepted and ignored.
    OPENSEARCH_URL,
    OPENSEARCH_USER: 'admin',
    OPENSEARCH_PASSWORD: 'admin',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    DO_NOT_TRACK: '1',
    ...extra,
  };
}

function run(cwd: string, command: string, args: string[], extra: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: exampleEnv(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => {
      const log = `$ ${command} ${args.join(' ')} (in ${cwd})\n${out}`;
      if (code === 0) resolve(log);
      else reject(new Error(`exit code ${code}\n${log}\nunhandled fake requests: ${fake.unhandled.join(', ')}`));
    });
  });
}

const npmRun = (folder: string, script: string, args: string[] = [], extra?: Record<string, string>) =>
  run(join(EXAMPLES, folder), 'npm', ['run', '--silent', script, ...(args.length ? ['--', ...args] : [])], extra);

/** The indexed evaluation results of a service. */
const resultsOf = (service: string) =>
  search(EVALUATION_INDEX, { term: { 'resource.attributes.service.name': service } }, 1000);

/** The agent roots of a service, test runs included, once at least `count` are indexed. */
const rootsOf = (service: string, count = 1, excludeTestRuns = false) =>
  waitFor(
    () => retriever.listRootSpans({ services: [service], excludeTestRuns, maxResults: 1000, fromTime: new Date(Date.now() - 3600_000) }),
    (r) => r.length >= count,
    { ...WAIT, what: `${count} agent roots of ${service}` },
  );

/**
 * The travel assistant's trace, read back: an invoke_agent root with gen_ai.agent.name
 * travel_assistant, chat spans with gen_ai.request.model, execute_tool spans for both tools.
 */
async function expectTravelTrace(service: string): Promise<void> {
  const [root] = await rootsOf(service);
  expect(root.agentName).toBe('travel_assistant');
  expect(root.parentSpanId).toBe('');
  const tools = (spans: SpanRecord[]) => new Set(spans.filter((s) => s.operationName === 'execute_tool').map((s) => s.toolName));
  // Every span of the trace indexed (the root ends last, but Data Prepper indexes in batches).
  const trace = await waitFor(
    () => retriever.getTrace(root.traceId),
    (t) => !!t && tools(t.spans).size >= 2 && t.spans.some((s) => s.operationName === 'chat'),
    { ...WAIT, what: `the spans of trace ${root.traceId}` },
  );
  const chats = trace!.spans.filter((s) => s.operationName === 'chat');
  for (const chat of chats) expect(attrs(chat.raw)['gen_ai.request.model'], `model of ${chat.name}`).toBeTruthy();
  expect(tools(trace!.spans)).toEqual(new Set(['get_weather', 'find_events']));
}

beforeAll(async () => {
  fake = await startFakeServices();
});
afterAll(async () => {
  await fake?.close();
});

describe('example integration matrix', () => {
  it('IT-EXM-001 every example folder is in the example integration matrix, and the integration test has a case for each', () => {
    expect(stackMatrix()).toEqual(exampleFolders());
    expect([...CASES].sort()).toEqual(exampleFolders());
  });
});

describe.skipIf(EXAMPLE !== 'basics')('basics', () => {
  it(
    'IT-EXM-002 basics: the spans of the tracing basics are indexed with their operation and agent names, the results of the scoring and benchmark basics are indexed, and the retrieval basic scores a trace it read back',
    async () => {
      const scripts = readdirSync(join(EXAMPLES, 'basics')).filter((f) => /^\d\d_.*\.ts$/.test(f)).sort();
      for (const script of scripts) {
        // 03 is the SigV4 example: on the stack it exports unsigned to the same collector.
        await run(ROOT, 'tsx', [`examples/basics/${script}`], {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${OTLP_HTTP_URL}/v1/traces`,
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${OTLP_HTTP_URL}/v1/logs`,
        });
      }
      // Tracing basics: agent roots with their names, and their tool and model spans.
      const [planner] = await rootsOf('travel-planner');
      expect(planner.agentName).toBeTruthy();
      const plannerTrace = await waitFor(
        () => retriever.getTrace(planner.traceId),
        (t) => !!t && new Set(t.spans.map((s) => s.operationName)).size >= 3,
        { ...WAIT, what: 'the planner trace' },
      );
      expect(new Set(plannerTrace!.spans.map((s) => s.operationName))).toEqual(new Set(['invoke_agent', 'chat', 'execute_tool']));
      const openai = await waitFor(
        () => retriever.listSpans({ services: ['openai-app'], operationName: 'chat', fromTime: new Date(Date.now() - 3600_000) }),
        undefined,
        { ...WAIT, what: 'the OpenAI chat span' },
      );
      expect(openai[0].model).toBeTruthy();
      // Scoring and benchmark basics: their results indexed.
      for (const service of ['scoring-example', 'benchmark-example', 'my-rag-agent']) {
        await waitFor(() => resultsOf(service), undefined, { ...WAIT, what: `the results of ${service}` });
      }
      const bench = await resultsOf('benchmark-example');
      expect(bench.every((r) => attrs(r)['test.suite.name'] && attrs(r)['test.case.id'])).toBe(true);
      // The retrieval basic reads its production trace back: run it again once that is indexed.
      const [production] = await rootsOf('eval-example', 1, true);
      await run(ROOT, 'tsx', ['examples/basics/06_retrieval_and_eval.ts']);
      const reviewed = await waitFor(
        () => retriever.findEvaluatedTraceIds([production.traceId], { evaluator: 'manual_review' }),
        (ids) => ids.size === 1,
        { ...WAIT, what: 'the review of the production trace' },
      );
      expect([...reviewed]).toEqual([production.traceId]);
    },
    TIMEOUT,
  );
});

const TRACING: Array<[string, string, string, Record<string, string>?]> = [
  ['IT-EXM-003', 'tracing/strands', 'travel-assistant-strands-ts'],
  ['IT-EXM-004', 'tracing/langgraph', 'travel-assistant-langgraph-ts'],
  ['IT-EXM-005', 'tracing/openai-agents', 'travel-assistant-openai-agents-ts', { OPENAI_API_KEY: '' }],
  ['IT-EXM-006', 'tracing/bedrock', 'travel-assistant-bedrock-ts'],
  ['IT-EXM-007', 'tracing/openai', 'travel-assistant-openai-ts'],
  ['IT-EXM-008', 'tracing/anthropic', 'travel-assistant-anthropic-ts'],
];

async function tracingCase(folder: string): Promise<void> {
  const [, , service, extra] = TRACING.find(([, f]) => f === folder)!;
  await npmRun(folder, 'start', ['Plan a one-day trip to Paris.'], extra);
  await expectTravelTrace(service);
}

describe.skipIf(EXAMPLE !== 'tracing/strands')('tracing/strands', () => {
  it('IT-EXM-003 tracing/strands: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/strands');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/langgraph')('tracing/langgraph', () => {
  it('IT-EXM-004 tracing/langgraph: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/langgraph');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/openai-agents')('tracing/openai-agents', () => {
  it('IT-EXM-005 tracing/openai-agents: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/openai-agents');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/bedrock')('tracing/bedrock', () => {
  it('IT-EXM-006 tracing/bedrock: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/bedrock');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/openai')('tracing/openai', () => {
  it('IT-EXM-007 tracing/openai: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/openai');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/anthropic')('tracing/anthropic', () => {
  it('IT-EXM-008 tracing/anthropic: the travel assistant\'s trace is indexed: an invoke_agent root with gen_ai.agent.name travel_assistant, chat spans with gen_ai.request.model, and execute_tool spans with gen_ai.tool.name get_weather and find_events', async () => {
    await tracingCase('tracing/anthropic');
  }, TIMEOUT);
});

/** Offline results carry the run's ids, and the root span of their trace carries the same ones. */
async function expectStampedResults(service: string, offline: Doc[]): Promise<void> {
  const roots = new Map((await rootsOf(service)).map((r) => [r.traceId, r]));
  for (const r of offline) {
    const a = attrs(r);
    expect(a['test.suite.name'] && a['test.suite.run.id'] && a['test.case.id']).toBeTruthy();
    const root = roots.get(String(r['traceId']));
    expect(root, `no agent root for result ${a['gen_ai.evaluation.name']}`).toBeDefined();
    const stamped = attrs(root!.raw);
    for (const key of ['test.suite.name', 'test.suite.run.id', 'test.case.id']) expect(stamped[key]).toBe(a[key]);
  }
}

describe.skipIf(EXAMPLE !== 'evals/native')('evals/native', () => {
  it(
    'IT-EXM-011 evals/native: the offline results are indexed per case and scorer with test.suite.name, test.suite.run.id and test.case.id, the agent root spans of the cases carry the same ids, and the online results are on traffic traces without them',
    async () => {
      const folder = 'evals/native';
      const service = 'travel-assistant-evals-native-ts';
      await npmRun(folder, 'offline');
      // 2 prompt versions x 5 cases x 3 scorers
      const offline = await waitFor(() => resultsOf(service), (r) => r.length >= 30, { ...WAIT, what: 'the offline results' });
      expect(new Set(offline.map((r) => `${attrs(r)['test.suite.run.id']}/${attrs(r)['test.case.id']}`)).size).toBe(10);
      await rootsOf(service, 10);
      await expectStampedResults(service, offline);

      await npmRun(folder, 'traffic');
      // The online job reads the traffic back: wait until it is indexed (offline runs left out).
      const traffic = await waitFor(
        () => retriever.listRootSpans({ services: [service], fromTime: new Date(Date.now() - 3600_000) }),
        (r) => r.length >= 3,
        { ...WAIT, what: 'the traffic traces' },
      );
      await npmRun(folder, 'online');
      const ids = traffic.map((r) => r.traceId);
      const judged = await waitFor(() => retriever.findEvaluatedTraceIds(ids), (s) => s.size === ids.length, { ...WAIT, what: 'the online results' });
      expect([...judged].sort()).toEqual([...ids].sort());
      // The online job may export as a service of its own: read the results by trace.
      const online = await search(EVALUATION_INDEX, { terms: { traceId: ids } }, 1000);
      expect(online.length).toBeGreaterThanOrEqual(ids.length);
      for (const r of online) expect(attrs(r)['test.suite.run.id']).toBeUndefined();
      for (const root of traffic) expect(attrs(root.raw)['test.suite.run.id']).toBeUndefined();
    },
    TIMEOUT,
  );
});

describe.skipIf(EXAMPLE !== 'end-to-end/strands-observability-agent')('end-to-end/strands-observability-agent', () => {
  it(
    'IT-EXM-016 end-to-end/strands-observability-agent: the agent\'s trace is indexed with its tool spans, the offline suites\' results are indexed on stamped case traces, and the online results are on traffic traces without test ids',
    async () => {
      const folder = 'end-to-end/strands-observability-agent';
      const service = 'observability-assistant-ts';
      await npmRun(folder, 'agent', ['Which services had errors in the last 7 days?']);
      const [first] = await rootsOf(service);
      expect(first.agentName).toBe('observability_assistant');
      const trace = await waitFor(
        () => retriever.getTrace(first.traceId),
        (t) => !!t && t.spans.some((s) => s.operationName === 'execute_tool'),
        { ...WAIT, what: 'the agent trace with its tool spans' },
      );
      expect(trace!.spans.filter((s) => s.operationName === 'execute_tool').every((s) => s.toolName)).toBe(true);

      await npmRun(folder, 'offline-eval', ['--limit', '2', '--run-name', 'stack']);
      const offline = await waitFor(
        async () => (await resultsOf(service)).filter((r) => attrs(r)['test.suite.run.id']),
        (r) => new Set(r.map((d) => attrs(d)['test.suite.name'])).size >= 2,
        { ...WAIT, what: 'the results of both offline suites' },
      );
      await expectStampedResults(service, offline);

      await npmRun(folder, 'traffic', ['--count', '2']);
      const traffic = await waitFor(
        () => retriever.listRootSpans({ services: [service], fromTime: new Date(Date.now() - 3600_000) }),
        (r) => r.length >= 3,
        { ...WAIT, what: 'the traffic traces' },
      );
      await npmRun(folder, 'online-eval', ['--sample-rate', '1']);
      const ids = traffic.map((r) => r.traceId);
      const judged = await waitFor(
        () => retriever.findEvaluatedTraceIds(ids, { evaluationName: 'answer_quality' }),
        (s) => s.size === ids.length,
        { ...WAIT, what: 'the online results' },
      );
      expect(judged.size).toBe(ids.length);
      // The online job may export as a service of its own: read the results by trace.
      const online = await search(EVALUATION_INDEX, { terms: { traceId: ids } }, 1000);
      for (const r of online) expect(attrs(r)['test.suite.run.id']).toBeUndefined();
    },
    TIMEOUT,
  );
});

describe.skipIf(EXAMPLE !== 'github-action')('github-action', () => {
  it(
    'IT-EXM-017 github-action: the sample suite\'s results are indexed under the run id the action writes, on agent traces with the same run id',
    async () => {
      const service = 'agent-evals-ci-ts';
      const output = join(mkdtempSync(join(tmpdir(), 'gha-stack-')), 'output');
      await npmRun('github-action', 'suite', ['--endpoint', OTLP_HTTP_URL, '--service-name', service], {
        GITHUB_STEP_SUMMARY: `${output}.md`,
        GITHUB_OUTPUT: output,
      });
      const runId = /^run-id=(\S+)$/m.exec(readFileSync(output, 'utf8'))?.[1];
      expect(runId).toBeTruthy();
      // 4 cases x 2 scorers
      const docs = await waitFor(
        () => search(EVALUATION_INDEX, { term: { 'attributes.test.suite.run.id': runId } }, 100),
        (d) => d.length >= 8,
        { ...WAIT, what: `the results of run ${runId}` },
      );
      expect(docs).toHaveLength(8);
      expect(new Set(docs.map((d) => attrs(d)['test.suite.name']))).toEqual(new Set(['sample-agent-suite']));
      expect(new Set(docs.map((d) => attrs(d)['gen_ai.evaluation.name']))).toEqual(new Set(['contains_expected', 'answer_length']));
      expect(new Set(docs.map((d) => attrs(d)['test.case.id'])).size).toBe(4);
      await rootsOf(service, 4);
      await expectStampedResults(service, docs);
    },
    TIMEOUT,
  );
});
