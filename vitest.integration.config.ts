import { defineConfig } from "vitest/config";

/**
 * Integration suite: integration/*.test.ts against the docker compose stack in
 * integration/docker-compose.yml (OTel Collector, Data Prepper, OpenSearch). Start it first:
 *
 *   docker compose -p sdkts-it -f integration/docker-compose.yml up -d --wait
 *   npm run test:integration -- --coverage
 */
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // The AWS region falls back to the shared config file: a developer's ~/.aws/config must not
    // change the tests.
    env: { AWS_CONFIG_FILE: "/nonexistent/sdk-tests-aws-config" },
    include: ["integration/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 180_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reportsDirectory: "coverage-integration",
      // Real flows alone cover src/ to this bar; the unit suite covers the rest.
      thresholds: {
        lines: 95,
        branches: 95,
        functions: 95,
        statements: 95,
      },
    },
  },
});
