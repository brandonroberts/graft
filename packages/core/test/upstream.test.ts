import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findInstalledPackage, npmRegistryClient, NpmUpstreamSource, parseNpmViewDist, verifyTarballIntegrity } from '../src/upstream.js';

/** A packed `lib@1.0.0` tarball in a temp dir (made with npm itself, offline). */
async function packedLib() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'graft-upstream-'));
  const src = path.join(root, 'src');
  await mkdir(path.join(src, 'lib'), { recursive: true });
  await writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js' }));
  await writeFile(path.join(src, 'index.js'), "module.exports = require('./lib/a')\n");
  await writeFile(path.join(src, 'lib/a.js'), 'module.exports = 1\n');
  execFileSync('npm', ['pack', src, '--pack-destination', root], { cwd: root, stdio: 'pipe' });
  return root;
}

/** Local HTTP npm registry serving a single tarball (`lib@1.0.0`) with real SRI integrity and optional auth/tampering. */
async function startFakeRegistry(
  tarballFile: string,
  opts: { tarballStatus?: number; tamperTarball?: boolean } = {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const realBytes = await readFile(tarballFile);
  const integrity = `sha512-${createHash('sha512').update(realBytes).digest('base64')}`;
  const shasum = createHash('sha1').update(realBytes).digest('hex');
  const server = http.createServer((req, res) => {
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    if (req.url === '/lib') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'lib',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'lib',
              version: '1.0.0',
              dist: { tarball: `${base}/lib/-/lib-1.0.0.tgz`, integrity, shasum },
            },
          },
          time: { '1.0.0': '2025-01-01T00:00:00.000Z' },
        }),
      );
      return;
    }
    if (req.url === '/lib/-/lib-1.0.0.tgz') {
      if (opts.tarballStatus && opts.tarballStatus !== 200) {
        res.writeHead(opts.tarballStatus, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(opts.tamperTarball ? Buffer.concat([realBytes, Buffer.from('corrupt')]) : realBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

/**
 * `pnpm test` injects `npm_config_registry` into the test process, which overrides `.npmrc` in
 * temp fixtures. Temporarily unset inherited registry env vars so fixtures use their own `.npmrc`.
 */
async function withCleanRegistryEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved: [string, string | undefined][] = [];
  for (const key of Object.keys(process.env)) {
    if (/^(npm|pnpm)_config_registry$/i.test(key)) {
      saved.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

describe('NpmUpstreamSource (fetching through npm)', () => {
  it('extracts the pristine contents of a local file: tarball spec directly, and caches them', async () => {
    const root = await packedLib();
    const cacheDir = path.join(root, 'cache');
    const source = new NpmUpstreamSource({ root, cacheDir, specs: { lib: 'file:lib-{version}.tgz' }, specBase: root });
    const dir = await source.resolve('lib', '1.0.0');
    expect(dir).toBe(path.join(cacheDir, 'upstream', 'lib@1.0.0'));
    expect(JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')).version).toBe('1.0.0');
    expect(await readFile(path.join(dir, 'lib/a.js'), 'utf8')).toBe('module.exports = 1\n');
    expect(existsSync(`${dir}.tmp-${process.pid}`)).toBe(false); // no leftovers
    // Cached: the tarball can go away.
    await writeFile(path.join(root, 'lib-1.0.0.tgz'), 'not a tarball');
    expect(await source.resolve('lib', '1.0.0')).toBe(dir);
  });

  it('still fetches through npm when package.json pins another package manager via devEngines (#58)', async () => {
    await withCleanRegistryEnv(async () => {
      const root = await packedLib();
      const reg = await startFakeRegistry(path.join(root, 'lib-1.0.0.tgz'));
      try {
        await writeFile(path.join(root, '.npmrc'), `registry=${reg.url}\n`);
        await writeFile(
          path.join(root, 'package.json'),
          JSON.stringify({
            name: 'pnpm-app',
            devEngines: { packageManager: { name: 'pnpm', version: '11.24.0', onFail: 'error' } },
          }),
        );
        const cacheDir = path.join(root, 'cache');
        const source = new NpmUpstreamSource({ root, cacheDir });
        const dir = await source.resolve('lib', '1.0.0');
        expect(JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')).version).toBe('1.0.0');
      } finally {
        await reg.close();
      }
    });
  });

  it('fails loudly when a local file: tarball is missing', async () => {
    const root = await packedLib();
    const source = new NpmUpstreamSource({
      root,
      cacheDir: path.join(root, 'cache'),
      specs: { lib: 'file:missing-{version}.tgz' },
      specBase: root,
    });
    await expect(source.resolve('lib', '1.0.0')).rejects.toThrow(/could not fetch file:.*missing-1\.0\.0\.tgz: .+/);
    expect(existsSync(path.join(root, 'cache/upstream/lib@1.0.0'))).toBe(false);
  });
});

describe('findInstalledPackage (pnpm virtual store fallback, #59)', () => {
  it('finds unhoisted transitive unscoped and scoped packages in node_modules/.pnpm', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-pnpm-store-'));
    const unscoped = path.join(root, 'node_modules/.pnpm/adm-zip@0.6.1_patch_hash=abc/node_modules/adm-zip');
    const scoped = path.join(root, 'node_modules/.pnpm/@scope+pkg@2.1.0_peer@1.0.0/node_modules/@scope/pkg');
    await mkdir(unscoped, { recursive: true });
    await mkdir(scoped, { recursive: true });
    await writeFile(path.join(unscoped, 'package.json'), JSON.stringify({ name: 'adm-zip', version: '0.6.1' }));
    await writeFile(path.join(scoped, 'package.json'), JSON.stringify({ name: '@scope/pkg', version: '2.1.0' }));

    expect(await findInstalledPackage('adm-zip', root)).toEqual({ version: '0.6.1', dir: await realpath(unscoped) });
    expect(await findInstalledPackage('@scope/pkg', root)).toEqual({ version: '2.1.0', dir: await realpath(scoped) });
    expect(await findInstalledPackage('missing-pkg', root)).toBeUndefined();
  });

  it('fails loudly when multiple distinct versions exist in node_modules/.pnpm, unless directly resolvable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-pnpm-store-'));
    const v1 = path.join(root, 'node_modules/.pnpm/lib@1.0.0/node_modules/lib');
    const v2 = path.join(root, 'node_modules/.pnpm/lib@2.0.0/node_modules/lib');
    await mkdir(v1, { recursive: true });
    await mkdir(v2, { recursive: true });
    await writeFile(path.join(v1, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
    await writeFile(path.join(v2, 'package.json'), JSON.stringify({ name: 'lib', version: '2.0.0' }));

    await expect(findInstalledPackage('lib', root)).rejects.toThrow(/multiple versions of lib .*1\.0\.0, 2\.0\.0.*resolveFrom/);

    // A workspace package that resolves its own copy directly still wins cleanly.
    const app = path.join(root, 'apps/web');
    const direct = path.join(app, 'node_modules/lib');
    await mkdir(direct, { recursive: true });
    await writeFile(path.join(direct, 'package.json'), JSON.stringify({ name: 'lib', version: '2.0.0' }));
    expect(await findInstalledPackage('lib', app)).toEqual({ version: '2.0.0', dir: await realpath(direct) });
  });

  it('ignores stale unpruned directories in node_modules/.pnpm when .pnpm/lock.yaml lists only the active version', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-pnpm-stale-'));
    const oldDir = path.join(root, 'node_modules/.pnpm/acorn@8.11.3/node_modules/acorn');
    const newDir = path.join(root, 'node_modules/.pnpm/acorn@8.12.0/node_modules/acorn');
    await mkdir(oldDir, { recursive: true });
    await mkdir(newDir, { recursive: true });
    await writeFile(path.join(oldDir, 'package.json'), JSON.stringify({ name: 'acorn', version: '8.11.3' }));
    await writeFile(path.join(newDir, 'package.json'), JSON.stringify({ name: 'acorn', version: '8.12.0' }));
    await writeFile(
      path.join(root, 'node_modules/.pnpm/lock.yaml'),
      `lockfileVersion: '9.0'\n\npackages:\n  acorn@8.12.0:\n    resolution: {integrity: sha512-abc}\n\nsnapshots:\n  acorn@8.12.0: {}\n`,
    );

    expect(await findInstalledPackage('acorn', root)).toEqual({ version: '8.12.0', dir: await realpath(newDir) });

    // When both versions ARE active in lock.yaml, still fail loudly.
    await writeFile(
      path.join(root, 'node_modules/.pnpm/lock.yaml'),
      `lockfileVersion: '9.0'\n\npackages:\n  acorn@8.11.3:\n    resolution: {integrity: sha512-old}\n  acorn@8.12.0:\n    resolution: {integrity: sha512-abc}\n`,
    );
    await expect(findInstalledPackage('acorn', root)).rejects.toThrow(/multiple versions of acorn .*8\.11\.3, 8\.12\.0/);
  });

  it('NpmUpstreamSource.installed supports workspace-scoped { from } and { allowAmbiguous }', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-upstream-opts-'));
    const app = path.join(root, 'packages/app');
    const appPlugin = path.join(app, 'node_modules/plugin');
    const p1 = path.join(root, 'node_modules/.pnpm/plugin@1.0.0/node_modules/plugin');
    const p2 = path.join(root, 'node_modules/.pnpm/plugin@2.0.0/node_modules/plugin');
    const o1 = path.join(root, 'node_modules/.pnpm/other@1.0.0/node_modules/other');
    const o2 = path.join(root, 'node_modules/.pnpm/other@2.0.0/node_modules/other');
    for (const d of [appPlugin, p1, p2, o1, o2]) await mkdir(d, { recursive: true });
    await writeFile(path.join(appPlugin, 'package.json'), JSON.stringify({ name: 'plugin', version: '1.0.0' }));
    await writeFile(path.join(p1, 'package.json'), JSON.stringify({ name: 'plugin', version: '1.0.0' }));
    await writeFile(path.join(p2, 'package.json'), JSON.stringify({ name: 'plugin', version: '2.0.0' }));
    await writeFile(path.join(o1, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
    await writeFile(path.join(o2, 'package.json'), JSON.stringify({ name: 'other', version: '2.0.0' }));

    const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache') });
    // Default lookup from root hits pnpm store ambiguity.
    await expect(source.installed('plugin')).rejects.toThrow(/multiple versions of plugin/);
    // Workspace-scoped `from` resolves the exact local copy cleanly.
    expect(await source.installed('plugin', { from: app })).toEqual({ version: '1.0.0', dir: await realpath(appPlugin) });
    // `allowAmbiguous` returns undefined for ambiguous store-only packages instead of throwing.
    expect(await source.installed('other', { from: app, allowAmbiguous: true })).toBeUndefined();
    await expect(source.installed('other', { from: app })).rejects.toThrow(/multiple versions of other/);
  });

  it('NpmUpstreamSource.installedCopies returns primary first and discovers nested copies across root and resolveFrom', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-upstream-copies-'));
    const ws = path.join(root, 'packages/app');
    const primary = path.join(ws, 'node_modules/jsdom');
    const wsNested = path.join(ws, 'node_modules/jest-env/node_modules/jsdom');
    const rootNested = path.join(root, 'node_modules/legacy/node_modules/jsdom');
    for (const d of [primary, wsNested, rootNested]) await mkdir(d, { recursive: true });
    await writeFile(path.join(primary, 'package.json'), JSON.stringify({ name: 'jsdom', version: '27.4.0' }));
    await writeFile(path.join(wsNested, 'package.json'), JSON.stringify({ name: 'jsdom', version: '26.1.0' }));
    await writeFile(path.join(rootNested, 'package.json'), JSON.stringify({ name: 'jsdom', version: '25.0.0' }));

    const source = new NpmUpstreamSource({
      root,
      cacheDir: path.join(root, 'cache'),
      resolveFrom: { jsdom: ws },
    });
    const copies = await source.installedCopies('jsdom');
    expect(copies[0]).toEqual({ version: '27.4.0', dir: await realpath(primary) });
    expect(
      copies
        .slice(1)
        .map((c) => c.version)
        .sort(),
    ).toEqual(['25.0.0', '26.1.0']);
  });
});

describe('release-age cooldown filtering (.npmrc min-release-age / pnpm minimumReleaseAge, #75)', () => {
  it('reads .npmrc min-release-age (days) and pnpm-workspace.yaml minimumReleaseAge (minutes) + excludes', async () => {
    const { matchesReleaseAgeExclude, readNpmReleaseAgePolicy } = await import('../src/upstream.js');
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-release-age-'));
    const sub = path.join(root, 'packages/app');
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(root, '.npmrc'), '# comment\nregistry=https://registry.npmjs.org/\nmin-release-age=7 # 7 days\n');
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      `minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - '@scope/*'\n  - 'foo@1.2.3'\npackages:\n  - packages/*\n`,
    );

    const policy = readNpmReleaseAgePolicy(sub);
    expect(policy).toEqual({
      npmMs: 7 * 24 * 60 * 60_000,
      pnpmMs: 10080 * 60_000,
      pnpmExclude: ['@scope/*', 'foo@1.2.3'],
    });

    expect(matchesReleaseAgeExclude('@scope/*', '@scope/pkg', '1.0.0')).toBe(true);
    expect(matchesReleaseAgeExclude('@scope/*', '@other/pkg', '1.0.0')).toBe(false);
    expect(matchesReleaseAgeExclude('foo@1.2.3', 'foo', '1.2.3')).toBe(true);
    expect(matchesReleaseAgeExclude('foo@1.2.3', 'foo', '1.2.4')).toBe(false);
    expect(matchesReleaseAgeExclude('bar', 'bar', '9.9.9')).toBe(true);
  });

  it('filters recent versions, falls back latest to newest eligible stable, and respects excludes', async () => {
    const { filterVersionsByReleaseAge } = await import('../src/upstream.js');
    const now = Date.parse('2026-11-20T00:00:00.000Z');
    const data = {
      versions: ['15.3.0', '15.4.0', '15.4.1', '15.5.0', '16.0.0-beta.1'],
      distTags: { latest: '15.5.0', next: '16.0.0-beta.1' },
      time: {
        '15.3.0': '2026-01-01T00:00:00.000Z',
        '15.4.0': '2026-10-01T00:00:00.000Z',
        '15.4.1': '2026-11-10T00:00:00.000Z', // 10 days old (eligible)
        '15.5.0': '2026-11-18T00:00:00.000Z', // 2 days old (blocked)
        '16.0.0-beta.1': '2026-11-19T00:00:00.000Z', // 1 day old (blocked)
      },
    };

    const filtered = filterVersionsByReleaseAge('@sinonjs/fake-timers', data, { npmMs: 7 * 24 * 60 * 60_000 }, now);
    expect(filtered.versions).toEqual(['15.3.0', '15.4.0', '15.4.1']);
    expect(filtered.distTags).toEqual({ latest: '15.4.1' });

    // pnpm exclusion exempts the package when only pnpm minimumReleaseAge is set.
    const exempted = filterVersionsByReleaseAge(
      '@sinonjs/fake-timers',
      data,
      { pnpmMs: 10080 * 60_000, pnpmExclude: ['@sinonjs/fake-timers@15.5.0'] },
      now,
    );
    expect(exempted.versions).toContain('15.5.0');
    expect(exempted.distTags.latest).toBe('15.5.0');
    expect(exempted.distTags.next).toBeUndefined();
  });

  it('NpmUpstreamSource.versions queries `time` only when a cooldown is configured and filters recent releases', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-npm-age-'));
    await writeFile(path.join(root, '.npmrc'), 'min-release-age=7\n');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app' }));
    const binDir = path.join(root, 'fake-bin');
    const logFile = path.join(root, 'npm.log');
    await mkdir(binDir, { recursive: true });
    const recentIso = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
    const oldIso = new Date(Date.now() - 20 * 24 * 60 * 60_000).toISOString();
    const payload = JSON.stringify({
      versions: ['1.0.0', '1.1.0'],
      'dist-tags': { latest: '1.1.0' },
      time: { '1.0.0': oldIso, '1.1.0': recentIso },
    });
    await writeFile(path.join(root, 'view.json'), payload);
    await writeFile(path.join(binDir, 'npm'), `#!/bin/sh\necho "$@" > "${logFile}"\ncat "${path.join(root, 'view.json')}"\n`, {
      mode: 0o755,
    });

    const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache') });
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    try {
      const res = await source.versions('demo');
      expect(res).toEqual({ versions: ['1.0.0'], distTags: { latest: '1.0.0' } });
    } finally {
      process.env.PATH = prevPath;
    }
    expect((await readFile(logFile, 'utf8')).trim()).toBe('view demo versions dist-tags time --json');
  });

  it('parses .npmrc min-release-age-exclude[] and lets pnpm minimumReleaseAgeExclude govern over .npmrc (#78)', async () => {
    const { filterVersionsByReleaseAge, readNpmReleaseAgePolicy } = await import('../src/upstream.js');
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-npmrc-excl-'));
    await writeFile(
      path.join(root, '.npmrc'),
      [
        'min-release-age=7',
        'min-release-age-exclude[]=@openai/codex',
        'min-release-age-exclude[]=@openai/codex-*',
        'min-release-age-exclude=bare-pkg@2.0.0',
      ].join('\n') + '\n',
    );
    const npmOnly = readNpmReleaseAgePolicy(root);
    expect(npmOnly).toEqual({
      npmMs: 7 * 24 * 60 * 60_000,
      npmExclude: ['@openai/codex', '@openai/codex-*', 'bare-pkg@2.0.0'],
    });

    const now = Date.parse('2026-11-20T00:00:00.000Z');
    const data = {
      versions: ['1.0.0', '2.0.0'],
      distTags: { latest: '2.0.0' },
      time: {
        '1.0.0': '2026-10-01T00:00:00.000Z',
        '2.0.0': '2026-11-19T00:00:00.000Z', // 1 day old
      },
    };
    expect(filterVersionsByReleaseAge('@openai/codex-cli', data, npmOnly, now).distTags.latest).toBe('2.0.0');
    expect(filterVersionsByReleaseAge('bare-pkg', data, npmOnly, now).distTags.latest).toBe('2.0.0');
    expect(filterVersionsByReleaseAge('other-pkg', data, npmOnly, now).distTags.latest).toBe('1.0.0');

    // When pnpm-workspace.yaml also sets minimumReleaseAge, its exclusions govern over .npmrc.
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - "@solidjs/*"\n');
    const both = readNpmReleaseAgePolicy(root);
    expect(filterVersionsByReleaseAge('@solidjs/web', data, both, now).distTags.latest).toBe('2.0.0');
    expect(filterVersionsByReleaseAge('other-pkg', data, both, now).distTags.latest).toBe('1.0.0');
  });

  it('passes npm_config_min_release_age=0 to read-only npm pack so .npmrc cooldowns do not break checks (#78)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-pack-age-'));
    await writeFile(path.join(root, '.npmrc'), 'min-release-age=7\n');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app' }));
    const binDir = path.join(root, 'fake-bin');
    const envLog = path.join(root, 'env.log');
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(binDir, 'npm'), `#!/bin/sh\necho "age=$npm_config_min_release_age" > "${envLog}"\nexit 1\n`, { mode: 0o755 });
    const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache') });
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    try {
      await expect(source.resolve('@solidjs/web', '2.0.3')).rejects.toThrow(/could not fetch/);
    } finally {
      process.env.PATH = prevPath;
    }
    expect((await readFile(envLog, 'utf8')).trim()).toBe('age=0');
  });

  it('unwraps npm 12 array-wrapped `npm view --json` output and fails loudly on empty/unexpected shapes', async () => {
    const { parseNpmViewVersions } = await import('../src/upstream.js');
    // npm < 12 object shape
    expect(parseNpmViewVersions({ versions: ['1.0.0', '1.1.0'], 'dist-tags': { latest: '1.1.0' } })).toEqual({
      versions: ['1.0.0', '1.1.0'],
      distTags: { latest: '1.1.0' },
    });
    // npm 12+ single-element array shape
    expect(parseNpmViewVersions([{ versions: ['58.0.23', '58.0.26'], 'dist-tags': { latest: '58.0.26', next: '58.0.11' } }])).toEqual({
      versions: ['58.0.23', '58.0.26'],
      distTags: { latest: '58.0.26', next: '58.0.11' },
    });
    // Unexpected or empty shapes fail loudly instead of silently returning distTags: {}
    expect(() => parseNpmViewVersions([])).toThrow(/unexpected JSON shape/);
    expect(() => parseNpmViewVersions({})).toThrow(/no versions or dist-tags/);
    expect(() => parseNpmViewVersions([{}])).toThrow(/no versions or dist-tags/);
  });
});

describe('ecosystems.npm.registryClient (#124)', () => {
  it('validates ecosystems.npm.registryClient and defaults to npm', () => {
    expect(npmRegistryClient({})).toBe('npm');
    expect(npmRegistryClient({ ecosystems: { npm: {} } })).toBe('npm');
    expect(npmRegistryClient({ ecosystems: { npm: { registryClient: 'npm' } } })).toBe('npm');
    expect(npmRegistryClient({ ecosystems: { npm: { registryClient: 'pnpm' } } })).toBe('pnpm');
    expect(npmRegistryClient({ ecosystems: { npm: { registryClient: 'bun' } } })).toBe('bun');
    expect(() => npmRegistryClient({ ecosystems: { npm: { registryClient: 'yarn' } } })).toThrow(/ecosystems\.npm\.registryClient/);
    let caught: unknown;
    try {
      npmRegistryClient({ ecosystems: { npm: { registryClient: 42 } } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: 'config/invalid' });
  });

  it('parses dist metadata and verifies SRI integrity / shasum loudly', () => {
    expect(
      parseNpmViewDist({
        tarball: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
        integrity: 'sha512-abc==',
        shasum: 'deadbeef',
      }),
    ).toEqual({
      tarball: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
      integrity: 'sha512-abc==',
      shasum: 'deadbeef',
    });
    // npm 12 / pnpm < 12 array wrapper
    expect(parseNpmViewDist([{ tarball: 'https://example.com/a.tgz' }])).toEqual({ tarball: 'https://example.com/a.tgz' });
    expect(() => parseNpmViewDist({})).toThrow(/no valid dist\.tarball/);
    expect(() => parseNpmViewDist({ tarball: 'file:///etc/passwd' })).toThrow(/no valid dist\.tarball/);
    expect(() => parseNpmViewDist([])).toThrow(/unexpected JSON shape/);

    const bytes = Buffer.from('hello-tarball');
    const sha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const sha256 = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
    const shasum = createHash('sha1').update(bytes).digest('hex');

    expect(() => verifyTarballIntegrity(bytes, { integrity: sha512 })).not.toThrow();
    expect(() => verifyTarballIntegrity(bytes, { integrity: `${sha256} ${sha512}` })).not.toThrow();
    expect(() => verifyTarballIntegrity(bytes, { shasum })).not.toThrow();
    expect(() => verifyTarballIntegrity(Buffer.from('tampered'), { integrity: sha512 })).toThrow(/tarball integrity mismatch/);
    expect(() => verifyTarballIntegrity(Buffer.from('tampered'), { shasum })).toThrow(/tarball shasum mismatch/);
    expect(() => verifyTarballIntegrity(bytes, { integrity: 'md5-abc==' })).toThrow(/unsupported tarball integrity format/);
  });

  it('reads versions and fetches + verifies tarballs via real pnpm (without npm on PATH when pnpm >= 12)', async () => {
    await withCleanRegistryEnv(async () => {
      const root = await packedLib();
      const tgzPath = path.join(root, 'lib-1.0.0.tgz');
      const reg = await startFakeRegistry(tgzPath);
      const pnpmPath = execFileSync('sh', ['-c', 'command -v pnpm'], { encoding: 'utf8' }).trim();
      const nodePath = process.execPath;
      const pnpmVersion = execFileSync(pnpmPath, ['--version'], { cwd: root, encoding: 'utf8' }).trim();
      const pnpmMajor = Number(pnpmVersion.split('.')[0]);

      const prevPath = process.env.PATH ?? '';
      try {
        await writeFile(path.join(root, '.npmrc'), `registry=${reg.url}\n`);
        await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'pnpm-consumer' }));

        if (pnpmMajor >= 12) {
          // Prove pnpm >= 12 needs neither npm nor npx on PATH.
          const isolatedBin = path.join(root, 'isolated-bin');
          await mkdir(isolatedBin, { recursive: true });
          await symlink(pnpmPath, path.join(isolatedBin, 'pnpm'));
          await symlink(nodePath, path.join(isolatedBin, 'node'));
          process.env.PATH = `${isolatedBin}${path.delimiter}/usr/bin${path.delimiter}/bin`;
        }

        const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache'), registryClient: 'pnpm' });
        expect(await source.versions('lib')).toEqual({ versions: ['1.0.0'], distTags: { latest: '1.0.0' } });

        const dir = await source.resolve('lib', '1.0.0');
        expect(JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))).toMatchObject({ name: 'lib', version: '1.0.0' });
        expect(await readFile(path.join(dir, 'lib/a.js'), 'utf8')).toBe('module.exports = 1\n');
      } finally {
        process.env.PATH = prevPath;
        await reg.close();
      }
    });
  });

  it('fails loudly on 401/403 and tampered tarballs when using registryClient pnpm', async () => {
    await withCleanRegistryEnv(async () => {
      const root = await packedLib();
      const tgzPath = path.join(root, 'lib-1.0.0.tgz');
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'pnpm-consumer' }));

      const authReg = await startFakeRegistry(tgzPath, { tarballStatus: 401 });
      try {
        await writeFile(path.join(root, '.npmrc'), `registry=${authReg.url}\n`);
        const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache-auth'), registryClient: 'pnpm' });
        await expect(source.resolve('lib', '1.0.0')).rejects.toThrow(/401.*ecosystems\.npm\.registryClient "pnpm"/);
      } finally {
        await authReg.close();
      }

      const tamperReg = await startFakeRegistry(tgzPath, { tamperTarball: true });
      try {
        await writeFile(path.join(root, '.npmrc'), `registry=${tamperReg.url}\n`);
        const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache-tamper'), registryClient: 'pnpm' });
        await expect(source.resolve('lib', '1.0.0')).rejects.toThrow(/tarball integrity mismatch/);
      } finally {
        await tamperReg.close();
      }
    });
  });

  it('invokes bun info for versions and dist, verifies tarball integrity, and reports ENOENT clearly', async () => {
    const root = await packedLib();
    const tgzPath = path.join(root, 'lib-1.0.0.tgz');
    const bytes = await readFile(tgzPath);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const reg = await startFakeRegistry(tgzPath);
    const binDir = path.join(root, 'fake-bun-bin');
    const logFile = path.join(root, 'bun.log');
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(root, 'versions.json'), JSON.stringify({ versions: ['1.0.0'], 'dist-tags': { latest: '1.0.0' } }));
    await writeFile(path.join(root, 'dist.json'), JSON.stringify({ tarball: `${reg.url}lib/-/lib-1.0.0.tgz`, integrity }));
    await writeFile(
      path.join(binDir, 'bun'),
      [
        '#!/bin/sh',
        `echo "$@" >> "${logFile}"`,
        'case "$@" in',
        `  *" dist "*) /bin/cat "${path.join(root, 'dist.json')}" ;;`,
        `  *) /bin/cat "${path.join(root, 'versions.json')}" ;;`,
        'esac',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const prevPath = process.env.PATH ?? '';
    process.env.PATH = binDir;
    try {
      const source = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache'), registryClient: 'bun' });
      expect(await source.versions('lib')).toEqual({ versions: ['1.0.0'], distTags: { latest: '1.0.0' } });
      const dir = await source.resolve('lib', '1.0.0');
      expect(JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))).toMatchObject({ name: 'lib', version: '1.0.0' });

      // Local file: tarball extraction works without any registry client on PATH.
      process.env.PATH = path.join(root, 'empty-bin');
      const localSource = new NpmUpstreamSource({
        root,
        cacheDir: path.join(root, 'cache-local'),
        specs: { lib: 'file:lib-{version}.tgz' },
        specBase: root,
        registryClient: 'bun',
      });
      const localDir = await localSource.resolve('lib', '1.0.0');
      expect(JSON.parse(await readFile(path.join(localDir, 'package.json'), 'utf8')).version).toBe('1.0.0');

      // Missing client binary fails loudly with upstream/fetch and upstream/versions.
      const missingSource = new NpmUpstreamSource({ root, cacheDir: path.join(root, 'cache-missing'), registryClient: 'bun' });
      await expect(missingSource.resolve('lib', '1.0.0')).rejects.toMatchObject({
        code: 'upstream/fetch',
        message: expect.stringMatching(/bun was not found on PATH/),
      });
      await expect(missingSource.versions('lib')).rejects.toMatchObject({
        code: 'upstream/versions',
        message: expect.stringMatching(/bun was not found on PATH/),
      });
    } finally {
      process.env.PATH = prevPath;
      await reg.close();
    }

    const calls = (await readFile(logFile, 'utf8')).trim().split('\n');
    expect(calls).toEqual(['info lib versions dist-tags --json', 'info lib@1.0.0 dist --json']);
  });
});
