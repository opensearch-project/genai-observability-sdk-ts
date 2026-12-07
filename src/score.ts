// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import {
  trace,
  context as otelContext,
  ROOT_CONTEXT,
  TraceFlags,
  type Context,
  type Attributes,
} from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import {
  AGENT_NAME_KEY,
  AGENT_VERSION_KEY,
  firstWarnings,
  normalizeSpanId,
  normalizeTraceId,
  resolveAgent,
  truncateChars,
} from './internal.js';
import { getEventLogger, takeTraceOnlyHandled, traceOnlyContext } from './logs.js';

/** OTel event name of an evaluation result (semantic-conventions-genai). */
export const EVALUATION_RESULT_EVENT = "gen_ai.evaluation.result";

/**
 * A judge's own non-verdict label (for example `"relevant"`) when the result
 * also has a verdict: `gen_ai.evaluation.score.label` then carries the verdict.
 */
export const JUDGE_LABEL_KEY = "opensearch.gen_ai.evaluation.judge_label";

/** What the evaluator checks (its criteria or rubric summary), truncated to 1024 characters. */
export const EVALUATOR_DESCRIPTION_KEY = "opensearch.gen_ai.evaluation.evaluator.description";
/**
 * Maximum length of `opensearch.gen_ai.evaluation.evaluator.description`, in characters: it is
 * repeated on every result, so a long rubric is cut like `opensearch.test.suite.run.description`.
 */
export const EVALUATOR_DESCRIPTION_LIMIT = 1024;
/** Model used by the LLM judge (standard GenAI semconv name). */
export const JUDGE_MODEL_KEY = "gen_ai.request.model";
/** Name of the judge prompt template (standard GenAI semconv name). */
export const JUDGE_PROMPT_NAME_KEY = "gen_ai.prompt.name";
/** Version of the judge prompt (standard GenAI semconv name). */
export const JUDGE_PROMPT_VERSION_KEY = "gen_ai.prompt.version";
/**
 * The judge's full system prompt. Never set on a result event: it belongs on
 * the judge's own LLM span (its OTel location), recorded by the judge's
 * instrumentation or `enrich({ systemInstructions })`. Reserved here so
 * `attributes` cannot add it to a result either.
 */
const JUDGE_SYSTEM_INSTRUCTIONS_KEY = "gen_ai.system_instructions";

/**
 * Exact attribute keys score() owns; `attributes` cannot set them. The judge context keys
 * (`gen_ai.request.model`, `gen_ai.prompt.name`, `gen_ai.prompt.version`) are not here: metadata
 * and `attributes` may set them (for example a Benchmark upload of DeepEval or Ragas results),
 * and the explicit judge options win when both are set.
 */
const SDK_OWNED_KEYS: ReadonlySet<string> = new Set([
  "error.type",
  "gen_ai.response.id",
  "gen_ai.conversation.id",
  AGENT_NAME_KEY,
  AGENT_VERSION_KEY,
  JUDGE_SYSTEM_INSTRUCTIONS_KEY,
]);
/** Attribute namespaces score() owns: `gen_ai.evaluation.*` and `opensearch.gen_ai.evaluation.*`. */
const SDK_OWNED_PREFIXES = ["gen_ai.evaluation.", "opensearch.gen_ai.evaluation."];

/** True for a key score() sets itself; such keys are dropped from `attributes`. */
export function isScoreReservedKey(key: string): boolean {
  return SDK_OWNED_KEYS.has(key) || SDK_OWNED_PREFIXES.some((p) => key.startsWith(p));
}

const EXPLANATION_LIMIT = 500;

export type EvaluationLevel = "span" | "trace" | "session" | "tool_call";
export type EvaluatorType = "llm_judge" | "code" | "human" | "external";
export type ScoreDirection = "maximize" | "minimize";
/** A verdict, recorded as `gen_ai.evaluation.score.label`. */
export type Verdict = "pass" | "fail";
const VERDICTS: readonly Verdict[] = ["pass", "fail"];

export interface ScoreOptions {
  /** `gen_ai.evaluation.name` (required), for example `"relevance"`. */
  name: string;
  /**
   * `gen_ai.evaluation.score.value` (a double in OTel semconv). The log
   * exporters register() uses (OTLP/HTTP, gRPC, AWSSigV4OTLPLogExporter, and an
   * OTLP `logExporter` you pass) send whole numbers as `doubleValue` too; an
   * exporter of a LoggerProvider you configured sends them as `intValue` unless
   * you call `sendScoresAsDouble` on it. See https://github.com/opensearch-project/genai-observability-sdk-ts/blob/main/docs/api-reference.md#score.
   */
  value?: number;
  /** Trace of the evaluated span. Without `spanId` the score is trace-level. */
  traceId?: string;
  /** Evaluated span. Requires `traceId`. */
  spanId?: string;
  /**
   * Low-cardinality label. `"pass"` / `"fail"` (any case) is the verdict and is
   * stored lowercase as `gen_ai.evaluation.score.label`. Any other label (for
   * example `"relevant"`) is stored there only when there is no verdict; with a
   * `threshold` verdict the verdict wins and the label goes to
   * `opensearch.gen_ai.evaluation.judge_label` (with a warning).
   */
  label?: string;
  /** `gen_ai.evaluation.explanation` (truncated to 500 chars). */
  explanation?: string;
  /** `gen_ai.response.id` of the evaluated response, only if known. */
  responseId?: string;
  /** `opensearch.gen_ai.evaluation.level`. Defaults to `"trace"` for trace-level scores. */
  level?: EvaluationLevel;
  /** `opensearch.gen_ai.evaluation.evaluator.name`, for example `"relevance_judge"`. */
  evaluator?: string;
  /** `opensearch.gen_ai.evaluation.evaluator.version`. */
  evaluatorVersion?: string;
  /** `opensearch.gen_ai.evaluation.evaluator.type`. */
  evaluatorType?: EvaluatorType;
  /**
   * `opensearch.gen_ai.evaluation.evaluator.description`: what the evaluator
   * checks (its criteria or rubric summary). Truncated to 1024 characters.
   */
  evaluatorDescription?: string;
  /** `gen_ai.request.model`: the model used by the LLM judge. */
  judgeModel?: string;
  /** `gen_ai.prompt.name`: the name of the judge prompt template. */
  judgePromptName?: string;
  /**
   * `gen_ai.prompt.version`: the version of the judge prompt. With
   * `judgePromptName` it identifies the prompt (`name@version`). The full
   * prompt text is not put on the result: it goes on the judge's own LLM span
   * as `gen_ai.system_instructions`.
   */
  judgePromptVersion?: string;
  /** `opensearch.gen_ai.evaluation.score.direction`. */
  direction?: ScoreDirection;
  /** `opensearch.gen_ai.evaluation.score.min`. */
  scoreMin?: number;
  /** `opensearch.gen_ai.evaluation.score.max`. */
  scoreMax?: number;
  /**
   * `opensearch.gen_ai.evaluation.score.threshold`: pass when `value >= threshold`
   * (`direction` `"maximize"`, the default with a threshold and recorded) or
   * `value <= threshold` (`"minimize"`).
   */
  threshold?: number;
  /** `gen_ai.conversation.id` (session-scoped evaluations). */
  conversationId?: string;
  /**
   * `gen_ai.agent.name` of the evaluated agent. Default: the active span's own
   * `gen_ai.agent.name` (inline scoring), else `register({ agentName })`.
   */
  agentName?: string;
  /** `gen_ai.agent.version` of the evaluated agent, resolved the same way. */
  agentVersion?: string;
  /** `error.type` when the evaluator failed. */
  errorType?: string;
  /** `opensearch.gen_ai.evaluation.judge.trace_id`: the judge's own trace. */
  judgeTraceId?: string;
  /**
   * When the result was produced, for results imported from another tool: the event's
   * timestamp (the OTel log record `timestamp`). The observed timestamp stays the time the
   * SDK records it. Default: now. A value that is not a valid `Date` throws a TypeError.
   */
  timestamp?: Date;
  /**
   * Extra attributes (string, number, boolean), for example `test.*` grouping
   * keys. Keys the SDK sets itself (`gen_ai.evaluation.*`,
   * `opensearch.gen_ai.evaluation.*`, `error.type`, `gen_ai.response.id`,
   * `gen_ai.conversation.id`, `gen_ai.agent.*`, `gen_ai.system_instructions`) are dropped, with
   * one warning per key per process: use the options instead. The judge context keys
   * `gen_ai.request.model` and `gen_ai.prompt.name` / `.version` pass through; `judgeModel` /
   * `judgePromptName` / `judgePromptVersion` win over them.
   */
  attributes?: Record<string, unknown>;
}

interface Target {
  /** Context to parent the result to. */
  context: Context;
  /** Trace id for trace-level scores without a span id. */
  traceOnlyId?: string;
}

function resolveTarget(traceId?: string, spanId?: string): Target {
  if (spanId && !traceId) {
    // A runtime telemetry call never throws: drop the ids, warn once (as the Python SDK).
    if (firstWarnings('score-span-without-trace', ['score']).length > 0) {
      console.warn('score(): spanId given without traceId; ignoring both ids (warned once per process)');
    }
    return { context: ROOT_CONTEXT };
  }
  if (!traceId) {
    // Inline evaluation: the evaluated span is the active span (if any).
    return { context: otelContext.active() };
  }

  const cleanTraceId = normalizeTraceId(traceId);
  if (!cleanTraceId) {
    // Warned once per process: a loop over bad ids must not flood the log.
    if (firstWarnings('score-invalid-id', ['traceId']).length > 0) {
      console.warn(`score(): ignoring invalid traceId "${traceId}" (1 to 32 hex digits, an optional 0x; warned once)`);
    }
    return { context: ROOT_CONTEXT };
  }
  if (!spanId) {
    // Trace-level score: no span context. Never derive a span id from the trace id.
    return { context: traceOnlyContext(cleanTraceId), traceOnlyId: cleanTraceId };
  }

  const cleanSpanId = normalizeSpanId(spanId);
  if (!cleanSpanId) {
    if (firstWarnings('score-invalid-id', ['spanId']).length > 0) {
      console.warn(`score(): ignoring invalid spanId "${spanId}" (1 to 16 hex digits, an optional 0x), scoring at trace level (warned once)`);
    }
    return { context: traceOnlyContext(cleanTraceId), traceOnlyId: cleanTraceId };
  }

  return {
    context: trace.setSpanContext(otelContext.active(), {
      traceId: cleanTraceId,
      spanId: cleanSpanId,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    }),
  };
}

/** The verdict a label carries: `"pass"` / `"fail"` (any case, trimmed), else undefined. */
export function labelVerdict(label: string | undefined): Verdict | undefined {
  const normalized = label?.trim().toLowerCase();
  return normalized && (VERDICTS as readonly string[]).includes(normalized)
    ? (normalized as Verdict)
    : undefined;
}

/**
 * Verdict of a threshold rule: with both `value` and `threshold`, `pass` when
 * `value >= threshold` (`maximize`, the default) or `value <= threshold`
 * (`minimize`), else `fail`; else undefined (no declared rule: readers show
 * the result as neutral).
 */
export function thresholdVerdict(options: {
  value?: number;
  threshold?: number;
  direction?: ScoreDirection;
}): Verdict | undefined {
  if (options.value === undefined || options.threshold === undefined) return undefined;
  if (options.direction === 'minimize') return options.value <= options.threshold ? 'pass' : 'fail';
  return options.value >= options.threshold ? 'pass' : 'fail';
}

const warnedJudgeLabel = new Set<string>();

function extraAttributes(attributes: Record<string, unknown> | undefined): Attributes {
  const attrs: Attributes = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(attributes ?? {})) {
    if (isScoreReservedKey(k)) {
      dropped.push(k);
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      attrs[k] = v;
    }
  }
  const fresh = firstWarnings("score-dropped", dropped);
  if (fresh.length > 0) {
    console.warn(
      `score(): dropped attributes the SDK sets itself (${fresh.map((k) => `"${k}"`).join(', ')}); ` +
        `use the score() options instead (each key is logged once)`,
    );
  }
  return attrs;
}

/**
 * `gen_ai.evaluation.score.label` and `opensearch.gen_ai.evaluation.judge_label`.
 * The verdict always wins the label: a `pass` / `fail` label (normalized), else
 * `verdict`. A non-verdict label is the label only when there is no verdict;
 * otherwise it is kept as the judge label, with a warning.
 */
function labelAttributes(
  name: string,
  label: string | undefined,
  verdict: Verdict | undefined,
  ruleVerdict: Verdict | undefined,
): Attributes {
  const fromLabel = labelVerdict(label);
  if (fromLabel) {
    if (ruleVerdict && ruleVerdict !== fromLabel && firstWarnings('label-over-rule', [name]).length > 0) {
      console.warn(
        `score(): "${name}" has the "${fromLabel}" label and a "${ruleVerdict}" verdict from its threshold. ` +
          `The pass/fail label is the verdict: it wins over passed, which wins over the threshold. ` +
          `Warned once per evaluation name.`,
      );
    }
    return { "gen_ai.evaluation.score.label": fromLabel };
  }
  if (!verdict) return label ? { "gen_ai.evaluation.score.label": label } : {};
  if (!label) return { "gen_ai.evaluation.score.label": verdict };
  if (!warnedJudgeLabel.has(name)) {
    warnedJudgeLabel.add(name);
    console.warn(
      `score(): "${name}" has label "${label}" and a "${verdict}" verdict. ` +
        `gen_ai.evaluation.score.label is the verdict; the label is kept as ${JUDGE_LABEL_KEY}`,
    );
  }
  return { "gen_ai.evaluation.score.label": verdict, [JUDGE_LABEL_KEY]: label };
}

function buildAttributes(options: ScoreOptions, target: Target, verdict?: Verdict): Attributes {
  // SDK fields are written after the extra attributes, which cannot hold SDK keys.
  const attrs: Attributes = extraAttributes(options.attributes);

  attrs["gen_ai.evaluation.name"] = options.name;
  if (options.value !== undefined) attrs["gen_ai.evaluation.score.value"] = options.value;
  if (options.explanation) {
    attrs["gen_ai.evaluation.explanation"] = options.explanation.slice(0, EXPLANATION_LIMIT);
  }
  if (options.responseId) attrs["gen_ai.response.id"] = options.responseId;
  if (options.errorType) attrs["error.type"] = options.errorType;
  if (options.conversationId) attrs["gen_ai.conversation.id"] = options.conversationId;
  if (options.agentName) attrs[AGENT_NAME_KEY] = options.agentName;
  if (options.agentVersion) attrs[AGENT_VERSION_KEY] = options.agentVersion;

  // Default level: span for a result on an evaluated span (given ids, or the active span),
  // trace for a trace-level result, session for a conversation id with neither.
  const hasSpan = trace.getSpanContext(target.context) !== undefined;
  const level =
    options.level ??
    (target.traceOnlyId ? "trace" : hasSpan ? "span" : options.conversationId ? "session" : undefined);
  if (level) attrs["opensearch.gen_ai.evaluation.level"] = level;
  if (options.evaluator) attrs["opensearch.gen_ai.evaluation.evaluator.name"] = options.evaluator;
  if (options.evaluatorVersion) {
    attrs["opensearch.gen_ai.evaluation.evaluator.version"] = options.evaluatorVersion;
  }
  if (options.evaluatorType) attrs["opensearch.gen_ai.evaluation.evaluator.type"] = options.evaluatorType;
  const direction =
    options.direction ?? (options.threshold !== undefined ? 'maximize' : undefined);
  if (direction) attrs["opensearch.gen_ai.evaluation.score.direction"] = direction;
  if (options.scoreMin !== undefined) attrs["opensearch.gen_ai.evaluation.score.min"] = options.scoreMin;
  if (options.scoreMax !== undefined) attrs["opensearch.gen_ai.evaluation.score.max"] = options.scoreMax;
  if (options.threshold !== undefined) {
    attrs["opensearch.gen_ai.evaluation.score.threshold"] = options.threshold;
  }
  // The verdict is the label (OTel examples "pass" / "fail").
  const ruleVerdict = thresholdVerdict({ value: options.value, threshold: options.threshold, direction });
  Object.assign(attrs, labelAttributes(options.name, options.label, verdict ?? ruleVerdict, ruleVerdict));
  if (options.judgeTraceId) attrs["opensearch.gen_ai.evaluation.judge.trace_id"] = options.judgeTraceId;
  Object.assign(attrs, judgeAttributes(options));
  return attrs;
}

/** Judge / evaluator context fields of a score, as event attributes (only those set). */
export interface JudgeContext {
  evaluatorDescription?: string;
  judgeModel?: string;
  judgePromptName?: string;
  judgePromptVersion?: string;
}

/**
 * @internal The judge / evaluator context attributes: evaluator description
 * (truncated to 1024 characters), judge model, prompt name and version. Never
 * the judge's system prompt.
 */
export function judgeAttributes(ctx: JudgeContext): Attributes {
  const attrs: Attributes = {};
  if (ctx.evaluatorDescription) {
    attrs[EVALUATOR_DESCRIPTION_KEY] = truncateChars(ctx.evaluatorDescription, EVALUATOR_DESCRIPTION_LIMIT).text;
  }
  if (ctx.judgeModel) attrs[JUDGE_MODEL_KEY] = ctx.judgeModel;
  if (ctx.judgePromptName) attrs[JUDGE_PROMPT_NAME_KEY] = ctx.judgePromptName;
  if (ctx.judgePromptVersion) attrs[JUDGE_PROMPT_VERSION_KEY] = ctx.judgePromptVersion;
  return attrs;
}

/**
 * @internal Throw a TypeError unless `timestamp` is undefined or a valid Date (the result
 * timestamp of score() and Benchmark.log()).
 */
export function checkTimestamp(timestamp: unknown, caller: string): void {
  if (timestamp === undefined) return;
  if (!(timestamp instanceof Date) || Number.isNaN(timestamp.getTime())) {
    const got = timestamp instanceof Date ? 'an invalid Date' : describeTimestamp(timestamp);
    throw new TypeError(`${caller}: timestamp must be a valid Date; got ${got}`);
  }
}

function describeTimestamp(value: unknown): string {
  if (value === null) return 'null';
  return typeof value === 'string' ? `the string ${JSON.stringify(value)}` : `a ${typeof value}`;
}

function emitEvent(options: ScoreOptions, target: Target, attributes: Attributes): void {
  // The scope is the SDK (the instrumentation library); the evaluator is an attribute.
  getEventLogger().emit({
    eventName: EVALUATION_RESULT_EVENT,
    timestamp: options.timestamp ?? Date.now(),
    severityNumber: SeverityNumber.INFO,
    attributes,
    context: target.context,
  });
  if (target.traceOnlyId && !takeTraceOnlyHandled() && !warnedTraceOnly) {
    warnedTraceOnly = true;
    console.warn(
      "score(): a trace-level result was emitted without its trace id: add " +
        "TraceOnlyContextProcessor to your LoggerProvider (register() does this)",
    );
  }
}

let warnedTraceOnly = false;

/**
 * Record an evaluation result as an OTel `gen_ai.evaluation.result` log event,
 * parented to the evaluated span.
 *
 * - Inline: call while the evaluated span is active.
 * - Offline: pass `traceId` + `spanId` of the evaluated span.
 * - Trace-level: pass only `traceId`. The event carries it as its own trace id,
 *   with no span id, and `opensearch.gen_ai.evaluation.level=trace`.
 *
 * Verdict: readers show pass/fail only for a declared rule. Pass
 * `label: "pass" | "fail"` (explicit, any case, stored lowercase) or
 * `threshold` (+ `direction`); with `value` and `threshold` the SDK records the
 * computed verdict as `gen_ai.evaluation.score.label`. A non-verdict `label`
 * with a threshold verdict moves to `opensearch.gen_ai.evaluation.judge_label`.
 */
export function score(options: ScoreOptions): void {
  checkTimestamp(options.timestamp, 'score()');
  emitScore(options);
}

/**
 * @internal score() with the verdict decided by the caller (Benchmark /
 * evaluate(): a `passed` flag, a declared rule), so the stored label always
 * matches the local case status. A `pass` / `fail` label still wins.
 */
export function emitScore(options: ScoreOptions, verdict?: Verdict): void {
  const target = resolveTarget(options.traceId, options.spanId);
  // Inline scoring reads the agent from the active span itself; a stored span
  // (traceId + spanId) is not looked up.
  const activeSpan = options.traceId ? undefined : trace.getSpan(target.context);
  const agent = resolveAgent(options.agentName, options.agentVersion, activeSpan);
  const resolved: ScoreOptions = {
    ...options,
    agentName: agent[AGENT_NAME_KEY],
    agentVersion: agent[AGENT_VERSION_KEY],
  };
  emitEvent(resolved, target, buildAttributes(resolved, target, verdict));
}
