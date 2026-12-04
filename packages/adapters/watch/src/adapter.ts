// The watch mechanism: tracks upstream commits and diffs into a clean-room reimplementation,
// behavioral port, or non-fork local mirror. Nothing is patched in node_modules or installed;
// the graft is standalone and variantless.
//
// Two upstream sources are supported:
// - Git-backed (`watch.upstream` set): fetches the upstream repository (blobless for remotes),
//   filters `watch.dir` with `include`/`exclude` globs, and captures both the commit log and the
//   scoped diff between `rootstock.verified` and the target version/commit.
// - Tarball-backed (`watch.upstream` omitted): diffs pristine published artifacts from
//   `rootstock.ecosystem` (npm, Cargo, Go, PyPI) via `project.upstreamFor(graft)`.
import { existsSync } from 'node:fs';
import { glob, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import {
  GraftError,
  isTrivialVersionHunk,
  renderPatch,
  scopeFileDiff,
  type AgentStart,
  type AnchorReport,
  type AnchorResult,
  type ApplyResult,
  type Graft,
  type GraftContext,
  type MechanismAdapter,
  type Project,
  type ScopedCommit,
  type ScopedDiff,
  type ScopedFileDiff,
} from '@graftsync/core';
import {
  commitLog,
  diffNameStatus,
  ensureUpstreamRepo,
  isRemoteUrl,
  listTreeFiles,
  resolveTag,
  resolveUpstreamRef,
  showBlob,
  showFile,
  upstreamTags,
} from './git.js';
import { createPathMatcher, type PathMatcher } from './glob.js';

export const MECHANISM = 'watch';

interface NormalizedWatchConfig {
  upstream?: string;
  tag: string;
  track?: string;
  dir?: string;
  include?: string[];
  exclude: string[];
  localTargets: string[];
}

const DEFAULT_TAGS = ['latest', 'next', 'rc', 'beta'];

function watchConfig(graft: Graft): NormalizedWatchConfig {
  const raw = graft.frontmatter.watch;
  const dir = raw?.dir?.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') || undefined;
  const include = raw?.include?.length ? raw.include : graft.frontmatter.targets?.length ? graft.frontmatter.targets : undefined;
  return {
    upstream: raw?.upstream,
    tag: raw?.tag ?? 'v{version}',
    track: raw?.track,
    dir,
    include,
    exclude: raw?.exclude ?? [],
    localTargets: raw?.localTargets ?? [],
  };
}

const tagFor = (cfg: NormalizedWatchConfig, version: string) => cfg.tag.replaceAll('{version}', version);

/** Extract commit SHA from semver build metadata (or PEP 440 local version), e.g. `22.3.0+a1b2c3d4e5`. */
const commitOf = (version: string): string | undefined => {
  const build = semver.parse(version)?.build ?? [];
  if (build.length === 1 && /^[0-9a-f]{7,40}$/i.test(build[0]!)) return build[0];
  const m = /\+([0-9a-f]{7,40})$/i.exec(version);
  return m?.[1];
};

const targetLabel = (cfg: NormalizedWatchConfig, version: string) => {
  const sha = commitOf(version);
  return sha ? `commit ${sha}` : tagFor(cfg, version);
};

const inDir = (cfg: NormalizedWatchConfig, file: string) => (cfg.dir ? `${cfg.dir}/${file}` : file);
const repoDir = (project: Project, graft: Graft) => path.join(project.cacheDir, 'watch', graft.id);

/** A git URL as-is; anything else is a local path resolved against the project root. */
const remoteUrl = (project: Project, url: string) =>
  isRemoteUrl(url) || url.startsWith('file://') ? url : path.resolve(project.root, url);

const isBinaryBuffer = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

async function fetchUpstream(project: Project, graft: Graft, cfg: NormalizedWatchConfig): Promise<string> {
  const dir = repoDir(project, graft);
  await ensureUpstreamRepo(dir, remoteUrl(project, cfg.upstream!));
  return dir;
}

async function resolveGitRev(dir: string, graft: Graft, cfg: NormalizedWatchConfig, version: string): Promise<string> {
  const sha = commitOf(version);
  if (sha) {
    const rev = await resolveUpstreamRef(dir, sha);
    if (!rev) throw new GraftError(`graft "${graft.id}": upstream commit "${sha}" not found`, 'watch/no-commit');
    return rev;
  }
  const tag = tagFor(cfg, version);
  const rev = await resolveTag(dir, tag);
  if (!rev) {
    throw new GraftError(
      `graft "${graft.id}": upstream tag "${tag}" not found for ${graft.frontmatter.rootstock.package}@${version}`,
      'watch/no-commit',
    );
  }
  return rev;
}

const HAS_GLOB_META = /[*?[\]{}]/;

async function walkFiles(dir: string, rel = ''): Promise<string[]> {
  const entries = await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.name === '.git') continue;
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walkFiles(dir, child)));
    else if (e.isFile()) out.push(child);
  }
  return out.sort();
}

/** Expand a single `watch.localTargets` pattern or path against `project.root` into existing file paths. */
async function resolveLocalTargetPattern(root: string, pattern: string): Promise<string[]> {
  const norm = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!HAS_GLOB_META.test(norm)) {
    const abs = path.resolve(root, norm);
    const st = await stat(abs).catch(() => undefined);
    if (!st) return [];
    if (st.isFile()) return [norm];
    if (st.isDirectory()) {
      const files = await walkFiles(abs);
      const prefix = norm.replace(/\/+$/, '');
      return files.map((f) => (prefix ? `${prefix}/${f}` : f));
    }
    return [];
  }
  const files: string[] = [];
  for await (const match of glob(norm, { cwd: root })) {
    const posix = match.replaceAll('\\', '/');
    const st = await stat(path.join(root, posix)).catch(() => undefined);
    if (st?.isFile()) files.push(posix);
  }
  return [...new Set(files)].sort();
}

async function checkLocalTargets(project: Project, cfg: NormalizedWatchConfig): Promise<{ anchors: AnchorResult[]; files: string[] }> {
  const anchors: AnchorResult[] = [];
  const allFiles = new Set<string>();
  for (const pattern of cfg.localTargets) {
    const matched = await resolveLocalTargetPattern(project.root, pattern);
    for (const f of matched) allFiles.add(f);
    anchors.push({
      name: `local:${pattern}`,
      file: pattern,
      matched: matched.length > 0,
      ...(matched.length > 0 ? { description: `${matched.length} local file(s)` } : { error: 'no local files match pattern' }),
    });
  }
  return { anchors, files: [...allFiles].sort() };
}

/** Drop manifest files whose only diff hunks are trivial `"version"` bumps. */
function filterTrivialManifestDiff(scoped: ScopedFileDiff): ScopedFileDiff | undefined {
  if (scoped.status !== 'modified' || scoped.hunks.length === 0) return scoped;
  const significant = scoped.hunks.filter((h) => !isTrivialVersionHunk(scoped.file, h));
  if (significant.length === 0) return undefined;
  return { ...scoped, hunks: significant };
}

interface WatchedDiffResult {
  watchedAtTarget: number;
  files: ScopedFileDiff[];
  commits?: ScopedCommit[];
  fromLabel: string;
  toLabel: string;
}

async function computeGitDiff(
  project: Project,
  graft: Graft,
  cfg: NormalizedWatchConfig,
  from: string,
  to: string,
  match: PathMatcher,
): Promise<WatchedDiffResult> {
  const pkg = graft.frontmatter.rootstock.package;
  const dir = await fetchUpstream(project, graft, cfg);
  const fromRev = await resolveGitRev(dir, graft, cfg, from);
  const toRev = await resolveGitRev(dir, graft, cfg, to);
  const targetFiles = (await listTreeFiles(dir, toRev, cfg.dir)).filter(match);
  const changed = await diffNameStatus(dir, fromRev, toRev, cfg.dir);
  const files: ScopedFileDiff[] = [];

  for (const entry of changed) {
    if (entry.status === 'renamed' && entry.newFile) {
      const oldMatches = match(entry.file);
      const newMatches = match(entry.newFile);
      if (!oldMatches && !newMatches) continue;
      const oldBuf = oldMatches ? await showBlob(dir, fromRev, inDir(cfg, entry.file)) : undefined;
      const newBuf = newMatches ? await showBlob(dir, toRev, inDir(cfg, entry.newFile)) : undefined;
      if ((oldBuf && isBinaryBuffer(oldBuf)) || (newBuf && isBinaryBuffer(newBuf))) {
        files.push({
          file: oldMatches ? entry.file : entry.newFile,
          ...(oldMatches && newMatches ? { newFile: entry.newFile } : {}),
          status: oldMatches && newMatches ? 'modified' : newMatches ? 'added' : 'removed',
          totalHunks: 0,
          hunks: [],
          narrowed: false,
        });
        continue;
      }
      const scoped = scopeFileDiff({
        file: oldMatches ? entry.file : entry.newFile,
        ...(oldMatches && newMatches ? { newFile: entry.newFile } : {}),
        oldText: oldBuf?.toString('utf8'),
        newText: newBuf?.toString('utf8'),
        regions: [],
      });
      const kept = filterTrivialManifestDiff(scoped);
      if (kept && (kept.status !== 'unchanged' || kept.newFile)) files.push(kept);
      continue;
    }

    if (!match(entry.file)) continue;
    const oldBuf = entry.status === 'added' ? undefined : await showBlob(dir, fromRev, inDir(cfg, entry.file));
    const newBuf = entry.status === 'removed' ? undefined : await showBlob(dir, toRev, inDir(cfg, entry.file));
    if ((oldBuf && isBinaryBuffer(oldBuf)) || (newBuf && isBinaryBuffer(newBuf))) {
      if (oldBuf && newBuf && oldBuf.equals(newBuf)) continue;
      files.push({
        file: entry.file,
        status: entry.status === 'added' ? 'added' : entry.status === 'removed' ? 'removed' : 'modified',
        totalHunks: 0,
        hunks: [],
        narrowed: false,
      });
      continue;
    }
    const scoped = scopeFileDiff({
      file: entry.file,
      oldText: oldBuf?.toString('utf8'),
      newText: newBuf?.toString('utf8'),
      regions: [],
    });
    const kept = filterTrivialManifestDiff(scoped);
    if (kept && kept.status !== 'unchanged') files.push(kept);
  }

  const commits = files.length ? await commitLog(dir, fromRev, toRev, cfg.dir, match) : [];
  return {
    watchedAtTarget: targetFiles.length,
    files,
    ...(commits.length ? { commits } : {}),
    fromLabel: `${pkg}@${from} (${targetLabel(cfg, from)})`,
    toLabel: `${pkg}@${to} (${targetLabel(cfg, to)})`,
  };
}

async function computeTarballDiff(
  project: Project,
  graft: Graft,
  cfg: NormalizedWatchConfig,
  from: string,
  to: string,
  match: PathMatcher,
): Promise<WatchedDiffResult> {
  const pkg = graft.frontmatter.rootstock.package;
  const upstream = project.upstreamFor(graft);
  const fromRoot = await upstream.resolve(pkg, from);
  const toRoot = await upstream.resolve(pkg, to);
  const fromBase = cfg.dir ? path.join(fromRoot, cfg.dir) : fromRoot;
  const toBase = cfg.dir ? path.join(toRoot, cfg.dir) : toRoot;
  const fromFiles = existsSync(fromBase) ? (await walkFiles(fromBase)).filter(match) : [];
  const toFiles = existsSync(toBase) ? (await walkFiles(toBase)).filter(match) : [];
  const union = [...new Set([...fromFiles, ...toFiles])].sort();
  const fromSet = new Set(fromFiles);
  const toSet = new Set(toFiles);
  const files: ScopedFileDiff[] = [];

  for (const file of union) {
    const oldBuf = fromSet.has(file) ? await readFile(path.join(fromBase, file)) : undefined;
    const newBuf = toSet.has(file) ? await readFile(path.join(toBase, file)) : undefined;
    if (oldBuf && newBuf && oldBuf.equals(newBuf)) continue;
    if ((oldBuf && isBinaryBuffer(oldBuf)) || (newBuf && isBinaryBuffer(newBuf))) {
      files.push({
        file,
        status: !oldBuf ? 'added' : !newBuf ? 'removed' : 'modified',
        totalHunks: 0,
        hunks: [],
        narrowed: false,
      });
      continue;
    }
    const scoped = scopeFileDiff({
      file,
      oldText: oldBuf?.toString('utf8'),
      newText: newBuf?.toString('utf8'),
      regions: [],
    });
    const kept = filterTrivialManifestDiff(scoped);
    if (kept && kept.status !== 'unchanged') files.push(kept);
  }

  return {
    watchedAtTarget: toFiles.length,
    files,
    fromLabel: `${pkg}@${from}`,
    toLabel: `${pkg}@${to}`,
  };
}

function renderWatchPatch(diff: WatchedDiffResult, from: string, to: string): string {
  const header: string[] = [];
  if (diff.commits?.length) {
    header.push(`# Upstream commits (${from} -> ${to}):`);
    for (const c of diff.commits) {
      const touched = c.files?.length ? ` [${c.files.join(', ')}]` : '';
      header.push(`#   ${c.shortSha} ${c.date} ${c.subject}${touched}`);
    }
    header.push('');
  }
  const body = renderPatch(diff.files, { from: diff.fromLabel, to: diff.toLabel });
  return `${header.join('\n')}${body}`;
}

function describeFilter(cfg: NormalizedWatchConfig): string {
  const parts: string[] = [];
  if (cfg.dir) parts.push(`dir=${cfg.dir}`);
  if (cfg.include?.length) parts.push(`include=${cfg.include.join(',')}`);
  if (cfg.exclude.length) parts.push(`exclude=${cfg.exclude.join(',')}`);
  return parts.join(', ') || 'all files';
}

function parseListOption(val: string | boolean | undefined): string[] | undefined {
  if (typeof val !== 'string') return undefined;
  const items = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export function createWatchAdapter(): MechanismAdapter {
  const adapter: MechanismAdapter = {
    name: MECHANISM,
    variantless: true,
    exclusivePerPackage: false,

    standalone: () => true,

    async checkAnchors(ctx: GraftContext, version: string): Promise<AnchorReport> {
      const { project, graft } = ctx;
      const pkg = graft.frontmatter.rootstock.package;
      const verified = graft.frontmatter.rootstock.verified;
      const cfg = watchConfig(graft);
      const local = await checkLocalTargets(project, cfg);
      const report: AnchorReport = {
        graft: graft.id,
        package: pkg,
        version,
        variant: null,
        anchors: [...local.anchors],
        errors: [],
        ok: false,
      };

      // Fast, offline-safe check at the already-verified version: validates graft.md and localTargets.
      if (version === verified) {
        report.ok = report.errors.length === 0 && report.anchors.every((a) => a.matched);
        return report;
      }

      const match = createPathMatcher(cfg.include, cfg.exclude);
      const diff = cfg.upstream
        ? await computeGitDiff(project, graft, cfg, verified, version, match)
        : await computeTarballDiff(project, graft, cfg, verified, version, match);

      if (diff.watchedAtTarget === 0) {
        report.errors.push(
          `no upstream files matched watch filter (${describeFilter(cfg)}) at ${pkg}@${version}; check watch.dir / include / exclude (or targets)`,
        );
      }

      if (diff.files.length === 0) {
        report.anchors.push({
          name: 'upstream:watched',
          file: cfg.dir ?? '.',
          matched: diff.watchedAtTarget > 0,
          description: `0 watched upstream files changed since ${verified} (${diff.watchedAtTarget} watched file(s))`,
          ...(diff.watchedAtTarget > 0 ? {} : { error: 'watch filter matched 0 files upstream' }),
        });
      } else {
        for (const f of diff.files) {
          const display = f.newFile && f.newFile !== f.file ? `${f.file} -> ${f.newFile}` : f.file;
          report.anchors.push({
            name: `upstream:${f.newFile ?? f.file}`,
            file: f.newFile ?? f.file,
            matched: false,
            description: `${f.status} upstream (${verified} → ${version})${f.newFile ? ` (${display})` : ''}`,
            error: `watched upstream file ${f.status}`,
          });
        }
      }

      report.ok = report.errors.length === 0 && report.anchors.every((a) => a.matched);
      return report;
    },

    async apply(ctx: GraftContext, options = {}): Promise<ApplyResult> {
      const { project, graft } = ctx;
      const version = options.version ?? graft.frontmatter.rootstock.verified;
      const cfg = watchConfig(graft);
      const anchors = await adapter.checkAnchors(ctx, version);
      const local = await checkLocalTargets(project, cfg);
      const missed = anchors.anchors.filter((a) => !a.matched);
      const errors = [
        ...anchors.errors,
        ...(missed.length
          ? [
              `${missed.length} watched item(s) need attention (${missed
                .slice(0, 5)
                .map((m) => m.file)
                .join(', ')}${missed.length > 5 ? ', …' : ''})`,
            ]
          : []),
      ];
      return {
        graft: graft.id,
        version,
        variant: null,
        files: local.files.map((file) => ({ file, changed: false })),
        errors,
        ok: anchors.ok,
      };
    },

    async scopeDiff(ctx: GraftContext, from: string, to: string): Promise<ScopedDiff> {
      const { project, graft } = ctx;
      const pkg = graft.frontmatter.rootstock.package;
      const cfg = watchConfig(graft);
      const match = createPathMatcher(cfg.include, cfg.exclude);
      const diff = cfg.upstream
        ? await computeGitDiff(project, graft, cfg, from, to, match)
        : await computeTarballDiff(project, graft, cfg, from, to, match);
      return {
        graft: graft.id,
        package: pkg,
        from,
        to,
        files: diff.files,
        ...(diff.commits?.length ? { commits: diff.commits } : {}),
        patch: renderWatchPatch(diff, from, to),
      };
    },

    async prepareAgent(ctx: GraftContext, version: string): Promise<AgentStart | undefined> {
      const { graft } = ctx;
      const pkg = graft.frontmatter.rootstock.package;
      const verified = graft.frontmatter.rootstock.verified;
      const cfg = watchConfig(graft);
      const source = cfg.upstream
        ? `upstream git ${cfg.dir ? `\`${cfg.dir}\` ` : ''}(${targetLabel(cfg, verified)} → ${targetLabel(cfg, version)})`
        : `pristine ${pkg} (${verified} → ${version})`;
      const targetsNote = cfg.localTargets.length ? ` into local targets (${cfg.localTargets.map((t) => `\`${t}\``).join(', ')})` : '';
      return {
        description: `watched upstream changes in ${source}; review \`.grafts/${graft.id}/graft.md\` and \`.grafts/.report/${graft.id}/diff.patch\``,
        next:
          `read \`.grafts/${graft.id}/graft.md\` (Why, Invariants, Where to look mapping and non-goals) and \`.grafts/.report/${graft.id}/diff.patch\`, ` +
          `classify each upstream change as **port** or **skip (out of scope)**, port applicable fixes with regression tests${targetsNote}, ` +
          `verify every Invariant with the project's own tests, then record the review with ` +
          `\`graft mark ${graft.id} --verified ${version} --history "…"\` and re-run \`graft sync --version ${version} --id ${graft.id}\`. Do not write a variant.`,
      };
    },

    async newerVersion(ctx: GraftContext, options?: { tags?: string[] }) {
      const { project, graft } = ctx;
      const cfg = watchConfig(graft);
      const pkg = graft.frontmatter.rootstock.package;
      const verified = graft.frontmatter.rootstock.verified;
      const scheme = project.schemeFor(graft);
      const requestedTags = options?.tags?.length ? options.tags : DEFAULT_TAGS;

      if (!cfg.upstream) {
        const { distTags } = await project.upstreamFor(graft).versions(pkg);
        let candidate: { version: string; tag: string } | undefined;
        for (const tag of requestedTags) {
          const v = distTags[tag];
          if (!v || !scheme.valid(v) || scheme.compare(v, verified) <= 0) continue;
          if (!candidate || scheme.compare(v, candidate.version) > 0) candidate = { version: v, tag };
        }
        return candidate;
      }

      const dir = await fetchUpstream(project, graft, cfg);
      const verifiedRev = await resolveGitRev(dir, graft, cfg, verified).catch(() => undefined);

      if (cfg.track) {
        const tip = await resolveUpstreamRef(dir, cfg.track);
        if (!tip || tip === verifiedRev) return undefined;
        const pkgJson =
          (cfg.dir ? await showFile(dir, tip, inDir(cfg, 'package.json')).catch(() => undefined) : undefined) ??
          (await showFile(dir, tip, 'package.json').catch(() => undefined));
        let pkgVersion: unknown;
        if (pkgJson) {
          try {
            pkgVersion = (JSON.parse(pkgJson) as { version?: unknown } | null)?.version;
          } catch {
            pkgVersion = undefined;
          }
        }
        let version = typeof pkgVersion === 'string' && scheme.valid(pkgVersion) ? pkgVersion : undefined;
        version ??= (await upstreamTags(dir, cfg.tag, scheme)).at(-1) ?? verified.replace(/\+[0-9a-f]+$/i, '');
        return { version: `${version}+${tip.slice(0, 12)}`, tag: `branch ${cfg.track}` };
      }

      const stableOnly = requestedTags.every((t) => t === 'latest');
      const allowCanary = requestedTags.some((t) => /canary|nightly|snapshot|dev/i.test(t));
      const newer = (await upstreamTags(dir, cfg.tag, scheme)).filter((v) => {
        if (scheme.compare(v, verified) <= 0) return false;
        if (stableOnly && scheme.isPrerelease(v)) return false;
        if (!allowCanary && scheme.isPrerelease(v) && /\b(canary|nightly|snapshot|dev)\b/i.test(v)) return false;
        return true;
      });
      const version = newer.at(-1);
      return version ? { version, tag: tagFor(cfg, version) } : undefined;
    },

    async unconfigure(ctx: GraftContext) {
      await rm(repoDir(ctx.project, ctx.graft), { recursive: true, force: true });
      return { files: [], reinstall: false };
    },

    scaffoldFrontmatter({ options }) {
      const str = (k: string) => (typeof options[k] === 'string' ? (options[k] as string) : undefined);
      const upstream = str('upstream');
      const tag = str('tag');
      const track = str('track');
      const dir = str('dir');
      const include = parseListOption(options.include);
      const exclude = parseListOption(options.exclude);
      const localTargets = parseListOption(options.localTargets);
      const watch: Record<string, unknown> = {};
      if (upstream) watch.upstream = upstream;
      if (tag) watch.tag = tag;
      else if (upstream && !track) watch.tag = 'v{version}';
      if (track) watch.track = track;
      if (dir) watch.dir = dir;
      if (include) watch.include = include;
      if (exclude) watch.exclude = exclude;
      if (localTargets) watch.localTargets = localTargets;
      return Object.keys(watch).length ? { watch } : {};
    },
  };
  return adapter;
}

export const watchAdapter = createWatchAdapter();
