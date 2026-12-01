import { defineConfig } from 'vitest/config';

const agentTimeoutMs = Number(process.env.GRAFT_EVAL_TIMEOUT_MS) || 300_000;

export default defineConfig({
  test: {
    include: ['evals/test/**/*.eval.ts'],
    testTimeout: agentTimeoutMs + 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
