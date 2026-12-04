import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // The AWS region falls back to the shared config file: a developer's ~/.aws/config must not
    // change the tests.
    env: { AWS_CONFIG_FILE: "/nonexistent/sdk-tests-aws-config" },
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Unit tests cover every line and branch of src/; `npm test -- --coverage` fails below.
      thresholds: {
        lines: 100,
        branches: 100,
        functions: 100,
        statements: 100,
      },
    },
  },
});
