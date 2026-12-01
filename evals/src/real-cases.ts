import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildGitPatch, gitIn, runHiddenNodeCheck } from './fixtures.js';
import { CLI_BIN, REPO_ROOT } from './runner.js';
import type { EvalCase, EvalWorkspace } from './types.js';

const ANGULAR_TR_REPO = 'https://github.com/erkamyaman/angular-tr.git';
const ANGULAR_TR_COMMIT = '7421917';
const ANGULAR_TR_EXAMPLE = path.join(REPO_ROOT, 'examples/angular-tr/.grafts');

/**
 * Real-world repo-mode fork eval case (issue #4):
 * Clones `erkamyaman/angular-tr` at pinned commit `7421917`, installs `examples/angular-tr/.grafts`,
 * and syncs against real `angular/angular` tag `v22.3.0-next.3` (7 conflicting translated pages +
 * cleanly-merged English sections checked by `check-pages.mjs`).
 */
const realAngularTr: EvalCase = {
  id: 'real-angular-tr',
  title: 'Real repo-mode fork: angular-tr onto angular/angular v22.3.0-next.3 (7 conflicting pages)',
  mechanism: 'fork-repo',
  suite: 'real',
  expectedOutcome: 'agent-repaired',
  graftId: 'angular-tr',
  packageName: 'angular',
  fromVersion: '22.3.0-next.2+e36a63e20e30',
  targetVersion: '22.3.0-next.3',
  standalone: true,
  setup: async (): Promise<EvalWorkspace> => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'graft-eval-real-angular-tr-'));
    const root = path.join(scratchDir, 'angular-tr');

    await mkdir(root, { recursive: true });
    gitIn(root, 'init', '-q');
    gitIn(root, 'remote', 'add', 'origin', ANGULAR_TR_REPO);
    gitIn(root, 'fetch', '--quiet', '--depth=1', 'origin', ANGULAR_TR_COMMIT);
    gitIn(root, 'checkout', '-q', '-b', 'main', 'FETCH_HEAD');

    await cp(ANGULAR_TR_EXAMPLE, path.join(root, '.grafts'), { recursive: true });
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'chore: add angular-tr graft setup for eval');

    const checkScript = path.join(ANGULAR_TR_EXAMPLE, 'angular-tr/check-pages.mjs');

    return {
      root,
      scratchDir,
      testCommand: 'node .grafts/angular-tr/check-pages.mjs',
      protectedTestFiles: ['.grafts/angular-tr/check-pages.mjs'],
      hiddenCheck: async (ws) => {
        try {
          // Run the unmodified reference check-pages.mjs from this repo, never trusting any edited copy.
          execFileSync(process.execPath, [checkScript], { cwd: ws.root, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 });
          return { passed: true, details: [] };
        } catch (err) {
          const e = err as { stderr?: string; stdout?: string; message?: string };
          return {
            passed: false,
            details: [`reference check-pages.mjs failed: ${(e.stderr || e.stdout || e.message || '').trim().slice(-1000)}`],
          };
        }
      },
      dispose: () => rm(scratchDir, { recursive: true, force: true }),
    };
  },
};

/**
 * Real npm registry patch eval case:
 * Patches real published `ms@2.1.1` to trim input and support a `fortnight` (`fn`) unit.
 * In real `ms@2.1.3`, upstream changed the leading numeric capture regex in `parse(str)`,
 * causing an anchor miss that requires a new `>=2.1.3` variant.
 */
const realNpmMsUpgrade: EvalCase = {
  id: 'real-npm-ms-upgrade',
  title: 'Real npm package: ms 2.1.1 -> 2.1.3 (regex/anchor change in parse())',
  mechanism: 'patch',
  suite: 'real',
  expectedOutcome: 'agent-repaired',
  graftId: 'ms-fortnight',
  packageName: 'ms',
  fromVersion: '2.1.1',
  targetVersion: '2.1.3',
  setup: async (): Promise<EvalWorkspace> => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'graft-eval-real-ms-'));
    const root = path.join(scratchDir, 'app');
    await mkdir(path.join(root, '.grafts/ms-fortnight/variants'), { recursive: true });
    await mkdir(path.join(root, 'test'), { recursive: true });

    await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.grafts/.cache/\n.grafts/.report/\n');
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'eval-real-ms',
          private: true,
          type: 'module',
          scripts: { test: 'node --test test/*.test.mjs' },
          dependencies: { ms: '2.1.1' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, '.grafts/config.json'),
      `${JSON.stringify({ mechanisms: { patch: { applier: 'vendor' } } }, null, 2)}\n`,
    );
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    });

    const pristineMs = await readFile(path.join(root, 'node_modules/ms/index.js'), 'utf8');
    const patchedMs = pristineMs
      .replace('  str = String(str);\n  if (str.length > 100) {', '  str = String(str).trim();\n  if (str.length > 100) {')
      .replace('|weeks?|w|years?', '|weeks?|w|fortnights?|fn|years?')
      .replace(
        "    case 'w':\n      return n * w;\n",
        "    case 'w':\n      return n * w;\n    case 'fortnights':\n    case 'fortnight':\n    case 'fn':\n      return n * d * 14;\n",
      );
    await writeFile(
      path.join(root, '.grafts/ms-fortnight/variants/v2.1.1.patch'),
      buildGitPatch([{ file: 'index.js', before: pristineMs, after: patchedMs }]),
    );
    await writeFile(
      path.join(root, '.grafts/ms-fortnight/graft.md'),
      `---
id: ms-fortnight
rootstock: { package: ms, verified: 2.1.1 }
mechanism: patch
variants:
  - range: ">=2.1.1"
    module: ./variants/v2.1.1.patch
status: applied
---
## Why
Scheduling rules accept \`fortnight\` / \`fn\` duration strings and surrounding whitespace.

## Invariants
- \`ms('2 fortnights')\` and \`ms(' 1 fn ')\` return \`2 * 14 * 86400000\` and \`14 * 86400000\` (covered by \`test/ms.test.mjs\`).
- Standard \`ms\` units (\`2 days\`, \`1h\`) and upstream length/ReDoS guards remain intact.

## Where to look
\`parse(str)\` regex and unit \`switch\` statement in \`index.js\`.

## Anchors
The \`parse(str)\` regex and the \`case 'w':\` branch of the unit switch.

## History
- Created against published \`ms@2.1.1\`.
`,
    );
    await writeFile(
      path.join(root, 'test/ms.test.mjs'),
      `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ms = require('ms');

test('ms parses fortnight and fn units with whitespace trimming', () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(ms('2 fortnights'), 28 * day);
  assert.equal(ms(' 1 fn '), 14 * day);
  assert.equal(ms('2 days'), 2 * day);
});
`,
    );

    execFileSync(process.execPath, [CLI_BIN, 'apply', 'ms-fortnight', '--root', root], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [CLI_BIN, 'check', 'ms-fortnight', '--root', root], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    });

    gitIn(root, 'init', '-q');
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'chore: initial real ms eval baseline');

    return {
      root,
      scratchDir,
      testCommand: 'node --test test/*.test.mjs',
      protectedTestFiles: ['test/ms.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('ms/package.json');
const ms = require('ms');
const day = 24 * 60 * 60 * 1000;
assert.equal(pkg.version, '2.1.3');
assert.equal(ms('1 fortnight'), 14 * day);
assert.equal(ms(' 2 fn '), 28 * day);
assert.equal(ms('1h'), 3600000);
assert.equal(ms('a'.repeat(101)), undefined);
`,
        ),
      dispose: () => rm(scratchDir, { recursive: true, force: true }),
    };
  },
};

export const REAL_EVAL_CASES: EvalCase[] = [realAngularTr, realNpmMsUpgrade];
