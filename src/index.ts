// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

export {
  register,
  DEFAULT_BASE_ENDPOINT,
  DEFAULT_GRPC_ENDPOINT,
  DEFAULT_ENDPOINT,
  DEFAULT_LOGS_ENDPOINT,
} from './register.js';
export type {
  RegisterOptions,
  AutoInstrumentOptions,
  SigV4Options,
  OtlpProtocol,
  OtlpProtocolOption,
  OtlpSignal,
  OtlpCompression,
} from './register.js';
export { observe, withObserve, Op } from './observe.js';
export type { ObserveOptions } from './observe.js';
export { enrich, markAgentRoot, AGENT_ROOT_ATTRIBUTE } from './enrich.js';
export { propagateAttributes, SESSION_ID_KEY, USER_ID_KEY } from './propagate.js';
export type { PropagateAttributesOptions } from './propagate.js';
export type { EnrichOptions } from './enrich.js';
export {
  score,
  labelVerdict,
  thresholdVerdict,
  EVALUATION_RESULT_EVENT,
  EVALUATOR_DESCRIPTION_KEY,
  JUDGE_MODEL_KEY,
  JUDGE_PROMPT_NAME_KEY,
  JUDGE_PROMPT_VERSION_KEY,
} from './score.js';
export {
  TEST_SUITE_RUN_NAME_KEY,
  TEST_SUITE_RUN_DESCRIPTION_KEY,
  RUN_DESCRIPTION_LIMIT,
} from './internal.js';
export type {
  ScoreOptions,
  Verdict,
  EvaluationLevel,
  EvaluatorType,
  ScoreDirection,
} from './score.js';
export { Benchmark, BenchmarkCase, evaluate, defineScorer } from './benchmark.js';
export { TestCaseSpanProcessor } from './testcase.js';
export { TraceOnlyContextProcessor } from './logs.js';
export {
  ciPipelineAttributes,
  CICD_PIPELINE_NAME_KEY,
  CICD_PIPELINE_RUN_ID_KEY,
  CICD_PIPELINE_RUN_URL_KEY,
} from './cicd.js';
export type {
  EvalScore,
  Scorer,
  ScorerFn,
  ScorerResult,
  SyncScorerFn,
  ScorerSpec,
  EvaluateOptions,
  EvaluateOptionsOf,
  EvaluateResult,
  BenchmarkOptions,
  BenchmarkLogOptions,
  TestCaseStatus,
  BenchmarkResult,
  BenchmarkSummary,
  ScoreSummary,
  TestCaseResult,
} from './benchmark.js';
export { OpenSearchTraceRetriever } from './retrieval.js';
export type {
  Message,
  SpanRecord,
  TraceRecord,
  SessionRecord,
  OpenSearchTraceRetrieverOptions,
  RetrieverSigV4Auth,
  AwsCredentials,
  QueryLanguage,
  RetrieverHeaders,
  TimeRange,
  ListRootSpansOptions,
  ListSpansOptions,
  ListTracesOptions,
  PageTracesOptions,
  TracePage,
  PageSessionsOptions,
  SessionPage,
  ListSessionsOptions,
  SpanFilters,
  ListSort,
  OneOrMany,
  TimeField,
  GetTraceOptions,
  GetSessionOptions,
} from './retrieval.js';
export { AWSSigV4OTLPExporter, AWSSigV4OTLPLogExporter, sendScoresAsDouble } from './exporters.js';
export type { SigV4ExporterOptions } from './exporters.js';
export { SDK_SCOPE_NAME, SDK_VERSION } from './version.js';
