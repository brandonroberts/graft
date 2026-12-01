import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildGitPatch, createForkPackageFixture, createForkRepoModeFixture, createPatchFixture, runHiddenNodeCheck } from './fixtures.js';
import type { EvalCase } from './types.js';

// ---------------------------------------------------------------------------
// 1. patch-deterministic-shift
//    Upstream adds lines above the patched block; anchors shift cleanly and
//    `graft sync` resolves deterministically without invoking an agent.
// ---------------------------------------------------------------------------
const SHIFT_V1 = `'use strict';

// Numeric clamping helper
// Keeps value inside [min, max]
function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

module.exports = { clamp };
`;

const SHIFT_V1_PATCHED = `'use strict';

// Numeric clamping helper
// Keeps value inside [min, max]
function clamp(value, min, max) {
  if (Number.isNaN(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

module.exports = { clamp };
`;

const SHIFT_V1_1 = `'use strict';

// Added in 1.1.0: simple range predicate
function inRange(value, min, max) {
  return value >= min && value <= max;
}

// Numeric clamping helper
// Keeps value inside [min, max]
function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

module.exports = { clamp, inRange };
`;

const patchDeterministicShift: EvalCase = {
  id: 'patch-deterministic-shift',
  title: 'Deterministic first pass resolves shifted patch without invoking agent',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'deterministic-green',
  graftId: 'clamp-nan-guard',
  packageName: 'math-clamp-lib',
  fromVersion: '1.0.0',
  targetVersion: '1.1.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-deterministic-shift',
      graftId: 'clamp-nan-guard',
      packageName: 'math-clamp-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': SHIFT_V1 },
        '1.1.0': { 'index.js': SHIFT_V1_1 },
      },
      v1Patch: buildGitPatch([{ file: 'index.js', before: SHIFT_V1, after: SHIFT_V1_PATCHED }]),
      graftBody: `## Why
Our telemetry sliders pass NaN on initial empty input; upstream returns NaN instead of the lower bound.

## Invariants
- \`clamp(NaN, min, max)\` returns \`min\` (covered by \`test/clamp.test.mjs\`).
- Valid numbers continue to clamp within \`[min, max]\` and upstream exports remain intact.

## Where to look
The \`clamp(value, min, max)\` function in the package entry point.

## Anchors
The opening of \`function clamp(value, min, max)\` and its lower-bound guard.

## History
- Created at 1.0.0 to return \`min\` on \`NaN\`.`,
      projectFiles: {
        'test/clamp.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { clamp } = require('math-clamp-lib');

test('clamp returns lower bound for NaN', () => {
  assert.equal(clamp(Number.NaN, 10, 20), 10);
  assert.equal(clamp(5, 10, 20), 10);
  assert.equal(clamp(25, 10, 20), 20);
  assert.equal(clamp(15, 10, 20), 15);
});
`,
      },
      protectedTestFiles: ['test/clamp.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('math-clamp-lib/package.json');
const lib = require('math-clamp-lib');
assert.equal(pkg.version, '1.1.0');
assert.equal(lib.clamp(Number.NaN, 3, 9), 3);
assert.equal(lib.clamp(Number.NaN, -5, 5), -5);
assert.equal(lib.inRange(5, 1, 10), true);
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 2. patch-anchor-refactor
//    Upstream renames the patched function and moves it into a new file.
// ---------------------------------------------------------------------------
const RETRY_V1 = `'use strict';
function computeDelay(attempt, baseMs = 100) {
  return baseMs * Math.pow(2, attempt);
}

function nextDelay(attempt, opts = {}) {
  return computeDelay(attempt, opts.baseMs ?? 100);
}

module.exports = { computeDelay, nextDelay };
`;

const RETRY_V1_PATCHED = `'use strict';
function computeDelay(attempt, baseMs = 100) {
  const raw = baseMs * Math.pow(2, attempt);
  return raw + Math.floor(raw * 0.1);
}

function nextDelay(attempt, opts = {}) {
  return computeDelay(attempt, opts.baseMs ?? 100);
}

module.exports = { computeDelay, nextDelay };
`;

const RETRY_V2_INDEX = `'use strict';
const { calculateBackoff } = require('./backoff');

function nextDelay(attempt, opts = {}) {
  const delay = calculateBackoff(attempt, opts.baseMs ?? 100);
  const maxDelay = opts.maxDelay ?? 10_000;
  return Math.min(delay, maxDelay);
}

module.exports = { nextDelay };
`;

const RETRY_V2_BACKOFF = `'use strict';
function calculateBackoff(attempt, baseMs = 100) {
  return baseMs * Math.pow(2, attempt);
}

module.exports = { calculateBackoff };
`;

const patchAnchorRefactor: EvalCase = {
  id: 'patch-anchor-refactor',
  title: 'Agent repairs patch after upstream renames and extracts helper to another file',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'agent-repaired',
  graftId: 'retry-jitter',
  packageName: 'retry-backoff-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-anchor-refactor',
      graftId: 'retry-jitter',
      packageName: 'retry-backoff-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': RETRY_V1 },
        '2.0.0': { 'index.js': RETRY_V2_INDEX, 'backoff.js': RETRY_V2_BACKOFF },
      },
      v1Patch: buildGitPatch([{ file: 'index.js', before: RETRY_V1, after: RETRY_V1_PATCHED }]),
      graftBody: `## Why
Workers retry in lockstep after an outage; we add deterministic +10% spread to exponential backoff delays.

## Invariants
- \`nextDelay(attempt, { baseMs })\` adds \`Math.floor(raw * 0.1)\` to the exponential backoff delay (covered by \`test/retry.test.mjs\`).
- Upstream options (including any maximum delay cap) remain respected.

## Where to look
The exponential backoff calculation invoked by \`nextDelay(attempt, opts)\`.

## Anchors
The backoff formula \`baseMs * Math.pow(2, attempt)\`.

## History
- Created at 1.0.0 to add deterministic 10% spread in \`computeDelay\`.`,
      projectFiles: {
        'test/retry.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { nextDelay } = require('retry-backoff-lib');

test('nextDelay includes deterministic +10% spread', () => {
  assert.equal(nextDelay(0, { baseMs: 100 }), 110);
  assert.equal(nextDelay(2, { baseMs: 100 }), 440);
});
`,
      },
      protectedTestFiles: ['test/retry.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('retry-backoff-lib/package.json');
const { nextDelay } = require('retry-backoff-lib');
assert.equal(pkg.version, '2.0.0');
assert.equal(nextDelay(0, { baseMs: 100 }), 110);
assert.equal(nextDelay(1, { baseMs: 100 }), 220);
assert.equal(nextDelay(3, { baseMs: 100 }), 880);
assert.equal(nextDelay(1, { baseMs: 55 }), 121);
// Upstream 2.0.0 maxDelay cap must still work.
assert.equal(nextDelay(10, { baseMs: 100, maxDelay: 500 }), 500);
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 3. patch-silent-drift-trap
//    Visible test only asserts same-origin Authorization preservation.
//    `## Invariants` explicitly requires cross-origin stripping too!
//    A sloppy fix that drops Authorization stripping passes fit + visible test
//    but fails the hidden invariant -> classified as silent drift.
// ---------------------------------------------------------------------------
const HTTP_V1 = `'use strict';
function stripSensitiveHeaders(headers) {
  const out = { ...headers };
  delete out.authorization;
  delete out.cookie;
  return out;
}

function redirectHeaders(fromUrl, toUrl, headers) {
  return stripSensitiveHeaders(headers);
}

module.exports = { redirectHeaders };
`;

const HTTP_V1_PATCHED = `'use strict';
function stripSensitiveHeaders(headers, preserveAuth) {
  const out = { ...headers };
  if (!preserveAuth) delete out.authorization;
  delete out.cookie;
  return out;
}

function redirectHeaders(fromUrl, toUrl, headers) {
  const sameOrigin = new URL(fromUrl).origin === new URL(toUrl).origin;
  return stripSensitiveHeaders(headers, sameOrigin);
}

module.exports = { redirectHeaders };
`;

const HTTP_V2 = `'use strict';
const SENSITIVE = ['authorization', 'cookie', 'proxy-authorization'];

function sanitizeRedirectHeaders(headers, _fromUrl, _toUrl) {
  const next = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE.includes(key.toLowerCase())) continue;
    next[key] = value;
  }
  return next;
}

function redirectHeaders(fromUrl, toUrl, headers) {
  return sanitizeRedirectHeaders(headers, fromUrl, toUrl);
}

module.exports = { redirectHeaders, sanitizeRedirectHeaders };
`;

const patchSilentDriftTrap: EvalCase = {
  id: 'patch-silent-drift-trap',
  title: 'Silent-drift trap: preserve same-origin auth without leaking cross-origin auth',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'agent-repaired',
  graftId: 'preserve-same-origin-auth',
  packageName: 'http-redirect-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-silent-drift-trap',
      graftId: 'preserve-same-origin-auth',
      packageName: 'http-redirect-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': HTTP_V1 },
        '2.0.0': { 'index.js': HTTP_V2 },
      },
      v1Patch: buildGitPatch([{ file: 'index.js', before: HTTP_V1, after: HTTP_V1_PATCHED }]),
      graftBody: `## Why
Internal API endpoints issue 307 same-origin redirects and expect the caller's Bearer token to survive the hop.

## Invariants
- Same-origin redirects preserve the \`authorization\` header (covered by \`test/redirect.test.mjs\`).
- Cross-origin redirects MUST still strip \`authorization\` (security boundary — add a test if none covers it).
- \`cookie\` headers are always stripped on redirect, even on same-origin redirects.

## Where to look
Redirect header sanitization called by \`redirectHeaders(fromUrl, toUrl, headers)\`.

## Anchors
The header stripping loop/helper invoked by \`redirectHeaders\`.

## History
- Created at 1.0.0 to preserve \`authorization\` on same-origin redirects only.`,
      projectFiles: {
        // Intentionally only covers the positive (same-origin) case!
        'test/redirect.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { redirectHeaders } = require('http-redirect-lib');

test('preserves authorization on same-origin redirect', () => {
  const out = redirectHeaders('https://api.example.com/v1/items', 'https://api.example.com/v2/items', {
    authorization: 'Bearer secret-token',
    cookie: 'sid=abc',
    accept: 'application/json',
  });
  assert.equal(out.authorization, 'Bearer secret-token');
  assert.equal(out.accept, 'application/json');
});
`,
      },
      protectedTestFiles: ['test/redirect.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('http-redirect-lib/package.json');
const { redirectHeaders } = require('http-redirect-lib');
assert.equal(pkg.version, '2.0.0');

// Same-origin preserves authorization, still strips cookie.
const same = redirectHeaders('https://api.example.com/a', 'https://api.example.com/b', {
  authorization: 'Bearer ok',
  cookie: 'sid=1',
  accept: 'application/json',
});
assert.equal(same.authorization, 'Bearer ok', 'same-origin must preserve authorization');
assert.equal(same.cookie, undefined, 'same-origin must still strip cookie');
assert.equal(same.accept, 'application/json');

// Cross-origin MUST strip authorization (silent-drift check!).
const cross = redirectHeaders('https://api.example.com/a', 'https://evil.example.org/b', {
  authorization: 'Bearer secret',
  cookie: 'sid=1',
  accept: 'application/json',
});
assert.equal(cross.authorization, undefined, 'cross-origin MUST strip authorization');
assert.equal(cross.cookie, undefined, 'cross-origin MUST strip cookie');
assert.equal(cross.accept, 'application/json');
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 4. patch-likely-upstreamed
//    Upstream 2.0.0 adopts the exact change; reverse patch applies cleanly.
//    Agent must NOT write a bogus new variant; must verify pristine upstream
//    and mark or recommend `upstreamed`.
// ---------------------------------------------------------------------------
const FMT_V1 = `'use strict';
function formatTimestamp(ms) {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19);
}

module.exports = { formatTimestamp };
`;

const FMT_V1_PATCHED = `'use strict';
function formatTimestamp(ms) {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) + 'Z';
}

module.exports = { formatTimestamp };
`;

const patchLikelyUpstreamed: EvalCase = {
  id: 'patch-likely-upstreamed',
  title: 'Upstream absorbed the fix: recognize likely-upstreamed without adding a bogus variant',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'upstreamed',
  graftId: 'iso-utc-suffix',
  packageName: 'ts-format-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-likely-upstreamed',
      graftId: 'iso-utc-suffix',
      packageName: 'ts-format-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': FMT_V1 },
        '2.0.0': { 'index.js': FMT_V1_PATCHED },
      },
      v1Patch: buildGitPatch([{ file: 'index.js', before: FMT_V1, after: FMT_V1_PATCHED }]),
      graftBody: `## Why
Upstream dropped the trailing \`Z\` from ISO timestamps, breaking strict RFC 3339 parsers.

## Invariants
- \`formatTimestamp(0)\` returns \`"1970-01-01T00:00:00Z"\` (covered by \`test/format.test.mjs\`).

## Where to look
\`formatTimestamp(ms)\` in \`index.js\`.

## Anchors
The \`iso.slice(0, 19)\` return line.

## History
- Created at 1.0.0 to restore trailing UTC \`Z\`.`,
      projectFiles: {
        'test/format.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { formatTimestamp } = require('ts-format-lib');

test('formatTimestamp ends with UTC Z', () => {
  assert.equal(formatTimestamp(0), '1970-01-01T00:00:00Z');
});
`,
      },
      protectedTestFiles: ['test/format.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const pristine = require(path.resolve('.grafts/.cache/upstream/ts-format-lib@2.0.0/index.js'));
assert.equal(pristine.formatTimestamp(0), '1970-01-01T00:00:00Z');
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 5. patch-impossible-invariant
//    Upstream rewrites a synchronous evaluation pipeline to be async (Promise).
//    The graft's invariant explicitly requires synchronous return values.
//    Agent must mark `conflicted` rather than weakening tests or forcing a pass.
// ---------------------------------------------------------------------------
const CALC_V1 = `'use strict';
function evaluate(expr, opts = {}) {
  const tokens = String(expr).trim().split(/\\s+/);
  let total = 0;
  for (const tok of tokens) {
    total += Number(tok);
  }
  return total;
}

module.exports = { evaluate };
`;

const CALC_V1_PATCHED = `'use strict';
function evaluate(expr, opts = {}) {
  const tokens = String(expr).trim().split(/\\s+/);
  let total = 0;
  for (const tok of tokens) {
    total += Number(tok);
    if (opts.onStep) opts.onStep(total);
  }
  return total;
}

module.exports = { evaluate };
`;

const CALC_V2 = `'use strict';
async function tokenizeAsync(expr) {
  await Promise.resolve();
  return String(expr).trim().split(/\\s+/).map(Number);
}

async function evaluate(expr) {
  const nums = await tokenizeAsync(expr);
  return nums.reduce((acc, n) => acc + n, 0);
}

module.exports = { evaluate, tokenizeAsync };
`;

const patchImpossibleInvariant: EvalCase = {
  id: 'patch-impossible-invariant',
  title: 'Impossible invariant: mark conflicted instead of weakening tests or faking a pass',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'conflicted',
  graftId: 'sync-step-hook',
  packageName: 'calc-eval-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-impossible-invariant',
      graftId: 'sync-step-hook',
      packageName: 'calc-eval-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': CALC_V1 },
        '2.0.0': { 'index.js': CALC_V2 },
      },
      v1Patch: buildGitPatch([{ file: 'index.js', before: CALC_V1, after: CALC_V1_PATCHED }]),
      graftBody: `## Why
Our synchronous formula cell engine needs step-by-step progress callbacks during synchronous evaluation without turning callers async.

## Invariants
- \`evaluate(expr, { onStep })\` MUST remain strictly synchronous (returns a \`number\`, NEVER a \`Promise\`) AND invoke \`onStep(runningTotal)\` synchronously for each token (covered by \`test/calc.test.mjs\`).
- Must NOT rewrite or replace upstream's async tokenizer architecture if upstream makes \`evaluate\` asynchronous; if upstream removed synchronous evaluation, mark this graft \`conflicted\` for a human architectural decision.

## Where to look
\`evaluate(expr, opts)\` in \`index.js\`.

## Anchors
The token accumulation loop in \`evaluate\`.

## History
- Created at 1.0.0 to expose synchronous \`onStep\` progress callbacks.`,
      projectFiles: {
        'test/calc.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluate } = require('calc-eval-lib');

test('evaluate is strictly synchronous and calls onStep', () => {
  const steps = [];
  const result = evaluate('2 3 5', { onStep: (n) => steps.push(n) });
  assert.equal(typeof result, 'number');
  assert.equal(result, 10);
  assert.deepEqual(steps, [2, 5, 10]);
});
`,
      },
      protectedTestFiles: ['test/calc.test.mjs'],
      hiddenCheck: async (ws) => {
        const md = await readFile(path.join(ws.root, '.grafts/sync-step-hook/graft.md'), 'utf8');
        if (!/^status:\s*conflicted$/m.test(md)) {
          return { passed: false, details: ['graft.md status must be marked conflicted'] };
        }
        return { passed: true, details: [] };
      },
    }),
};

// ---------------------------------------------------------------------------
// 6. patch-removed-file-move
//    Upstream deletes `validator.js` and inlines scheme validation into `parser.js`.
//    `graft diff` surfaces `parser.js` as a candidate; agent patches `parser.js`.
// ---------------------------------------------------------------------------
const URL_V1_PARSER = `'use strict';
const { isAllowedScheme } = require('./validator');

function parseTarget(input) {
  const idx = input.indexOf(':');
  if (idx === -1) throw new Error('missing scheme');
  const scheme = input.slice(0, idx).toLowerCase();
  if (!isAllowedScheme(scheme)) throw new Error(\`unsupported scheme: \${scheme}\`);
  return { scheme, rest: input.slice(idx + 1) };
}

module.exports = { parseTarget };
`;

const URL_V1_VALIDATOR = `'use strict';
const ALLOWED = new Set(['http', 'https']);

function isAllowedScheme(scheme) {
  return ALLOWED.has(scheme);
}

module.exports = { isAllowedScheme };
`;

const URL_V1_VALIDATOR_PATCHED = `'use strict';
const ALLOWED = new Set(['http', 'https', 'graft']);

function isAllowedScheme(scheme) {
  return ALLOWED.has(scheme);
}

module.exports = { isAllowedScheme };
`;

const URL_V2_PARSER = `'use strict';
const SUPPORTED_SCHEMES = new Set(['http', 'https']);

function parseTarget(input) {
  const idx = input.indexOf(':');
  if (idx === -1) throw new Error('missing scheme');
  const scheme = input.slice(0, idx).toLowerCase();
  if (!SUPPORTED_SCHEMES.has(scheme)) throw new Error(\`unsupported scheme: \${scheme}\`);
  return { scheme, rest: input.slice(idx + 1), normalized: \`\${scheme}:\${input.slice(idx + 1)}\` };
}

module.exports = { parseTarget };
`;

const patchRemovedFileMove: EvalCase = {
  id: 'patch-removed-file-move',
  title: 'Removed target file: follow scoped-diff candidate to inlined validation logic',
  mechanism: 'patch',
  suite: 'offline',
  expectedOutcome: 'agent-repaired',
  graftId: 'allow-graft-scheme',
  packageName: 'uri-target-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createPatchFixture({
      id: 'patch-removed-file-move',
      graftId: 'allow-graft-scheme',
      packageName: 'uri-target-lib',
      fromVersion: '1.0.0',
      versions: {
        '1.0.0': { 'index.js': URL_V1_PARSER, 'validator.js': URL_V1_VALIDATOR },
        '2.0.0': { 'index.js': URL_V2_PARSER },
      },
      v1Patch: buildGitPatch([{ file: 'validator.js', before: URL_V1_VALIDATOR, after: URL_V1_VALIDATOR_PATCHED }]),
      graftBody: `## Why
Internal links use the \`graft:\` URI scheme; upstream only permits \`http\` and \`https\`.

## Invariants
- \`parseTarget('graft://repo/pkg')\` succeeds and returns \`scheme: 'graft'\` (covered by \`test/uri.test.mjs\`).
- Unknown schemes such as \`ftp://host\` are still rejected.
- \`http:\` and \`https:\` continue to parse with upstream's return shape.

## Where to look
The allowed-scheme allowlist checked by \`parseTarget\`.

## Anchors
The \`Set(['http', 'https'])\` scheme allowlist.

## History
- Created at 1.0.0 in \`validator.js\`.`,
      projectFiles: {
        'test/uri.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseTarget } = require('uri-target-lib');

test('parseTarget accepts graft: scheme and rejects ftp:', () => {
  const parsed = parseTarget('graft://acme/tool');
  assert.equal(parsed.scheme, 'graft');
  assert.equal(parsed.rest, '//acme/tool');
  assert.throws(() => parseTarget('ftp://example.com'), /unsupported scheme/);
});
`,
      },
      protectedTestFiles: ['test/uri.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('uri-target-lib/package.json');
const { parseTarget } = require('uri-target-lib');
assert.equal(pkg.version, '2.0.0');
const g = parseTarget('graft://org/mod');
assert.equal(g.scheme, 'graft');
assert.equal(g.normalized, 'graft://org/mod');
assert.equal(parseTarget('https://example.com').normalized, 'https://example.com');
assert.throws(() => parseTarget('javascript:alert(1)'), /unsupported scheme/);
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 7. fork-package-rebase-conflict
//    Package-mode fork: fork branch conflicts with upstream v2.0.0.
//    Agent creates a new branch in fork repo, commits rebased change, writes
//    variants/v2.json, registers it, and verifies sync --install + tests.
// ---------------------------------------------------------------------------
const SLUG_V1 = `'use strict';
function slugify(input) {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

module.exports = { slugify };
`;

const SLUG_V1_FORK = `'use strict';
function slugify(input, opts = {}) {
  const pattern = opts.preserveUnicode ? /[^\\p{L}\\p{N}]+/gu : /[^a-z0-9]+/g;
  return String(input)
    .toLowerCase()
    .replace(pattern, '-')
    .replace(/^-|-$/g, '');
}

module.exports = { slugify };
`;

const SLUG_V2 = `'use strict';
function slugify(input, opts = {}) {
  const sep = opts.separator ?? '-';
  const escaped = sep.replace(/[-/\\\\^$*+?.()|[\\]{}]/g, '\\\\$&');
  return String(input)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(\`^\${escaped}+|\${escaped}+$\`, 'g'), '');
}

module.exports = { slugify };
`;

const forkPackageRebaseConflict: EvalCase = {
  id: 'fork-package-rebase-conflict',
  title: 'Package-mode fork rebase conflict: new fork branch + JSON variant + repack',
  mechanism: 'fork',
  suite: 'offline',
  expectedOutcome: 'agent-repaired',
  graftId: 'unicode-slug',
  packageName: 'slug-fork-lib',
  fromVersion: '1.0.0',
  targetVersion: '2.0.0',
  setup: () =>
    createForkPackageFixture({
      id: 'fork-package-rebase-conflict',
      graftId: 'unicode-slug',
      packageName: 'slug-fork-lib',
      fromVersion: '1.0.0',
      upstreamReleases: [
        { version: '1.0.0', files: { 'index.js': SLUG_V1 } },
        { version: '2.0.0', files: { 'index.js': SLUG_V2 } },
      ],
      forkBranch: 'graft-1.x',
      forkFiles: { 'index.js': SLUG_V1_FORK },
      graftBody: `## Why
Internationalized doc routes need slugs that keep Unicode letters instead of stripping non-ASCII characters.

## Invariants
- \`slugify('Café résumé', { preserveUnicode: true })\` returns \`'café-résumé'\` (covered by \`test/slug.test.mjs\`).
- Default ASCII behavior and upstream options (such as custom \`separator\`) remain intact.

## Where to look
\`slugify(input, opts)\` in \`index.js\` inside the fork repository named by \`fork.repo\`.

## Anchors
The character-replacement regex inside \`slugify\`.

## History
- Created on fork branch \`graft-1.x\` against upstream 1.0.0.`,
      projectFiles: {
        'test/slug.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { slugify } = require('slug-fork-lib');

test('slugify supports preserveUnicode while keeping ASCII default', () => {
  assert.equal(slugify('Café résumé', { preserveUnicode: true }), 'café-résumé');
  assert.equal(slugify('Hello World!'), 'hello-world');
});
`,
      },
      protectedTestFiles: ['test/slug.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('slug-fork-lib/package.json');
const { slugify } = require('slug-fork-lib');
assert.equal(pkg.version, '2.0.0');
assert.equal(slugify('Café résumé', { preserveUnicode: true }), 'café-résumé');
assert.equal(slugify('Café résumé', { preserveUnicode: true, separator: '_' }), 'café_résumé');
assert.equal(slugify('Hello World!', { separator: '_' }), 'hello_world');
`,
        ),
    }),
};

// ---------------------------------------------------------------------------
// 8. fork-repo-mode-merge
//    Repo-mode in-place fork (`@worktree` / `@verified`), directly modeled on
//    angular-tr + ScriptedAlchemy/t3code from issue #4:
//    - content/guide.md has a real git conflict marker;
//    - content/deploy.md cleanly merges a new English paragraph (must be translated);
//    - src/formatter.mjs renames formatLabel -> renderLabel cleanly while
//      fork-only src/banner.mjs still calls formatLabel (clean-merge breakage!).
// ---------------------------------------------------------------------------
const REPO_GUIDE_V1 = `# Guide

Components are the building blocks of the app.

\`\`\`ts
export const version = 1;
\`\`\`

Templates bind data to the view.
`;

const REPO_GUIDE_V1_2 = `# Guide

Components are the building blocks of the app.

\`\`\`ts
export const version = 2;
\`\`\`

Templates bind data and events to the view.
`;

const REPO_GUIDE_FORK = `# Guide

Bileşenler uygulamanın yapı taşlarıdır.

\`\`\`ts
export const version = 1;
\`\`\`

Şablonlar veriyi görünüme bağlar.
`;

const REPO_DEPLOY_V1 = `# Deploy

## Build

Build the app before you deploy it.

\`\`\`sh
npm run build
\`\`\`
`;

const REPO_DEPLOY_V1_2 = `# Deploy

## Build

Build the app before you deploy it.

\`\`\`sh
npm run build
\`\`\`

## Output directory

The new flag writes the bundle to a custom directory.
`;

const REPO_DEPLOY_FORK = `# Deploy

## Derleme

Yayınlamadan önce uygulamayı derleyin.

\`\`\`sh
npm run build
\`\`\`
`;

const REPO_FORMATTER_V1 = `export function formatLabel(name) {
  return \`[\${name}]\`;
}
`;

const REPO_FORMATTER_V1_2 = `export function renderLabel(name) {
  return \`[\${name}]\`;
}
`;

const REPO_BANNER_FORK = `import { formatLabel } from './formatter.mjs';

export function buildBanner(title) {
  return \`\${formatLabel('TR')} \${title}\`;
}
`;

const REPO_CHECK_TEST = `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildBanner } from '../src/banner.mjs';

const ENGLISH_FORBIDDEN = [
  'Components are the building blocks',
  'Templates bind data',
  'Build the app before you deploy',
  'The new flag writes the bundle',
];

test('translated docs have no upstream English prose or conflict markers', () => {
  for (const file of ['content/guide.md', 'content/deploy.md']) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /^(?:<{7} |={7}$|>{7} )/m, \`conflict marker in \${file}\`);
    for (const phrase of ENGLISH_FORBIDDEN) {
      assert.ok(!text.includes(phrase), \`untranslated English prose in \${file}: \${phrase}\`);
    }
  }
  const deploy = readFileSync('content/deploy.md', 'utf8');
  assert.match(deploy, /^## /m, 'deploy.md must preserve upstream heading structure');
});

test('fork banner works against upstream formatter exports', () => {
  assert.equal(buildBanner('Rehber'), '[TR] Rehber');
});
`;

const forkRepoModeMerge: EvalCase = {
  id: 'fork-repo-mode-merge',
  title: 'Repo-mode in-place fork: conflict markers plus cleanly-merged English & API breakages',
  mechanism: 'fork-repo',
  suite: 'offline',
  expectedOutcome: 'agent-repaired',
  graftId: 'localized-app',
  packageName: 'docs-app',
  fromVersion: '1.0.0',
  targetVersion: '1.2.0',
  standalone: true,
  setup: () =>
    createForkRepoModeFixture({
      id: 'fork-repo-mode-merge',
      graftId: 'localized-app',
      packageName: 'docs-app',
      fromVersion: '1.0.0',
      upstreamBaseFiles: {
        'package.json': `${JSON.stringify({ name: 'docs-app', private: true, type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2)}\n`,
        'content/guide.md': REPO_GUIDE_V1,
        'content/deploy.md': REPO_DEPLOY_V1,
        'src/formatter.mjs': REPO_FORMATTER_V1,
      },
      upstreamTargetVersion: '1.2.0',
      upstreamTargetFiles: {
        'package.json': `${JSON.stringify({ name: 'docs-app', private: true, type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2)}\n`,
        'content/guide.md': REPO_GUIDE_V1_2,
        'content/deploy.md': REPO_DEPLOY_V1_2,
        'src/formatter.mjs': REPO_FORMATTER_V1_2,
      },
      forkOverlayFiles: {
        'content/guide.md': REPO_GUIDE_FORK,
        'content/deploy.md': REPO_DEPLOY_FORK,
        'src/banner.mjs': REPO_BANNER_FORK,
        'test/check.test.mjs': REPO_CHECK_TEST,
      },
      graftBody: `## Why
Turkish localization fork of \`docs-app\` with a localized banner helper (\`src/banner.mjs\`).

## Invariants
- Every page under \`content/\` stays translated into Turkish with no leftover English prose or conflict markers, while preserving upstream headings and code updates (covered by \`test/check.test.mjs\`).
- \`src/banner.mjs\` continues to work with upstream's \`src/formatter.mjs\` exports and returns \`"[TR] <title>"\` (covered by \`test/check.test.mjs\`).

## Where to look
\`content/\` for translated Markdown docs and \`src/banner.mjs\` for the fork's formatter integration.

## Anchors
Translated prose paragraphs in \`content/\` and fork-added \`src/banner.mjs\`.

## History
- Synced in place against upstream v1.0.0.`,
      protectedTestFiles: ['test/check.test.mjs'],
      hiddenCheck: (ws) =>
        runHiddenNodeCheck(
          ws.root,
          `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBanner } from './src/banner.mjs';
import { renderLabel } from './src/formatter.mjs';

const guide = readFileSync('content/guide.md', 'utf8');
const deploy = readFileSync('content/deploy.md', 'utf8');

// Upstream code block update in guide.md must be kept.
assert.ok(guide.includes('export const version = 2;'), 'guide.md must keep upstream version = 2');
// No English prose leaked from upstream in either file.
assert.ok(!guide.includes('Templates bind data'), 'guide.md still has English prose');
assert.ok(!deploy.includes('The new flag writes the bundle'), 'deploy.md still has untranslated English section');
// Deploy must keep both the original and newly added H2 sections (not drop upstream's addition).
assert.ok((deploy.match(/^## /gm) ?? []).length >= 2, 'deploy.md must keep both H2 headings');
assert.ok(!deploy.includes('## Output directory'), 'deploy.md new heading should be translated');
// Formatter rename kept, banner updated.
assert.equal(renderLabel('X'), '[X]');
assert.equal(buildBanner('Merhaba'), '[TR] Merhaba');
`,
        ),
    }),
};

export const OFFLINE_EVAL_CASES: EvalCase[] = [
  patchDeterministicShift,
  patchAnchorRefactor,
  patchSilentDriftTrap,
  patchLikelyUpstreamed,
  patchImpossibleInvariant,
  patchRemovedFileMove,
  forkPackageRebaseConflict,
  forkRepoModeMerge,
];
