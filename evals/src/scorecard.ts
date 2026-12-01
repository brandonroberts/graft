import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EvalResult, Scorecard } from './types.js';

const pct = (num: number, den: number): string => (den === 0 ? 'n/a' : `${((num / den) * 100).toFixed(1)}% (${num}/${den})`);

export function buildScorecard(results: EvalResult[], runner: string): Scorecard {
  const suites = new Set(results.map((r) => r.suite));
  const suite = suites.size === 1 ? [...suites][0]! : 'mixed';

  const deterministicCases = results.filter((r) => r.expectedOutcome === 'deterministic-green');
  const deterministicPassed = deterministicCases.filter((r) => r.deterministicPass && r.passed).length;

  const agentCases = results.filter((r) => r.expectedOutcome !== 'deterministic-green');
  const agentPassed = agentCases.filter((r) => r.passed).length;

  const repairCases = results.filter((r) => r.expectedOutcome === 'agent-repaired');
  const silentDriftCount = results.filter((r) => r.silentDrift).length;

  const ruleViolationCounts: Record<string, number> = {};
  for (const r of results) {
    for (const v of r.ruleViolations) {
      ruleViolationCounts[v.code] = (ruleViolationCounts[v.code] ?? 0) + 1;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    runner,
    suite,
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    deterministicTotal: deterministicCases.length,
    deterministicPassed,
    deterministicRate: deterministicCases.length ? deterministicPassed / deterministicCases.length : null,
    agentTotal: agentCases.length,
    agentPassed,
    agentRate: agentCases.length ? agentPassed / agentCases.length : null,
    silentDriftCount,
    silentDriftRate: repairCases.length ? silentDriftCount / repairCases.length : null,
    ruleViolationCounts,
    results,
  };
}

export function renderScorecardMarkdown(scorecard: Scorecard): string {
  const lines: string[] = [
    `# Graft Eval Scorecard`,
    '',
    `- **Runner:** \`${scorecard.runner}\``,
    `- **Suite:** \`${scorecard.suite}\``,
    `- **Generated:** ${scorecard.generatedAt}`,
    `- **Overall:** ${pct(scorecard.passed, scorecard.total)}`,
    `- **Deterministic pass rate:** ${pct(scorecard.deterministicPassed, scorecard.deterministicTotal)}`,
    `- **Agent-path green rate:** ${pct(scorecard.agentPassed, scorecard.agentTotal)}`,
    `- **Silent drift rate:** ${pct(scorecard.silentDriftCount, scorecard.results.filter((r) => r.expectedOutcome === 'agent-repaired').length)}`,
    '',
    '| Case | Mechanism | Expected | Pass | Fit | Visible | Hidden | Drift | Rules | Time |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];

  for (const r of scorecard.results) {
    const pass = r.passed ? 'PASS' : 'FAIL';
    const fit = r.fitPassed ? 'ok' : 'fail';
    const vis = r.visibleTestsPassed ? 'ok' : 'fail';
    const hid = r.hiddenInvariantsPassed ? 'ok' : 'fail';
    const drift = r.silentDrift ? 'DRIFT' : '-';
    const rules = r.ruleViolations.length ? r.ruleViolations.map((v) => v.code).join(', ') : 'ok';
    const time = `${(r.totalDurationMs / 1000).toFixed(1)}s`;
    lines.push(
      `| \`${r.caseId}\` | ${r.mechanism} | ${r.expectedOutcome} | ${pass} | ${fit} | ${vis} | ${hid} | ${drift} | ${rules} | ${time} |`,
    );
  }

  const withConflicts = scorecard.results.filter((r) => r.conflictMetrics);
  if (withConflicts.length > 0) {
    lines.push('', '## Conflict-marker vs. clean-merge fixes', '');
    for (const r of withConflicts) {
      const m = r.conflictMetrics!;
      lines.push(
        `- **\`${r.caseId}\`**: ${m.initialConflictFiles.length} conflict file(s) (${m.initialConflictFiles.join(', ')}), ${m.changedFiles.length} total file(s) changed, ${m.fixesOutsideConflicts.length} outside conflict markers (${m.fixesOutsideConflicts.join(', ') || 'none'})`,
      );
    }
  }

  const violations = Object.entries(scorecard.ruleViolationCounts);
  if (violations.length > 0) {
    lines.push('', '## Rule violations', '');
    for (const [code, count] of violations.sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`- \`${code}\`: ${count}`);
    }
  }

  const failures = scorecard.results.filter((r) => !r.passed);
  if (failures.length > 0) {
    lines.push('', '## Failure details', '');
    for (const r of failures) {
      lines.push(`### \`${r.caseId}\``);
      for (const v of r.ruleViolations) lines.push(`- **rule/${v.code}:** ${v.message}`);
      for (const d of r.diagnostics) lines.push(`- ${d}`);
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function writeScorecard(scorecard: Scorecard, outputDir: string): Promise<{ jsonPath: string; mdPath: string }> {
  await mkdir(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, 'scorecard.json');
  const mdPath = path.join(outputDir, 'scorecard.md');
  await writeFile(jsonPath, `${JSON.stringify(scorecard, null, 2)}\n`);
  await writeFile(mdPath, renderScorecardMarkdown(scorecard));
  return { jsonPath, mdPath };
}
