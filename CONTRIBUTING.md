# Contributing to OpenSearch GenAI Observability SDK for TypeScript

Thank you for your interest in contributing! This document provides guidelines for contributing to this project.

## Code of Conduct

This project has adopted the [Amazon Open Source Code of Conduct](https://aws.github.io/code-of-conduct). For more information, see the [Code of Conduct FAQ](https://aws.github.io/code-of-conduct-faq).

## Security

If you discover a potential security issue, please notify the OpenSearch Security Team via [opensearch-security@amazon.com](mailto:opensearch-security@amazon.com). Do **not** create a public GitHub issue for security vulnerabilities.

## Developer Certificate of Origin

This project requires the [Developer Certificate of Origin (DCO)](https://developercertificate.org/). All commits must be signed off:

```bash
git commit -s -m "Your commit message"
```

This adds a `Signed-off-by: Your Name <your.email@example.com>` trailer to your commit message.

## Getting Started

### Prerequisites

- Node.js >= 18
- [pnpm](https://pnpm.io/) (install with `npm install -g pnpm`)

### Setup

```bash
git clone https://github.com/opensearch-project/genai-observability-sdk-ts.git
cd genai-observability-sdk-ts
pnpm install
```

### Development Commands

```bash
pnpm build             # Build ESM + CJS + type declarations
pnpm test              # Run the unit tests
pnpm test:coverage     # Unit tests with coverage; fails below 100% of src/
pnpm test:watch        # Run tests in watch mode
pnpm typecheck         # Type-check with tsc
pnpm lint              # Lint source, test, integration and example files
```

### Integration tests

`integration/` holds end-to-end tests against a real backend: `register()` exports over
OTLP to an OTel Collector, Data Prepper writes `otel-v1-apm-span-*`, `otel-v1-genai-evaluation*`
and `logs-otel-v1*` to OpenSearch, and the tests read everything back with
`OpenSearchTraceRetriever` (DSL and PPL). SigV4 is checked with fake credentials against a local
proxy that verifies every signature. The stack is `integration/docker-compose.yml` (compose
project `sdkts-it`, host ports 39200 for OpenSearch, 39318 and 39317 for OTLP/HTTP and gRPC, and
39201 for a security-enabled OpenSearch over TLS with TEST ONLY users, a JWT key and certificates
generated at startup into `integration/stack/secure/certs/` (gitignored), all on 127.0.0.1):

```bash
docker compose -p sdkts-it -f integration/docker-compose.yml up -d --wait
pnpm test:integration --coverage   # fails below 95% of src/ covered by these tests alone
docker compose -p sdkts-it -f integration/docker-compose.yml down -v
```

Set `SDKTS_IT_OPENSEARCH_PORT`, `SDKTS_IT_OTLP_HTTP_PORT` or `SDKTS_IT_OTLP_GRPC_PORT` when a port is
taken (and `SDKTS_IT_OPENSEARCH_URL`, `SDKTS_IT_OTLP_HTTP_URL`, `SDKTS_IT_OTLP_GRPC_URL` for the tests).

### Test scenarios

`tests/SCENARIOS.md` (unit) and `integration/SCENARIOS.md` list the behaviors both SDKs (this one
and the Python SDK) test, each with a stable id such as `IT-RET-001`. Put the id at the start of
the test name. `pnpm check:scenarios` (run in CI) fails when a listed id has no test or a test
names an id that is not listed. Add a scenario to both SDKs, with the same id and wording.

### Project Structure

```
src/
├── index.ts        # Barrel export
├── observe.ts      # observe() / withObserve() / Op
├── enrich.ts       # enrich() — span attribute helpers
├── register.ts     # register() — OTel pipeline setup
├── score.ts        # score(): gen_ai.evaluation.result log events
├── logs.ts         # LoggerProvider used by score()
├── version.ts      # SDK scope name and version
├── benchmark.ts    # Benchmark class / evaluate()
├── exporters.ts    # AWSSigV4OTLPExporter, AWSSigV4OTLPLogExporter
├── retrieval.ts    # OpenSearchTraceRetriever
└── internal.ts     # Shared utilities
tests/
├── setup.ts        # Shared test provider
├── observe.test.ts
├── enrich.test.ts
├── register.test.ts
├── score.test.ts
├── benchmark.test.ts
├── exporters.test.ts
├── retrieval.test.ts
├── internal.test.ts
└── version.test.ts
examples/           # Usage examples (see examples/README.md)
├── basics/         # Numbered SDK basics (01_ to 07_)
├── shared/         # Travel assistant data and test suite
├── tracing/        # One travel assistant per framework
├── evals/          # Offline and online evals
├── end-to-end/     # Full lifecycle example
└── runbooks/       # Step-by-step tracing and evals guides
```

## Submitting Changes

1. Fork the repository
2. Create a feature branch: `git checkout -b my-feature`
3. Make your changes
4. Add or update tests for your changes
5. Ensure all checks pass: `pnpm test:coverage && pnpm typecheck && pnpm lint`, and the integration tests when you change what is sent or read
6. Commit with DCO sign-off: `git commit -s -m "Add feature X"`
7. Push and create a pull request

### Pull Request Guidelines

- Keep PRs focused on a single change
- Include tests for new functionality
- Update documentation if the public API changes
- Ensure CI passes before requesting review
- Use meaningful commit messages

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
