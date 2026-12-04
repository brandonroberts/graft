import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs module without type declarations
import {
  detectInstallCommand,
  detectResetCommand,
  formatIssueTitle,
  formatTitle,
  parseInputs,
  renderPrBody,
  resolveGraftCommand,
  runAction,
  sh,
} from '../src/sync-action.mjs';

const FAKE_GRAFT = path.join(import.meta.dirname, 'fake-graft.mjs');

type Scenario = {
  outdated: unknown[];
  sync: Record<string, string>;
  issues?: { title: string; url: string; body?: string }[];
  check?: 'ok' | 'fail' | 'error';
  refusePr?: 'actions' | 'other';
  noUpstream?: boolean;
  prs?: { head: string; url: string }[];
  changeUpstream?: boolean;
};

function setup(scenario: Scenario) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'graft-action-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'calls.log');
  const scenarioFile = path.join(root, 'scenario.json');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  writeFileSync(log, '');
  mkdirSync(bin);
  // Fake gh: records calls, returns URLs.
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs');
const s = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
const args = process.argv.slice(2);
const bodyIdx = args.indexOf('--body-file');
fs.appendFileSync(process.env.FAKE_LOG, 'gh ' + JSON.stringify(args) + '\\n');
if (bodyIdx !== -1) fs.appendFileSync(process.env.FAKE_LOG, 'BODY ' + JSON.stringify(fs.readFileSync(args[bodyIdx + 1], 'utf8')) + '\\n');
if (args[0] === 'pr' && args[1] === 'create' && s.refusePr === 'actions') { console.error('pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)'); process.exit(1); }
if (args[0] === 'pr' && args[1] === 'create' && s.refusePr === 'other') { console.error('pull request create failed: GraphQL: Head sha cannot be blank'); process.exit(1); }
const prsFile = process.env.FAKE_SCENARIO + '.prs';
const prs = fs.existsSync(prsFile) ? JSON.parse(fs.readFileSync(prsFile, 'utf8')) : s.prs || [];
if (args[0] === 'pr' && args[1] === 'list') console.log(JSON.stringify(prs.filter((p) => p.head === args[args.indexOf('--head') + 1]).map((p) => ({ url: p.url }))));
if (args[0] === 'pr' && args[1] === 'create') {
  const url = 'https://github.com/o/r/pull/' + (fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('pr\\",\\"create').length - 1);
  fs.writeFileSync(prsFile, JSON.stringify([...prs, { head: args[args.indexOf('--head') + 1], url }]));
  console.log(url);
}
if (args[0] === 'issue' && args[1] === 'list') console.log(JSON.stringify(s.issues || []));
if (args[0] === 'issue' && args[1] === 'create') console.log('https://github.com/o/r/issues/7');
`,
  );
  chmodSync(path.join(bin, 'gh'), 0o755);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, work);
  writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'app' }));
  writeFileSync(path.join(work, '.gitignore'), '.grafts/.report/\n');
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  git(work, 'push', '-q', '-u', 'origin', 'main');

  const outputs: Record<string, string> = {};
  let summary = '';
  const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_SCENARIO: scenarioFile, FAKE_LOG: log };
  let streamed = '';
  const run = (inputs: Record<string, string> = {}) =>
    runAction(parseInputs({ 'graft-command': `node ${FAKE_GRAFT}`, 'install-command': 'true', ...inputs }), {
      streamSync: (chunk: string) => (streamed += chunk),
      cwd: work,
      sh: (cmd: string, opts: { env?: Record<string, string> } = {}) => sh(cmd, { ...opts, env: { ...env, ...opts.env } }),
      log: () => {},
      writeOutput: (k: string, v: string) => (outputs[k] = v),
      writeSummary: (md: string) => (summary += md),
      tmpDir: path.join(root, 'tmp'),
      actionPath: path.join(import.meta.dirname, '..'),
      env: { GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: 'https://github.com' },
    });
  const calls = () => readFileSync(log, 'utf8');
  const remoteBranches = () => git(work, 'ls-remote', '--heads', 'origin').trim();
  const setScenario = (next: Scenario) => writeFileSync(scenarioFile, JSON.stringify(next));
  return {
    work,
    run,
    calls,
    outputs,
    summary: () => summary,
    streamed: () => streamed,
    remoteBranches,
    setScenario,
    git: (...a: string[]) => git(work, ...a),
  };
}

const entry = (pkg: string, version: string) => ({
  package: pkg,
  grafts: [`${pkg}-graft`],
  verified: '1.0.0',
  distTags: { latest: version },
  candidate: { version, tag: 'latest' },
});

describe('graft GitHub Action', () => {
  it('opens a PR when the deterministic first pass is green, and skips up-to-date packages', async () => {
    const t = setup({
      outdated: [entry('lib', '1.1.0'), { package: 'other', grafts: ['o'], verified: '2.0.0', distTags: {} }],
      sync: { lib: 'green' },
    });
    const { results, failed } = await t.run({ labels: 'deps', 'on-unchanged': 'pr' });
    expect(failed).toBe(false);
    expect(results.find((r: any) => r.package === 'lib')).toMatchObject({
      outcome: 'pr',
      pullRequest: 'https://github.com/o/r/pull/1',
      branch: 'graft/sync-lib-1.1.0',
    });
    expect(results.find((r: any) => r.package === 'other')).toMatchObject({ outcome: 'up-to-date' });
    expect(t.calls()).toMatch(/graft sync --json --version 1\.1\.0 --package lib --install/);
    const create = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"create"'))!;
    expect(create).toContain('"--label","deps"');
    expect(create).not.toContain('--draft');
    expect(t.remoteBranches()).toContain('refs/heads/graft/sync-lib-1.1.0');
    expect(t.git('show', 'origin/graft/sync-lib-1.1.0:.grafts/lib-graft/graft.md')).toContain('verified: 1.1.0');
    expect(t.git('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(JSON.parse(t.outputs['pull-requests']!)).toEqual(['https://github.com/o/r/pull/1']);
    expect(t.summary()).toContain('| lib | 1.0.0 → 1.1.0 | ✅ pr |');
    // graft sync's stderr (progress, an upgrade command's output) is shown in a log group; stdout stays the report.
    expect(t.streamed()).toMatch(
      /^::group::node .* sync --json --version '1\.1\.0' --package 'lib' --install\ngraft: upgrading lib to 1\.1\.0\n::endgroup::\n$/,
    );
  });

  it('opens an issue (once) when grafts need an agent and none is configured', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const first = await t.run();
    expect(first.results[0]).toMatchObject({ outcome: 'issue', issue: 'https://github.com/o/r/issues/7' });
    expect(t.calls()).toContain('anchors: lib/index.js#1 missed');
    expect(t.remoteBranches()).not.toContain('graft/sync-lib');

    const again = setup({
      outdated: [entry('lib', '2.0.0')],
      sync: { lib: 'needs-agent' },
      issues: [{ title: 'graft: sync lib to 2.0.0 (needs attention)', url: 'https://github.com/o/r/issues/7' }],
    });
    const second = await again.run();
    expect(second.results[0]).toMatchObject({ outcome: 'skipped-existing', issue: 'https://github.com/o/r/issues/7' });
    expect(again.calls()).not.toContain('"issue","create"');
  });

  it('hands off to the agent, re-verifies its work, and uses its PR description', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const agent = `test -f "$GRAFT_PROMPT_FILE" && test -n "$GRAFT_COMMAND" && test -f "$GRAFT_SKILL_PATH" && grep -q "Do NOT commit" "$GRAFT_PROMPT_FILE" && touch .agent-fixed && printf '## Graft sync: lib 1.0.0 → 2.0.0\\nAgent wrote a v2 variant.' > "$GRAFT_PR_BODY_FILE"`;
    const { results } = await t.run({ 'agent-command': agent });
    expect(results[0]).toMatchObject({ outcome: 'pr', agent: true, agentExitCode: 0, syncExitCode: 0 });
    expect(t.calls().match(/graft sync --json/g)).toHaveLength(2); // before and after the agent
    expect(t.calls()).toContain('Agent wrote a v2 variant.');
    expect(t.git('show', '--stat', 'origin/graft/sync-lib-2.0.0')).toContain('.agent-fixed');
  });

  it('opens a draft PR when the agent made changes but grafts still fail', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const { results } = await t.run({ 'agent-command': 'echo partial > notes.txt; exit 3' });
    expect(results[0]).toMatchObject({ outcome: 'draft-pr', agentExitCode: 3 });
    expect(results[0].reasons.join('\n')).toMatch(/agent command exited 3/);
    expect(
      t
        .calls()
        .split('\n')
        .find((l) => l.includes('"pr","create"')),
    ).toContain('--draft');
  });

  const repoEntry = (version: string) => ({
    package: 'docs',
    grafts: ['tr'],
    verified: '1.0.0',
    distTags: {},
    candidate: { version, tag: `v${version}` },
    standalone: true,
  });

  it("repo mode: adopts Graft's rebased result into the PR branch, with no install", async () => {
    const t = setup({ outdated: [repoEntry('1.1.0')], sync: { tr: 'repo-green' } });
    const { results, failed } = await t.run({ 'install-command': 'echo REINSTALL >> "$FAKE_LOG"' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', branch: 'graft/sync-docs-1.1.0' });
    expect(t.calls()).toMatch(/graft sync --json --version 1\.1\.0 --id tr\n/);
    expect(t.calls()).not.toContain('REINSTALL');
    expect(t.git('show', 'origin/graft/sync-docs-1.1.0:content/page.md')).toBe('çevrildi 1.1.0\n');
    expect(t.git('show', 'origin/graft/sync-docs-1.1.0:.grafts/tr/graft.md')).toContain('verified: 1.1.0');
    expect(t.calls()).toContain('this branch is the fork rebased onto it');
    // A merge of the upstream commit the result sits on, with the result's tree: the fork keeps
    // upstream in its history. (Here the fork's main is behind upstream: still a merge, not a fast-forward.)
    const pr = 'origin/graft/sync-docs-1.1.0';
    const upstream = t.git('rev-parse', 'refs/fake-upstream/1.1.0').trim();
    expect(t.git('rev-list', '--parents', '-n1', pr).trim().split(' ').slice(1)).toEqual([t.git('rev-parse', 'main').trim(), upstream]);
    expect(t.git('rev-parse', `${pr}^{tree}`)).toBe(t.git('rev-parse', 'graft/tr/1.1.0^{tree}'));
  });

  it('repo mode: a fork that has diverged from upstream gets a real merge commit (#22)', async () => {
    const t = setup({ outdated: [repoEntry('1.1.0')], sync: { tr: 'repo-green' } });
    writeFileSync(path.join(t.work, 'fork.txt'), 'fork work\n');
    t.git('add', '-A');
    t.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fork work');
    t.git('push', '-q', 'origin', 'main');
    const { results } = await t.run();
    expect(results[0]).toMatchObject({ outcome: 'pr' });
    const pr = 'origin/graft/sync-docs-1.1.0';
    const upstream = t.git('rev-parse', 'refs/fake-upstream/1.1.0').trim();
    expect(t.git('rev-list', '--parents', '-n1', pr).trim().split(' ').slice(1)).toEqual([t.git('rev-parse', 'main').trim(), upstream]);
    // Upstream is now in the fork's history: a later `git merge upstream` has nothing to replay.
    expect(t.git('merge-base', pr, upstream).trim()).toBe(upstream);
    expect(t.git('show', `${pr}:upstream.txt`)).toBe('upstream 1.1.0\n');
  });

  it('repo mode: a result without an upstream commit is adopted as a plain commit, as before', async () => {
    const t = setup({ outdated: [repoEntry('1.1.0')], sync: { tr: 'repo-green' }, noUpstream: true });
    const { results } = await t.run();
    expect(results[0]).toMatchObject({ outcome: 'pr' });
    expect(t.git('rev-list', '--parents', '-n1', 'origin/graft/sync-docs-1.1.0').trim().split(' ')).toHaveLength(2);
  });

  it("repo mode: without an agent, opens a draft PR holding git's merge with conflict markers", async () => {
    const t = setup({ outdated: [repoEntry('2.0.0')], sync: { tr: 'repo-conflict' } });
    const { results } = await t.run();
    expect(results[0]).toMatchObject({ outcome: 'draft-pr' });
    expect(t.git('show', 'origin/graft/sync-docs-2.0.0:content/page.md')).toContain('<<<<<<<');
    expect(t.git('show', 'origin/graft/sync-docs-2.0.0:.grafts/tr/graft.md')).toContain('status: conflicted');
    expect(t.calls()).toContain('Conflict markers to resolve on this branch: `content/page.md`');
  });

  it('repo mode: the agent resolves the markers in place, Graft re-verifies, and the PR carries the result', async () => {
    const t = setup({ outdated: [repoEntry('2.0.0')], sync: { tr: 'repo-conflict' } });
    const agent = `grep -q "These files still have conflict markers: content/page.md" "$GRAFT_PROMPT_FILE" && grep -q "checks the working tree in place" "$GRAFT_PROMPT_FILE" && grep -q "with the project.s own tests" "$GRAFT_PROMPT_FILE" && printf 'Yeni Türkçe.\\n' > content/page.md`;
    const { results } = await t.run({ 'agent-command': agent });
    expect(results[0]).toMatchObject({ outcome: 'pr', agent: true, agentExitCode: 0, syncExitCode: 0 });
    expect(t.git('show', 'origin/graft/sync-docs-2.0.0:content/page.md')).toBe('Yeni Türkçe.\n');
    expect(t.git('show', 'origin/graft/sync-docs-2.0.0:.grafts/tr/graft.md')).toContain('status: applied');
    // The merge begun when the -agent branch was adopted is the one committed.
    const upstream = t.git('rev-parse', 'refs/fake-upstream/2.0.0').trim();
    expect(t.git('rev-list', '--parents', '-n1', 'origin/graft/sync-docs-2.0.0').trim().split(' ').slice(1)).toEqual([
      t.git('rev-parse', 'main').trim(),
      upstream,
    ]);
  });

  it('repo mode: fails loudly when the re-verified result sits on a different upstream than the merge begun for the agent', async () => {
    const t = setup({ outdated: [repoEntry('2.0.0')], sync: { tr: 'repo-conflict' }, changeUpstream: true });
    const { results, failed } = await t.run({ 'agent-command': `printf 'Yeni Türkçe.\\n' > content/page.md` });
    expect(failed).toBe(true);
    expect(results[0]).toMatchObject({ outcome: 'error' });
    expect(results[0].reasons.join('\n')).toMatch(/already merging [0-9a-f]{40}, not upstream [0-9a-f]{40}/);
    expect(t.remoteBranches()).not.toContain('graft/sync-docs-2.0.0');
  });

  it('when Actions may not open PRs, pushes the branch and opens an issue with a one-click PR link instead', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'actions' });
    const { results, failed } = await t.run({ 'on-unchanged': 'pr' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({
      outcome: 'pr-refused-issue',
      issue: 'https://github.com/o/r/issues/7',
      compareUrl: 'https://github.com/o/r/compare/main...graft%2Fsync-lib-1.1.0?expand=1',
    });
    expect(t.remoteBranches()).toContain('refs/heads/graft/sync-lib-1.1.0'); // the work is there
    const issueBody = t
      .calls()
      .split('\n')
      .findLast((l) => l.startsWith('BODY '))!;
    expect(issueBody).toContain('GitHub Actions may not open pull requests in this repository');
    expect(issueBody).toContain('[Open the pull request](https://github.com/o/r/compare/main...graft%2Fsync-lib-1.1.0?expand=1)');
    expect(issueBody).toContain('github-token');
    expect(t.summary()).toContain('📝 pr-refused-issue');
  });

  it('a draft PR that may not be opened says so in its issue; other gh failures stay errors', async () => {
    const draft = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' }, refusePr: 'actions' });
    const r = await draft.run({ 'agent-command': 'echo partial > notes.txt; exit 3' });
    expect(r.results[0]).toMatchObject({ outcome: 'pr-refused-issue' });
    expect(draft.calls()).toContain('(as a draft: grafts still need attention)');

    const other = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'other' });
    const o = await other.run({ 'on-unchanged': 'pr' });
    expect(o.failed).toBe(true);
    expect(o.results[0].outcome).toBe('error');
    expect(o.results[0].reasons.join('\n')).toContain('Head sha cannot be blank');
  });

  it('skips packages whose sync branch already has a PR or issue, and isolates tooling errors', async () => {
    const t = setup({
      outdated: [entry('bad', '3.0.0'), entry('lib', '1.1.0'), entry('dep', '2.0.0')],
      sync: { bad: 'error', lib: 'green', dep: 'green' },
      prs: [{ head: 'graft/sync-lib-1.1.0', url: 'https://github.com/o/r/pull/9' }],
      issues: [{ title: 'graft: sync dep to 2.0.0 (needs attention)', url: 'https://github.com/o/r/issues/8' }],
    });
    t.git('push', '-q', 'origin', 'main:graft/sync-lib-1.1.0');
    t.git('push', '-q', 'origin', 'main:graft/sync-dep-2.0.0');
    const { results, failed } = await t.run();
    expect(failed).toBe(true);
    expect(results.find((r: any) => r.package === 'bad')).toMatchObject({ outcome: 'error' });
    expect(results.find((r: any) => r.package === 'bad').reasons.join('\n')).toContain('registry unreachable');
    expect(results.find((r: any) => r.package === 'lib')).toMatchObject({
      outcome: 'skipped-existing',
      pullRequest: 'https://github.com/o/r/pull/9',
    });
    expect(results.find((r: any) => r.package === 'dep')).toMatchObject({
      outcome: 'skipped-existing',
      issue: 'https://github.com/o/r/issues/8',
    });
    expect(t.calls()).not.toContain('"pr","create"');
  });

  it('a branch pushed by a run whose PR failed to open is resumed on the next run, not skipped (#33)', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'other' });
    const first = await t.run({ 'on-unchanged': 'pr' });
    expect(first.failed).toBe(true);
    expect(first.results[0]).toMatchObject({ outcome: 'error' });
    expect(first.results[0].reasons.join('\n')).toContain('the next run opens its pull request');
    expect(t.remoteBranches()).toContain('refs/heads/graft/sync-lib-1.1.0');

    t.setScenario({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    const dry = await t.run({ 'dry-run': 'true' });
    expect(dry.results[0]).toMatchObject({ outcome: 'would-resume' });

    const second = await t.run();
    expect(second.failed).toBe(false);
    expect(second.results[0]).toMatchObject({ outcome: 'pr', resumed: true, branch: 'graft/sync-lib-1.1.0' });
    const creates = t
      .calls()
      .split('\n')
      .filter((l) => l.includes('"pr","create"'));
    expect(creates).toHaveLength(2);
    expect(creates[1]).toContain('"--title","build: graft sync lib to 1.1.0"');
    expect(t.calls().match(/graft sync --json/g)).toHaveLength(1); // the pushed work is proposed as is, not redone

    const third = await t.run();
    expect(third.results[0]).toMatchObject({ outcome: 'skipped-existing', pullRequest: second.results[0].pullRequest });
  });

  it("commits and pushes without the repository's git hooks, and leaves its hook config alone (#32)", async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    // Like husky + commitlint: hooks that reject the action's commit, its push and its checkouts.
    const hooks = path.join(t.work, '.githooks');
    mkdirSync(hooks);
    for (const hook of ['commit-msg', 'pre-commit', 'pre-push', 'post-checkout']) {
      writeFileSync(path.join(hooks, hook), `#!/bin/sh\necho "${hook} hook rejected" >&2\nexit 1\n`);
      chmodSync(path.join(hooks, hook), 0o755);
    }
    t.git('config', 'core.hooksPath', '.githooks');
    writeFileSync(path.join(t.work, '.gitignore'), '.grafts/.report/\n.githooks/\n');
    t.git('-c', 'core.hooksPath=/nonexistent', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'ignore hooks');
    t.git('-c', 'core.hooksPath=/nonexistent', 'push', '-q', 'origin', 'main');

    const { results, failed } = await t.run({ 'on-unchanged': 'pr' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', branch: 'graft/sync-lib-1.1.0' });
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-1.1.0').trim()).toBe('build: graft sync lib to 1.1.0');
    expect(t.git('config', 'core.hooksPath').trim()).toBe('.githooks');
  });

  it('dry run pushes nothing', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    const { results } = await t.run({ 'dry-run': 'true', 'on-unchanged': 'pr' });
    expect(results[0]).toMatchObject({ outcome: 'would-open-pr' });
    expect(t.remoteBranches()).not.toContain('graft/sync');
    expect(existsSync(path.join(t.work, '.grafts/lib-graft/graft.md'))).toBe(false); // back on main, clean
  });

  it('refuses to sync over uncommitted work, dry run included, and leaves it in place (#24)', async () => {
    for (const inputs of [{}, { 'dry-run': 'true' }]) {
      const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
      writeFileSync(path.join(t.work, 'package.json'), JSON.stringify({ name: 'app', edited: true }));
      mkdirSync(path.join(t.work, '.github/workflows'), { recursive: true });
      writeFileSync(path.join(t.work, '.github/workflows/new.yml'), 'name: new\n');
      await expect(t.run(inputs)).rejects.toThrow(
        /the working tree has uncommitted changes or untracked files: package\.json, \.github\/workflows\/new\.yml\. Syncing switches branches/,
      );
      expect(t.calls()).not.toContain('graft sync');
      expect(t.git('branch', '--list', 'graft/*').trim()).toBe('');
      expect(readFileSync(path.join(t.work, 'package.json'), 'utf8')).toContain('"edited":true');
      expect(readFileSync(path.join(t.work, '.github/workflows/new.yml'), 'utf8')).toBe('name: new\n');
    }
  });

  it('ignored files, check-only runs and up-to-date runs do not need a clean tree', async () => {
    const dirtyWork = (t: ReturnType<typeof setup>) => writeFileSync(path.join(t.work, 'notes.txt'), 'mine\n');
    const ignored = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    mkdirSync(path.join(ignored.work, '.grafts/.report'), { recursive: true });
    writeFileSync(path.join(ignored.work, '.grafts/.report/sync.md'), 'old report\n');
    expect((await ignored.run({ 'on-unchanged': 'pr' })).results[0]).toMatchObject({ outcome: 'pr' });

    const checkOnly = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, check: 'ok' });
    dirtyWork(checkOnly);
    expect((await checkOnly.run({ sync: 'false' })).failed).toBe(false);
    expect(readFileSync(path.join(checkOnly.work, 'notes.txt'), 'utf8')).toBe('mine\n');

    const upToDate = setup({
      outdated: [{ package: 'lib', grafts: ['lib-graft'], verified: '1.1.0', distTags: { latest: '1.1.0' } }],
      sync: {},
    });
    dirtyWork(upToDate);
    expect((await upToDate.run()).results[0]).toMatchObject({ outcome: 'up-to-date' });
    expect(readFileSync(path.join(upToDate.work, 'notes.txt'), 'utf8')).toBe('mine\n');
  });

  it('syncs packages of other ecosystems with --ecosystem, on their own branches, resetting only what needs it', async () => {
    const eco = (ecosystem: string, pkg: string, version: string) => ({ ...entry(pkg, version), ecosystem });
    const t = setup({
      outdated: [eco('cargo', 'lib', '1.1.0'), eco('npm', 'lib', '1.1.0'), eco('npm', 'other', '2.1.0')],
      sync: { lib: 'green', other: 'green' },
    });
    const { results, failed } = await t.run({ 'install-command': 'echo REINSTALL >> "$FAKE_LOG"', 'on-unchanged': 'pr' });
    expect(failed).toBe(false);
    expect(results.map((r: any) => [r.ecosystem, r.package, r.branch])).toEqual([
      ['cargo', 'lib', 'graft/sync-cargo-lib-1.1.0'],
      ['npm', 'lib', 'graft/sync-lib-1.1.0'],
      ['npm', 'other', 'graft/sync-other-2.1.0'],
    ]);
    expect(t.calls()).toMatch(/graft sync --json --version 1\.1\.0 --package lib --ecosystem cargo --install\n/);
    expect(t.calls()).toMatch(/graft sync --json --version 1\.1\.0 --package lib --install\n/);
    // Cargo keeps what it installs in git, so the checkout alone resets it; npm's node_modules is reinstalled.
    expect(t.calls().match(/REINSTALL/g)).toHaveLength(1);
    const create = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"create"') && l.includes('cargo:lib'))!;
    expect(create).toContain('build: graft sync cargo:lib to 1.1.0');
    expect(t.summary()).toContain('| cargo:lib | 1.0.0 → 1.1.0 | ✅ pr |');

    // `packages` tells same-named packages apart by ecosystem.
    const only = setup({ outdated: [eco('cargo', 'lib', '1.1.0'), eco('npm', 'lib', '1.1.0')], sync: { lib: 'green' } });
    const picked = await only.run({ packages: 'cargo:lib', 'on-unchanged': 'pr' });
    expect(picked.results.map((r: any) => r.branch)).toEqual(['graft/sync-cargo-lib-1.1.0']);
  });

  it('picks the reset between packages by ecosystem', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'graft-reset-'));
    expect(detectResetCommand(dir, 'cargo', 'x')).toBeNull();
    expect(detectResetCommand(dir, 'go', 'x')).toBeNull();
    expect(detectResetCommand(dir, 'pypi')).toBeNull();
    expect(detectResetCommand(dir, 'npm', 'pnpm install')).toBe('pnpm install');
    expect(detectResetCommand(dir, 'npm')).toBe('npm install');
    writeFileSync(path.join(dir, 'requirements.txt'), 'packaging==24.0\n');
    expect(detectResetCommand(dir, 'pypi')).toBe('python3 -m pip install -r requirements.txt');
    mkdirSync(path.join(dir, '.venv/bin'), { recursive: true });
    writeFileSync(path.join(dir, '.venv/bin/python'), '');
    expect(detectResetCommand(dir, 'pypi')).toBe('.venv/bin/python -m pip install -r requirements.txt');
    writeFileSync(path.join(dir, 'uv.lock'), '');
    expect(detectResetCommand(dir, 'pypi', 'npm ci')).toBe('uv sync --locked');
  });

  it('describes versions outside npm without dist-tags', () => {
    const body = renderPrBody({
      candidate: { package: 'itoa', ecosystem: 'cargo', verified: '1.0.17', version: '1.0.18', tag: 'latest' },
      outcome: 'green',
      report: { grafts: [{ id: 'g', from: '1.0.17', to: '1.0.18', outcome: 'green', reasons: [] }] },
    });
    expect(body).toContain('## Graft sync: cargo:itoa 1.0.17 → 1.0.18');
    expect(body).toContain('`cargo:itoa@1.0.18` (`latest`: the newest release)');
    expect(body).not.toContain('dist-tag');
  });

  it('renders PR bodies with per-graft failure details', () => {
    const body = renderPrBody({
      candidate: { package: 'lib', verified: '1.0.0', version: '2.0.0', tag: 'next' },
      outcome: 'needs-agent',
      report: {
        grafts: [
          { id: 'g', from: '1.0.0', to: '2.0.0', outcome: 'needs-agent', reasons: ['anchors: anchor "index.js#1" missed in index.js'] },
        ],
      },
    });
    expect(body).toContain('## Graft sync: lib 1.0.0 → 2.0.0');
    expect(body).toContain('dist-tag `next`');
    expect(body).toContain('anchor "index.js#1" missed in index.js');
    expect(body).toContain('[!WARNING]');
    expect(body).toContain("it doesn't check behavior"); // Graft doesn't claim to have verified behavior
  });

  it('calls out a graft that upstream has likely absorbed', () => {
    const body = renderPrBody({
      candidate: { package: 'lib', verified: '1.0.0', version: '2.0.0', tag: 'latest' },
      outcome: 'needs-agent',
      report: {
        grafts: [
          {
            id: 'g',
            package: 'lib',
            from: '1.0.0',
            to: '2.0.0',
            outcome: 'needs-agent',
            likelyUpstreamed: true,
            reasons: ["upstream lib@2.0.0 already contains this graft's change"],
          },
        ],
      },
    });
    expect(body).toContain('g: needs-agent (likely upstreamed)');
    expect(body).toContain('**Likely upstreamed:** `lib@2.0.0`');
  });
});

describe('graft check in the Action', () => {
  it('runs graft check first and reports a passing check', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, check: 'ok' });
    const { failed, check } = await t.run();
    expect(failed).toBe(false);
    expect(check.ok).toBe(true);
    const calls = t.calls().split('\n');
    expect(calls.findIndex((l) => l.includes('graft check --json'))).toBeLessThan(calls.findIndex((l) => l.includes('graft outdated')));
    expect(t.summary()).toContain('| lib-graft | lib@1.0.0 | ./variants/v1.patch | ✅ applied |');
    expect(JSON.parse(t.outputs.check!).ok).toBe(true);
  });

  it('fails the job (after still doing the sync work) when grafts are not applied', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, check: 'fail' });
    const { failed, results, check } = await t.run({ 'on-unchanged': 'pr' });
    expect(failed).toBe(true);
    expect(results.find((r: any) => r.package === 'lib').outcome).toBe('pr'); // sync still ran
    expect(check.failures[0]).toMatch(/lib-graft \(lib@1\.0\.0\): installed lib@1\.0\.0 index\.js is not patched/);
    expect(t.summary()).toContain('❌ 1 problem(s)');
    expect(t.summary()).toContain('The job fails because the installed tree does not match the grafts.');
  });

  it('treats a tooling error as a failed check, and warn mode does not fail the job', async () => {
    const errored = setup({ outdated: [], sync: {}, check: 'error' });
    const e = await errored.run();
    expect(e.failed).toBe(true);
    expect(e.check.failures[0]).toMatch(/check --json` failed: graft: lib is not installed/);

    const warned = setup({ outdated: [], sync: {}, check: 'fail' });
    expect((await warned.run({ check: 'warn' })).failed).toBe(false);
    expect(warned.summary()).toContain('Reported as a warning');
  });

  it('check-only mode (sync: false) never polls upstream or touches git', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, check: 'fail' });
    const { failed, results } = await t.run({ sync: 'false' });
    expect(failed).toBe(true);
    expect(results).toEqual([]);
    expect(t.calls()).not.toContain('graft outdated');
    expect(t.calls()).not.toContain('graft sync');
    expect(t.remoteBranches()).not.toContain('graft/sync');
    expect(t.outputs.results).toBe('[]');
  });

  it('check: off skips it entirely', async () => {
    const t = setup({ outdated: [], sync: {}, check: 'fail' });
    const { failed, check } = await t.run({ check: 'off' });
    expect(failed).toBe(false);
    expect(check).toBeUndefined();
    expect(t.calls()).not.toContain('graft check');
  });
});

describe('detectInstallCommand', () => {
  const dir = (files: Record<string, string>) => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'graft-action-pm-'));
    for (const [f, c] of Object.entries(files)) writeFileSync(path.join(d, f), c);
    return d;
  };

  it('uses --frozen-lockfile for yarn classic and --immutable for yarn 2+', () => {
    expect(detectInstallCommand(dir({ 'yarn.lock': '# yarn lockfile v1\n' }))).toBe('yarn install --frozen-lockfile');
    expect(detectInstallCommand(dir({ 'yarn.lock': '__metadata:\n  version: 8\n' }))).toBe('yarn install --immutable');
    expect(detectInstallCommand(dir({ 'yarn.lock': '', '.yarnrc.yml': 'nodeLinker: pnp\n' }))).toBe('yarn install --immutable');
    expect(detectInstallCommand(dir({ 'yarn.lock': '', 'package.json': '{"packageManager":"yarn@4.18.1"}' }))).toBe(
      'yarn install --immutable',
    );
    expect(detectInstallCommand(dir({ 'yarn.lock': '', 'package.json': '{"packageManager":"yarn@1.22.22"}' }))).toBe(
      'yarn install --frozen-lockfile',
    );
  });
});

describe('custom issue-title', () => {
  it('formats placeholders literally, collapses newlines, and defaults when blank', () => {
    const candidate = { package: 'itoa', ecosystem: 'cargo', version: '1.0.15' };
    expect(formatIssueTitle('', { candidate, outcome: 'needs-agent' })).toBe('build: graft sync cargo:itoa to 1.0.15 (needs attention)');
    expect(formatIssueTitle('', { candidate, outcome: 'green' })).toBe('build: graft sync cargo:itoa to 1.0.15');
    expect(formatIssueTitle('[deps]\nupdate {package}@{version} {status}', { candidate, outcome: 'needs-agent' })).toBe(
      '[deps] update cargo:itoa@1.0.15 (needs attention)',
    );
    expect(formatIssueTitle('[deps] update {package}@{version} {status}', { candidate, outcome: 'green' })).toBe(
      '[deps] update cargo:itoa@1.0.15',
    );
    expect(formatIssueTitle('sync "{package}" $(whoami) {version}', { candidate, outcome: 'green' })).toBe(
      'sync "cargo:itoa" $(whoami) 1.0.15',
    );
  });

  it('uses issue-title for needs-agent issues, escapes quotes in search queries, and deduplicates by title or branch marker', async () => {
    const template = 'chore: update "{package}" to {version} $(echo INJECTED){status}';
    const expectedTitle = 'chore: update "lib" to 2.0.0 $(echo INJECTED) (needs attention)';

    const first = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const r1 = await first.run({ 'issue-title': template });
    expect(r1.results[0]).toMatchObject({ outcome: 'issue', issue: 'https://github.com/o/r/issues/7' });
    const ghLines = first.calls().split('\n');
    const createCall = ghLines.find((l) => l.includes('"issue","create"'))!;
    expect(createCall).toContain(JSON.stringify(expectedTitle));
    expect(createCall).not.toContain('INJECTED\n');
    const searchCall = ghLines.find((l) => l.includes('"issue","list"'))!;
    expect(searchCall).toContain('in:title \\"chore: update lib to 2.0.0 $(echo INJECTED) (needs attention)\\"');
    expect(first.calls()).toContain('<!-- graft-sync: graft/sync-lib-2.0.0 -->');

    // Deduplicates when an open issue has the custom title.
    const byTitle = setup({
      outdated: [entry('lib', '2.0.0')],
      sync: { lib: 'needs-agent' },
      issues: [{ title: expectedTitle, url: 'https://github.com/o/r/issues/7' }],
    });
    const r2 = await byTitle.run({ 'issue-title': template });
    expect(r2.results[0]).toMatchObject({ outcome: 'skipped-existing', issue: 'https://github.com/o/r/issues/7' });
    expect(byTitle.calls()).not.toContain('"issue","create"');

    // Deduplicates by branch marker even if the template changed since the issue was opened.
    const byMarker = setup({
      outdated: [entry('lib', '2.0.0')],
      sync: { lib: 'needs-agent' },
      issues: [
        {
          title: 'older custom title',
          url: 'https://github.com/o/r/issues/7',
          body: 'report\n\n<!-- graft-sync: graft/sync-lib-2.0.0 -->\n',
        },
      ],
    });
    const r3 = await byMarker.run({ 'issue-title': '[new] {package} {version}' });
    expect(r3.results[0]).toMatchObject({ outcome: 'skipped-existing', issue: 'https://github.com/o/r/issues/7' });
    expect(byMarker.calls()).not.toContain('"issue","create"');
  });

  it('uses issue-title on PR-refused fallback issues and skips an existing branch with that open issue', async () => {
    const template = '[sync] {package} -> {version}{status}';
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'actions' });
    const first = await t.run({ 'issue-title': template, 'on-unchanged': 'pr' });
    expect(first.results[0]).toMatchObject({ outcome: 'pr-refused-issue', issue: 'https://github.com/o/r/issues/7' });
    const createCall = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"issue","create"'))!;
    expect(createCall).toContain('"[sync] lib -> 1.1.0"');

    // Next run sees the pushed branch + open custom-titled issue and skips cleanly.
    t.setScenario({
      outdated: [entry('lib', '1.1.0')],
      sync: { lib: 'green' },
      refusePr: 'actions',
      issues: [{ title: '[sync] lib -> 1.1.0', url: 'https://github.com/o/r/issues/7' }],
    });
    const second = await t.run({ 'issue-title': template, 'on-unchanged': 'pr' });
    expect(second.results[0]).toMatchObject({ outcome: 'skipped-existing', issue: 'https://github.com/o/r/issues/7' });
  });
});

describe('custom pr-title', () => {
  it('uses pr-title for both the sync commit subject and PR title, keeping shell metacharacters literal', async () => {
    const template = 'chore(deps): sync {package} to {version} $(echo INJECTED){status}';
    const expected = 'chore(deps): sync lib to 1.1.0 $(echo INJECTED)';
    expect(formatTitle(template, { candidate: { package: 'lib', version: '1.1.0' }, outcome: 'green' })).toBe(expected);

    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    const { results, failed } = await t.run({ 'pr-title': template, 'on-unchanged': 'pr' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', pullRequest: 'https://github.com/o/r/pull/1' });
    const createCall = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"pr","create"'))!;
    expect(createCall).toContain(`"--title",${JSON.stringify(expected)}`);
    expect(createCall).not.toContain('INJECTED\n');
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-1.1.0').trim()).toBe(expected);
    expect(t.git('log', '-1', '--format=%b', 'origin/graft/sync-lib-1.1.0')).not.toContain('Graft-Sync-Status:');
  });

  it('expands {status} in pr-title for draft PRs and records Graft-Sync-Status trailer in commit body', async () => {
    const template = 'chore(deps): graft sync {package} to {version}{status}';
    const expected = 'chore(deps): graft sync lib to 2.0.0 (needs attention)';
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const { results, failed } = await t.run({
      'pr-title': template,
      'agent-command': 'echo partial > notes.txt; exit 3',
    });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'draft-pr' });
    const createCall = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"pr","create"'))!;
    expect(createCall).toContain(`"--title",${JSON.stringify(expected)}`);
    expect(createCall).toContain('"--draft"');
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-2.0.0').trim()).toBe(expected);
    expect(t.git('log', '-1', '--format=%b', 'origin/graft/sync-lib-2.0.0')).toContain('Graft-Sync-Status: needs-agent');
  });

  it('uses pr-title when resuming a previously pushed green branch', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'other' });
    const first = await t.run({ 'on-unchanged': 'pr' });
    expect(first.failed).toBe(true);
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-1.1.0').trim()).toBe('build: graft sync lib to 1.1.0');

    t.setScenario({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    const second = await t.run({ 'pr-title': 'chore(deps): graft sync {package} to {version}{status}' });
    expect(second.failed).toBe(false);
    expect(second.results[0]).toMatchObject({ outcome: 'pr', resumed: true });
    const creates = t
      .calls()
      .split('\n')
      .filter((l) => l.includes('"pr","create"'));
    expect(creates).toHaveLength(2);
    expect(creates[1]).toContain('"--title","chore(deps): graft sync lib to 1.1.0"');
    expect(creates[1]).not.toContain('"--draft"');
  });

  it('preserves draft status on resume even when pr-title omits {status}, and still handles legacy commit subjects', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' }, refusePr: 'other' });
    const first = await t.run({
      'pr-title': 'chore(deps): sync {package}@{version}',
      'agent-command': 'echo partial > notes.txt; exit 3',
    });
    expect(first.failed).toBe(true);
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-2.0.0').trim()).toBe('chore(deps): sync lib@2.0.0');

    // Resuming with a template that includes {status} recovers needs-agent from the commit trailer.
    t.setScenario({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const resumed = await t.run({ 'pr-title': 'chore(deps): sync {package}@{version}{status}' });
    expect(resumed.failed).toBe(false);
    expect(resumed.results[0]).toMatchObject({ outcome: 'draft-pr', resumed: true });
    const creates = t
      .calls()
      .split('\n')
      .filter((l) => l.includes('"pr","create"'));
    expect(creates).toHaveLength(2);
    expect(creates[1]).toContain('"--title","chore(deps): sync lib@2.0.0 (needs attention)"');
    expect(creates[1]).toContain('"--draft"');

    // Backwards compatibility: an older branch without the trailer still detects draft from its commit subject.
    const legacy = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    legacy.git('checkout', '-b', 'graft/sync-lib-2.0.0');
    writeFileSync(path.join(legacy.work, 'notes.txt'), 'legacy\n');
    legacy.git('add', '-A');
    legacy.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'build: graft sync lib to 2.0.0 (needs attention)');
    legacy.git('push', '-q', 'origin', 'graft/sync-lib-2.0.0');
    legacy.git('checkout', 'main');
    const legacyResumed = await legacy.run({ 'pr-title': 'chore(deps): update {package} {version}{status}' });
    expect(legacyResumed.failed).toBe(false);
    expect(legacyResumed.results[0]).toMatchObject({ outcome: 'draft-pr', resumed: true });
    const legacyCreate = legacy
      .calls()
      .split('\n')
      .find((l) => l.includes('"pr","create"'))!;
    expect(legacyCreate).toContain('"--title","chore(deps): update lib 2.0.0 (needs attention)"');
    expect(legacyCreate).toContain('"--draft"');
  });

  it('keeps pr-title and issue-title independent when PR creation is refused', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' }, refusePr: 'actions' });
    const res = await t.run({
      'pr-title': 'chore(deps): sync {package}@{version}',
      'issue-title': '[issue] {package} {version}',
      'on-unchanged': 'pr',
    });
    expect(res.results[0]).toMatchObject({ outcome: 'pr-refused-issue', issue: 'https://github.com/o/r/issues/7' });
    expect(t.git('log', '-1', '--format=%s', 'origin/graft/sync-lib-1.1.0').trim()).toBe('chore(deps): sync lib@1.1.0');
    const prCall = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"pr","create"'))!;
    expect(prCall).toContain('"--title","chore(deps): sync lib@1.1.0"');
    const issueCall = t
      .calls()
      .split('\n')
      .find((l) => l.includes('"issue","create"'))!;
    expect(issueCall).toContain('"--title","[issue] lib 1.1.0"');
  });
});

describe('on-unchanged: skip (default)', () => {
  it('skips upgrades by default without installing, branching, or opening a PR when existing variants already fit unchanged', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'green' } });
    const { results, failed } = await t.run();
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'skipped-unchanged', syncExitCode: 0 });
    expect(t.calls()).toContain('--dry-run');
    expect(t.calls()).not.toContain('--install');
    expect(t.calls()).not.toContain('"pr","create"');
    expect(t.calls()).not.toContain('"issue","create"');
    expect(t.remoteBranches()).not.toContain('graft/sync');
    expect(t.summary()).toContain('⏭️ skipped-unchanged');
  });

  it('still installs and opens a PR when a generator regenerated a new variant', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'regenerated' } });
    const { results, failed } = await t.run({ 'on-unchanged': 'skip' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', pullRequest: 'https://github.com/o/r/pull/1' });
    expect(t.calls()).toContain('--dry-run');
    expect(t.calls()).toContain('--install');
    expect(t.remoteBranches()).toContain('refs/heads/graft/sync-lib-1.1.0');
  });

  it('still opens an issue (without running --install) when a graft needs attention and no agent is configured', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const { results, failed } = await t.run({ 'on-unchanged': 'skip' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'issue', issue: 'https://github.com/o/r/issues/7' });
    expect(t.calls().match(/graft sync --json/g)).toHaveLength(1);
    expect(t.calls()).not.toContain('--install');
    expect(t.remoteBranches()).not.toContain('graft/sync');
  });

  it('still runs the agent and opens a PR when a graft needs attention and agent-command is configured', async () => {
    const t = setup({ outdated: [entry('lib', '2.0.0')], sync: { lib: 'needs-agent' } });
    const agent = 'touch .agent-fixed';
    const { results, failed } = await t.run({ 'on-unchanged': 'skip', 'agent-command': agent });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', agent: true, pullRequest: 'https://github.com/o/r/pull/1' });
    expect(t.calls()).toContain('--install');
  });

  it('surfaces nearby upstream changes in summary when on-unchanged: skip skips an unchanged upgrade', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'nearby' } });
    const { results, failed } = await t.run({ 'on-unchanged': 'skip' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'skipped-unchanged', syncExitCode: 0 });
    expect(results[0]!.reasons.join('\n')).toContain('nearby upstream changes in package.json');
    expect(t.calls()).not.toContain('--install');
    expect(t.summary()).toContain('nearby upstream changes in package.json');
  });

  it('passes --probe-obsolete and renders likely-obsolete callout in PR body when probe-obsolete is enabled', async () => {
    const t = setup({ outdated: [entry('lib', '1.1.0')], sync: { lib: 'likely-obsolete' } });
    const { results, failed } = await t.run({ 'on-unchanged': 'skip', 'probe-obsolete': 'true' });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'pr', pullRequest: 'https://github.com/o/r/pull/1' });
    expect(t.calls()).toContain('--install --probe-obsolete');
    expect(t.calls()).toContain('Likely obsolete');
    expect(t.calls()).toContain('graft mark lib-graft --status obsolete');
  });

  it('resolves graft-command to explicit input, bundled dist/bin.js when present, or npx --no-install graft', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-action-cmd-'));
    const actionDir = path.join(tmp, 'packages/action');
    mkdirSync(actionDir, { recursive: true });
    // Without root dist/bin.js, falls back to npx --no-install graft.
    expect(resolveGraftCommand(parseInputs({}), { actionPath: actionDir })).toBe('npx --no-install graft');
    // Explicit input always wins.
    expect(resolveGraftCommand(parseInputs({ 'graft-command': 'pnpm exec graft' }), { actionPath: actionDir })).toBe('pnpm exec graft');
    // On the `latest` branch / timestamp tags, root dist/bin.js exists alongside packages/action.
    const bundled = path.join(tmp, 'dist/bin.js');
    mkdirSync(path.dirname(bundled), { recursive: true });
    writeFileSync(bundled, '#!/usr/bin/env node\n');
    expect(resolveGraftCommand(parseInputs({}), { actionPath: actionDir })).toBe(`node '${bundled}'`);
    expect(resolveGraftCommand(parseInputs({ 'graft-command': 'custom-graft' }), { actionPath: actionDir })).toBe('custom-graft');
  });
});

describe('mechanism: watch', () => {
  const watchEntry = (version: string) => ({
    package: '@angular/router',
    ecosystem: 'npm',
    mechanism: 'watch',
    grafts: ['router-parity'],
    verified: '22.3.0',
    distTags: {},
    candidate: { version, tag: version },
    standalone: true,
  });

  it('skips releases with no watched upstream changes by default (on-unchanged: skip), and opens a PR with on-unchanged: pr', async () => {
    const t = setup({ outdated: [watchEntry('22.3.1')], sync: { 'router-parity': 'watch-unchanged' } });
    const skipped = await t.run();
    expect(skipped.failed).toBe(false);
    expect(skipped.results[0]).toMatchObject({
      outcome: 'skipped-unchanged',
      branch: 'graft/sync-router-parity-22.3.1',
    });
    expect(skipped.results[0]!.reasons.join('\n')).toContain('no watched upstream files changed');
    expect(t.calls()).toContain('--dry-run --version');
    expect(t.calls()).not.toContain('"pr","create"');
    expect(t.remoteBranches()).not.toContain('graft/sync');

    const t2 = setup({ outdated: [watchEntry('22.3.1')], sync: { 'router-parity': 'watch-unchanged' } });
    const pr = await t2.run({ 'on-unchanged': 'pr' });
    expect(pr.failed).toBe(false);
    expect(pr.results[0]).toMatchObject({
      outcome: 'pr',
      branch: 'graft/sync-router-parity-22.3.1',
    });
    expect(t2.calls()).toContain('watched upstream files were checked');
    expect(t2.calls()).not.toContain('fork rebased onto it');
  });

  it('opens an issue with upstream commits when watched files changed and no agent is configured', async () => {
    const t = setup({ outdated: [watchEntry('22.3.2')], sync: { 'router-parity': 'watch-changed' } });
    const { results, failed } = await t.run();
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({ outcome: 'issue', issue: 'https://github.com/o/r/issues/7' });
    expect(t.calls()).toContain('fix(router): trim trailing slash');
    expect(t.calls()).toContain('Watched upstream files changed in this version');
    expect(t.remoteBranches()).not.toContain('graft/sync');
  });

  it('hands off watched upstream changes to the agent with watch prompt, re-verifies, and opens a PR', async () => {
    const t = setup({ outdated: [watchEntry('22.3.2')], sync: { 'router-parity': 'watch-changed' } });
    const agent = [
      'grep -q "Classify each upstream commit/change as" "$GRAFT_PROMPT_FILE"',
      'grep -q "Do NOT write a variant file" "$GRAFT_PROMPT_FILE"',
      'grep -q "mark <id> --verified 22.3.2" "$GRAFT_PROMPT_FILE"',
      'touch .watch-ported',
      'printf "Ported trailing slash fix." > "$GRAFT_PR_BODY_FILE"',
    ].join(' && ');
    const { results, failed } = await t.run({ 'agent-command': agent });
    expect(failed).toBe(false);
    expect(results[0]).toMatchObject({
      outcome: 'pr',
      agent: true,
      agentExitCode: 0,
      syncExitCode: 0,
      branch: 'graft/sync-router-parity-22.3.2',
    });
    expect(t.calls()).toContain('Ported trailing slash fix.');
    expect(t.git('show', 'origin/graft/sync-router-parity-22.3.2:.grafts/router-parity/graft.md')).toContain('verified: 22.3.2');
  });
});
