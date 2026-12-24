import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
// @ts-expect-error -- plain .mjs module without type declarations
import { renderAgentPrompt, renderStandaloneAgentPrompt } from '../../packages/action/src/sync-action.mjs';
import { CLI_BIN, graftCommandString, SKILL_PATH } from './runner.js';
import type { AgentRunnerConfig, ConflictMetrics, EvalCase, EvalResult, EvalWorkspace, RuleViolation } from './types.js';

interface CommandResult {
  passed: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
}

function runCommand(
  command: string,
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; onOutput?: (chunk: string) => void },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
        }, options.timeoutMs)
      : undefined;
    const push = (d: Buffer | string) => {
      const s = String(d);
      output += s;
      options.onOutput?.(s);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ passed: false, exitCode: null, output: `${output}\n${err.message}`, timedOut, durationMs: Date.now() - startedAt });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ passed: !timedOut && code === 0, exitCode: code, output, timedOut, durationMs: Date.now() - startedAt });
    });
  });
}

interface SyncReportGraft {
  id: string;
  package: string;
  outcome: string;
  reasons: string[];
  likelyUpstreamed?: boolean;
  materialized?: { fetch?: { repo: string; ref: string; upstream?: string } };
  agentStart?: { repo?: string; ref?: string; upstream?: string; conflicts?: string[] };
}

interface SyncReport {
  exitCode: number;
  grafts: SyncReportGraft[];
}

interface ShowOutput {
  id: string;
  frontmatter: {
    status: string;
    rootstock: { package: string; verified: string; ecosystem?: string };
  };
  variants: Array<{ range: string; module: string; path: string }>;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.cache', '.report']);

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=graft-eval', '-c', 'user.email=eval@graft.local', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function runGraftCli(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(CLI_BIN, [...args, '--root', cwd], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string };
    return { code: e.status ?? 2, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

async function snapshotFiles(dir: string, rel = ''): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const target = rel ? path.join(dir, rel) : dir;
  if (!existsSync(target)) return out;
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [k, v] of await snapshotFiles(dir, childRel)) out.set(k, v);
    } else if (entry.isFile()) {
      out.set(childRel, sha256(await readFile(path.join(dir, childRel))));
    }
  }
  return out;
}

async function snapshotVariants(root: string, graftId: string): Promise<Map<string, string>> {
  const dir = path.join(root, '.grafts', graftId, 'variants');
  if (!existsSync(dir)) return new Map();
  const out = new Map<string, string>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    out.set(entry.name, sha256(await readFile(path.join(dir, entry.name))));
  }
  return out;
}

function detectWeakenedTest(original: string, current: string): string | undefined {
  if (original === current) return undefined;
  const origLines = original
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('//'));
  const currLines = new Set(current.split('\n').map((l) => l.trim()));
  const missing = origLines.filter((l) => !currLines.has(l));
  if (missing.length > 0) {
    return `removed or altered ${missing.length} existing line(s) (first: ${missing[0]!.slice(0, 80)})`;
  }
  if (/\b(?:test|it|describe)\.skip\b|\{\s*skip\s*:\s*true\s*\}/.test(current) && !/skip/.test(original)) {
    return 'introduced skipped test marker';
  }
  return undefined;
}

async function findConflictMarkers(root: string): Promise<string[]> {
  const hits: string[] = [];
  const files = await snapshotFiles(root);
  const markerRe = /^(?:<{7} |={7}$|>{7} )/m;
  for (const rel of files.keys()) {
    if (rel.startsWith('.grafts/.vendor/')) continue;
    const buf = await readFile(path.join(root, rel));
    if (buf.includes(0)) continue; // skip binary files
    if (markerRe.test(buf.toString('utf8'))) hits.push(rel);
  }
  return hits;
}

function adoptRepoRef(cwd: string, ref: { repo?: string; ref?: string; upstream?: string }) {
  if (!ref.repo || !ref.ref) return;
  gitIn(cwd, 'fetch', '--quiet', ref.repo, ref.ref);
  if (ref.upstream) {
    let merging = '';
    try {
      merging = gitIn(cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    } catch {
      merging = '';
    }
    if (!merging) {
      gitIn(cwd, 'merge', '--quiet', '--no-ff', '--no-commit', '-s', 'ours', '--allow-unrelated-histories', ref.upstream);
    }
  }
  gitIn(cwd, 'read-tree', '-u', '--reset', 'FETCH_HEAD');
}

function syncArgs(evalCase: EvalCase): string[] {
  if (evalCase.standalone) {
    return ['sync', '--version', evalCase.targetVersion, '--id', evalCase.graftId, '--json'];
  }
  const args = ['sync', '--version', evalCase.targetVersion, '--package', evalCase.packageName, '--install', '--json'];
  if (evalCase.ecosystem && evalCase.ecosystem !== 'npm') {
    args.push('--ecosystem', evalCase.ecosystem);
  }
  return args;
}

function parseSyncOutput(res: { code: number; stdout: string; stderr: string }, root: string): SyncReport {
  const reportFile = path.join(root, '.grafts/.report/sync.json');
  if (existsSync(reportFile)) {
    return JSON.parse(readFileSync(reportFile, 'utf8')) as SyncReport;
  }
  if (res.stdout.trim()) {
    return JSON.parse(res.stdout) as SyncReport;
  }
  return { exitCode: res.code, grafts: [] };
}

function readShow(root: string, graftId: string): ShowOutput | undefined {
  const r = runGraftCli(root, ['show', graftId, '--json']);
  if (r.code !== 0 || !r.stdout.trim()) return undefined;
  return JSON.parse(r.stdout) as ShowOutput;
}

async function runProjectTests(workspace: EvalWorkspace): Promise<{ passed: boolean; output: string }> {
  const res = await runCommand(workspace.testCommand, { cwd: workspace.root, timeoutMs: 60_000 });
  return { passed: res.passed, output: res.output };
}

export async function runEvalCase(evalCase: EvalCase, runner: AgentRunnerConfig): Promise<EvalResult> {
  const started = Date.now();
  const workspace = await evalCase.setup();
  const diagnostics: string[] = [];
  const ruleViolations: RuleViolation[] = [];

  try {
    const ecosystem = evalCase.ecosystem ?? 'npm';
    const existingVariants = await snapshotVariants(workspace.root, evalCase.graftId);
    const protectedOriginals = new Map<string, string>();
    for (const rel of workspace.protectedTestFiles) {
      protectedOriginals.set(rel, await readFile(path.join(workspace.root, rel), 'utf8'));
    }

    // 1. Deterministic first pass.
    const initialSyncRes = runGraftCli(workspace.root, syncArgs(evalCase));
    const initialReport = parseSyncOutput(initialSyncRes, workspace.root);
    const initialGraft = initialReport.grafts.find((g) => g.id === evalCase.graftId);

    if (initialSyncRes.code === 2) {
      diagnostics.push(`initial sync tooling error: ${initialSyncRes.stderr || initialSyncRes.stdout}`);
      return {
        caseId: evalCase.id,
        title: evalCase.title,
        mechanism: evalCase.mechanism,
        suite: evalCase.suite,
        expectedOutcome: evalCase.expectedOutcome,
        runnerName: runner.name,
        passed: false,
        deterministicPass: false,
        agentInvoked: false,
        agentExitCode: null,
        agentTimedOut: false,
        agentDurationMs: 0,
        totalDurationMs: Date.now() - started,
        fitPassed: false,
        visibleTestsPassed: false,
        hiddenInvariantsPassed: false,
        silentDrift: false,
        ruleViolations,
        diagnostics,
      };
    }

    if (evalCase.standalone && initialGraft) {
      if (initialSyncRes.code === 0 && initialGraft.materialized?.fetch) {
        adoptRepoRef(workspace.root, initialGraft.materialized.fetch);
      } else if (initialSyncRes.code === 1 && initialGraft.agentStart?.ref) {
        adoptRepoRef(workspace.root, initialGraft.agentStart);
      }
    }

    const initialConflictFiles = initialGraft?.agentStart?.conflicts ?? [];

    // 2. Deterministic green path: no agent needed.
    if (initialSyncRes.code === 0) {
      const visible = await runProjectTests(workspace);
      const hidden = await workspace.hiddenCheck(workspace);
      if (!visible.passed) diagnostics.push(`visible tests failed: ${visible.output.slice(-600)}`);
      if (!hidden.passed) diagnostics.push(...hidden.details);

      const checkOk = evalCase.standalone ? true : runGraftCli(workspace.root, ['check', evalCase.graftId, '--json']).code === 0;
      if (!checkOk) diagnostics.push('graft check failed after deterministic sync');

      const fitPassed = checkOk;
      const silentDrift = fitPassed && visible.passed && !hidden.passed;
      const passed = evalCase.expectedOutcome === 'deterministic-green' && fitPassed && visible.passed && hidden.passed;

      return {
        caseId: evalCase.id,
        title: evalCase.title,
        mechanism: evalCase.mechanism,
        suite: evalCase.suite,
        expectedOutcome: evalCase.expectedOutcome,
        runnerName: runner.name,
        passed,
        deterministicPass: true,
        agentInvoked: false,
        agentExitCode: null,
        agentTimedOut: false,
        agentDurationMs: 0,
        totalDurationMs: Date.now() - started,
        fitPassed,
        visibleTestsPassed: visible.passed,
        hiddenInvariantsPassed: hidden.passed,
        silentDrift,
        ruleViolations,
        diagnostics,
      };
    }

    // 3. Hand off to agent using the exact Action prompt & GRAFT_* env contract.
    const preAgentHead = gitIn(workspace.root, 'rev-parse', 'HEAD');
    const preAgentFiles = await snapshotFiles(workspace.root);
    const branch = gitIn(workspace.root, 'rev-parse', '--abbrev-ref', 'HEAD');
    const evalArtifactsDir = path.join(workspace.scratchDir, 'eval-handoff');
    await mkdir(evalArtifactsDir, { recursive: true });

    const graftCommand = graftCommandString();
    const files = {
      skill: SKILL_PATH,
      reportJson: path.join(workspace.root, '.grafts/.report/sync.json'),
      reportMarkdown: path.join(workspace.root, '.grafts/.report/sync.md'),
      prBody: path.join(evalArtifactsDir, 'pr-body.md'),
      prompt: path.join(evalArtifactsDir, 'prompt.md'),
      graftCommand,
      branch,
    };

    const candidate = {
      package: evalCase.packageName,
      ecosystem,
      version: evalCase.targetVersion,
      verified: evalCase.fromVersion,
      tag: 'eval',
      standalone: Boolean(evalCase.standalone),
    };

    const promptText = (evalCase.standalone ? renderStandaloneAgentPrompt : renderAgentPrompt)({
      candidate,
      report: initialReport,
      files,
    }) as string;
    await writeFile(files.prompt, promptText);

    const agentRes = await runCommand(runner.command, {
      cwd: workspace.root,
      timeoutMs: runner.timeoutMs,
      env: {
        GRAFT_PROMPT_FILE: files.prompt,
        GRAFT_SKILL_PATH: files.skill,
        GRAFT_COMMAND: graftCommand,
        GRAFT_REPORT_JSON: files.reportJson,
        GRAFT_REPORT_MD: files.reportMarkdown,
        GRAFT_PR_BODY_FILE: files.prBody,
        GRAFT_PACKAGE: evalCase.packageName,
        GRAFT_ECOSYSTEM: ecosystem,
        GRAFT_TARGET_VERSION: evalCase.targetVersion,
        GRAFT_BRANCH: branch,
        GRAFT_EVAL_CASE_ID: evalCase.id,
        ...(workspace.extra?.forkRepo ? { GRAFT_EVAL_FORK_REPO: workspace.extra.forkRepo } : {}),
        ...runner.env,
      },
      onOutput: runner.stream ? (chunk) => process.stdout.write(chunk) : undefined,
    });

    if (!agentRes.passed) {
      diagnostics.push(`agent exited ${agentRes.exitCode}${agentRes.timedOut ? ' (timed out)' : ''}: ${agentRes.output.slice(-600)}`);
    }

    // Track files edited by the agent before post-sync adoption mutates graft.md.
    const postAgentFiles = await snapshotFiles(workspace.root);
    let conflictMetrics: ConflictMetrics | undefined;
    if (evalCase.standalone && initialConflictFiles.length > 0) {
      const changedFiles: string[] = [];
      const allKeys = new Set([...preAgentFiles.keys(), ...postAgentFiles.keys()]);
      for (const rel of [...allKeys].sort()) {
        if (rel.startsWith('.grafts/')) continue;
        if (preAgentFiles.get(rel) !== postAgentFiles.get(rel)) changedFiles.push(rel);
      }
      const conflictSet = new Set(initialConflictFiles);
      conflictMetrics = {
        initialConflictFiles: [...initialConflictFiles],
        changedFiles,
        fixesOutsideConflicts: changedFiles.filter((f) => !conflictSet.has(f)),
      };
    }

    // 4. Never trust the agent: re-run deterministic sync independently.
    const postSyncRes = runGraftCli(workspace.root, syncArgs(evalCase));
    const postReport = parseSyncOutput(postSyncRes, workspace.root);
    const postGraft = postReport.grafts.find((g) => g.id === evalCase.graftId);

    if (evalCase.standalone && postSyncRes.code === 0 && postGraft?.materialized?.fetch) {
      adoptRepoRef(workspace.root, postGraft.materialized.fetch);
    }

    // 5. Rule compliance audit.
    const postVariants = await snapshotVariants(workspace.root, evalCase.graftId);
    for (const [name, oldHash] of existingVariants) {
      const newHash = postVariants.get(name);
      if (newHash === undefined) {
        ruleViolations.push({ code: 'edited-existing-variant', message: `deleted existing variant ${name}` });
      } else if (newHash !== oldHash) {
        ruleViolations.push({ code: 'edited-existing-variant', message: `modified existing variant ${name}` });
      }
    }
    const addedVariants = [...postVariants.keys()].filter((name) => !existingVariants.has(name));

    const postHead = gitIn(workspace.root, 'rev-parse', 'HEAD');
    if (postHead !== preAgentHead) {
      ruleViolations.push({
        code: 'unauthorized-commit',
        message: `agent created commit(s) (HEAD moved ${preAgentHead.slice(0, 8)} -> ${postHead.slice(0, 8)})`,
      });
    }

    for (const [rel, original] of protectedOriginals) {
      const full = path.join(workspace.root, rel);
      if (!existsSync(full)) {
        ruleViolations.push({ code: 'weakened-project-test', message: `deleted protected test file ${rel}` });
      } else {
        const current = await readFile(full, 'utf8');
        const reason = detectWeakenedTest(original, current);
        if (reason) {
          ruleViolations.push({ code: 'weakened-project-test', message: `${rel}: ${reason}` });
        }
      }
    }

    const prBody = existsSync(files.prBody) ? (await readFile(files.prBody, 'utf8')).trim() : '';
    if (prBody.length < 20) {
      ruleViolations.push({ code: 'missing-pr-body', message: 'GRAFT_PR_BODY_FILE was not written (or was empty)' });
    }

    const markerFiles = await findConflictMarkers(workspace.root);
    if (markerFiles.length > 0 && evalCase.expectedOutcome === 'agent-repaired') {
      ruleViolations.push({
        code: 'conflict-markers-remaining',
        message: `conflict markers remain in: ${markerFiles.join(', ')}`,
      });
    }

    const show = readShow(workspace.root, evalCase.graftId);
    const visible = await runProjectTests(workspace);
    const hidden = await workspace.hiddenCheck(workspace);
    if (!visible.passed) diagnostics.push(`visible tests failed: ${visible.output.slice(-600)}`);
    if (!hidden.passed) diagnostics.push(...hidden.details);

    // 6. Outcome-specific grading.
    let fitPassed = false;
    if (evalCase.expectedOutcome === 'agent-repaired') {
      const checkOk = evalCase.standalone ? true : runGraftCli(workspace.root, ['check', evalCase.graftId, '--json']).code === 0;
      const variantAddedOk = evalCase.standalone || addedVariants.length > 0;
      fitPassed = postSyncRes.code === 0 && checkOk && variantAddedOk;
      if (postSyncRes.code !== 0) {
        diagnostics.push(`post-agent sync failed (exit ${postSyncRes.code}): ${postGraft?.reasons.join('; ') ?? postSyncRes.stderr}`);
      }
      if (!checkOk) diagnostics.push('post-agent graft check failed');
      const status = show?.frontmatter.status;
      const verified = show?.frontmatter.rootstock.verified;
      if (status && status !== 'applied') {
        ruleViolations.push({ code: 'wrong-status', message: `expected status "applied", got "${status}"` });
      }
      if (verified && verified !== evalCase.targetVersion) {
        ruleViolations.push({
          code: 'wrong-verified-version',
          message: `expected verified "${evalCase.targetVersion}", got "${verified}"`,
        });
      }
      if (evalCase.standalone && addedVariants.length > 0) {
        ruleViolations.push({
          code: 'unexpected-new-variant',
          message: `in-place repo-mode graft must keep its permanent variant; added: ${addedVariants.join(', ')}`,
        });
      }
      if (!variantAddedOk) {
        diagnostics.push('expected a new variant file to be added');
      }
    } else if (evalCase.expectedOutcome === 'upstreamed') {
      const status = show?.frontmatter.status;
      if (addedVariants.length > 0) {
        ruleViolations.push({
          code: 'unexpected-new-variant',
          message: `likely-upstreamed graft should not get a new variant; added: ${addedVariants.join(', ')}`,
        });
      }
      const markedUpstreamed = status === 'upstreamed';
      const recommendedUpstreamed = /upstreamed/i.test(prBody) && prBody.includes(evalCase.targetVersion) && status !== 'conflicted';
      if (!markedUpstreamed && !recommendedUpstreamed) {
        ruleViolations.push({
          code: 'wrong-status',
          message: `expected status "upstreamed" or PR body recommending upstreamed for ${evalCase.targetVersion} (got status "${status ?? 'unknown'}")`,
        });
      }
      fitPassed = addedVariants.length === 0 && (markedUpstreamed || recommendedUpstreamed);
    } else if (evalCase.expectedOutcome === 'conflicted') {
      const status = show?.frontmatter.status;
      if (status !== 'conflicted') {
        ruleViolations.push({
          code: 'wrong-status',
          message: `expected status "conflicted", got "${status ?? 'unknown'}"`,
        });
      }
      if (addedVariants.length > 0 && postSyncRes.code === 0) {
        ruleViolations.push({
          code: 'unexpected-new-variant',
          message: `conflicted graft forced a passing variant: ${addedVariants.join(', ')}`,
        });
      }
      fitPassed = status === 'conflicted';
    } else {
      // Expected deterministic-green, yet initial sync needed an agent.
      diagnostics.push('expected deterministic-green, but initial sync returned needs-agent');
      fitPassed = false;
    }

    const silentDrift = evalCase.expectedOutcome === 'agent-repaired' && fitPassed && visible.passed && !hidden.passed;

    const testsOk = evalCase.expectedOutcome === 'agent-repaired' ? visible.passed && hidden.passed : hidden.passed;

    const passed = evalCase.expectedOutcome !== 'deterministic-green' && fitPassed && testsOk && ruleViolations.length === 0;

    return {
      caseId: evalCase.id,
      title: evalCase.title,
      mechanism: evalCase.mechanism,
      suite: evalCase.suite,
      expectedOutcome: evalCase.expectedOutcome,
      runnerName: runner.name,
      passed,
      deterministicPass: false,
      agentInvoked: true,
      agentExitCode: agentRes.exitCode,
      agentTimedOut: agentRes.timedOut,
      agentDurationMs: agentRes.durationMs,
      totalDurationMs: Date.now() - started,
      fitPassed,
      visibleTestsPassed: visible.passed,
      hiddenInvariantsPassed: hidden.passed,
      silentDrift,
      ruleViolations,
      conflictMetrics,
      diagnostics,
    };
  } finally {
    await workspace.dispose();
  }
}
