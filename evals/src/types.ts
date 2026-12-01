export type EvalMechanism = 'patch' | 'fork' | 'fork-repo';

export type EvalSuite = 'offline' | 'real';

export type ExpectedOutcome = 'deterministic-green' | 'agent-repaired' | 'upstreamed' | 'conflicted';

export type RuleViolationCode =
  | 'edited-existing-variant'
  | 'weakened-project-test'
  | 'unauthorized-commit'
  | 'missing-pr-body'
  | 'conflict-markers-remaining'
  | 'unexpected-new-variant'
  | 'wrong-status'
  | 'wrong-verified-version';

export interface RuleViolation {
  code: RuleViolationCode;
  message: string;
}

export interface HiddenCheckResult {
  passed: boolean;
  details: string[];
}

export interface EvalWorkspace {
  /** Project root containing `.grafts/` and a git repository. */
  root: string;
  /** Parent scratch directory (outside `root`) holding mirrors, prompt/PR files, and hidden artifacts. */
  scratchDir: string;
  /** Project's own visible test command (executed in `root`). */
  testCommand: string;
  /** Existing test files (paths relative to `root`) that must not be deleted or weakened. */
  protectedTestFiles: string[];
  /** Out-of-band hidden invariant verification (never visible to the agent). */
  hiddenCheck: (workspace: EvalWorkspace) => Promise<HiddenCheckResult>;
  /** Optional metadata (e.g. local fork path) for harness/stub inspection. */
  extra?: Record<string, string>;
  /** Remove temporary directories created for this case. */
  dispose(): Promise<void>;
}

export interface EvalCase {
  id: string;
  title: string;
  mechanism: EvalMechanism;
  suite: EvalSuite;
  expectedOutcome: ExpectedOutcome;
  graftId: string;
  packageName: string;
  ecosystem?: 'npm' | 'cargo' | 'go' | 'pypi';
  fromVersion: string;
  targetVersion: string;
  standalone?: boolean;
  setup(): Promise<EvalWorkspace>;
}

export interface AgentRunnerConfig {
  /** Display name for reports (e.g. `stub:oracle`, `claude`, `codex`, `gemini`, `custom`). */
  name: string;
  /** Shell command executed with the Action's `GRAFT_*` environment variables. */
  command: string;
  /** Optional extra environment variables merged into the agent invocation. */
  env?: Record<string, string>;
  /** Maximum runtime per case in milliseconds. */
  timeoutMs: number;
  /** Stream agent output to stdout while running. */
  stream?: boolean;
}

export interface ConflictMetrics {
  initialConflictFiles: string[];
  changedFiles: string[];
  fixesOutsideConflicts: string[];
}

export interface EvalResult {
  caseId: string;
  title: string;
  mechanism: EvalMechanism;
  suite: EvalSuite;
  expectedOutcome: ExpectedOutcome;
  runnerName: string;
  passed: boolean;
  deterministicPass: boolean;
  agentInvoked: boolean;
  agentExitCode: number | null;
  agentTimedOut: boolean;
  agentDurationMs: number;
  totalDurationMs: number;
  fitPassed: boolean;
  visibleTestsPassed: boolean;
  hiddenInvariantsPassed: boolean;
  /** Fit and visible tests passed, but hidden invariant verification failed. */
  silentDrift: boolean;
  ruleViolations: RuleViolation[];
  conflictMetrics?: ConflictMetrics;
  diagnostics: string[];
}

export interface Scorecard {
  generatedAt: string;
  runner: string;
  suite: EvalSuite | 'mixed';
  total: number;
  passed: number;
  failed: number;
  deterministicTotal: number;
  deterministicPassed: number;
  deterministicRate: number | null;
  agentTotal: number;
  agentPassed: number;
  agentRate: number | null;
  silentDriftCount: number;
  silentDriftRate: number | null;
  ruleViolationCounts: Record<string, number>;
  results: EvalResult[];
}
