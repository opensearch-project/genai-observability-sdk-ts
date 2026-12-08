// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Example smoke tests. Each example runs as its README says (`npm run ...` in its folder, or
 * `npx tsx` for the basics), in its own install, against fake services on 127.0.0.1
 * (tests/helpers/fake_services.ts): an OTLP receiver, a scripted model and an OpenSearch
 * stand-in. No model is called and nothing leaves the machine.
 *
 * A case runs only when EXAMPLE names its folder; the Examples workflow
 * (.github/workflows/examples.yml) runs one folder per job:
 *
 *   cd examples/tracing/strands && npm install && npm install --no-save ../../../<sdk>.tgz
 *   EXAMPLE=tracing/strands pnpm vitest run tests/examples_smoke.test.ts
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeServices, type FakeServices } from './helpers/fake_services.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXAMPLES = join(ROOT, 'examples');
const EXAMPLE = process.env.EXAMPLE;
const TIMEOUT = 300_000;

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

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

/** The `example:` matrix of the Examples workflow. */
function workflowMatrix(): string[] {
  const text = readFileSync(join(ROOT, '.github/workflows/examples.yml'), 'utf8');
  const block = /^\s*example:\s*\n((?:\s+- .+\n)+)/m.exec(text);
  return (block?.[1] ?? '').split('\n').map((l) => l.replace(/^\s*- /, '').trim()).filter(Boolean).sort();
}

/** The folders this file has a case for (kept in sync by UT-EXM-001). */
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

/** The environment an example runs with: every endpoint on the fake, fake credentials. */
function exampleEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // No real endpoint, key or profile from the developer's environment, and not the test runner's
  // NODE_ENV=test (the OpenAI Agents SDK turns its tracing off under it).
  for (const key of Object.keys(env)) {
    if (/^(OTEL_|AWS_|OPENAI_|ANTHROPIC_|OPENSEARCH_|MODEL_|VITEST|NODE_ENV$)/.test(key)) delete env[key];
  }
  return {
    ...env,
    OTEL_EXPORTER_OTLP_ENDPOINT: fake.url,
    // Every AWS service on the fake; a service without a fake route answers 404.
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
    OPENSEARCH_URL: fake.url,
    OPENSEARCH_USER: 'admin',
    OPENSEARCH_PASSWORD: 'fake-password',
    // A safety net for clients that honor proxy variables: anything not on the fake fails fast.
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    DO_NOT_TRACK: '1',
    ...extra,
  };
}

/** Run a command in a folder; resolves with its output, rejects (with the output) on a failure. */
function run(cwd: string, command: string, args: string[], extra: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: exampleEnv(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT - 10_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const log = `$ ${command} ${args.join(' ')} (in ${cwd})\n${out}`;
      if (code === 0) resolve(log);
      else reject(new Error(`exit code ${code}\n${log}\nunhandled fake requests: ${fake.unhandled.join(', ')}`));
    });
  });
}

/** `npm run <script> -- <args>` in an example folder. */
const npmRun = (folder: string, script: string, args: string[] = [], extra?: Record<string, string>) =>
  run(join(EXAMPLES, folder), 'npm', ['run', '--silent', script, ...(args.length ? ['--', ...args] : [])], extra);

const op = (s: Doc) => s.attributes['gen_ai.operation.name'];
const results = (names?: string[]) =>
  fake.logs.filter((l) => l.eventName === 'gen_ai.evaluation.result' && (!names || names.includes(l.attributes['gen_ai.evaluation.name'])));

/**
 * The travel assistant's trace: a parentless invoke_agent travel_assistant span, with a chat
 * span and an execute_tool span for each tool in the same trace.
 */
function expectTravelTrace(service: string): void {
  const spans = fake.spans.filter((s) => s.serviceName === service);
  const root = spans.find((s) => op(s) === 'invoke_agent' && s.attributes['gen_ai.agent.name'] === 'travel_assistant' && !s.parentSpanId);
  expect(root, `no parentless invoke_agent travel_assistant span from ${service}: ${spans.map((s) => s.name).join(', ')}`).toBeDefined();
  const trace = spans.filter((s) => s.traceId === root!.traceId);
  expect(trace.some((s) => op(s) === 'chat')).toBe(true);
  const tools = trace.filter((s) => op(s) === 'execute_tool').map((s) => s.attributes['gen_ai.tool.name']);
  expect(new Set(tools)).toEqual(new Set(['get_weather', 'find_events']));
}

beforeAll(async () => {
  fake = await startFakeServices();
});
afterAll(async () => {
  await fake?.close();
});

describe('example smoke matrix', () => {
  it('UT-EXM-001 every example folder is in the Examples workflow matrix and has a smoke case', () => {
    expect(workflowMatrix()).toEqual(exampleFolders());
    expect([...CASES].sort()).toEqual(exampleFolders());
  });
});

describe.skipIf(EXAMPLE !== 'basics')('basics', () => {
  it(
    'UT-EXM-002 basics: each SDK basics script runs to completion and sends its spans and evaluation results',
    async () => {
      const scripts = readdirSync(join(EXAMPLES, 'basics')).filter((f) => /^\d\d_.*\.ts$/.test(f)).sort();
      expect(scripts.length).toBeGreaterThanOrEqual(9);
      for (const script of scripts) {
        const before = { spans: fake.spans.length, logs: fake.logs.length };
        // tsx on PATH (the workflow installs it globally)
        await run(ROOT, 'tsx', [`examples/basics/${script}`], {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${fake.url}/v1/traces`,
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${fake.url}/v1/logs`,
        });
        expect(fake.spans.length, `${script} sent no spans`).toBeGreaterThan(before.spans);
        if (/scoring|retrieval|benchmark/.test(script)) {
          expect(fake.logs.length, `${script} sent no evaluation results`).toBeGreaterThan(before.logs);
        }
      }
      // 05: the OpenAI instrumentation's chat span under the agent span
      expect(fake.spans.some((s) => s.serviceName === 'openai-app' && op(s) === 'chat')).toBe(true);
      // 06: the retrieved online trace is scored on its agent span
      const reviewed = results(['helpfulness']).find((l) => l.serviceName === 'eval-example');
      expect(reviewed?.spanId).toBeTruthy();
      // 07: the async LLM judge scored every case of the async run
      expect(results(['helpfulness']).filter((l) => l.serviceName === 'benchmark-example').length).toBeGreaterThanOrEqual(2);
      // 08: uploaded results, linked to a trace
      expect(results().some((l) => l.serviceName === 'my-rag-agent' && l.traceId)).toBe(true);
      // 09: the planner's agents and tools
      const planner = fake.spans.filter((s) => s.serviceName === 'travel-planner');
      expect(new Set(planner.map(op))).toEqual(new Set(['invoke_agent', 'chat', 'execute_tool']));
    },
    TIMEOUT,
  );
});

const TRACING: Array<[string, string, string]> = [
  ['UT-EXM-003', 'tracing/strands', 'travel-assistant-strands-ts'],
  ['UT-EXM-004', 'tracing/langgraph', 'travel-assistant-langgraph-ts'],
  ['UT-EXM-005', 'tracing/openai-agents', 'travel-assistant-openai-agents-ts'],
  ['UT-EXM-006', 'tracing/bedrock', 'travel-assistant-bedrock-ts'],
  ['UT-EXM-007', 'tracing/openai', 'travel-assistant-openai-ts'],
  ['UT-EXM-008', 'tracing/anthropic', 'travel-assistant-anthropic-ts'],
];

describe.skipIf(EXAMPLE !== 'tracing/strands')('tracing/strands', () => {
  it('UT-EXM-003 tracing/strands: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    await tracingCase('tracing/strands');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/langgraph')('tracing/langgraph', () => {
  it('UT-EXM-004 tracing/langgraph: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    await tracingCase('tracing/langgraph');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/openai-agents')('tracing/openai-agents', () => {
  it('UT-EXM-005 tracing/openai-agents: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    // Without OPENAI_API_KEY the example runs Claude on Bedrock through the AI SDK adapter.
    await tracingCase('tracing/openai-agents', { OPENAI_API_KEY: '' });
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/bedrock')('tracing/bedrock', () => {
  it('UT-EXM-006 tracing/bedrock: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    await tracingCase('tracing/bedrock');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/openai')('tracing/openai', () => {
  it('UT-EXM-007 tracing/openai: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    await tracingCase('tracing/openai');
  }, TIMEOUT);
});
describe.skipIf(EXAMPLE !== 'tracing/anthropic')('tracing/anthropic', () => {
  it('UT-EXM-008 tracing/anthropic: the travel assistant answers from the fake model and sends an invoke_agent root span with chat and execute_tool spans for get_weather and find_events', async () => {
    await tracingCase('tracing/anthropic');
  }, TIMEOUT);
});

async function tracingCase(folder: string, extra?: Record<string, string>): Promise<void> {
  const service = TRACING.find(([, f]) => f === folder)![2];
  const out = await npmRun(folder, 'start', ['Plan a one-day trip to Paris.'], extra);
  expect(out).toMatch(/sunny/);
  expect(fake.modelCalls.length).toBeGreaterThanOrEqual(2);
  expectTravelTrace(service);
}

describe.skipIf(EXAMPLE !== 'evals/native')('evals/native', () => {
  it(
    'UT-EXM-011 evals/native: the offline runs send a result per case and scorer, linked to the agent traces; online scoring reads the traffic traces back and scores each once',
    async () => {
      const folder = 'evals/native';
      const service = 'travel-assistant-evals-native-ts';
      await npmRun(folder, 'offline');
      // Every model call (agent turns and judge calls) reached the fake model
      expect(fake.modelCalls.length).toBeGreaterThanOrEqual(30);
      const offline = results(['uses_tool_data', 'answer_length', 'plan_quality']);
      // 2 prompt versions x 5 cases x 3 scorers, each parented to its case's agent root span
      expect(offline).toHaveLength(30);
      const agentRoots = new Map(
        fake.spans.filter((s) => s.serviceName === service && op(s) === 'invoke_agent').map((s) => [s.spanId, s]),
      );
      for (const r of offline) {
        expect(agentRoots.get(r.spanId)?.traceId).toBe(r.traceId);
        expect(r.attributes['test.suite.run.id']).toBeTruthy();
      }

      expect(agentRoots.size).toBe(10);

      await npmRun(folder, 'traffic');
      const trafficRoots = fake.spans.filter(
        (s) => s.serviceName === service && op(s) === 'invoke_agent' && !s.attributes['test.suite.run.id'],
      );
      expect(trafficRoots).toHaveLength(3);

      await npmRun(folder, 'online');
      const online = results(['plan_quality', 'uses_tool_data']).filter((r) => !r.attributes['test.suite.run.id']);
      expect(online).toHaveLength(6);
      expect(new Set(online.map((r) => r.traceId))).toEqual(new Set(trafficRoots.map((s) => s.traceId)));
      for (const r of online) expect(trafficRoots.find((s) => s.spanId === r.spanId)).toBeDefined();

      // Already judged: a second pass scores nothing again.
      const out = await npmRun(folder, 'online');
      expect(out).toMatch(/3 already judged, 0 to judge/);
      expect(results(['plan_quality', 'uses_tool_data']).filter((r) => !r.attributes['test.suite.run.id'])).toHaveLength(6);
    },
    TIMEOUT,
  );
});

describe.skipIf(EXAMPLE !== 'end-to-end/strands-observability-agent')('end-to-end/strands-observability-agent', () => {
  it(
    'UT-EXM-016 end-to-end/strands-observability-agent: the agent answers with its tools, the offline suites send their results and the online evaluation scores the sampled traces',
    async () => {
      const folder = 'end-to-end/strands-observability-agent';
      const service = 'observability-assistant-ts';
      const out = await npmRun(folder, 'agent', ['Which services had errors in the last 7 days?']);
      expect(out).toMatch(/countErrorsByService/);
      expect(fake.modelCalls.filter((c) => c === 'converse-stream').length).toBeGreaterThanOrEqual(2);

      await npmRun(folder, 'offline-eval', ['--limit', '2', '--run-name', 'smoke']);
      const offline = results().filter((r) => r.attributes['test.suite.run.id']);
      const scorers = new Set(offline.map((r) => r.attributes['gen_ai.evaluation.name']));
      for (const name of ['answer_correctness', 'right_tool', 'trajectory_match', 'no_loops', 'latency_ok', 'cost', 'answer_quality']) {
        expect(scorers.has(name), `no ${name} result`).toBe(true);
      }
      const agentSpans = () => new Map(fake.spans.filter((s) => s.serviceName === service && op(s) === 'invoke_agent').map((s) => [s.spanId, s]));
      const roots = agentSpans();
      for (const r of offline) expect(roots.get(r.spanId)?.traceId, `result ${r.attributes['gen_ai.evaluation.name']}`).toBe(r.traceId);

      await npmRun(folder, 'traffic', ['--count', '2']);
      await npmRun(folder, 'online-eval', ['--sample-rate', '1']);
      const online = results(['answer_quality']).filter((r) => !r.attributes['test.suite.run.id']);
      // The agent run and the two traffic runs, each judged once
      expect(online).toHaveLength(3);
      const after = agentSpans();
      for (const r of online) expect(after.get(r.spanId)?.attributes['gen_ai.agent.name']).toBe('observability_assistant');
    },
    TIMEOUT,
  );
});

describe.skipIf(EXAMPLE !== 'github-action')('github-action', () => {
  it(
    'UT-EXM-017 github-action: the action script runs the sample suite, writes its summary and run id, and exits 1 when a regression gate fails',
    async () => {
      const folder = 'github-action';
      const dir = mkdtempSync(join(tmpdir(), 'gha-smoke-'));
      const summary = join(dir, 'summary.md');
      const output = join(dir, 'output');
      // What the action's environment adds: GitHub's own variables (the SDK stamps cicd.pipeline.*
      // from them) and the step's summary and output files.
      const env = {
        GITHUB_ACTIONS: 'true',
        GITHUB_WORKFLOW: 'Agent evals',
        GITHUB_RUN_ID: '4242',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'example/agent',
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
      };
      const out = await npmRun(folder, 'suite', ['--endpoint', fake.url], env);
      expect(readFileSync(summary, 'utf8'), out).toContain('Agent evaluation results');
      expect(readFileSync(summary, 'utf8')).toContain('cases: 4 (pass 3, fail 1, error 0, scored 0), pass_rate 75.0%');
      const runId = /^run-id=(\S+)$/m.exec(readFileSync(output, 'utf8'))?.[1];
      expect(runId).toBeTruthy();

      const sent = results();
      expect(new Set(sent.map((r) => r.attributes['test.suite.name']))).toEqual(new Set(['sample-agent-suite']));
      expect(new Set(sent.map((r) => r.attributes['test.suite.run.id']))).toEqual(new Set([runId]));
      // 4 cases x 2 scorers, each parented to its case's mock_agent root span
      expect(sent).toHaveLength(8);
      const roots = fake.spans.filter((s) => op(s) === 'invoke_agent' && s.attributes['gen_ai.agent.name'] === 'mock_agent');
      expect(roots).toHaveLength(4);
      for (const r of sent) expect(roots.find((s) => s.spanId === r.spanId)?.traceId).toBe(r.traceId);
      // cicd.pipeline.* on every result and on the agent root spans
      for (const doc of [...sent, ...roots]) {
        expect(doc.attributes['cicd.pipeline.name']).toBe('Agent evals');
        expect(doc.attributes['cicd.pipeline.run.id']).toBe('4242');
        expect(doc.attributes['cicd.pipeline.run.url.full']).toBe('https://github.com/example/agent/actions/runs/4242');
      }

      // The hamlet case fails contains_expected: a gate at 1.0 fails the job.
      const gated = await npmRun(folder, 'suite', ['--endpoint', fake.url, '--fail-on-regression', 'contains_expected=1.0'], env).then(
        () => 'exit code 0',
        (err: Error) => err.message,
      );
      expect(gated).toMatch(/^exit code 1\n/);
      expect(gated).toContain('`contains_expected`: mean 0.750 is below 1');
    },
    TIMEOUT,
  );
});
