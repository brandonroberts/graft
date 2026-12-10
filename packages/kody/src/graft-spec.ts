// Workerd-native Graft intent (`graft.md`) parser, validator, and comment-preserving editor.
// Uses pure-ESM `js-yaml` (zero `node:*` / `require("process")` calls) and `semver` so
// `@brandontroberts/sync-fork` runs cleanly in Kody Cloud (`workerd`).
import { CORE_SCHEMA, EVENT_ID, SCALAR_STYLE, getScalarValue, load, parseEvents, type ScalarEvent, type ScalarStyle } from 'js-yaml';
import semver from 'semver';

export const GRAFT_STATUSES = ['applied', 'conflicted', 'upstreamed', 'obsolete'] as const;
export type GraftStatus = (typeof GRAFT_STATUSES)[number];

export const REQUIRED_SECTIONS = ['Why', 'Invariants', 'Where to look', 'Anchors', 'History'] as const;
export const ECOSYSTEMS = ['npm', 'cargo', 'go', 'pypi'] as const;
export type EcosystemName = (typeof ECOSYSTEMS)[number];
export const DEFAULT_ECOSYSTEM: EcosystemName = 'npm';

const GRAFT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const FENCE = '---';
const SEMVER_OPTS = { includePrerelease: true } as const;

export interface Rootstock {
  package: string;
  ecosystem: string;
  verified: string;
}

export interface VariantRef {
  range: string;
  module: string;
}

export interface ForkConfig {
  repo: string;
  upstream: string;
  tag: string;
  track?: string;
  dir?: string;
  install: 'package' | 'none';
  build?: string;
  timeout?: number;
}

export interface GraftFrontmatter {
  id: string;
  rootstock: Rootstock;
  mechanism: string;
  targets?: string[];
  variants: VariantRef[];
  fork?: ForkConfig;
  status: GraftStatus;
}

export interface Section {
  title: string;
  content: string;
  line: number;
}

export interface Diagnostic {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  path?: string;
}

export interface ParsedGraft {
  frontmatter: GraftFrontmatter;
  body: string;
  sections: Section[];
}

export interface ParseResult {
  graft?: ParsedGraft;
  diagnostics: Diagnostic[];
  ok: boolean;
}

export interface ParseOptions {
  directoryName?: string;
}

export interface VersionScheme {
  name: 'semver';
  example: { version: string; range: string };
  valid(version: string): boolean;
  validRange(range: string): boolean;
  satisfies(version: string, range: string): boolean;
  intersects(a: string, b: string): boolean;
  compare(a: string, b: string): number;
}

export const semverScheme: VersionScheme = {
  name: 'semver',
  example: { version: '4.2.0', range: '>=4.0.0 <5.0.0' },
  valid: (v) => semver.valid(v) !== null,
  validRange: (r) => semver.validRange(r, SEMVER_OPTS) !== null,
  satisfies: (v, r) => semver.satisfies(v, r, SEMVER_OPTS),
  intersects: (a, b) => semver.intersects(a, b, SEMVER_OPTS),
  compare: (a, b) => semver.compare(a, b),
};

export function versionScheme(_ecosystem: string | undefined): VersionScheme {
  return semverScheme;
}

export interface SplitDocument {
  frontmatter: string;
  body: string;
  bodyLine: number;
}

/** Split a `graft.md` file into raw YAML frontmatter and markdown body. */
export function splitFrontmatter(text: string): SplitDocument | null {
  const normalized = text.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== FENCE) return null;
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === FENCE);
  if (close === -1) return null;
  return {
    frontmatter: lines.slice(1, close).join('\n'),
    body: lines.slice(close + 1).join('\n'),
    bodyLine: close + 2,
  };
}

export function joinFrontmatter(frontmatter: string, body: string): string {
  const fm = frontmatter.endsWith('\n') ? frontmatter : `${frontmatter}\n`;
  return `${FENCE}\n${fm}${FENCE}\n${body}`;
}

/** Extract level-2 (`## `) sections from a markdown body, ignoring headings inside code fences. */
export function parseSections(body: string): Section[] {
  const lines = body.split(/\r?\n/);
  const sections: Section[] = [];
  let current: { title: string; line: number; start: number } | null = null;
  let inFence = false;
  const flush = (end: number) => {
    if (!current) return;
    sections.push({
      title: current.title,
      line: current.line,
      content: lines.slice(current.start, end).join('\n').trim(),
    });
  };
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) return;
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && !line.startsWith('###')) {
      flush(i);
      current = { title: m[1]!, line: i + 1, start: i + 1 };
    }
  });
  flush(lines.length);
  return sections;
}

export function findSection(sections: Section[], title: string): Section | undefined {
  const wanted = title.toLowerCase();
  return sections.find((s) => s.title.toLowerCase() === wanted);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isEcosystem(name: string): name is EcosystemName {
  return (ECOSYSTEMS as readonly string[]).includes(name);
}

function validateFrontmatter(raw: unknown, diagnostics: Diagnostic[]): GraftFrontmatter | undefined {
  const fail = (path: string, message: string) => {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/invalid',
      path,
      message: `${path || '(root)'}: ${message}`,
    });
  };
  const before = diagnostics.length;

  if (!isRecord(raw)) {
    fail('', 'frontmatter must be a YAML mapping');
    return undefined;
  }

  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!GRAFT_ID_PATTERN.test(id)) {
    fail('id', 'must be lowercase kebab-case');
  }

  let rootstock: Rootstock | undefined;
  if (!isRecord(raw.rootstock)) {
    fail('rootstock', 'must be an object ({ package, verified })');
  } else {
    const pkg = isNonEmptyString(raw.rootstock.package) ? raw.rootstock.package : '';
    if (!pkg) fail('rootstock.package', 'must be a non-empty string');
    const ecosystem = raw.rootstock.ecosystem === undefined ? DEFAULT_ECOSYSTEM : raw.rootstock.ecosystem;
    if (!isNonEmptyString(ecosystem)) {
      fail('rootstock.ecosystem', 'must be a non-empty string');
    }
    const verified = isNonEmptyString(raw.rootstock.verified) ? raw.rootstock.verified : '';
    if (!verified) fail('rootstock.verified', 'must be a non-empty string');
    if (pkg && isNonEmptyString(ecosystem) && verified) {
      rootstock = { package: pkg, ecosystem, verified };
    }
  }

  const mechanism = isNonEmptyString(raw.mechanism) ? raw.mechanism : '';
  if (!mechanism) {
    fail('mechanism', 'must be a non-empty string');
  }

  let targets: string[] | undefined;
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets) || !raw.targets.every(isNonEmptyString)) {
      fail('targets', 'must be an array of non-empty strings');
    } else {
      targets = raw.targets;
    }
  }

  const variants: VariantRef[] = [];
  if (raw.variants !== undefined) {
    if (!Array.isArray(raw.variants)) {
      fail('variants', 'must be an array');
    } else {
      raw.variants.forEach((entry, i) => {
        if (!isRecord(entry)) {
          fail(`variants.${i}`, 'must be an object ({ range, module })');
          return;
        }
        if (typeof entry.range !== 'string') fail(`variants.${i}.range`, 'must be a string');
        if (!isNonEmptyString(entry.module)) fail(`variants.${i}.module`, 'must be a non-empty string');
        if (typeof entry.range === 'string' && isNonEmptyString(entry.module)) {
          variants.push({ range: entry.range, module: entry.module });
        }
      });
    }
  }

  let fork: ForkConfig | undefined;
  if (raw.fork !== undefined) {
    if (!isRecord(raw.fork)) {
      fail('fork', 'must be an object');
    } else {
      const repo = isNonEmptyString(raw.fork.repo) ? raw.fork.repo : '';
      const upstream = isNonEmptyString(raw.fork.upstream) ? raw.fork.upstream : '';
      const tag = raw.fork.tag === undefined ? 'v{version}' : raw.fork.tag;
      const install = raw.fork.install === undefined ? 'package' : raw.fork.install;
      if (!repo) fail('fork.repo', 'must be a non-empty string');
      if (!upstream) fail('fork.upstream', 'must be a non-empty string');
      if (!isNonEmptyString(tag) || !tag.includes('{version}')) {
        fail('fork.tag', 'must contain {version}');
      }
      if (install !== 'package' && install !== 'none') {
        fail('fork.install', 'must be "package" or "none"');
      }
      if (raw.fork.track !== undefined && !isNonEmptyString(raw.fork.track)) {
        fail('fork.track', 'must be a non-empty string');
      }
      if (raw.fork.dir !== undefined && !isNonEmptyString(raw.fork.dir)) {
        fail('fork.dir', 'must be a non-empty string');
      }
      if (raw.fork.build !== undefined && !isNonEmptyString(raw.fork.build)) {
        fail('fork.build', 'must be a non-empty string');
      }
      if (
        raw.fork.timeout !== undefined &&
        (typeof raw.fork.timeout !== 'number' || !Number.isInteger(raw.fork.timeout) || raw.fork.timeout <= 0)
      ) {
        fail('fork.timeout', 'must be a positive integer');
      }
      if (repo && upstream && isNonEmptyString(tag) && tag.includes('{version}') && (install === 'package' || install === 'none')) {
        fork = {
          repo,
          upstream,
          tag,
          install,
          ...(isNonEmptyString(raw.fork.track) ? { track: raw.fork.track } : {}),
          ...(isNonEmptyString(raw.fork.dir) ? { dir: raw.fork.dir } : {}),
          ...(isNonEmptyString(raw.fork.build) ? { build: raw.fork.build } : {}),
          ...(typeof raw.fork.timeout === 'number' ? { timeout: raw.fork.timeout } : {}),
        };
      }
    }
  }

  const rawStatus = raw.status === undefined ? 'applied' : raw.status;
  const status = (GRAFT_STATUSES as readonly unknown[]).includes(rawStatus) ? (rawStatus as GraftStatus) : undefined;
  if (!status) {
    fail('status', `must be one of ${GRAFT_STATUSES.join(', ')}`);
  }

  if (rootstock && isEcosystem(rootstock.ecosystem) && rootstock.ecosystem !== 'pypi') {
    const scheme = versionScheme(rootstock.ecosystem);
    if (!scheme.valid(rootstock.verified)) {
      fail('rootstock.verified', `must be a valid semver version (e.g. "${scheme.example.version}")`);
    }
    variants.forEach((v, i) => {
      if (!scheme.validRange(v.range)) {
        fail(`variants.${i}.range`, `must be a valid semver range (e.g. "${scheme.example.range}")`);
      }
    });
  }

  if (diagnostics.length > before || !rootstock || !status) return undefined;
  return {
    id,
    rootstock,
    mechanism,
    ...(targets ? { targets } : {}),
    variants,
    ...(fork ? { fork } : {}),
    status,
  };
}

/** Parse and validate a `graft.md` document. Never throws on invalid input. */
export function parseGraft(text: string, options: ParseOptions = {}): ParseResult {
  const diagnostics: Diagnostic[] = [];
  const done = (graft?: ParsedGraft): ParseResult => ({
    graft,
    diagnostics,
    ok: !diagnostics.some((d) => d.severity === 'error'),
  });

  const split = splitFrontmatter(text);
  if (!split) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/missing',
      message: 'graft.md must start with YAML frontmatter delimited by `---` lines',
    });
    return done();
  }

  let raw: unknown;
  try {
    raw = load(split.frontmatter, { schema: CORE_SCHEMA });
  } catch (err) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/yaml',
      message: `frontmatter is not valid YAML: ${(err as Error).message}`,
    });
    return done();
  }

  const fm = validateFrontmatter(raw ?? {}, diagnostics);

  const sections = parseSections(split.body);
  for (const name of REQUIRED_SECTIONS) {
    const section = findSection(sections, name);
    if (!section) {
      diagnostics.push({
        severity: 'error',
        code: 'body/missing-section',
        path: name,
        message: `missing required section "## ${name}"`,
      });
    } else if (!section.content) {
      diagnostics.push({
        severity: 'warning',
        code: 'body/empty-section',
        path: name,
        message: `section "## ${name}" is empty; agents rely on it during sync`,
      });
    }
  }

  if (!fm) return done();

  if (options.directoryName !== undefined && options.directoryName !== fm.id) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/id-mismatch',
      path: 'id',
      message: `id "${fm.id}" must match its directory name "${options.directoryName}"`,
    });
  }

  if (isRecord(raw) && 'oracle' in raw) {
    diagnostics.push({
      severity: 'warning',
      code: 'frontmatter/oracle-ignored',
      path: 'oracle',
      message:
        "`oracle` is no longer used: Graft runs no runtime check, and verifying behavior is the agent's job. " +
        "Move the check into the project's tests (and say how to run it under Invariants), then remove the block.",
    });
  }

  if (!isEcosystem(fm.rootstock.ecosystem)) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/unknown-ecosystem',
      path: 'rootstock.ecosystem',
      message: `unknown ecosystem "${fm.rootstock.ecosystem}" (expected ${ECOSYSTEMS.join(' | ')})`,
    });
  } else if (fm.rootstock.ecosystem !== 'pypi') {
    const scheme = versionScheme(fm.rootstock.ecosystem);
    fm.variants.forEach((a, i) => {
      fm.variants.slice(i + 1).forEach((b, j) => {
        if (scheme.intersects(a.range, b.range)) {
          diagnostics.push({
            severity: 'error',
            code: 'variants/overlap',
            path: `variants.${i}`,
            message: `variant ranges "${a.range}" (variants.${i}) and "${b.range}" (variants.${i + j + 1}) overlap; a version must select exactly one variant`,
          });
        }
      });
    });
    const modules = new Set<string>();
    fm.variants.forEach((v, i) => {
      if (modules.has(v.module)) {
        diagnostics.push({
          severity: 'error',
          code: 'variants/duplicate-module',
          path: `variants.${i}.module`,
          message: `variant module "${v.module}" is listed more than once`,
        });
      }
      modules.add(v.module);
    });
    if (fm.variants.length > 0 && !fm.variants.some((v) => scheme.satisfies(fm.rootstock.verified, v.range))) {
      diagnostics.push({
        severity: 'warning',
        code: 'variants/verified-uncovered',
        path: 'rootstock.verified',
        message: `verified version ${fm.rootstock.verified} is not covered by any variant range`,
      });
    }
  }

  if (fm.mechanism === 'fork' && !fm.fork) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/fork-missing',
      path: 'fork',
      message: 'mechanism "fork" needs a `fork:` block ({ repo, upstream, tag })',
    });
  }
  if (fm.mechanism !== 'watch' && fm.variants.length === 0) {
    diagnostics.push({
      severity: 'error',
      code: 'frontmatter/variants-missing',
      path: 'variants',
      message: `mechanism "${fm.mechanism}" requires at least one entry in \`variants\``,
    });
  }

  return done({ frontmatter: fm, body: split.body, sections });
}

interface ScalarLocation {
  start: number;
  end: number;
  style: ScalarStyle;
}

type WalkFrame =
  | { kind: 'document' }
  | { kind: 'sequence' }
  | { kind: 'mapping'; path: string[]; expectingKey: boolean; currentKey?: string };

function locateScalarPath(source: string, targetPath: readonly string[]): ScalarLocation | undefined {
  const stack: WalkFrame[] = [];
  for (const ev of parseEvents(source, {})) {
    const top = stack.at(-1);
    switch (ev.type) {
      case EVENT_ID.DOCUMENT:
        stack.push({ kind: 'document' });
        break;
      case EVENT_ID.MAPPING: {
        let nextPath: string[] = [];
        if (top?.kind === 'mapping' && !top.expectingKey && top.currentKey !== undefined) {
          nextPath = [...top.path, top.currentKey];
          top.expectingKey = true;
          top.currentKey = undefined;
        }
        stack.push({ kind: 'mapping', path: nextPath, expectingKey: true });
        break;
      }
      case EVENT_ID.SEQUENCE: {
        if (top?.kind === 'mapping' && !top.expectingKey) {
          top.expectingKey = true;
          top.currentKey = undefined;
        }
        stack.push({ kind: 'sequence' });
        break;
      }
      case EVENT_ID.ALIAS: {
        if (top?.kind === 'mapping' && !top.expectingKey) {
          top.expectingKey = true;
          top.currentKey = undefined;
        }
        break;
      }
      case EVENT_ID.SCALAR: {
        const scalar = ev as ScalarEvent;
        if (top?.kind === 'mapping') {
          if (top.expectingKey) {
            top.currentKey = getScalarValue(source, scalar);
            top.expectingKey = false;
          } else {
            const fullPath = [...top.path, top.currentKey!];
            top.expectingKey = true;
            top.currentKey = undefined;
            if (fullPath.length === targetPath.length && fullPath.every((seg, i) => seg === targetPath[i])) {
              const quoted = scalar.style === SCALAR_STYLE.SINGLE_QUOTED || scalar.style === SCALAR_STYLE.DOUBLE_QUOTED;
              return {
                start: quoted ? scalar.valueStart - 1 : scalar.valueStart,
                end: quoted ? scalar.valueEnd + 1 : scalar.valueEnd,
                style: scalar.style,
              };
            }
          }
        }
        break;
      }
      case EVENT_ID.POP:
        stack.pop();
        break;
    }
  }
  return undefined;
}

const PLAIN_SAFE_RE = /^[A-Za-z0-9._+/=-]+$/;
const YAML_CORE_KEYWORDS = new Set(['null', 'Null', 'NULL', '~', 'true', 'True', 'TRUE', 'false', 'False', 'FALSE']);

function formatYamlScalar(value: string, preferredStyle: ScalarStyle): string {
  if (preferredStyle === SCALAR_STYLE.DOUBLE_QUOTED) {
    return JSON.stringify(value);
  }
  if (preferredStyle === SCALAR_STYLE.SINGLE_QUOTED && !value.includes('\n')) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (PLAIN_SAFE_RE.test(value) && !YAML_CORE_KEYWORDS.has(value) && Number.isNaN(Number(value))) {
    return value;
  }
  return JSON.stringify(value);
}

/**
 * Comment- and formatting-preserving editor for `graft.md` frontmatter and `## History`.
 * Edits scalar spans directly via `js-yaml`'s event offsets so hand-written YAML comments,
 * indentation, and flow/block layout survive cloud sync updates verbatim.
 */
export class GraftDocumentEditor {
  private frontmatter: string;
  private body: string;

  constructor(text: string) {
    const split = splitFrontmatter(text);
    if (!split) throw new Error('graft.md has no YAML frontmatter');
    try {
      load(split.frontmatter, { schema: CORE_SCHEMA });
    } catch (err) {
      throw new Error(`invalid frontmatter YAML: ${(err as Error).message}`, { cause: err });
    }
    this.frontmatter = split.frontmatter;
    this.body = split.body;
  }

  private setScalar(path: readonly string[], value: string, insertTopLevelKey?: string): this {
    const loc = locateScalarPath(this.frontmatter, path);
    if (loc) {
      const replacement = formatYamlScalar(value, loc.style);
      const needsLeadingSpace = loc.start === loc.end && loc.start > 0 && this.frontmatter[loc.start - 1] === ':';
      this.frontmatter =
        this.frontmatter.slice(0, loc.start) + (needsLeadingSpace ? ` ${replacement}` : replacement) + this.frontmatter.slice(loc.end);
      return this;
    }
    if (insertTopLevelKey) {
      const sep = this.frontmatter.length === 0 || this.frontmatter.endsWith('\n') ? '' : '\n';
      this.frontmatter = `${this.frontmatter}${sep}${insertTopLevelKey}: ${formatYamlScalar(value, SCALAR_STYLE.PLAIN)}`;
      return this;
    }
    throw new Error(`Cannot update "${path.join('.')}" in graft.md frontmatter: key not found`);
  }

  setStatus(status: string): this {
    return this.setScalar(['status'], status, 'status');
  }

  setVerified(version: string): this {
    return this.setScalar(['rootstock', 'verified'], version);
  }

  /** Append a bullet to the `## History` section, creating it if missing. */
  appendHistory(entry: string, date: string = new Date().toISOString().slice(0, 10)): this {
    const bullet = `- ${date}: ${entry.trim().replace(/\n+/g, ' ')}`;
    const lines = this.body.split('\n');
    let start = -1;
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      if (!inFence && /^##\s+history\s*$/i.test(line.trim())) {
        start = i;
        break;
      }
    }
    if (start === -1) {
      const trimmed = this.body.replace(/\s*$/, '');
      this.body = `${trimmed}\n\n## History\n\n${bullet}\n`;
      return this;
    }
    let end = lines.length;
    inFence = false;
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      if (!inFence && /^#{1,2}\s/.test(line)) {
        end = i;
        break;
      }
    }
    let insertAt = end;
    while (insertAt > start + 1 && lines[insertAt - 1]!.trim() === '') insertAt--;
    const needsBlank = insertAt === start + 1;
    lines.splice(insertAt, 0, ...(needsBlank ? ['', bullet] : [bullet]));
    this.body = lines.join('\n');
    return this;
  }

  toString(): string {
    // Verify the edited frontmatter still parses as valid YAML before returning.
    load(this.frontmatter, { schema: CORE_SCHEMA });
    return joinFrontmatter(this.frontmatter, this.body);
  }
}
