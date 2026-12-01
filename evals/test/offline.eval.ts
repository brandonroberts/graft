import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OFFLINE_EVAL_CASES } from '../src/cases.js';
import { runEvalCase } from '../src/grader.js';
import { REPO_ROOT, resolveRunnerFromEnv } from '../src/runner.js';
import { buildScorecard, renderScorecardMarkdown, writeScorecard } from '../src/scorecard.js';
import type { EvalResult } from '../src/types.js';

const { runner, implicitStub } = resolveRunnerFromEnv();
const filterId = process.env.GRAFT_EVAL_CASE?.trim();
const cases = filterId ? OFFLINE_EVAL_CASES.filter((c) => c.id === filterId) : OFFLINE_EVAL_CASES;

describe.runIf(cases.length > 0)(`graft offline evals (${runner.name})`, () => {
  const results: EvalResult[] = [];

  beforeAll(() => {
    if (implicitStub) {
      console.log(
        '[graft-eval] GRAFT_EVAL_AGENT not set; running with built-in reference stub (stub:oracle). ' +
          'Set GRAFT_EVAL_AGENT=claude|codex|gemini or GRAFT_EVAL_AGENT_CMD="..." to evaluate a real coding agent.',
      );
    }
  });

  afterAll(async () => {
    if (results.length === 0) return;
    const scorecard = buildScorecard(results, runner.name);
    const reportDir = process.env.GRAFT_EVAL_REPORT
      ? path.resolve(process.env.GRAFT_EVAL_REPORT)
      : path.join(REPO_ROOT, 'evals/.results/offline');
    const { jsonPath, mdPath } = await writeScorecard(scorecard, reportDir);
    console.log(`\n${renderScorecardMarkdown(scorecard)}`);
    console.log(`[graft-eval] Scorecard written to:\n  - ${mdPath}\n  - ${jsonPath}\n`);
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
