// Workerd-native Graft intent (`graft.md`) parser, validator, version scheme, and
// comment-preserving editor — powered by Graft's freestanding Blood WASM core (`graft_kody.wasm`).
import { callWasmJson } from './wasm-bridge.ts';

export const GRAFT_STATUSES = ['applied', 'conflicted', 'upstreamed', 'obsolete'] as const;
export type GraftStatus = (typeof GRAFT_STATUSES)[number];

export const REQUIRED_SECTIONS = ['Why', 'Invariants', 'Where to look', 'Anchors', 'History'] as const;
export const ECOSYSTEMS = ['npm', 'cargo', 'go', 'pypi'] as const;
export type EcosystemName = (typeof ECOSYSTEMS)[number];
export const DEFAULT_ECOSYSTEM: EcosystemName = 'npm';

const FENCE = '---';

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

function versionOp(op: string, a: string, b?: string): { bool_val?: boolean; cmp_val?: number; str_val?: string } {
  return callWasmJson('graft_version_op', { op, ecosystem: 'npm', a, ...(b !== undefined ? { b } : {}) });
}

export const semverScheme: VersionScheme = {
  name: 'semver',
  example: { version: '4.2.0', range: '>=4.0.0 <5.0.0' },
  valid: (v) => Boolean(versionOp('valid', v).bool_val),
  validRange: (r) => Boolean(versionOp('validRange', r).bool_val),
  satisfies: (v, r) => Boolean(versionOp('satisfies', v, r).bool_val),
  intersects: (a, b) => Boolean(versionOp('intersects', a, b).bool_val),
  compare: (a, b) => versionOp('compare', a, b).cmp_val ?? 0,
};

export function versionScheme(_ecosystem: string | undefined): VersionScheme {
  return semverScheme;
}

export interface SplitDocument {
  frontmatter: string;
  body: string;
  bodyLine: number;
}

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

/** Parse and validate `graft.md` via Blood's freestanding `graft_kody.wasm`. */
export function parseGraft(text: string, options: ParseOptions = {}): ParseResult {
  const res = callWasmJson<ParseResult>('graft_parse_md', {
    text,
    ...(options.directoryName !== undefined ? { directoryName: options.directoryName } : {}),
  });
  return res;
}

/**
 * Comment- and formatting-preserving editor for `graft.md` backed by `graft_kody.wasm`.
 */
export class GraftDocumentEditor {
  private current: string;

  constructor(text: string) {
    const check = callWasmJson<{ ok: boolean; text?: string; error?: string }>('graft_edit_md', { text });
    if (!check.ok) throw new Error(check.error ?? 'invalid graft.md');
    this.current = text;
  }

  setStatus(status: string): this {
    return this.applyEdit({ status });
  }

  setVerified(version: string): this {
    return this.applyEdit({ verified: version });
  }

  addVariant(variant: { range: string; module: string }, rangeUpdates: Map<number, string> = new Map()): this {
    const updates = [...rangeUpdates.entries()].map(([index, range]) => ({ index, range }));
    return this.applyEdit({ addVariant: variant, rangeUpdates: updates });
  }

  appendHistory(entry: string, date: string = new Date().toISOString().slice(0, 10)): this {
    return this.applyEdit({ history: entry, date });
  }

  private applyEdit(patch: Record<string, unknown>): this {
    const res = callWasmJson<{ ok: boolean; text?: string; error?: string }>('graft_edit_md', {
      text: this.current,
      ...patch,
    });
    if (!res.ok || res.text === undefined) throw new Error(res.error ?? 'graft_edit_md failed');
    this.current = res.text;
    return this;
  }

  toString(): string {
    return this.current;
  }
}
