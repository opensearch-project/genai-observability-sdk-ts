# GitHub Action: agent evaluations in CI

> **SDK version.** The action installs the latest SDK release from npm by default (its `install` input). The `scored` case status and `passRate` are newer than the published `0.2.0`; the runner counts `evaluate()` cases from their verdicts, so its counts are right on `0.2.0` too. A `Benchmark` suite needs `Benchmark.cases`, also newer than `0.2.0`: until it is released, install the SDK from a git ref (see [SDK version](#sdk-version)).

A reusable composite action that runs your `evaluate()` or `Benchmark` suite on every pull request, sends the agent traces and evaluation events to OpenSearch, and reports the result in the job summary:

- a link to the run in OpenSearch Dashboards: `<dashboards_url>/app/agentTraces/evaluations#/runs/<test.suite.run.id>`
- the case counts (pass, fail, error, scored) and the pass rate of each run
- a markdown table of per-evaluation means, pass/fail counts and errored cases
- an optional regression gate that fails the job when an evaluation's mean drops below a minimum

| File | Purpose |
|---|---|
| [`action.yml`](action.yml) | The composite action: sets up Node.js, installs your suite's dependencies and the SDK, runs the suite |
| [`run_suite.ts`](run_suite.ts) | Script the action runs. Also works locally |
| [`example-workflow.yml`](example-workflow.yml) | Sample workflow to copy to `.github/workflows/` |
| [`sample_suite.ts`](sample_suite.ts) | Sample suite with a mock agent |
| [`package.json`](package.json) | The runner's module type and the sample suite's dependencies |

## 1. Write a suite

A suite is a function with no arguments that returns the `BenchmarkResult` of `evaluate()` (or a Promise of it: an async task or scorer), or the `Benchmark` it logged its cases to, or a list of them. The action calls `register()` before it imports the suite, so the agent's spans and the evaluation events go to the configured endpoints.

```ts
// evals/suite.ts
import { evaluate, type EvalScore } from '@opensearch-project/genai-observability-sdk-ts';
import { agent } from '../src/agent.js'; // wrapped with observe({ op: Op.INVOKE_AGENT }, ...)

function contains_expected(_input: unknown, output: unknown, expected: unknown): EvalScore {
  return { name: 'contains_expected', value: Number(String(output).includes(String(expected))) };
}

export function suite() {
  return evaluate({
    name: 'my-agent-suite',
    task: agent, // async: evaluate() returns a Promise, the runner awaits it
    data: [{ caseId: 'paris', input: 'Capital of France?', expected: 'Paris' }],
    scores: [contains_expected],
  });
}
```

Running the cases in your own loop, or uploading results from another tool? Return the `Benchmark` instead. The runner closes it (`close()` is idempotent, so closing it yourself is fine) and reads its per-case results from `bench.cases`. Its cases count by their status, an explicit `log({ status })` included, as in the Python runner:

```ts
import { Benchmark } from '@opensearch-project/genai-observability-sdk-ts';

export async function benchmarkSuite() {
  const bench = new Benchmark('my-agent-suite');
  for (const item of [{ caseId: 'paris', input: 'Capital of France?', expected: 'Paris' }]) {
    const output = await bench.case({ caseId: item.caseId }, () => agent(item.input));
    const hit = String(output).includes(item.expected);
    bench.log({ ...item, output, scores: [{ name: 'contains_expected', value: Number(hit), label: hit ? 'pass' : 'fail' }] });
  }
  return bench;
}
```

The suite imports the SDK from the `node_modules` of `working-directory`, and so does the runner: both use the same copy.

Each score is recorded under its evaluation name (`gen_ai.evaluation.name`: the `EvalScore` name, or the `defineScorer()` name, else the scorer function name). That is the name the summary table and `fail-on-regression` use, and the name OpenSearch Dashboards groups results by. Each declared scorer is also recorded as the evaluator (`opensearch.gen_ai.evaluation.evaluator.name`); one evaluator can produce several evaluations, so gates do not key on it. The run produces the agent's own traces plus one `gen_ai.evaluation.result` log event per score.

## 2. Endpoints

Traces and evaluation logs share one base URL (`endpoint`) or use one full URL each (`traces-endpoint`, `logs-endpoint`); see [Endpoints: traces and evaluation logs](../../docs/configuration.md#endpoints-traces-and-evaluation-logs) in the SDK docs.

- **OpenSearch Ingestion (OSIS):** one pipeline per signal. Create a traces pipeline and a logs pipeline (OTLP logs source; Data Prepper routes the evaluation events to `otel-v1-genai-evaluation-*`), then pass both URLs as `traces-endpoint` and `logs-endpoint` (always together; one alone is a configuration error) and set `aws-region` to sign both with SigV4. Give the workflow AWS credentials with `osis:Ingest` on both pipelines, for example with `aws-actions/configure-aws-credentials` and an OIDC role. SigV4 needs no extra install: its libraries are optional dependencies of the SDK, which npm installs.
- **OTel Collector / Data Prepper `otlp` source / a single OSIS `otlp` pipeline:** pass the OTLP base URL as `endpoint` (for example `http://collector:4318` or `https://<host>/<pipeline>`; the SDK appends `/v1/traces` and `/v1/logs`, and a value ending in `/v1/traces` is a configuration error) and leave `aws-region` empty. Extra headers (for example auth) can be set with the standard `OTEL_EXPORTER_OTLP_HEADERS` env var on the step.

With no endpoint input, the SDK reads the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (and the per-signal) env vars. A suite that reads traces back from OpenSearch (online scoring) takes `OPENSEARCH_URL`, `OPENSEARCH_USER` and `OPENSEARCH_PASSWORD` from the step's environment, as the other examples do. Store the URLs and credentials as secrets or variables.

## 3. Add the workflow

Copy [`example-workflow.yml`](example-workflow.yml) to `.github/workflows/agent-evals.yml`, copy this directory to `.github/actions/agent-evals` (keep `package.json`: it makes `run_suite.ts` an ES module), and adjust `suite`, the endpoints and the thresholds. Or reference the action from this repository by path and a pinned full commit SHA: `opensearch-project/genai-observability-sdk-ts/examples/github-action@<sha>`.

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `suite` | yes | | `path/to/file.ts:function` (relative to `working-directory`) or `package:function` |
| `endpoint` | | | OTLP base URL for traces and logs |
| `traces-endpoint` | | | Full OTLP traces URL (overrides `endpoint`) |
| `logs-endpoint` | | | Full OTLP logs URL for evaluation events (overrides `endpoint`) |
| `aws-region` | | | Enables SigV4 signing when set |
| `aws-service` | | `osis` | SigV4 service: `osis` or `es` |
| `service-name` | | `agent-evals-ci` | `service.name` resource attribute |
| `dashboards-url` | | | OpenSearch Dashboards base URL for the run link |
| `fail-on-regression` | | | Gates on evaluation means, by evaluation name (`gen_ai.evaluation.name`): `name=0.8` or `name>=0.8` (at least), `name<=12` (at most, for `direction: 'minimize'` scorers), comma or newline separated |
| `pass-threshold` | | `0.5` | Fallback for scores without a verdict: counts as pass in the table when `value >= threshold`. Scores with a verdict use their verdict |
| `working-directory` | | `.` | Directory of the suite's `package.json`: dependencies are installed and the suite runs there |
| `install-dependencies` | | `true` | `npm ci` (with a `package-lock.json`) or `npm install` in `working-directory` first. Set `false` when an earlier step installed them, for example with pnpm or yarn |
| `install` | | `@opensearch-project/genai-observability-sdk-ts@latest` | npm install spec(s) of the SDK, installed without saving. See [SDK version](#sdk-version) |
| `node-version` | | `20` | Node.js version (18.19+ or 20.6+) |

### SDK version

The action installs `@opensearch-project/genai-observability-sdk-ts@latest` over your project's own dependencies. `install` takes any npm install spec, space separated: a version (`@opensearch-project/genai-observability-sdk-ts@0.2.0`), a git ref, a local path or a `.tgz`. A git ref installs that commit of the SDK, for example one not released yet: `github:opensearch-project/genai-observability-sdk-ts#<full commit sha>` (pin a commit, not a branch). The package builds itself on install (its `prepare` script, on Node.js 20 or later), so no extra step is needed. If your suite imports other packages, list them in its `package.json`: the action installs them first.

The same works outside the action: `npm install github:opensearch-project/genai-observability-sdk-ts#<sha>`, or `pnpm add github:opensearch-project/genai-observability-sdk-ts#<sha>`. pnpm 10 runs the build of a git dependency only when allowed: add the entry it prints to `onlyBuiltDependencies` in `pnpm-workspace.yaml`.

### Outputs

| Output | Description |
|---|---|
| `run-id` | `test.suite.run.id` of the (first) run |
| `run-url` | Link to the run in OpenSearch Dashboards |

The cases line counts each case once, by the SDK's rule (the one OpenSearch Dashboards uses): `error` when the task or a scorer threw, else `fail` on a `fail` verdict, else `pass` on a `pass` verdict, else `scored` (scores with no verdict: neither passed nor failed). `pass_rate` is pass / (pass + fail), `-` when no case has a verdict.

The table counts pass / fail from each score's verdict (`case.verdicts`: a `pass` / `fail` label, `passed`, or the `defineScorer()` threshold and direction), the same verdict stored as `gen_ai.evaluation.score.label`, so it matches OpenSearch Dashboards. The `Errors` column counts errored cases (the task or a scorer threw) with no value for that evaluation.

Exit codes:

- `0`: no case errored and every gate passed.
- `1`: any case errored, with or without a gate (so an all-errored run fails); or a `fail-on-regression` gate failed: the evaluation mean is outside the gate, the evaluation produced no scores, or an errored case has no value for it. A suite that throws also exits 1.
- `2`: configuration error: a malformed `suite` (not `file.ts:function` / `package:function`, missing file, target not a function), a malformed `fail-on-regression` or `pass-threshold`, the SDK not installed in `working-directory`, endpoints `register()` rejects (a base URL ending in `/v1/traces` or `/v1/logs`, or only one of `traces-endpoint` / `logs-endpoint`), or a suite that returns neither a `BenchmarkResult` nor a `Benchmark` (a `Benchmark` of an SDK without `cases` included).

### CI/CD attributes

Inside GitHub Actions the SDK stamps the OTel `cicd.pipeline.*` attributes on every evaluation result and, for suites run with `evaluate()`, on the agent root spans it starts, from the job's environment:

| Attribute | From |
|---|---|
| `cicd.pipeline.name` | `GITHUB_WORKFLOW` |
| `cicd.pipeline.run.id` | `GITHUB_RUN_ID` |
| `cicd.pipeline.run.url.full` | `$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID` |

So every evaluation run links back to the workflow run that produced it. Nothing is added when you run the suite locally.

## Run locally

The script reads the same settings from flags (or `EVAL_*` env vars), so you can try a suite against a local collector before wiring CI:

```bash
cd examples/github-action
npm install
npx tsx run_suite.ts \
  --suite sample_suite.ts:suite \
  --endpoint http://localhost:4318 \
  --service-name my-agent-local \
  --dashboards-url http://localhost:5601 \
  --fail-on-regression "contains_expected=0.75"
```

`npm run suite -- --endpoint http://localhost:4318` runs the sample suite the same way. Set `GITHUB_STEP_SUMMARY` / `GITHUB_OUTPUT` to file paths to see what the action writes. For another suite, pass `--working-directory` (the folder whose `node_modules` has the SDK) and a `--suite` relative to it.
