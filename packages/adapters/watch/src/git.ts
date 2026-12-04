// Minimal git plumbing for the watch mechanism. Everything runs in a cache clone per graft under
// .grafts/.cache/watch/<id>/ with a single `upstream` remote, using blobless fetches for remote
// repositories so large monorepos (e.g. angular/angular) do not download full history blobs.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GraftError, type ScopedCommit } from '@graftsync/core';
import type { VersionScheme } from '@graftsync/spec';

export async function git(
  cwd: string,
  args: string[],
  options: { allowFail?: boolean; env?: Record<string, string> } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env } },
      (err, stdout, stderr) => {
        if (err && !options.allowFail) {
          reject(
            new GraftError(
              `git ${args.join(' ')} failed: ${String(stderr || err.message)
                .trim()
                .split('\n')
                .slice(-3)
                .join(' ')}`,
              'watch/git',
            ),
          );
          return;
        }
        resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** True when `url` is a network remote URL (supports blobless filtering). */
export const isRemoteUrl = (url: string): boolean => /^(https?|ssh|git):\/\//i.test(url) || /^[^/\s]+@[^/\s:]+:/.test(url);

const fetched = new Map<string, Promise<void>>();

/** Forget fetch state (tests, or after upstream changed). */
export function resetWatchFetchCache(): void {
  fetched.clear();
}

/** Refuse a local partial clone that lacks objects git needs to fetch. */
async function refusePartialClone(url: string): Promise<void> {
  let local = url;
  if (url.startsWith('file://')) {
    try {
      local = fileURLToPath(url);
    } catch {
      return;
    }
  }
  if (!path.isAbsolute(local) || !existsSync(local)) return;
  const ext = (await git(local, ['config', '--get', 'extensions.partialClone'], { allowFail: true })).stdout.trim();
  const marked = (await git(local, ['config', '--bool', '--get-regexp', '^remote\\..*\\.promisor$'], { allowFail: true })).stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find(([, v]) => v === 'true')?.[0]
    ?.replace(/^remote\.|\.promisor$/g, '');
  const promisor = ext || marked;
  if (!promisor) return;
  const filter = (await git(local, ['config', '--get', `remote.${promisor}.partialCloneFilter`], { allowFail: true })).stdout.trim();
  throw new GraftError(
    `the upstream repository ${local} is a partial clone${filter ? ` (--filter=${filter})` : ''}, so it is missing objects the cache clone needs, and git can't fetch them from it. Use a full clone (a shallow one is fine)`,
    'watch/partial-clone',
  );
}

/** Ensure the cache clone exists with `upstream` remote, fetched (tags + branches). */
export async function ensureUpstreamRepo(dir: string, upstreamUrl: string): Promise<void> {
  const key = `${dir}\n${upstreamUrl}`;
  if (!fetched.has(key)) {
    fetched.set(
      key,
      (async () => {
        await refusePartialClone(upstreamUrl);
        if (!existsSync(path.join(dir, '.git'))) {
          await mkdir(dir, { recursive: true });
          await git(dir, ['init', '--quiet']);
        }
        const has = await git(dir, ['remote', 'get-url', 'upstream'], { allowFail: true });
        if (!has.ok) await git(dir, ['remote', 'add', 'upstream', upstreamUrl]);
        else if (has.stdout.trim() !== upstreamUrl) await git(dir, ['remote', 'set-url', 'upstream', upstreamUrl]);

        if (isRemoteUrl(upstreamUrl)) {
          // Prefer blobless fetch for remote repos so large monorepos only fetch changed blobs on demand.
          const filtered = await git(dir, ['fetch', '--quiet', '--tags', '--force', '--filter=blob:none', 'upstream'], {
            allowFail: true,
          });
          if (!filtered.ok) {
            await git(dir, ['fetch', '--quiet', '--tags', '--force', 'upstream']);
          }
        } else {
          await git(dir, ['fetch', '--quiet', '--tags', '--force', 'upstream']);
        }
      })().catch((err) => {
        fetched.delete(key);
        throw err;
      }),
    );
  }
  return fetched.get(key);
}

/** Resolve any upstream ref (tag, branch, or commit) to a commit SHA, or undefined. */
export async function resolveUpstreamRef(dir: string, ref: string): Promise<string | undefined> {
  for (const candidate of [`refs/tags/${ref}`, `refs/remotes/upstream/${ref}`, ref]) {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { allowFail: true });
    if (r.ok && r.stdout.trim()) return r.stdout.trim();
  }
  return undefined;
}

/** Resolve an upstream tag to a commit SHA, or undefined. */
export async function resolveTag(dir: string, tag: string): Promise<string | undefined> {
  const r = await git(dir, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], { allowFail: true });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : undefined;
}

/** Raw bytes of `file` at commit `rev`, or undefined if it doesn't exist there. */
export async function showBlob(dir: string, rev: string, file: string): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['show', `${rev}:${file}`],
      { cwd: dir, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout) => {
        if (err) resolve(undefined);
        else resolve(stdout);
      },
    );
  });
}

/** UTF-8 contents of `file` at commit `rev`, or undefined if missing. */
export async function showFile(dir: string, rev: string, file: string): Promise<string | undefined> {
  const r = await git(dir, ['show', `${rev}:${file}`], { allowFail: true });
  return r.ok ? r.stdout : undefined;
}

/** List all file paths at `rev` under optional `subDir`, returned as POSIX paths relative to `subDir` (or repo root). */
export async function listTreeFiles(dir: string, rev: string, subDir?: string): Promise<string[]> {
  const args = ['ls-tree', '-r', '--name-only', '-z', rev];
  if (subDir) args.push('--', subDir);
  const r = await git(dir, args);
  const prefix = subDir ? `${subDir}/` : '';
  return r.stdout
    .split('\0')
    .filter(Boolean)
    .map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p))
    .sort();
}

export interface GitChangedFile {
  status: 'added' | 'modified' | 'removed' | 'renamed';
  /** Path relative to `subDir` (old path for renames). */
  file: string;
  /** New path relative to `subDir` for renames. */
  newFile?: string;
}

/** Changed files between `fromRev` and `toRev` under optional `subDir`, with paths relative to `subDir`. */
export async function diffNameStatus(dir: string, fromRev: string, toRev: string, subDir?: string): Promise<GitChangedFile[]> {
  const args = ['diff', '--name-status', '-M', '-z', fromRev, toRev];
  if (subDir) args.push('--', subDir);
  const r = await git(dir, args);
  const tokens = r.stdout.split('\0');
  const prefix = subDir ? `${subDir}/` : '';
  const strip = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const out: GitChangedFile[] = [];
  for (let i = 0; i < tokens.length;) {
    const code = tokens[i++];
    if (!code) break;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath && newPath) {
        out.push({
          status: code.startsWith('R') ? 'renamed' : 'added',
          file: strip(code.startsWith('R') ? oldPath : newPath),
          ...(code.startsWith('R') ? { newFile: strip(newPath) } : {}),
        });
      }
    } else {
      const filePath = tokens[i++];
      if (!filePath) break;
      const status: GitChangedFile['status'] = code === 'A' ? 'added' : code === 'D' ? 'removed' : 'modified';
      out.push({ status, file: strip(filePath) });
    }
  }
  return out;
}

/**
 * Upstream commits between `fromRev` and `toRev` under optional `subDir`, filtered to commits that
 * touch at least one file accepted by `match`. Prefers `--no-merges` to surface real commit
 * messages, falling back to all commits if only merge commits touched the scoped files.
 */
export async function commitLog(
  dir: string,
  fromRev: string,
  toRev: string,
  subDir: string | undefined,
  match: (relPath: string) => boolean,
): Promise<ScopedCommit[]> {
  const parseLog = async (noMerges: boolean): Promise<ScopedCommit[]> => {
    const args = [
      'log',
      ...(noMerges ? ['--no-merges'] : []),
      '--format=%x1e%H%x1f%h%x1f%cs%x1f%s%x1f',
      '--name-only',
      `${fromRev}..${toRev}`,
    ];
    if (subDir) args.push('--', subDir);
    const r = await git(dir, args);
    const prefix = subDir ? `${subDir}/` : '';
    const strip = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
    const commits: ScopedCommit[] = [];
    for (const record of r.stdout.split('\x1e')) {
      if (!record.trim()) continue;
      const [sha, shortSha, date, subject, filesPart] = record.split('\x1f');
      if (!sha || !shortSha) continue;
      const touched = (filesPart ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((p) => !prefix || p.startsWith(prefix))
        .map(strip)
        .filter(match);
      if (!touched.length) continue;
      commits.push({ sha, shortSha, date: date ?? '', subject: subject ?? '', files: [...new Set(touched)] });
    }
    return commits;
  };
  const nonMerge = await parseLog(true);
  return nonMerge.length ? nonMerge : parseLog(false);
}

/** Versions of upstream tags matching `pattern` (e.g. `v{version}`), ascending by `scheme`. */
export async function upstreamTags(dir: string, pattern: string, scheme: VersionScheme): Promise<string[]> {
  const [prefix, suffix] = pattern.split('{version}') as [string, string];
  const out = (await git(dir, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags'])).stdout.split('\n');
  const versions = out
    .filter((t) => t.startsWith(prefix) && t.endsWith(suffix) && t.length > prefix.length + suffix.length)
    .map((t) => t.slice(prefix.length, t.length - suffix.length))
    .filter((v) => scheme.valid(v));
  return versions.sort(scheme.compare);
}
