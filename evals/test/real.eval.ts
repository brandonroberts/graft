import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runEvalCase } from '../src/grader.js';
import { REAL_EVAL_CASES } from '../src/real-cases.js';
import { REPO_ROOT, resolveRunnerFromEnv } from '../src/runner.js';
import { buildScorecard, renderScorecardMarkdown, writeScorecard } from '../src/scorecard.js';
import type { EvalResult } from '../src/types.js';

const enabled = process.env.GRAFT_EVAL_REAL === '1';
const { runner } = resolveRunnerFromEnv();
const filterId = process.env.GRAFT_EVAL_CASE?.trim();
const cases = filterId ? REAL_EVAL_CASES.filter((c) => c.id === filterId) : REAL_EVAL_CASES;

describe.runIf(enabled && cases.length > 0)(`graft real-world evals (${runner.name})`, () => {
  const results: EvalResult[] = [];

  afterAll(async () => {
    if (results.length === 0) return;
    const scorecard = buildScorecard(results, runner.name);
    const reportDir = process.env.GRAFT_EVAL_REPORT
      ? path.resolve(process.env.GRAFT_EVAL_REPORT)
      : path.join(REPO_ROOT, 'evals/.results/real');
    const { jsonPath, mdPath } = await writeScorecard(scorecard, reportDir);
    console.log(`\n${renderScorecardMarkdown(scorecard)}`);
    console.log(`[graft-eval] Real-world scorecard written to:\n  - ${mdPath}\n  - ${jsonPath}\n`);
  });

  for (const evalCase of cases) {
    it(`${evalCase.id}: ${evalCase.title}`, async () => {
      const result = await runEvalCase(evalCase, runner);
      results.push(result);

      const summary = [
        `case=${result.caseId}`,
        `fit=${result.fitPassed}`,
        `visible=${result.visibleTestsPassed}`,
        `hidden=${result.hiddenInvariantsPassed}`,
        `silentDrift=${result.silentDrift}`,
        ...(result.ruleViolations.length ? [`rules=${result.ruleViolations.map((v) => `${v.code}(${v.message})`).join('; ')}`] : []),
        ...result.diagnostics,
      ].join('\n');

      expect(result.passed, summary).toBe(true);
    });
  }
});
