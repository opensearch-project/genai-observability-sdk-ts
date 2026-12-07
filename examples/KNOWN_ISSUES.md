# Known issues in the example dependencies

Audit findings (`pnpm audit` on each example folder's `package.json`) that the examples cannot fix
yet, because a framework or the SDK caps the fixed version. Each example is bounded to the newest
version its frameworks allow. None of these packages is in the published SDK package except
`@opentelemetry/core`, which is a dependency of the SDK itself.

| Package | Version | Advisory | Severity | Examples | Why it is blocked | What unblocks it |
|---|---|---|---|---|---|---|
| `@opentelemetry/core` | 1.30.1 | CVE-2026-54285 (GHSA-8988-4f7v-96qf), unbounded memory allocation in W3C Baggage propagation; fixed in 2.8.0 | Moderate | every example folder (and the basics, through the repository's dependencies) | The SDK is on OpenTelemetry JS 1.x (`@opentelemetry/sdk-trace-base` and `@opentelemetry/resources` `^1.30.0`); the fix exists only on 2.x | The SDK moving to OpenTelemetry JS 2.x |
| `tar` | 7.5.22 | 23 advisories, for example CVE-2026-140118, CVE-2026-140237 (GHSA-p96f-8xj2-g85p) and CVE-2026-140252; fixed in 8.0.0 | High (22), Moderate (1) | `tracing/openai-agents` | `@openai/agents-core` 0.23.1, the latest, pins `tar` to exactly 7.5.22. It uses `tar` only in its Docker sandbox, which the example does not use | An `@openai/agents-core` release on `tar` 8 |

Versions capped without an advisory (listed so a bump is not attempted by accident):

- `openai` stays on 6.x in `tracing/openai`: `@opentelemetry/instrumentation-openai` 0.21 supports `openai` below 7, and the SDK's peer range allows instrumentation-openai below 0.22.
- `@opentelemetry/instrumentation-aws-sdk` stays on 0.78 in `tracing/bedrock`: the SDK's peer range allows it below 0.79.
- `@opensearch-project/opensearch` stays on 2.x in `evals/native` and the end-to-end example: the SDK's optional dependency is `^2.12.0`.
