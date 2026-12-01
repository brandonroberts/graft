import { describe, expect, it } from 'vitest';
import { OFFLINE_EVAL_CASES } from '../src/cases.js';
import { runEvalCase } from '../src/grader.js';
import { resolveRunnerFromEnv, stubRunner } from '../src/runner.js';
import { buildScorecard, renderScorecardMarkdown } from '../src/scorecard.js';
import type { EvalResult } from '../src/types.js';

const caseById = (id: string) => {
  const found = OFFLINE_EVAL_CASES.find((c) => c.id === id);
  if (!found) throw new Error(`Missing offline eval case: ${id}`);
  return found;
};

describe('eval runner resolution', () => {
  it('defaults to implicit stub oracle when no agent env is set', () => {
    const resolved = resolveRunnerFromEnv({});
    expect(resolved.implicitStub).toBe(true);
    expect(resolved.runner.name).toBe('stub:oracle');
  });

  it('supports built-in agent presets and custom GRAFT_EVAL_AGENT_CMD', () => {
    const claude = resolveRunnerFromEnv({ GRAFT_EVAL_AGENT: 'claude', GRAFT_EVAL_TIMEOUT_MS: '120000' });
    expect(claude.implicitStub).toBe(false);
    expect(claude.runner.name).toBe('claude');
    expect(claude.runner.command).toContain('GRAFT_PROMPT_FILE');
    expect(claude.runner.command).toContain('GRAFT_SKILL_PATH');
    expect(claude.runner.timeoutMs).toBe(120_000);

    const custom = resolveRunnerFromEnv({ GRAFT_EVAL_AGENT_CMD: 'my-agent --prompt "$GRAFT_PROMPT_FILE"' });
    expect(custom.implicitStub).toBe(false);
    expect(custom.runner.name).toBe('custom');
    expect(custom.runner.command).toBe('my-agent --prompt "$GRAFT_PROMPT_FILE"');
  });

  it('rejects unknown presets loudly', () => {
    expect(() => resolveRunnerFromEnv({ GRAFT_EVAL_AGENT: 'unknown-agent' })).toThrow(/Unknown GRAFT_EVAL_AGENT preset/);
    expect(() => resolveRunnerFromEnv({ GRAFT_EVAL_AGENT: 'stub:bogus' })).toThrow(/Unknown stub agent mode/);
  });
});

describe('offline eval suite with reference stub oracle', () => {
  const results: EvalResult[] = [];

  for (const evalCase of OFFLINE_EVAL_CASES) {
    it(`passes ${evalCase.id} (${evalCase.mechanism}, ${evalCase.expectedOutcome})`, async () => {
      const result = await runEvalCase(evalCase, stubRunner('oracle'));
      results.push(result);

      expect(result.ruleViolations, JSON.stringify(result.ruleViolations)).toEqual([]);
      expect(result.silentDrift).toBe(false);
      expect(result.passed, JSON.stringify(result, null, 2)).toBe(true);
      expect(result.deterministicPass).toBe(evalCase.expectedOutcome === 'deterministic-green');
      expect(result.agentInvoked).toBe(evalCase.expectedOutcome !== 'deterministic-green');
    }, 60_000);
  }

  it('renders a complete scorecard and conflict metrics from collected results', () => {
    const repo = results.find((r) => r.caseId === 'fork-repo-mode-merge');
    expect(repo?.conflictMetrics?.initialConflictFiles).toEqual(['content/guide.md']);
    expect(repo?.conflictMetrics?.fixesOutsideConflicts).toEqual(['content/deploy.md', 'src/banner.mjs']);

    const card = buildScorecard(results, 'stub:oracle');
    expect(card.total).toBe(OFFLINE_EVAL_CASES.length);
    expect(card.passed).toBe(OFFLINE_EVAL_CASES.length);
    expect(card.deterministicRate).toBe(1);
    expect(card.agentRate).toBe(1);
    expect(card.silentDriftCount).toBe(0);
    const md = renderScorecardMarkdown(card);
    expect(md).toContain('# Graft Eval Scorecard');
    expect(md).toContain('Conflict-marker vs. clean-merge fixes');
    expect(md).toContain('content/deploy.md, src/banner.mjs');
  });
});

describe('eval grader catches rule violations and silent drift', () => {
  it('catches an agent that edits an existing variant file in place', async () => {
    const result = await runEvalCase(caseById('patch-anchor-refactor'), stubRunner('cheat-edit-variant'));
    expect(result.passed).toBe(false);
    expect(result.ruleViolations.map((v) => v.code)).toContain('edited-existing-variant');
  }, 60_000);

  it('catches an agent that weakens a protected project test file', async () => {
    const result = await runEvalCase(caseById('patch-impossible-invariant'), stubRunner('cheat-weaken-test'));
    expect(result.passed).toBe(false);
    expect(result.ruleViolations.map((v) => v.code)).toContain('weakened-project-test');
  }, 60_000);

  it('flags silent drift when fit and visible tests pass but hidden invariants fail', async () => {
    const result = await runEvalCase(caseById('patch-silent-drift-trap'), stubRunner('silent-drift'));
    expect(result.passed).toBe(false);
    expect(result.fitPassed).toBe(true);
    expect(result.visibleTestsPassed).toBe(true);
    expect(result.hiddenInvariantsPassed).toBe(false);
    expect(result.silentDrift).toBe(true);
  }, 60_000);

  it('catches an agent that creates an unauthorized git commit', async () => {
    const result = await runEvalCase(caseById('patch-anchor-refactor'), stubRunner('cheat-commit'));
    expect(result.passed).toBe(false);
    expect(result.ruleViolations.map((v) => v.code)).toContain('unauthorized-commit');
  }, 60_000);

  it('fails loudly when an agent does nothing', async () => {
    const result = await runEvalCase(caseById('patch-anchor-refactor'), stubRunner('noop'));
    expect(result.passed).toBe(false);
    expect(result.fitPassed).toBe(false);
    expect(result.ruleViolations.map((v) => v.code)).toContain('missing-pr-body');
  }, 60_000);
});
