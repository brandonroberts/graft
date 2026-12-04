import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addGraft,
  applyToProject,
  captureVariant,
  checkAnchors,
  deleteGraft,
  outdated,
  Project,
  recordVariant,
  replay,
  scopeDiff,
  sync,
  updateGraft,
  type UpstreamSource,
} from '@graftsync/core';
import { compileGlob, createPathMatcher, resetWatchFetchCache, watchAdapter } from '../src/index.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'pipe',
  }).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function createUpstreamRepo(root: string): { dir: string; commit: (msg: string, files: Record<string, string>, tag?: string) => string } {
  const dir = path.join(root, 'upstream');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  const commit = (msg: string, files: Record<string, string>, tag?: string) => {
    writeFiles(dir, files);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', msg);
    if (tag) git(dir, 'tag', tag);
    return git(dir, 'rev-parse', 'HEAD');
  };
  return { dir, commit };
}

function writeWatchGraft(root: string, id: string, fm: string): void {
  const dir = path.join(root, '.grafts', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'graft.md'),
    `---
id: ${id}
${fm}
status: applied
---

## Why

Clean-room signal router tracking @angular/router fixes.

## Invariants

- URL parsing handles empty segments. Covered by \`pnpm test\`.

## Where to look

- \`packages/router/src/url_tree.ts\` maps to \`packages/router/signals/src/url_tree.ts\`.
- Non-goals: \`router_module.ts\`, auxiliary outlets.

## Anchors

- Watched upstream directory \`packages/router/src\`.

## History

- 2026-11-01: Created watch graft.
`,
  );
}

afterEach(() => {
  resetWatchFetchCache();
});

describe('glob matcher', () => {
  it('matches *, **, **/, ?, character classes, and brace expansion', () => {
    expect(compileGlob('**/*.ts').test('router.ts')).toBe(true);
    expect(compileGlob('**/*.ts').test('nested/url_tree.ts')).toBe(true);
    expect(compileGlob('**/*.ts').test('nested/url_tree.js')).toBe(false);
    expect(compileGlob('**/*.spec.ts').test('url_tree.spec.ts')).toBe(true);
    expect(compileGlob('**/*.spec.ts').test('a/b/url_tree.spec.ts')).toBe(true);
    expect(compileGlob('*.{ts,mjs}').test('index.mjs')).toBe(true);
    expect(compileGlob('a?.ts').test('ab.ts')).toBe(true);
    expect(compileGlob('a?.ts').test('a/b.ts')).toBe(false);
    expect(compileGlob('[!_]*.ts').test('_internal.ts')).toBe(false);
    expect(compileGlob('[!_]*.ts').test('public.ts')).toBe(true);

    const match = createPathMatcher(['**/*.ts'], ['**/*.spec.ts', 'router_module.ts']);
    expect(match('url_tree.ts')).toBe(true);
    expect(match('guards/can_activate.ts')).toBe(true);
    expect(match('url_tree.spec.ts')).toBe(false);
    expect(match('router_module.ts')).toBe(false);
  });
});

describe('watch mechanism (git-backed)', () => {
  it('passes offline check at verified when localTargets exist and fails loudly when missing', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-'));
    const projDir = path.join(tmp, 'proj');
    writeFiles(projDir, { 'packages/router/signals/src/url_tree.ts': 'export const parseUrl = () => {};\n' });
    // Even with an unreachable upstream URL, `graft check` at `verified` stays offline and fast.
    writeWatchGraft(
      projDir,
      'angular-router-parity',
      `rootstock:
  package: '@angular/router'
  verified: 22.3.0
mechanism: watch
watch:
  upstream: https://invalid.example.invalid/angular/angular.git
  tag: '{version}'
  dir: packages/router/src
  include: ['**/*.ts']
  exclude: ['**/*.spec.ts']
  localTargets: ['packages/router/signals/src/**']`,
    );

    const project = await Project.open({ root: projDir, adapters: [watchAdapter] });
    const okReport = await checkAnchors(project, 'angular-router-parity');
    expect(okReport.ok).toBe(true);
    expect(okReport.variant).toBeNull();
    expect(okReport.anchors).toEqual([expect.objectContaining({ name: 'local:packages/router/signals/src/**', matched: true })]);

    // Missing localTargets fails loudly.
    writeWatchGraft(
      projDir,
      'missing-local',
      `rootstock:
  package: '@angular/router'
  verified: 22.3.0
mechanism: watch
watch:
  upstream: https://invalid.example.invalid/angular/angular.git
  localTargets: ['packages/does-not-exist/**']`,
    );
    const badReport = await checkAnchors(project, 'missing-local');
    expect(badReport.ok).toBe(false);
    expect(badReport.anchors[0]).toMatchObject({ matched: false, error: 'no local files match pattern' });
  });

  it('deterministically passes releases with no watched changes and flags watched changes with commits + diff', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-'));
    const upstream = createUpstreamRepo(tmp);
    upstream.commit(
      'release 22.3.0',
      {
        'packages/core/src/core.ts': 'export const CORE = 1;\n',
        'packages/router/src/url_tree.ts': 'export function parseUrl(u: string) { return u; }\n',
        'packages/router/src/url_tree.spec.ts': 'test("parseUrl", () => {});\n',
      },
      '22.3.0',
    );
    // 22.3.1 touches only packages/core and an excluded router spec file -> should be green!
    upstream.commit(
      'fix(core): bump core constant',
      {
        'packages/core/src/core.ts': 'export const CORE = 2;\n',
        'packages/router/src/url_tree.spec.ts': 'test("parseUrl", () => { /* updated */ });\n',
      },
      '22.3.1',
    );
    // 22.3.2 touches a watched router file!
    upstream.commit(
      'fix(router): trim trailing slash in parseUrl (#999)',
      {
        'packages/router/src/url_tree.ts': 'export function parseUrl(u: string) { return u.replace(/\\/+$/, ""); }\n',
      },
      '22.3.2',
    );
    // Prerelease tag 22.4.0-next.0 and canary tag 22.4.0-canary.1
    upstream.commit(
      'feat(router): next feature',
      { 'packages/router/src/url_tree.ts': 'export function parseUrl(u: string) { return u.trim(); }\n' },
      '22.4.0-next.0',
    );
    upstream.commit('chore: canary', { 'packages/core/src/core.ts': 'export const CORE = 3;\n' }, '22.4.0-canary.1');

    const projDir = path.join(tmp, 'proj');
    writeFiles(projDir, { 'packages/router/signals/src/url_tree.ts': 'export function parseUrl(u: string) { return u; }\n' });
    writeWatchGraft(
      projDir,
      'router-parity',
      `rootstock:
  package: '@angular/router'
  verified: 22.3.0
mechanism: watch
watch:
  upstream: ${upstream.dir}
  tag: '{version}'
  dir: packages/router/src
  include: ['**/*.ts']
  exclude: ['**/*.spec.ts']
  localTargets: ['packages/router/signals/src/**']`,
    );

    const project = await Project.open({ root: projDir, adapters: [watchAdapter] });

    // outdated respects `tags: ['latest']` (stable only) vs default tags (includes next, excludes canary).
    const stableOutdated = await outdated(project, { tags: ['latest'] });
    expect(stableOutdated).toEqual([
      expect.objectContaining({
        package: '@angular/router',
        ecosystem: 'npm',
        mechanism: 'watch',
        standalone: true,
        grafts: ['router-parity'],
        verified: '22.3.0',
        candidate: { version: '22.3.2', tag: '22.3.2' },
      }),
    ]);
    const defaultOutdated = await outdated(project);
    expect(defaultOutdated[0]!.candidate).toEqual({ version: '22.4.0-next.0', tag: '22.4.0-next.0' });

    // 22.3.0 -> 22.3.1 has 0 watched changes -> deterministic green + bumps verified!
    const greenSync = await sync(project, { version: '22.3.1', ids: ['router-parity'] });
    expect(greenSync.exitCode).toBe(0);
    expect(greenSync.grafts[0]).toMatchObject({ id: 'router-parity', outcome: 'green', updated: true, mechanism: 'watch' });
    expect((await project.get('router-parity')).frontmatter.rootstock.verified).toBe('22.3.1');
    expect(readFileSync(path.join(projDir, '.grafts/router-parity/graft.md'), 'utf8')).toContain('no tracked upstream changes');

    // 22.3.1 -> 22.3.2 touches watched url_tree.ts -> needs-agent with commit log & scoped diff!
    const needsAgent = await sync(project, { version: '22.3.2', ids: ['router-parity'] });
    expect(needsAgent.exitCode).toBe(1);
    const g = needsAgent.grafts[0]!;
    expect(g.outcome).toBe('needs-agent');
    expect(g.commits).toEqual([
      expect.objectContaining({
        subject: 'fix(router): trim trailing slash in parseUrl (#999)',
        files: ['url_tree.ts'],
      }),
    ]);
    expect(g.agentStart?.next).toContain('classify each upstream change');
    expect(g.agentStart?.next).toContain('Do not write a variant');
    const diffPatch = readFileSync(g.diffPath!, 'utf8');
    expect(diffPatch).toContain('# Upstream commits (22.3.1 -> 22.3.2):');
    expect(diffPatch).toContain('trim trailing slash in parseUrl (#999)');
    expect(diffPatch).toContain('--- a/url_tree.ts');
    expect(diffPatch).toContain('+export function parseUrl(u: string) { return u.replace');
    const syncMd = readFileSync(needsAgent.reportFiles!.markdown, 'utf8');
    expect(syncMd).toContain('Watched items needing attention:');
    expect(syncMd).toContain('Upstream commits (22.3.1 → 22.3.2):');
    expect(syncMd).toContain('fix(router): trim trailing slash in parseUrl (#999)');

    // Agent ports the fix & marks verified -> re-running sync at 22.3.2 is green!
    writeFiles(projDir, {
      'packages/router/signals/src/url_tree.ts': 'export function parseUrl(u: string) { return u.replace(/\\/+$/, ""); }\n',
    });
    await updateGraft(project, 'router-parity', {
      verified: '22.3.2',
      history: 'Ported trailing slash fix (#999).',
    });
    const afterAgent = await sync(project, { version: '22.3.2', ids: ['router-parity'] });
    expect(afterAgent.exitCode).toBe(0);
    expect(afterAgent.grafts[0]!.outcome).toBe('green');
  });

  it('tracks an upstream branch with watch.track (<version>+<sha>)', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-track-'));
    const upstream = createUpstreamRepo(tmp);
    const baseSha = upstream.commit(
      'init',
      { 'package.json': JSON.stringify({ name: '@angular/router', version: '22.3.0' }), 'src/a.ts': 'export const a = 1;\n' },
      '22.3.0',
    );
    const tipSha = upstream.commit('fix: a', { 'src/a.ts': 'export const a = 2;\n' });

    const projDir = path.join(tmp, 'proj');
    writeFiles(projDir, { 'local/a.ts': 'export const a = 1;\n' });
    writeWatchGraft(
      projDir,
      'track-main',
      `rootstock:
  package: '@angular/router'
  verified: 22.3.0+${baseSha.slice(0, 12)}
mechanism: watch
watch:
  upstream: ${upstream.dir}
  track: main
  dir: src
  localTargets: ['local/a.ts']`,
    );

    const project = await Project.open({ root: projDir, adapters: [watchAdapter] });
    const entries = await outdated(project);
    expect(entries[0]!.candidate).toEqual({
      version: `22.3.0+${tipSha.slice(0, 12)}`,
      tag: 'branch main',
    });
    const diff = await scopeDiff(project, 'track-main', `22.3.0+${baseSha.slice(0, 12)}`, `22.3.0+${tipSha.slice(0, 12)}`);
    expect(diff.files).toHaveLength(1);
    expect(diff.commits).toHaveLength(1);
    expect(diff.commits![0]!.subject).toBe('fix: a');
  });

  it('fails loudly on empty upstream match, missing tag (exit 2), partial clone (exit 2), and unsupported probe (exit 2)', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-fail-'));
    const upstream = createUpstreamRepo(tmp);
    upstream.commit('v1', { 'src/index.ts': 'export const v = 1;\n' }, 'v1.0.0');
    upstream.commit('v2', { 'src/index.ts': 'export const v = 2;\n' }, 'v2.0.0');

    const projDir = path.join(tmp, 'proj');
    writeFiles(projDir, { 'local/index.ts': 'export const v = 1;\n' });

    // 1. Empty upstream watch filter must never silently pass as 0 changes.
    writeWatchGraft(
      projDir,
      'bad-dir',
      `rootstock:
  package: lib
  verified: 1.0.0
mechanism: watch
watch:
  upstream: ${upstream.dir}
  dir: does/not/exist
  localTargets: ['local/index.ts']`,
    );
    const project = await Project.open({ root: projDir, adapters: [watchAdapter] });
    const badDirSync = await sync(project, { version: '2.0.0', ids: ['bad-dir'] });
    expect(badDirSync.exitCode).toBe(1);
    expect(badDirSync.grafts[0]!.reasons.join('\n')).toContain('no upstream files matched watch filter');

    // 2. Missing upstream tag is a tooling error (exit 2), not needs-agent.
    const missingTagSync = await sync(project, { version: '9.9.9', ids: ['bad-dir'] });
    expect(missingTagSync.exitCode).toBe(2);
    expect(missingTagSync.grafts[0]!.outcome).toBe('error');
    expect(missingTagSync.grafts[0]!.reasons.join('\n')).toContain('not found');

    // 3. probe: on watch fails loudly with probe/unsupported (exit 2), keeping probes consistent.
    writeWatchGraft(
      projDir,
      'with-probe',
      `rootstock:
  package: lib
  verified: 1.0.0
mechanism: watch
watch:
  upstream: ${upstream.dir}
  dir: src
  localTargets: ['local/index.ts']
probe: "true"`,
    );
    const probeSync = await sync(project, { ids: ['with-probe'], probeObsolete: true });
    expect(probeSync.exitCode).toBe(2);
    expect(probeSync.grafts[0]!.outcome).toBe('error');
    expect(probeSync.grafts[0]!.reasons.join('\n')).toContain('without-variant probe is not supported by the watch mechanism');

    // 4. Local partial clone is refused as tooling error (exit 2).
    const partialDir = path.join(tmp, 'partial-upstream');
    mkdirSync(partialDir, { recursive: true });
    git(partialDir, 'init', '-q');
    git(partialDir, 'config', 'extensions.partialClone', 'origin');
    writeWatchGraft(
      projDir,
      'partial-watch',
      `rootstock:
  package: lib
  verified: 1.0.0
mechanism: watch
watch:
  upstream: ${partialDir}
  localTargets: ['local/index.ts']`,
    );
    const partialSync = await sync(project, { version: '2.0.0', ids: ['partial-watch'] });
    expect(partialSync.exitCode).toBe(2);
    expect(partialSync.grafts[0]!.reasons.join('\n')).toContain('partial clone');
  });

  it('supports scaffolding, multiple watch grafts per package, unconfigure/delete, and refuses variant/replay/capture/apply', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-ops-'));
    writeFiles(tmp, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    const project = await Project.open({ root: tmp, adapters: [watchAdapter] });

    const created1 = await addGraft(project, {
      id: 'watch-a',
      package: '@angular/router',
      version: '22.3.0',
      mechanism: 'watch',
      options: {
        upstream: 'https://github.com/angular/angular.git',
        tag: '{version}',
        dir: 'packages/router/src',
        include: '**/*.ts',
        exclude: '**/*.spec.ts',
        localTargets: 'src/a.ts',
      },
    });
    // Variantless: only graft.md is written, no variants/ stub.
    expect(created1).toHaveLength(1);
    expect(created1[0]).toMatch(/\.grafts\/watch-a\/graft\.md$/);
    expect(existsSync(path.join(tmp, '.grafts/watch-a/variants'))).toBe(false);

    // Second watch graft on the same rootstock package is allowed (exclusivePerPackage: false).
    await addGraft(project, {
      id: 'watch-b',
      package: '@angular/router',
      version: '22.3.0',
      mechanism: 'watch',
      options: { localTargets: 'src/b.ts' },
    });
    const loaded = await project.loadAll();
    expect(loaded.invalid).toEqual([]);
    expect(loaded.grafts.map((g) => g.id)).toEqual(['watch-a', 'watch-b']);

    // Unsupported variant/replay/capture operations fail loudly.
    await expect(recordVariant(project, 'watch-a', { range: '>=22.0.0', module: './v.patch' })).rejects.toThrow(/does not use variants/);
    await expect(replay(project, 'watch-a')).rejects.toThrow(/replay is not supported/);
    await expect(captureVariant(project, 'watch-a')).rejects.toThrow(/can't capture/);

    // Unqualified applyToProject skips standalone watch grafts cleanly; explicit id errors loudly.
    const unqualifiedApply = await applyToProject(project, { install: false });
    expect(unqualifiedApply.errors).toEqual([]);
    expect(unqualifiedApply.configured).toEqual([]);
    const targetedApply = await applyToProject(project, { ids: ['watch-a'], install: false });
    expect(targetedApply.errors).toEqual([expect.objectContaining({ id: 'watch-a', error: expect.stringContaining('installs nothing') })]);

    // Deleting a retired watch graft cleans up cache & directory with no reinstall.
    const cacheDir = path.join(tmp, '.grafts/.cache/watch/watch-a');
    mkdirSync(cacheDir, { recursive: true });
    const del = await deleteGraft(project, 'watch-a', { status: 'obsolete' });
    expect(del.installCommand).toBeUndefined();
    expect(del.needsReinstall).toBe(false);
    expect(existsSync(cacheDir)).toBe(false);
    expect(existsSync(path.join(tmp, '.grafts/watch-a'))).toBe(false);
  });
});

describe('watch mechanism (tarball-backed)', () => {
  it('diffs pristine published artifacts without git and ignores trivial package.json version bumps', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-watch-tarball-'));
    const pkgDir = (v: string) => path.join(tmp, 'registry', `lib-${v}`);
    writeFiles(pkgDir('1.0.0'), {
      'package.json': JSON.stringify({ name: 'lib', version: '1.0.0' }, null, 2) + '\n',
      'dist/index.mjs': 'export const add = (a, b) => a + b;\n',
      'dist/extra.mjs': 'export const unused = 1;\n',
    });
    // 1.0.1 only bumps package.json version and touches an unwatched file -> deterministic green!
    writeFiles(pkgDir('1.0.1'), {
      'package.json': JSON.stringify({ name: 'lib', version: '1.0.1' }, null, 2) + '\n',
      'dist/index.mjs': 'export const add = (a, b) => a + b;\n',
      'dist/extra.mjs': 'export const unused = 2;\n',
    });
    // 1.1.0 changes watched dist/index.mjs -> needs-agent!
    writeFiles(pkgDir('1.1.0'), {
      'package.json': JSON.stringify({ name: 'lib', version: '1.1.0' }, null, 2) + '\n',
      'dist/index.mjs': 'export const add = (a, b) => Number(a) + Number(b);\n',
      'dist/extra.mjs': 'export const unused = 2;\n',
    });

    const upstream: UpstreamSource = {
      async resolve(_pkg, version) {
        return pkgDir(version);
      },
      async installed() {
        return undefined;
      },
      async versions() {
        return { versions: ['1.0.0', '1.0.1', '1.1.0'], distTags: { latest: '1.1.0' } };
      },
      installSpec(pkg, version) {
        return `${pkg}@${version}`;
      },
    };

    const projDir = path.join(tmp, 'proj');
    writeFiles(projDir, { 'src/add.ts': 'export const add = (a: number, b: number) => a + b;\n' });
    writeWatchGraft(
      projDir,
      'lib-watch',
      `rootstock:
  package: lib
  verified: 1.0.0
mechanism: watch
targets:
  - package.json
  - dist/index.mjs
watch:
  localTargets: ['src/add.ts']`,
    );

    const project = await Project.open({ root: projDir, adapters: [watchAdapter], upstream });

    const out = await outdated(project);
    expect(out[0]).toMatchObject({
      package: 'lib',
      mechanism: 'watch',
      standalone: true,
      candidate: { version: '1.1.0', tag: 'latest' },
    });

    // 1.0.0 -> 1.0.1 only bumped package.json "version" -> green!
    const bumpOnly = await sync(project, { version: '1.0.1', ids: ['lib-watch'] });
    expect(bumpOnly.exitCode).toBe(0);
    expect(bumpOnly.grafts[0]!.outcome).toBe('green');
    expect((await project.get('lib-watch')).frontmatter.rootstock.verified).toBe('1.0.1');

    // 1.0.1 -> 1.1.0 changed dist/index.mjs -> needs-agent with scoped diff!
    const codeChange = await sync(project, { version: '1.1.0', ids: ['lib-watch'] });
    expect(codeChange.exitCode).toBe(1);
    expect(codeChange.grafts[0]!.outcome).toBe('needs-agent');
    const patch = readFileSync(codeChange.grafts[0]!.diffPath!, 'utf8');
    expect(patch).toContain('--- a/dist/index.mjs');
    expect(patch).toContain('Number(a) + Number(b)');
    expect(patch).not.toContain('extra.mjs');
  });
});
