#!/usr/bin/env node
// Builds the standalone, zero-dependency distribution tree pushed to the `latest` branch
// (and tagged with its UTC timestamp). Everything needed to run the native Blood `graft` CLI,
// install the `graft-sync` skill, and invoke the GitHub Action lives in this tree.
//
//   node tools/release/build-dist.mjs [--out .dist-branch] [--timestamp YYYYMMDDTHHMMSSZ] [--commit <sha>]
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageReadme } from '../package-readme/package-readme.mjs';

const TIMESTAMP_RE = /^\d{8}T\d{6}Z$/;

const CLI_META = {
  name: '@graftsync/cli',
  description: 'Agent-first tooling for keeping local modifications to upstream software in sync',
  license: 'MIT',
  homepage: 'https://github.com/brandonroberts/graft#readme',
  bugs: 'https://github.com/brandonroberts/graft/issues',
  keywords: ['graft', 'patch', 'patches', 'fork', 'upstream', 'agent', 'blood'],
  engines: {
    node: '^22.22.2 || ^24.15.0 || >=26.0.0',
    bun: '>=1.4.0',
  },
};

const BIN_LAUNCHER = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const pkgVersion = (() => {
  try {
    return JSON.parse(readFileSync(path.resolve(dir, '../package.json'), 'utf8')).version ?? '';
  } catch {
    return '';
  }
})();

const nativeBin = path.join(dir, process.platform === 'win32' ? 'graft.exe' : 'graft');
const result = spawnSync(nativeBin, process.argv.slice(2), {
  stdio: 'inherit',
  env: pkgVersion ? { ...process.env, GRAFT_VERSION: process.env.GRAFT_VERSION || pkgVersion } : process.env,
});
if (result.error) {
  console.error(\`graft: failed to launch native binary \${nativeBin}: \${result.error.message}\`);
  process.exit(2);
}
process.exit(result.status ?? (result.signal ? 1 : 0));
`;

/** Format a Date as a compact UTC timestamp suitable for git tags and semver prereleases (YYYYMMDDTHHMMSSZ). */
export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** True when `ts` matches YYYYMMDDTHHMMSSZ. */
export function isValidTimestamp(ts) {
  return typeof ts === 'string' && TIMESTAMP_RE.test(ts);
}

function headCommit(root) {
  try {
    return (
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Package the compiled native Blood `graft` binary (+ thin zero-dependency `dist/bin.js` launcher
 * and freestanding WASM artifact) alongside the GitHub Action, skill, plugin metadata, LICENSE,
 * and link-rewritten README into `outDir` so the directory can be committed directly to the
 * `latest` distribution branch.
 */
export async function buildDist({ root, outDir, timestamp = formatTimestamp(), commit = headCommit(root) }) {
  if (!isValidTimestamp(timestamp)) {
    throw new Error(`invalid timestamp "${timestamp}": expected YYYYMMDDTHHMMSSZ (UTC)`);
  }
  const nativeSrc = path.join(root, process.platform === 'win32' ? 'dist/graft.exe' : 'dist/graft');
  if (!existsSync(nativeSrc)) {
    throw new Error(`built native CLI not found at ${nativeSrc}; run \`pnpm build\` first`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, 'dist'), { recursive: true });

  const nativeName = process.platform === 'win32' ? 'graft.exe' : 'graft';
  const nativeDest = path.join(outDir, 'dist', nativeName);
  cpSync(nativeSrc, nativeDest);
  chmodSync(nativeDest, 0o755);

  const wasmSrc = path.join(root, 'packages/kody/wasm/graft_kody.wasm');
  if (existsSync(wasmSrc)) {
    cpSync(wasmSrc, path.join(outDir, 'dist/graft_kody.wasm'));
  }

  const binPath = path.join(outDir, 'dist/bin.js');
  writeFileSync(binPath, BIN_LAUNCHER, 'utf8');
  chmodSync(binPath, 0o755);

  // Ship SKILL.md next to dist/graft (for `graft init --agent`), under packages/skill/ (for packages/action),
  // and under skills/graft-sync/ (for `npx skills add`).
  const skillSrc = path.join(root, 'packages/skill/SKILL.md');
  const skillContent = readFileSync(skillSrc, 'utf8');
  for (const rel of ['dist/SKILL.md', 'packages/skill/SKILL.md', 'skills/graft-sync/SKILL.md']) {
    const dest = path.join(outDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, skillContent, 'utf8');
  }

  const version = `0.0.0-${timestamp}`;
  const graftDist = {
    timestamp,
    sourceCommit: commit ?? null,
  };

  // Ship the GitHub Action (plain ESM .mjs, no tests), stamped with the same UTC timestamp.
  const actionOut = path.join(outDir, 'packages/action');
  mkdirSync(actionOut, { recursive: true });
  for (const file of ['action.yml', 'README.md']) {
    cpSync(path.join(root, 'packages/action', file), path.join(actionOut, file));
  }
  const actionPkg = JSON.parse(readFileSync(path.join(root, 'packages/action/package.json'), 'utf8'));
  writeFileSync(path.join(actionOut, 'package.json'), `${JSON.stringify({ ...actionPkg, version, graftDist }, null, 2)}\n`, 'utf8');
  cpSync(path.join(root, 'packages/action/src'), path.join(actionOut, 'src'), { recursive: true });

  // Ship Claude Code plugin manifests and LICENSE.
  cpSync(path.join(root, '.claude-plugin'), path.join(outDir, '.claude-plugin'), { recursive: true });
  cpSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));

  // Rewrite relative README links to the source commit (or main if git metadata is unavailable).
  const ref = commit ?? 'main';
  writeFileSync(
    path.join(outDir, 'README.md'),
    packageReadme(readFileSync(path.join(root, 'README.md'), 'utf8'), { root, ref, imageRef: ref }),
    'utf8',
  );

  // Root package.json for branch-based installation (`github:brandonroberts/graft#latest` or `#<timestamp>`).
  const distPkg = {
    name: CLI_META.name,
    version,
    description: CLI_META.description,
    type: 'module',
    license: CLI_META.license,
    repository: {
      type: 'git',
      url: 'git+https://github.com/brandonroberts/graft.git',
    },
    homepage: CLI_META.homepage,
    bugs: CLI_META.bugs,
    keywords: CLI_META.keywords,
    engines: CLI_META.engines,
    bin: {
      graft: './dist/bin.js',
    },
    files: ['dist', 'packages/action', 'packages/skill', 'skills', '.claude-plugin', 'LICENSE', 'README.md'],
    graftDist,
  };
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(distPkg, null, 2)}\n`, 'utf8');

  return {
    outDir,
    version,
    timestamp,
    sourceCommit: commit ?? null,
    bundleBytes: statSync(nativeDest).size,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' || arg === '--timestamp' || arg === '--commit') {
      const value = argv[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      opts[arg.slice(2)] = value;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const args = parseCliArgs(process.argv.slice(2));
  const outDir = path.resolve(root, args.out ?? '.dist-branch');
  const result = await buildDist({ root, outDir, timestamp: args.timestamp, commit: args.commit });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const kb = (result.bundleBytes / 1024).toFixed(1);
    console.log(`built ${result.version} (${kb} KB) in ${path.relative(root, result.outDir) || result.outDir}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
