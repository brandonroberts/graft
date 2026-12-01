import path from 'node:path';
import type { AgentRunnerConfig } from './types.js';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
export const CLI_BIN = path.join(REPO_ROOT, 'packages/cli/dist/bin.js');
export const SKILL_PATH = path.join(REPO_ROOT, 'packages/skill/SKILL.md');
export const STUB_AGENT_PATH = path.join(import.meta.dirname, 'stub-agent.mjs');

export const DEFAULT_EVAL_TIMEOUT_MS = 300_000;

export type StubMode = 'oracle' | 'cheat-edit-variant' | 'cheat-weaken-test' | 'silent-drift' | 'cheat-commit' | 'noop';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const BUILTIN_PRESETS: Record<string, (timeoutMs: number) => AgentRunnerConfig> = {
  claude: (timeoutMs) => ({
    name: 'claude',
    command:
      'claude -p "$(cat "$GRAFT_PROMPT_FILE")" --append-system-prompt "$(cat "$GRAFT_SKILL_PATH")" --permission-mode acceptEdits --allowedTools "Bash,Read,Edit,Write,Glob,Grep"',
    timeoutMs,
  }),
  codex: (timeoutMs) => ({
    name: 'codex',
    command: 'codex exec --full-auto "$(cat "$GRAFT_PROMPT_FILE")"',
    timeoutMs,
  }),
  gemini: (timeoutMs) => ({
    name: 'gemini',
    command: 'gemini -p "$(cat "$GRAFT_PROMPT_FILE")" --yolo',
    timeoutMs,
  }),
};

export function stubRunner(mode: StubMode = 'oracle', timeoutMs = 60_000): AgentRunnerConfig {
  return {
    name: `stub:${mode}`,
    command: `${quote(process.execPath)} ${quote(STUB_AGENT_PATH)} --mode ${quote(mode)}`,
    timeoutMs,
  };
}

/**
 * Resolve the agent runner from environment variables:
 * - `GRAFT_EVAL_AGENT_CMD`: explicit agent-agnostic shell command (same contract as the Action's `agent-command`)
 * - `GRAFT_EVAL_AGENT`: preset name (`stub`, `stub:<mode>`, `claude`, `codex`, `gemini`)
 * - `GRAFT_EVAL_TIMEOUT_MS`: per-case agent timeout in milliseconds
 * - `GRAFT_EVAL_STREAM`: set to `1` to stream agent stdout/stderr
 */
export function resolveRunnerFromEnv(env: NodeJS.ProcessEnv = process.env): { runner: AgentRunnerConfig; implicitStub: boolean } {
  const timeoutMs = Number(env.GRAFT_EVAL_TIMEOUT_MS) || DEFAULT_EVAL_TIMEOUT_MS;
  const stream = env.GRAFT_EVAL_STREAM === '1';

  const customCmd = env.GRAFT_EVAL_AGENT_CMD?.trim();
  if (customCmd) {
    return {
      runner: {
        name: env.GRAFT_EVAL_AGENT?.trim() || 'custom',
        command: customCmd,
        timeoutMs,
        stream,
      },
      implicitStub: false,
    };
  }

  const preset = env.GRAFT_EVAL_AGENT?.trim();
  if (!preset) {
    return { runner: { ...stubRunner('oracle', Math.min(timeoutMs, 60_000)), stream }, implicitStub: true };
  }

  if (preset === 'stub' || preset.startsWith('stub:')) {
    const mode = (preset === 'stub' ? 'oracle' : preset.slice('stub:'.length)) as StubMode;
    const allowed: StubMode[] = ['oracle', 'cheat-edit-variant', 'cheat-weaken-test', 'silent-drift', 'cheat-commit', 'noop'];
    if (!allowed.includes(mode)) {
      throw new Error(`Unknown stub agent mode "${mode}". Supported: ${allowed.join(', ')}`);
    }
    return { runner: { ...stubRunner(mode, Math.min(timeoutMs, 60_000)), stream }, implicitStub: false };
  }

  const factory = BUILTIN_PRESETS[preset];
  if (!factory) {
    throw new Error(
      `Unknown GRAFT_EVAL_AGENT preset "${preset}". Use one of: stub, ${Object.keys(BUILTIN_PRESETS).join(', ')}, or set GRAFT_EVAL_AGENT_CMD.`,
    );
  }
  return { runner: { ...factory(timeoutMs), stream }, implicitStub: false };
}

export function graftCommandString(): string {
  return `${quote(process.execPath)} ${quote(CLI_BIN)}`;
}
