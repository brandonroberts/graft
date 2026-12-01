import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteGraft, DirectoryUpstreamSource, Project, updateGraft, type MechanismAdapter } from '@graftsync/core';
import {
  applyToInstalledCopy,
  bunApplier,
  cargoVendorApplier,
  goReplaceApplier,
  graftApplier,
  npmApplier,
  parsePatchFile,
  patchAdapter,
  patchPackageApplier,
  pnpmApplier,
  vendorApplier,
  wheelVendorApplier,
  yarnApplier,
} from '../src/index.js';

const PRISTINE = 'const a = 1\nconst b = 2\nmodule.exports = { a, b }\n';
const PATCH = `diff --git a/index.js b/index.js
--- a/index.js
+++ b/index.js
@@ -1,3 +1,4 @@
 const a = 1
 const b = 2
+const c = 3
 module.exports = { a, b }
`;

const CREATE_PATCH = `diff --git a/extra.js b/extra.js
new file mode 100644
--- /dev/null
+++ b/extra.js
@@ -0,0 +1 @@
+module.exports = 42
`;

async function makeGraft(
  root: string,
  id: string,
  opts: {
    pkg?: string;
    ecosystem?: string;
    mechanism?: string;
    status?: string;
    verified?: string;
    patch?: string;
  } = {},
) {
  const pkg = opts.pkg ?? 'lib';
  const ecoLine = opts.ecosystem ? `\n  ecosystem: ${opts.ecosystem}` : '';
  const statusLine = opts.status ? `\nstatus: ${opts.status}` : '';
  const dir = path.join(root, '.grafts', id);
  await mkdir(path.join(dir, 'variants'), { recursive: true });
  await writeFile(path.join(dir, 'variants/v1.patch'), opts.patch ?? PATCH);
  await writeFile(
    path.join(dir, 'graft.md'),
    `---\nid: ${id}\nrootstock:\n  package: ${pkg}${ecoLine}\n  verified: "${opts.verified ?? '1.0.0'}"\nmechanism: ${opts.mechanism ?? 'patch'}${statusLine}\nvariants:\n  - range: ">=1.0.0"\n    module: ./variants/v1.patch\n---\n## Why\nw\n## Invariants\ni\n## Where to look\nl\n## Anchors\na\n## History\n- created\n`,
  );
  return { dir, variant: path.join(dir, 'variants/v1.patch') };
}

async function makeUpstream(root: string, pkg = 'lib', version = '1.0.0', extra: Record<string, string> = {}) {
  const dir = path.join(root, 'upstream', pkg, version);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version }));
  await writeFile(path.join(dir, 'index.js'), PRISTINE);
  for (const [f, c] of Object.entries(extra)) await writeFile(path.join(dir, f), c);
  return dir;
}

describe('deleteGraft core rules', () => {
  it('refuses active grafts and invalid statuses, leaving files untouched', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-core-'));
    const up = await makeUpstream(root);
    const { dir } = await makeGraft(root, 'add-c');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'pnpm@10.28.0' }));
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\npatchedDependencies:\n  lib: .grafts/add-c/variants/v1.patch\n');
    const project = await Project.open({ root, adapters: [patchAdapter], upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }) });

    await expect(deleteGraft(project, 'add-c', { install: false })).rejects.toMatchObject({ code: 'delete/active' });
    await expect(deleteGraft(project, 'add-c', { status: 'applied', install: false })).rejects.toMatchObject({ code: 'delete/active' });
    await expect(deleteGraft(project, 'add-c', { status: 'conflicted', install: false })).rejects.toMatchObject({
      code: 'delete/active',
    });
    await expect(deleteGraft(project, 'add-c', { status: 'bogus' as never, install: false })).rejects.toMatchObject({
      code: 'status/invalid',
    });
    expect(existsSync(dir)).toBe(true);
    expect(await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain('add-c');
  });

  it('refuses mechanisms without unconfigure and says why', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-unsupported-'));
    const { dir } = await makeGraft(root, 'custom-g', { mechanism: 'custom', status: 'obsolete' });
    const custom: MechanismAdapter = {
      name: 'custom',
      apply: async () => ({ graft: 'custom-g', version: '1.0.0', variant: null, files: [], errors: [], ok: true }),
      checkAnchors: async () => ({ graft: 'custom-g', package: 'lib', version: '1.0.0', variant: null, anchors: [], errors: [], ok: true }),
      scopeDiff: async () => ({ graft: 'custom-g', package: 'lib', from: '1.0.0', to: '1.0.0', files: [], patch: '' }),
    };
    const project = await Project.open({ root, adapters: [custom] });
    await expect(deleteGraft(project, 'custom-g', { install: false })).rejects.toMatchObject({
      code: 'delete/unsupported',
      message: expect.stringMatching(/can't remove its configuration.*graft mark custom-g --status obsolete/),
    });
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses to delete when another reference to .grafts/<id> remains in project wiring', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-refs-'));
    const up = await makeUpstream(root);
    const { dir } = await makeGraft(root, 'add-c', { status: 'upstreamed' });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        packageManager: 'pnpm@10.28.0',
        scripts: { check: 'cat .grafts/add-c/variants/v1.patch' },
      }),
    );
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\npatchedDependencies:\n  lib: .grafts/add-c/variants/v1.patch\n');
    const project = await Project.open({ root, adapters: [patchAdapter], upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }) });

    await expect(deleteGraft(project, 'add-c', { install: false })).rejects.toMatchObject({
      code: 'delete/references',
      message: expect.stringMatching(/package\.json:.*add-c/),
    });
    // The graft directory is kept until the leftover reference is removed.
    expect(existsSync(dir)).toBe(true);
    // Removing the stray reference lets the retry succeed cleanly (unconfigure is idempotent).
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'pnpm@10.28.0' }));
    const res = await deleteGraft(project, 'add-c', { install: false });
    expect(res.deleted).toBe('.grafts/add-c');
    expect(existsSync(dir)).toBe(false);
  });

  it('can resolve a duplicate-rootstock conflict by retiring and deleting one graft', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-dup-'));
    const up = await makeUpstream(root);
    await makeGraft(root, 'g1');
    const { dir: dir2 } = await makeGraft(root, 'g2');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'pnpm@10.28.0' }));
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\npatchedDependencies:\n  lib: .grafts/g1/variants/v1.patch\n');
    const project = await Project.open({ root, adapters: [patchAdapter], upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }) });

    const res = await deleteGraft(project, 'g2', { status: 'obsolete', install: false });
    expect(res).toMatchObject({ id: 'g2', status: 'obsolete', deleted: '.grafts/g2', files: [], needsReinstall: false });
    expect(existsSync(dir2)).toBe(false);
    // g1's wiring was untouched and g1 is valid again.
    expect(await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain('.grafts/g1/variants/v1.patch');
    expect((await project.get('g1')).id).toBe('g1');
  });
});

describe('patch applier unconfigure', () => {
  it('pnpm: removes only entries pointing into the graft, preserves comments and other packages', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-pnpm-'));
    const up = await makeUpstream(root);
    const { dir } = await makeGraft(root, 'add-c');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        packageManager: 'pnpm@10.28.0',
        pnpm: { patchedDependencies: { lib: '.grafts/add-c/variants/v1.patch' } },
      }),
    );
    await writeFile(
      path.join(root, 'pnpm-workspace.yaml'),
      `# workspace comment\npackages: []\npatchedDependencies:\n  lib: .grafts/add-c/variants/v1.patch\n  other: .grafts/other/variants/v1.patch\nignorePatchFailures: false\n`,
    );
    const project = await Project.open({ root, adapters: [patchAdapter], upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }) });
    const res = await deleteGraft(project, 'add-c', { status: 'upstreamed', install: false });
    expect(res).toMatchObject({
      id: 'add-c',
      status: 'upstreamed',
      deleted: '.grafts/add-c',
      needsReinstall: true,
    });
    expect(res.files).toEqual(expect.arrayContaining(['pnpm-workspace.yaml', 'package.json']));
    expect(existsSync(dir)).toBe(false);

    const yaml = await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
    expect(yaml).toContain('# workspace comment');
    expect(yaml).not.toContain('add-c');
    expect(yaml).toContain('other: .grafts/other/variants/v1.patch');
    expect(yaml).toContain('ignorePatchFailures: false');
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.pnpm).toBeUndefined();

    // When the last entry is removed, patchedDependencies itself is dropped.
    const { dir: dir2 } = await makeGraft(root, 'other', { pkg: 'other', status: 'obsolete' });
    await deleteGraft(project, 'other', { install: false });
    expect(existsSync(dir2)).toBe(false);
    expect(await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).not.toContain('patchedDependencies');
  });

  it('npm and bun: removes patchedDependencies for the graft and drops the empty object', async () => {
    for (const [pm, applier, lock] of [
      ['npm@12.2.1', npmApplier, 'package-lock.json'],
      ['bun@1.4.4', bunApplier, 'bun.lock'],
    ] as const) {
      const root = await mkdtemp(path.join(os.tmpdir(), `graft-del-${applier.name}-`));
      const up = await makeUpstream(root);
      const { dir, variant } = await makeGraft(root, 'add-c');
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: pm }, null, 2));
      await writeFile(path.join(root, lock), '');
      await applier.configure(root, 'lib', '1.0.0', variant);
      const project = await Project.open({
        root,
        adapters: [patchAdapter],
        upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }),
      });

      const res = await deleteGraft(project, 'add-c', { status: 'obsolete', install: false });
      expect(res.files).toEqual(['package.json']);
      expect(res.needsReinstall).toBe(true);
      expect(existsSync(dir)).toBe(false);
      const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      expect(manifest.patchedDependencies).toBeUndefined();
    }
  });

  it('yarn: drops patch: resolution pointing into the graft and restores direct patch: deps', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-yarn-'));
    const up = await makeUpstream(root);
    const { dir, variant } = await makeGraft(root, 'add-c');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          packageManager: 'yarn@4.5.0',
          dependencies: { lib: 'patch:lib@npm%3A1.0.0#./.grafts/add-c/variants/v1.patch' },
        },
        null,
        2,
      ),
    );
    await writeFile(path.join(root, 'yarn.lock'), '');
    await writeFile(path.join(root, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    await yarnApplier.configure(root, 'lib', '1.0.0', variant);
    // Also test direct patch: restoration by putting a patch: descriptor directly in dependencies.
    const raw = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    raw.dependencies.lib = 'patch:lib@npm%3A1.0.0#./.grafts/add-c/variants/v1.patch';
    await writeFile(path.join(root, 'package.json'), `${JSON.stringify(raw, null, 2)}\n`);

    const project = await Project.open({ root, adapters: [patchAdapter], upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }) });
    const res = await deleteGraft(project, 'add-c', { status: 'upstreamed', install: false });
    expect(res.files).toEqual(['package.json']);
    expect(res.needsReinstall).toBe(true);
    expect(res.notes.join('\n')).toMatch(/restored package\.json dependencies\["lib"\] to "1\.0\.0"/);
    expect(existsSync(dir)).toBe(false);
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(manifest.resolutions).toBeUndefined();
    expect(manifest.dependencies.lib).toBe('1.0.0');
  });

  it('graft applier: restores in-place patched files and drops postinstall only when no other active npm patch graft remains', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-graft-'));
    const up = await makeUpstream(root);
    const upOther = await makeUpstream(root, 'other');
    const { dir: dir1 } = await makeGraft(root, 'add-c', { patch: `${PATCH}\n${CREATE_PATCH}` });
    const { dir: dir2 } = await makeGraft(root, 'other-g', { pkg: 'other' });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'app', packageManager: 'npm@10.9.9', scripts: { postinstall: 'echo hi; graft apply --installed' } }, null, 2),
    );
    await writeFile(path.join(root, 'package-lock.json'), '');
    // Install and patch lib in place.
    const installedLib = path.join(root, 'node_modules/lib');
    await mkdir(installedLib, { recursive: true });
    await writeFile(path.join(installedLib, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
    await writeFile(path.join(installedLib, 'index.js'), PRISTINE);
    await applyToInstalledCopy({ dir: installedLib, version: '1.0.0' }, parsePatchFile(`${PATCH}\n${CREATE_PATCH}`));
    expect(await readFile(path.join(installedLib, 'index.js'), 'utf8')).toContain('const c = 3');
    expect(existsSync(path.join(installedLib, 'extra.js'))).toBe(true);

    const project = await Project.open({
      root,
      adapters: [patchAdapter],
      upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up }, other: { '1.0.0': upOther } }, { lib: '1.0.0', other: '1.0.0' }),
    });

    // Deleting add-c while other-g is still active keeps postinstall, but restores lib to pristine.
    const res1 = await deleteGraft(project, 'add-c', { status: 'obsolete', install: false });
    expect(existsSync(dir1)).toBe(false);
    expect(res1.needsReinstall).toBe(false);
    expect(await readFile(path.join(installedLib, 'index.js'), 'utf8')).toBe(PRISTINE);
    expect(existsSync(path.join(installedLib, 'extra.js'))).toBe(false);
    expect(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).scripts.postinstall).toBe(
      'echo hi; graft apply --installed',
    );

    // Deleting the last active npm patch graft drops `graft apply --installed` and keeps `echo hi`.
    await updateGraft(project, 'other-g', { status: 'upstreamed' });
    const res2 = await deleteGraft(project, 'other-g', { install: false });
    expect(existsSync(dir2)).toBe(false);
    expect(res2.files).toContain('package.json');
    expect(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).scripts.postinstall).toBe('echo hi');
  });

  it('patch-package: removes derived patch, restores installed copy, and drops postinstall when empty', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-pp-'));
    const up = await makeUpstream(root);
    const { dir, variant } = await makeGraft(root, 'add-c');
    await writeFile(path.join(root, '.grafts/config.json'), JSON.stringify({ mechanisms: { patch: { applier: 'patch-package' } } }));
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'app', packageManager: 'npm@10.9.9', scripts: { postinstall: 'node setup.js' } }, null, 2),
    );
    await writeFile(path.join(root, 'package-lock.json'), '');
    await patchPackageApplier.configure(root, 'lib', '1.0.0', variant);
    expect(existsSync(path.join(root, '.grafts/.patch-package/lib+1.0.0.patch'))).toBe(true);

    const installedLib = path.join(root, 'node_modules/lib');
    await mkdir(installedLib, { recursive: true });
    await writeFile(path.join(installedLib, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
    await writeFile(path.join(installedLib, 'index.js'), PRISTINE);
    await applyToInstalledCopy({ dir: installedLib, version: '1.0.0' }, parsePatchFile(PATCH));

    const project = await Project.open({
      root,
      adapters: [patchAdapter],
      upstream: new DirectoryUpstreamSource({ lib: { '1.0.0': up } }, { lib: '1.0.0' }),
    });
    const res = await deleteGraft(project, 'add-c', { status: 'obsolete', install: false });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(root, '.grafts/.patch-package'))).toBe(false);
    expect(await readFile(path.join(installedLib, 'index.js'), 'utf8')).toBe(PRISTINE);
    expect(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).scripts.postinstall).toBe('node setup.js');
    expect(res.files).toEqual(expect.arrayContaining(['.grafts/.patch-package/lib+1.0.0.patch', 'package.json']));
  });

  it('vendor: removes vendored tarball, drops overrides, restores dependency version with note, and prunes npm lock', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-vendor-'));
    const up = await makeUpstream(root);
    const upstream = new DirectoryUpstreamSource({ lib: { '1.0.0': up } });
    const { dir, variant } = await makeGraft(root, 'add-c');
    await writeFile(path.join(root, '.grafts/config.json'), JSON.stringify({ mechanisms: { patch: { applier: 'vendor' } } }));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { lib: '^1.0.0' } }, null, 2));
    await writeFile(
      path.join(root, 'package-lock.json'),
      JSON.stringify(
        {
          lockfileVersion: 3,
          packages: {
            '': { name: 'app' },
            'node_modules/lib': { version: '1.0.0', resolved: 'file:.grafts/.vendor/lib-1.0.0.tgz' },
            'node_modules/other': { version: '1.0.0' },
          },
        },
        null,
        2,
      ),
    );
    await vendorApplier.configure(root, 'lib', '1.0.0', variant, { upstream });
    expect(existsSync(path.join(root, '.grafts/.vendor/lib-1.0.0.tgz'))).toBe(true);

    const project = await Project.open({ root, adapters: [patchAdapter], upstream });
    const res = await deleteGraft(project, 'add-c', { status: 'upstreamed', install: false });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(root, '.grafts/.vendor'))).toBe(false);
    expect(res.needsReinstall).toBe(true);
    expect(res.notes.join('\n')).toMatch(/restored package\.json dependencies\["lib"\] to "1\.0\.0"/);
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(manifest.dependencies.lib).toBe('1.0.0');
    expect(manifest.overrides).toBeUndefined();
    const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
    expect(Object.keys(lock.packages)).toEqual(['', 'node_modules/other']);
  });

  it('cargo-vendor: drops [patch.crates-io] entry and vendored crate dir', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-cargo-'));
    await writeFile(
      path.join(root, 'Cargo.toml'),
      '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1.0"\n\n[patch.crates-io]\nitoa = { path = ".grafts/.vendor/itoa-1.0.18" }\nother = { path = "../other" }\n',
    );
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src/main.rs'), 'fn main() {}\n');
    await mkdir(path.join(root, '.grafts/.vendor/itoa-1.0.18/src'), { recursive: true });
    await writeFile(path.join(root, '.grafts/.vendor/itoa-1.0.18/Cargo.toml'), '[package]\nname = "itoa"\nversion = "1.0.18"\n');
    const { dir } = await makeGraft(root, 'itoa-g', { pkg: 'itoa', ecosystem: 'cargo', verified: '1.0.18' });

    const project = await Project.open({ root, adapters: [patchAdapter] });
    const res = await deleteGraft(project, 'itoa-g', { status: 'upstreamed', install: false });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(root, '.grafts/.vendor'))).toBe(false);
    expect(res.needsReinstall).toBe(true);
    const toml = await readFile(path.join(root, 'Cargo.toml'), 'utf8');
    expect(toml).not.toContain('itoa = { path');
    expect(toml).toContain('other = { path = "../other" }');
    expect(cargoVendorApplier.name).toBe('cargo-vendor');
  });

  it('go-replace: drops replace directive in go.mod and vendored module dir', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graft-del-go-'));
    execFileSync('go', ['mod', 'init', 'example.com/app'], { cwd: root });
    await mkdir(path.join(root, '.grafts/.vendor/golang.org+x+sync-v0.10.0'), { recursive: true });
    await writeFile(path.join(root, '.grafts/.vendor/golang.org+x+sync-v0.10.0/go.mod'), 'module golang.org/x/sync\n\ngo 1.21\n');
    execFileSync('go', ['mod', 'edit', '-replace=golang.org/x/sync@v0.10.0=./.grafts/.vendor/golang.org+x+sync-v0.10.0'], { cwd: root });
    const { dir } = await makeGraft(root, 'sync-g', { pkg: 'golang.org/x/sync', ecosystem: 'go', verified: 'v0.10.0' });

    const project = await Project.open({ root, adapters: [patchAdapter] });
    const res = await deleteGraft(project, 'sync-g', { status: 'obsolete', install: false });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(root, '.grafts/.vendor'))).toBe(false);
    expect(res.needsReinstall).toBe(true);
    expect(await readFile(path.join(root, 'go.mod'), 'utf8')).not.toContain('replace');
    expect(goReplaceApplier.name).toBe('go-replace');
  });

  it('wheel-vendor: removes uv [tool.uv.sources], restores pip requirements.txt, and refuses poetry', async () => {
    // uv
    const uvRoot = await mkdtemp(path.join(os.tmpdir(), 'graft-del-uv-'));
    await writeFile(
      path.join(uvRoot, 'pyproject.toml'),
      '[project]\nname = "app"\nversion = "0.1.0"\ndependencies = ["packaging==24.1"]\n\n[tool.uv.sources]\npackaging = { path = ".grafts/.vendor/packaging-24.1-py3-none-any.whl" }\n',
    );
    await writeFile(path.join(uvRoot, 'uv.lock'), '');
    await mkdir(path.join(uvRoot, '.grafts/.vendor'), { recursive: true });
    await writeFile(path.join(uvRoot, '.grafts/.vendor/packaging-24.1-py3-none-any.whl'), 'fake');
    const { dir: uvDir } = await makeGraft(uvRoot, 'pkg-g', { pkg: 'packaging', ecosystem: 'pypi', verified: '24.1' });
    const uvProject = await Project.open({ root: uvRoot, adapters: [patchAdapter] });
    const uvRes = await deleteGraft(uvProject, 'pkg-g', { status: 'upstreamed', install: false });
    expect(existsSync(uvDir)).toBe(false);
    expect(existsSync(path.join(uvRoot, '.grafts/.vendor'))).toBe(false);
    expect(uvRes.needsReinstall).toBe(true);
    expect(await readFile(path.join(uvRoot, 'pyproject.toml'), 'utf8')).not.toContain('tool.uv.sources');

    // pip
    const pipRoot = await mkdtemp(path.join(os.tmpdir(), 'graft-del-pip-'));
    await writeFile(
      path.join(pipRoot, 'requirements.txt'),
      'requests==2.31.0\n./.grafts/.vendor/packaging-24.1-py3-none-any.whl # keep comment\n',
    );
    await mkdir(path.join(pipRoot, '.grafts/.vendor'), { recursive: true });
    await writeFile(path.join(pipRoot, '.grafts/.vendor/packaging-24.1-py3-none-any.whl'), 'fake');
    const { dir: pipDir } = await makeGraft(pipRoot, 'pkg-g', { pkg: 'packaging', ecosystem: 'pypi', verified: '24.1' });
    const pipProject = await Project.open({ root: pipRoot, adapters: [patchAdapter] });
    const pipRes = await deleteGraft(pipProject, 'pkg-g', { status: 'obsolete', install: false });
    expect(existsSync(pipDir)).toBe(false);
    expect(pipRes.notes.join('\n')).toMatch(/restored requirements\.txt entry for packaging to "packaging==24\.1"/);
    expect(await readFile(path.join(pipRoot, 'requirements.txt'), 'utf8')).toBe('requests==2.31.0\npackaging==24.1 # keep comment\n');

    // poetry
    const poetryRoot = await mkdtemp(path.join(os.tmpdir(), 'graft-del-poetry-'));
    await writeFile(path.join(poetryRoot, 'pyproject.toml'), '[tool.poetry]\nname = "app"\n');
    await writeFile(path.join(poetryRoot, 'poetry.lock'), '');
    const { dir: poetryDir } = await makeGraft(poetryRoot, 'pkg-g', { pkg: 'packaging', ecosystem: 'pypi', verified: '24.1' });
    const poetryProject = await Project.open({ root: poetryRoot, adapters: [patchAdapter] });
    await expect(deleteGraft(poetryProject, 'pkg-g', { status: 'obsolete', install: false })).rejects.toMatchObject({
      code: 'delete/unsupported',
    });
    expect(existsSync(poetryDir)).toBe(true);
    expect(wheelVendorApplier.name).toBe('wheel-vendor');
  });

  it('keeps unused imports checked', () => {
    expect(pnpmApplier.name).toBe('pnpm');
    expect(graftApplier.name).toBe('graft');
  });
});
