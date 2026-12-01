import { defineConfig } from 'vitest/config';

// Two projects share the root options (`extends: true`): `unit` is everything
// outside tests/integration/, `integration` is everything inside it. Plain
// `vitest run` runs both, and coverage (a root-only option) spans both.
export default defineConfig({
  test: {
    environment: 'node',
    coverage: { provider: 'v8', include: ['src/**'] },
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['tests/**/*.test.ts'], exclude: ['tests/integration/**'] },
      },
      {
        extends: true,
        test: { name: 'integration', include: ['tests/integration/**/*.test.ts'] },
      },
    ],
  },
});
