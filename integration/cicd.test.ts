// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * evaluate() and Benchmark under GitHub Actions, GitLab CI and Jenkins env vars: the OTel
 * cicd.pipeline.* attributes land on the agent root span of each case and on its results.
 */

import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Benchmark, evaluate, observe, Op, register } from '../src/index.js';
import { attrs, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-cicd');
const CI_VARS = [
  'GITHUB_ACTIONS', 'GITHUB_WORKFLOW', 'GITHUB_RUN_ID', 'GITHUB_SERVER_URL', 'GITHUB_REPOSITORY',
  'GITLAB_CI', 'CI_PIPELINE_NAME', 'CI_PIPELINE_ID', 'CI_PIPELINE_URL',
  'JENKINS_URL', 'BUILD_ID', 'JOB_NAME', 'BUILD_URL',
];

const CASES: Array<[string, Record<string, string>, Record<string, string> | undefined, Record<string, string>]> = [
  [
    'github',
    { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'agent-evals', GITHUB_RUN_ID: '9001', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/agents' },
    undefined,
    {
      'cicd.pipeline.name': 'agent-evals',
      'cicd.pipeline.run.id': '9001',
      'cicd.pipeline.run.url.full': 'https://github.com/acme/agents/actions/runs/9001',
    },
  ],
  ['github-no-url', { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'nightly', GITHUB_RUN_ID: '9002' }, undefined, {
    'cicd.pipeline.name': 'nightly',
    'cicd.pipeline.run.id': '9002',
  }],
  [
    'gitlab',
    { GITLAB_CI: 'true', CI_PIPELINE_NAME: 'evals', CI_PIPELINE_ID: '77', CI_PIPELINE_URL: 'https://gitlab.example/p/-/pipelines/77' },
    undefined,
    { 'cicd.pipeline.name': 'evals', 'cicd.pipeline.run.id': '77', 'cicd.pipeline.run.url.full': 'https://gitlab.example/p/-/pipelines/77' },
  ],
  [
    'jenkins',
    { JENKINS_URL: 'https://ci.example', BUILD_ID: '42', JOB_NAME: 'agent-evals', BUILD_URL: 'https://ci.example/job/agent-evals/42/' },
    // An override replaces a key; an unknown key is dropped with a warning.
    { 'cicd.pipeline.name': 'renamed', 'cicd.bogus': 'dropped' },
    { 'cicd.pipeline.name': 'renamed', 'cicd.pipeline.run.id': '42', 'cicd.pipeline.run.url.full': 'https://ci.example/job/agent-evals/42/' },
  ],
  ['local', {}, undefined, {}],
];

const saved = { ...process.env };
let provider: BasicTracerProvider;
let spans: Record<string, unknown>[];
let results: Record<string, unknown>[];
let warnings: string[];

const agent = observe({ name: 'ci_agent', op: Op.INVOKE_AGENT }, async (q: string) => `answer:${q}`);

beforeAll(async () => {
  provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, autoInstrument: false })) as unknown as BasicTracerProvider;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const [ci, env, override] of CASES) {
    process.env = { ...saved };
    for (const key of CI_VARS) delete process.env[key];
    Object.assign(process.env, env);
    await evaluate({
      name: `ci-${ci}`,
      task: (q) => agent(String(q)),
      data: [{ input: ci, expected: `answer:${ci}`, caseId: `${ci}-case` }],
      scores: [(_input, output, expected) => (output === expected ? 1 : 0)],
      ciPipeline: override,
    });
    const bench = new Benchmark(`bench-${ci}`, { ciPipeline: override });
    bench.log({ caseId: `${ci}-bench`, scores: { accuracy: 1 } });
    bench.close();
  }
  process.env = { ...saved };
  warnings = warn.mock.calls.map((c) => String(c[0]));
  await provider.forceFlush();
  spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= CASES.length, { what: 'one root span per CI' });
  results = await waitFor(() => resultsOf(SERVICE), (r) => r.length >= 2 * CASES.length, { what: 'two results per CI' });
}, 120_000);

afterAll(async () => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  await provider?.shutdown();
});

const cicdOf = (doc: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(attrs(doc)).filter(([k]) => k.startsWith('cicd.')));

describe('cicd.pipeline.* from the CI environment', () => {
  it.each(CASES)('IT-CI-001 %s: on the agent root span and on the results', (ci, _env, _override, expected) => {
    const root = spans.find((s) => attrs(s)['test.case.id'] === `${ci}-case`)!;
    expect(root['name']).toBe('invoke_agent ci_agent');
    expect(cicdOf(root)).toEqual(expected);
    const evaluated = results.find((r) => attrs(r)['test.case.id'] === `${ci}-case`)!;
    expect(evaluated['spanId']).toBe(root['spanId']);
    expect(cicdOf(evaluated)).toEqual(expected);
    const logged = results.find((r) => attrs(r)['test.case.id'] === `${ci}-bench`)!;
    expect(cicdOf(logged)).toEqual(expected);
  });

  it('IT-CI-002 warns about an unknown override key', () => {
    expect(warnings.some((m) => m.includes('ignoring "cicd.bogus"'))).toBe(true);
  });
});
