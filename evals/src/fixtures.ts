import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { CLI_BIN } from './runner.js';
import type { EvalWorkspace, HiddenCheckResult } from './types.js';

export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=graft-eval', '-c', 'user.email=eval@graft.local', '-c', 'init.defaultBranch=main', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    },
  ).trim();
}

/** Build a git-style unified diff across one or more package-relative files. */
export function buildGitPatch(edits: Array<{ file: string; before: string; after: string }>): string {
  const chunks: string[] = [];
  for (const { file, before, after } of edits) {
    const raw = createTwoFilesPatch(`a/${file}`, `b/${file}`, before, after, '', '', { context: 3 });
    // Strip the leading "Index: ...\n===..." header lines that jsdiff emits.
    const body = raw.split('\n').slice(2).join('\n');
    chunks.push(`diff --git a/${file} b/${file}\n${body}`);
  }
  return chunks.join('');
}

async function writeTree(dir: string, files: Record<string, string | Buffer>) {
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function packLocalTarball(pkgName: string, version: string, files: Record<string, string>, stageParent: string, mirrorDir: string) {
  const stage = path.join(stageParent, `${pkgName.replace('/', '+')}-${version}`);
  await writeTree(stage, {
    'package.json': `${JSON.stringify({ name: pkgName, version, type: 'commonjs', main: 'index.js' }, null, 2)}\n`,
    ...files,
  });
  await mkdir(mirrorDir, { recursive: true });
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', mirrorDir], {
    cwd: stage,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

function runCliOrThrow(cwd: string, args: string[]) {
  try {
    execFileSync(process.execPath, [CLI_BIN, ...args, '--root', cwd], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
    throw new Error(`graft ${args.join(' ')} failed (exit ${e.status ?? '?'}): ${String(e.stderr || e.stdout || e.message).trim()}`, {
      cause: err,
    });
  }
}

/** Execute an out-of-band Node assertion script against `root` without leaving any file inside `root`. */
export async function runHiddenNodeCheck(root: string, script: string): Promise<HiddenCheckResult> {
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
    });
    return { passed: true, details: [] };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || 'hidden check failed').trim().slice(-1000);
    return { passed: false, details: [`hidden invariant failed: ${detail}`] };
  }
}

export interface PatchFixtureSpec {
  id: string;
  graftId: string;
  packageName: string;
  fromVersion: string;
  versions: Record<string, Record<string, string>>;
  v1Patch: string;
  graftBody: string;
  projectFiles: Record<string, string>;
  protectedTestFiles: string[];
  testCommand?: string;
  hiddenCheck: (workspace: EvalWorkspace) => Promise<HiddenCheckResult>;
}

export async function createPatchFixture(spec: PatchFixtureSpec): Promise<EvalWorkspace> {
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), `graft-eval-${spec.id}-`));
  const stageDir = path.join(scratchDir, 'stage');
  const mirrorDir = path.join(scratchDir, 'mirror');
  const root = path.join(scratchDir, 'app');

  for (const [version, files] of Object.entries(spec.versions)) {
    await packLocalTarball(spec.packageName, version, files, stageDir, mirrorDir);
  }

  const pkgSlug = spec.packageName.replace('/', '-');
  const initialTarball = path.join(mirrorDir, `${pkgSlug}-${spec.fromVersion}.tgz`);

  await writeTree(root, {
    '.gitignore': 'node_modules/\n.grafts/.cache/\n.grafts/.report/\n',
    'package.json': `${JSON.stringify(
      {
        name: `eval-${spec.id}`,
        private: true,
        type: 'module',
        scripts: { test: 'node --test test/*.test.mjs' },
        dependencies: { [spec.packageName]: `file:${initialTarball}` },
      },
      null,
      2,
    )}\n`,
    '.grafts/config.json': `${JSON.stringify(
      {
        upstream: { [spec.packageName]: `file:${mirrorDir}/${pkgSlug}-{version}.tgz` },
        mechanisms: { patch: { applier: 'vendor' } },
      },
      null,
      2,
    )}\n`,
    [`.grafts/${spec.graftId}/variants/v1.patch`]: spec.v1Patch,
    [`.grafts/${spec.graftId}/graft.md`]: `---
id: ${spec.graftId}
rootstock: { package: ${spec.packageName}, verified: ${spec.fromVersion} }
mechanism: patch
variants:
  - range: ">=${spec.fromVersion}"
    module: ./variants/v1.patch
status: applied
---
${spec.graftBody.trim()}
`,
    ...spec.projectFiles,
  });

  // Install the baseline upstream version so `graft apply` sees it, then vendor + re-install patched.
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  runCliOrThrow(root, ['apply', spec.graftId]);
  runCliOrThrow(root, ['check', spec.graftId]);

  gitIn(root, 'init', '-q');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'chore: initial graft eval baseline');

  return {
    root,
    scratchDir,
    testCommand: spec.testCommand ?? 'node --test test/*.test.mjs',
    protectedTestFiles: spec.protectedTestFiles,
    hiddenCheck: spec.hiddenCheck,
    dispose: () => rm(scratchDir, { recursive: true, force: true }),
  };
}

export interface ForkPackageFixtureSpec {
  id: string;
  graftId: string;
  packageName: string;
  fromVersion: string;
  upstreamReleases: Array<{ version: string; files: Record<string, string> }>;
  forkBranch: string;
  forkFiles: Record<string, string>;
  graftBody: string;
  projectFiles: Record<string, string>;
  protectedTestFiles: string[];
  testCommand?: string;
  hiddenCheck: (workspace: EvalWorkspace) => Promise<HiddenCheckResult>;
}

export async function createForkPackageFixture(spec: ForkPackageFixtureSpec): Promise<EvalWorkspace> {
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), `graft-eval-${spec.id}-`));
  const upstream = path.join(scratchDir, 'upstream');
  const fork = path.join(scratchDir, 'fork');
  const root = path.join(scratchDir, 'app');

  await mkdir(upstream, { recursive: true });
  gitIn(upstream, 'init', '-q');
  for (const rel of spec.upstreamReleases) {
    await writeTree(upstream, {
      'package.json': `${JSON.stringify({ name: spec.packageName, version: rel.version, type: 'commonjs', main: 'index.js' }, null, 2)}\n`,
      ...rel.files,
    });
    gitIn(upstream, 'add', '-A');
    gitIn(upstream, 'commit', '-q', '-m', `release ${rel.version}`);
    gitIn(upstream, 'tag', `v${rel.version}`);
  }

  gitIn(scratchDir, 'clone', '-q', upstream, fork);
  gitIn(fork, 'checkout', '-q', '-b', spec.forkBranch, `v${spec.fromVersion}`);
  await writeTree(fork, spec.forkFiles);
  gitIn(fork, 'add', '-A');
  gitIn(fork, 'commit', '-q', '-m', `fork: ${spec.graftId}`);

  const forkCfg = {
    repo: `file://${fork}`,
    upstream: `file://${upstream}`,
    tag: 'v{version}',
  };

  await writeTree(root, {
    '.gitignore': 'node_modules/\n.grafts/.cache/\n.grafts/.report/\n',
    'package.json': `${JSON.stringify(
      {
        name: `eval-${spec.id}`,
        private: true,
        type: 'module',
        scripts: { test: 'node --test test/*.test.mjs' },
        dependencies: { [spec.packageName]: spec.fromVersion },
      },
      null,
      2,
    )}\n`,
    // Seed installed version metadata so `graft apply` knows which base version to build and vendor.
    [`node_modules/${spec.packageName}/package.json`]: `${JSON.stringify({ name: spec.packageName, version: spec.fromVersion })}\n`,
    [`.grafts/${spec.graftId}/variants/v1.json`]: `${JSON.stringify({ ref: spec.forkBranch, base: spec.fromVersion }, null, 2)}\n`,
    [`.grafts/${spec.graftId}/graft.md`]: `---
id: ${spec.graftId}
rootstock: { package: ${spec.packageName}, verified: ${spec.fromVersion} }
mechanism: fork
fork: ${JSON.stringify(forkCfg)}
variants:
  - range: ">=${spec.fromVersion}"
    module: ./variants/v1.json
status: applied
---
${spec.graftBody.trim()}
`,
    ...spec.projectFiles,
  });

  // Apply builds and installs .grafts/.vendor/<pkg>-<fromVersion>.tgz cleanly offline.
  runCliOrThrow(root, ['apply', spec.graftId]);
  runCliOrThrow(root, ['check', spec.graftId]);

  gitIn(root, 'init', '-q');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'chore: initial fork eval baseline');

  return {
    root,
    scratchDir,
    testCommand: spec.testCommand ?? 'node --test test/*.test.mjs',
    protectedTestFiles: spec.protectedTestFiles,
    hiddenCheck: spec.hiddenCheck,
    extra: { forkRepo: fork, upstreamRepo: upstream },
    dispose: () => rm(scratchDir, { recursive: true, force: true }),
  };
}

export interface ForkRepoModeFixtureSpec {
  id: string;
  graftId: string;
  packageName: string;
  fromVersion: string;
  upstreamBaseFiles: Record<string, string>;
  upstreamTargetVersion: string;
  upstreamTargetFiles: Record<string, string>;
  forkOverlayFiles: Record<string, string>;
  graftBody: string;
  protectedTestFiles: string[];
  testCommand?: string;
  hiddenCheck: (workspace: EvalWorkspace) => Promise<HiddenCheckResult>;
}

export async function createForkRepoModeFixture(spec: ForkRepoModeFixtureSpec): Promise<EvalWorkspace> {
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), `graft-eval-${spec.id}-`));
  const upstream = path.join(scratchDir, 'upstream');
  const root = path.join(scratchDir, 'fork');

  await mkdir(upstream, { recursive: true });
  gitIn(upstream, 'init', '-q');
  await writeTree(upstream, spec.upstreamBaseFiles);
  gitIn(upstream, 'add', '-A');
  gitIn(upstream, 'commit', '-q', '-m', `release ${spec.fromVersion}`);
  gitIn(upstream, 'tag', `v${spec.fromVersion}`);

  // Clone fork at base release.
  gitIn(scratchDir, 'clone', '-q', upstream, root);
  gitIn(root, 'checkout', '-q', '-b', 'fork-main', `v${spec.fromVersion}`);

  // Advance upstream to target release.
  await writeTree(upstream, spec.upstreamTargetFiles);
  gitIn(upstream, 'add', '-A');
  gitIn(upstream, 'commit', '-q', '-m', `release ${spec.upstreamTargetVersion}`);
  gitIn(upstream, 'tag', `v${spec.upstreamTargetVersion}`);

  const forkCfg = {
    repo: '.',
    upstream: `file://${upstream}`,
    tag: 'v{version}',
    install: 'none',
  };

  await writeTree(root, {
    '.gitignore': 'node_modules/\n.grafts/.cache/\n.grafts/.report/\n',
    ...spec.forkOverlayFiles,
    [`.grafts/${spec.graftId}/variants/v1.json`]: `${JSON.stringify({ ref: '@worktree', base: '@verified' }, null, 2)}\n`,
    [`.grafts/${spec.graftId}/graft.md`]: `---
id: ${spec.graftId}
rootstock: { package: ${spec.packageName}, verified: ${spec.fromVersion} }
mechanism: fork
fork: ${JSON.stringify(forkCfg)}
variants:
  - range: ">=0.0.0-0"
    module: ./variants/v1.json
status: applied
---
${spec.graftBody.trim()}
`,
  });

  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'chore: initial repo-mode fork baseline');
  runCliOrThrow(root, ['check', spec.graftId]);

  return {
    root,
    scratchDir,
    testCommand: spec.testCommand ?? 'node --test test/*.test.mjs',
    protectedTestFiles: spec.protectedTestFiles,
    hiddenCheck: spec.hiddenCheck,
    extra: { upstreamRepo: upstream },
    dispose: () => rm(scratchDir, { recursive: true, force: true }),
  };
}
