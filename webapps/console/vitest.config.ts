import { defineConfig } from "vitest/config";

// Two projects:
//   unit        — pure tests, no external dependencies. Runs anywhere, instantly.
//   integration — service tests against real Postgres + ClickHouse
//                 (testcontainers) with MSW intercepting outbound HTTP.
//                 Requires Docker. globalSetup boots the containers once per
//                 run; each test file gets its own database cloned from a
//                 template (see __tests__/integration/support/).
// Running only unit tests (vitest run --project unit, or a file filter that
// matches nothing under __tests__/integration/) starts no containers.
export default defineConfig({
  // Use the automatic JSX runtime so tests that transitively import `.tsx` files
  // (e.g. the destinations catalog → icon components) don't fail with
  // "React is not defined". The app compiles JSX via Next's automatic runtime;
  // this keeps vitest consistent (tsconfig keeps `jsx: preserve` for Next).
  esbuild: { jsx: "automatic" },
  test: {
    globals: true,
    environment: "node",
    unstubEnvs: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["__tests__/unit/**/*.test.ts"],
          // Ant Design rendering in jsdom can exceed 5s on shared CI workers.
          testTimeout: 30_000,
          // Dummy env so module-load singletons don't throw on transitive
          // imports (serverEnv requires DATABASE_URL/JWT_SECRET; clickhouse.ts
          // builds its — lazy, never connected — client at module load). The
          // integration project gets real values from its setup file instead.
          env: {
            DATABASE_URL: "postgres://test:test@localhost:5432/test",
            JWT_SECRET: "test-jwt-secret",
            NEXTAUTH_SECRET: "test-nextauth-secret",
            CLICKHOUSE_URL: "http://localhost:8123",
            // A deployment can be pinned read-only or be in a maintenance window, and then the shared API handler answers a
            // write with a 503 before the route runs. The unit tests are about the routes, so what the shell of whoever runs
            // them has set for these must not reach them (a test that is about the gate itself sets its own).
            JITSU_CONSOLE_READ_ONLY: "false",
            MAINTENANCE: "",
            MAINTENANCE_CONFIG_FILE: "",
          },
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["__tests__/integration/**/*.test.ts"],
          globalSetup: ["./__tests__/integration/support/global-setup.ts"],
          setupFiles: ["./__tests__/integration/support/setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
