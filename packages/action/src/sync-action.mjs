// Graft GitHub Action: poll upstream versions (npm dist-tags; the newest stable and prerelease for
// cargo, go and pypi), run the deterministic first pass, open PRs, and
// hand grafts that need an agent to a configurable agent command. Uses only Node builtins and
// the git / gh CLIs, so it runs from a checkout of this repository with no build step.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_AUTHOR = 'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>';
const DEFAULT_TITLE = 'build: graft sync {package} to {version}{status}';
const LEGACY_TITLE = 'graft: sync {package} to {version}{status}';

/** Format a PR, commit, or issue title from a template using literal `{package}`, `{version}`, and `{status}` placeholders. */
export function formatTitle(template, { candidate, outcome }) {
  const raw = (template || DEFAULT_TITLE).replace(/\{(package|version|status)\}/g, (_, key) => {
    if (key === 'package') return packageLabel(candidate);
    if (key === 'version') return candidate.version;
    return outcome === 'needs-agent' ? ' (needs attention)' : '';
  });
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const formatIssueTitle = formatTitle;

/** Normalize raw action inputs (strings from action.yml) into options. */
export function parseInputs(raw = {}) {
  const str = (k, d = '') => (raw[k] ?? '').toString().trim() || d;
  const list = (k) =>
    str(k)
      .split(/[\s,]+/)
      .filter(Boolean);
  const bool = (k, d = false) => (raw[k] === undefined || raw[k] === '' ? d : /^(true|1|yes)$/i.test(String(raw[k])));
  const onNeedsAgent = str('on-needs-agent', 'report');
  if (!['report', 'skip'].includes(onNeedsAgent)) throw new Error(`on-needs-agent must be report or skip (got ${onNeedsAgent})`);
  const onUnchanged = str('on-unchanged', 'skip');
  if (!['pr', 'skip'].includes(onUnchanged)) throw new Error(`on-unchanged must be pr or skip (got ${onUnchanged})`);
  const check = str('check', 'fail');
  if (!['fail', 'warn', 'off'].includes(check)) throw new Error(`check must be fail, warn or off (got ${check})`);
  return {
    check,
    sync: bool('sync', true),
    graftCommand: str('graft-command'),
    agentCommand: str('agent-command'),
    installCommand: str('install-command'),
    tags: list('tags'),
    packages: list('packages'),
    baseBranch: str('base-branch'),
    branchPrefix: str('branch-prefix', 'graft/sync-'),
    labels: list('labels'),
    prTitle: str('pr-title'),
    issueTitle: str('issue-title'),
    onNeedsAgent,
    onUnchanged,
    author: str('commit-author', DEFAULT_AUTHOR),
    dryRun: bool('dry-run'),
    probeObsolete: bool('probe-obsolete'),
    skillPath: str('skill-path'),
  };
}

/** Resolve the CLI command: explicit input, else the bundled CLI shipped alongside the action on `latest`, else `npx --no-install graft`. */
export function resolveGraftCommand(options, deps = {}) {
  if (options.graftCommand) return options.graftCommand;
  const nativeBin = deps.actionPath ? path.resolve(deps.actionPath, '../../dist/graft') : '';
  if (nativeBin && existsSync(nativeBin)) return quote(nativeBin);
  const bundled = deps.actionPath ? path.resolve(deps.actionPath, '../../dist/bin.js') : '';
  if (bundled && existsSync(bundled)) return `node ${quote(bundled)}`;
  return 'npx --no-install graft';
}

/** Run a shell command (user-supplied commands may contain pipes, env, etc.). */
export function sh(command, { cwd, env, onOutput, onStderr } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env: { ...process.env, ...env }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      onOutput?.(String(d));
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      onOutput?.(String(d));
      onStderr?.(String(d));
    });
    child.on('error', (err) => resolve({ code: 127, stdout, stderr: `${stderr}${err.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const slug = (s) => s.replace(/^@/, '').replace(/[^a-zA-Z0-9.-]+/g, '-');

/** A rootstock's ecosystem (`outdated` entries before ecosystems had none: npm). */
const ecosystemOf = (e) => e.ecosystem ?? 'npm';
/** A package as people read it: `name`, or `ecosystem:name` outside npm. */
export const packageLabel = (c) => (ecosystemOf(c) === 'npm' ? c.package : `${c.ecosystem}:${c.package}`);
/** Where a candidate version came from: an npm dist-tag, or another registry's newest release / prerelease. */
export const sourceLabel = (c) =>
  ecosystemOf(c) === 'npm' ? `dist-tag \`${c.tag}\`` : `\`${c.tag}\`: the newest ${c.tag === 'next' ? 'prerelease' : 'release'}`;
/** `--ecosystem <name>` for graft commands outside npm (npm commands stay as they were). */
const ecosystemFlag = (c) => (ecosystemOf(c) === 'npm' ? '' : ` --ecosystem ${quote(c.ecosystem)}`);

/**
 * What resets the dependencies a candidate installed outside git, before the next candidate, by
 * ecosystem. Cargo and Go keep their lockfiles and vendored copies in git, so the checkout resets
 * them; a Python environment and node_modules are not in git. Null: nothing to reset.
 */
export function detectResetCommand(cwd, ecosystem, installCommand) {
  if (ecosystem === 'cargo' || ecosystem === 'go') return null;
  if (ecosystem === 'pypi') {
    if (existsSync(path.join(cwd, 'uv.lock'))) return 'uv sync --locked';
    if (existsSync(path.join(cwd, 'poetry.lock'))) return 'poetry install';
    if (!existsSync(path.join(cwd, 'requirements.txt'))) return null;
    const python = existsSync(path.join(cwd, '.venv/bin/python')) ? '.venv/bin/python' : 'python3';
    return `${python} -m pip install -r requirements.txt`;
  }
  return installCommand || detectInstallCommand(cwd);
}

/** yarn 2+ (berry) rather than yarn classic: `packageManager: yarn@2+`, `.yarnrc.yml`, a PnP runtime, or berry's lockfile header. */
export function isYarnBerry(cwd) {
  try {
    const declared = /^yarn@(\d+)/.exec(String(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).packageManager ?? ''));
    if (declared) return Number(declared[1]) >= 2;
  } catch {
    // no readable manifest
  }
  if (['.yarnrc.yml', '.pnp.cjs', '.pnp.js'].some((f) => existsSync(path.join(cwd, f)))) return true;
  try {
    return /^__metadata:/m.test(readFileSync(path.join(cwd, 'yarn.lock'), 'utf8').slice(0, 4096));
  } catch {
    return false;
  }
}

/** Detect a reinstall command from the lockfile, used to reset node_modules between candidates. */
export function detectInstallCommand(cwd) {
  // Same precedence as Graft core: pnpm, npm, upm, then yarn and bun; npm when nothing says otherwise.
  if (existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile';
  if (existsSync(path.join(cwd, 'package-lock.json')) || existsSync(path.join(cwd, 'npm-shrinkwrap.json'))) return 'npm ci';
  if (existsSync(path.join(cwd, 'upm.lock'))) return 'upm install --frozen-lockfile';
  // yarn 2+ (berry) has no --frozen-lockfile; its equivalent is --immutable.
  if (existsSync(path.join(cwd, 'yarn.lock'))) return isYarnBerry(cwd) ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
  if (existsSync(path.join(cwd, 'bun.lock')) || existsSync(path.join(cwd, 'bun.lockb'))) return 'bun install --frozen-lockfile';
  return 'npm install';
}

const isWatch = (candidate) => candidate.mechanism === 'watch';

/** Markdown PR body for one candidate. */
export function renderPrBody({ candidate, report, agentBody, outcome }) {
  const lines = [];
  if (agentBody?.trim()) {
    lines.push(agentBody.trim(), '');
  } else {
    lines.push(`## Graft sync: ${packageLabel(candidate)} ${candidate.verified} → ${candidate.version}`, '');
  }
  lines.push(
    isWatch(candidate)
      ? `Upstream \`${packageLabel(candidate)}\` moved to \`${candidate.version}\` (${candidate.tag}); watched upstream files were checked against this repository's local implementation.`
      : candidate.standalone
        ? `Upstream \`${candidate.package}\` at \`${candidate.version}\` (${candidate.tag}); this branch is the fork rebased onto it.`
        : `Upstream \`${packageLabel(candidate)}@${candidate.version}\` (${sourceLabel(candidate)}).`,
    '',
  );
  if (outcome === 'needs-agent') {
    lines.push(
      '> [!WARNING]',
      isWatch(candidate)
        ? '> Watched upstream files changed in this version. Review the commits and scoped diff below to port applicable fixes or record them as out of scope.'
        : '> One or more grafts still fail on this version. The details below say which, and why; the graft-sync skill describes how to finish the job.',
      '',
    );
  }
  if (report) {
    lines.push('| Graft | Verified → Target | Outcome |', '|---|---|---|');
    for (const g of report.grafts) {
      const tags = [
        g.likelyUpstreamed ? ' (likely upstreamed)' : '',
        g.likelyObsolete ? ' (likely obsolete)' : '',
        g.outcome === 'green' && g.nearbyChanges ? ' (nearby upstream changes)' : '',
      ].join('');
      lines.push(`| ${g.id} | ${g.from} → ${g.to ?? '?'} | ${g.outcome}${tags} |`);
    }
    lines.push('');
    const obsolete = report.grafts.filter((g) => g.likelyObsolete);
    if (obsolete.length) {
      lines.push(
        '> [!NOTE]',
        '> **Likely obsolete:** invariant probe passed on pristine upstream as well as with the variant applied:',
        ...obsolete.map(
          (g) =>
            `> - \`${g.id}\` (\`${g.probe?.command ?? 'probe'}\`): confirm and retire with \`graft mark ${g.id} --status obsolete --history "…"\`.`,
        ),
        '',
      );
    }
    const nearby = report.grafts.filter((g) => g.outcome === 'green' && g.nearbyChanges);
    if (nearby.length) {
      lines.push(
        '> [!NOTE]',
        '> **Nearby upstream changes:** upstream modified lines near these grafts\u2019 anchors (variants still apply, but review whether they are still needed):',
        ...nearby.map(
          (g) => `> - \`${g.id}\`: ${g.nearbyChanges.hunks} hunk(s) in ${g.nearbyChanges.files.map((f) => `\`${f}\``).join(', ')}`,
        ),
        '',
      );
    }
    for (const g of report.grafts.filter((g) => g.outcome !== 'green' && g.outcome !== 'skipped')) {
      lines.push(`<details><summary>${g.id}: ${g.outcome}${g.likelyUpstreamed ? ' (likely upstreamed)' : ''}</summary>`, '');
      if (g.likelyUpstreamed)
        lines.push(
          `**Likely upstreamed:** \`${g.package}@${g.to}\` already contains this graft's change. Confirm, then set its status to \`upstreamed\`.`,
          '',
        );
      for (const r of g.reasons ?? []) lines.push(`- ${r}`);
      if (g.commits?.length) {
        lines.push('', 'Upstream commits:');
        for (const c of g.commits.slice(0, 15)) {
          lines.push(`- \`${c.shortSha}\` ${c.date} ${c.subject}`);
        }
        if (g.commits.length > 15) lines.push(`- … and ${g.commits.length - 15} more commit(s)`);
      }
      if (g.agentStart?.conflicts?.length)
        lines.push(
          '',
          `Conflict markers to resolve on this branch: ${g.agentStart.conflicts.map((f) => `\`${f}\``).join(', ')}. Then run \`graft sync --version ${candidate.version}\`; it verifies the branch in place.`,
        );
      lines.push('', '</details>', '');
    }
  }
  lines.push(
    '---',
    isWatch(candidate)
      ? "_Opened by the [Graft](https://github.com/brandonroberts/graft) GitHub Action. Graft tracked upstream changes in the watched scope; behavior is verified by your project's tests and CI._"
      : candidate.standalone
        ? outcome === 'green'
          ? "_Opened by the [Graft](https://github.com/brandonroberts/graft) GitHub Action. This branch is the fork's change rebased onto the new upstream; Graft checked that it still applies, not how it behaves. Let your CI run and review the diff before merging._"
          : "_Opened by the [Graft](https://github.com/brandonroberts/graft) GitHub Action. This branch holds git's merge of the fork's change onto the new upstream; finish it before merging._"
        : "_Opened by the [Graft](https://github.com/brandonroberts/graft) GitHub Action. Graft checked that each graft still fits the new version and installs; it doesn't check behavior. Let your CI run and review the variant diffs before merging._",
  );
  return lines.join('\n');
}

/** Prompt for a watch graft (clean-room reimplementation / behavioral port tracking upstream changes). */
export function renderWatchAgentPrompt({ candidate, report, files }) {
  const needs = report.grafts.filter((g) => g.outcome === 'needs-agent').map((g) => g.id);
  const idArg = candidate.grafts.join(',');
  return `Graft sync needs an agent.

Upstream ${packageLabel(candidate)} moved to ${candidate.version} (${candidate.tag}); watched upstream files changed since ${candidate.verified} for: ${needs.join(', ')}.

Follow the graft-sync skill: ${files.skill}
The sync report is at ${files.reportMarkdown} (JSON: ${files.reportJson}); the upstream commit log and scoped diff are under .grafts/.report/<id>/diff.patch (and diff.json).
Drive Graft with its CLI, \`${files.graftCommand}\` (also in $GRAFT_COMMAND; every command takes --json): \`show\`, \`check\`, \`diff\`, \`sync\`, \`mark\`.

You are running inside the Graft GitHub Action on branch ${files.branch}:
- Do NOT commit, push, or open a pull request; the action does that after re-verifying your work.
- Read each graft's \`.grafts/<id>/graft.md\` (Why, Invariants, Where to look mapping and explicit non-goals, History) and \`.grafts/.report/<id>/diff.patch\`.
- Classify each upstream commit/change as **port** or **skip (out of scope / non-goal)**.
- For applicable changes, port the fix and add regression tests in the local implementation targets. Do NOT write a variant file.
- Verify every Invariant with the project's own tests (as named in \`## Invariants\`). Never weaken a test.
- Once verified (or if all upstream changes are out of scope), record the review with \`${files.graftCommand} mark <id> --verified ${candidate.version} --history "…"\` (summarizing ported and skipped commits), then run \`${files.graftCommand} sync --version ${candidate.version} --id ${idArg}\` to confirm it is green.
- If an invariant cannot be satisfied, mark the graft conflicted (\`mark <id> --status conflicted --history "…"\`) instead of forcing a pass.
- Write the pull request description (summarizing ported vs. skipped upstream commits and how you verified the Invariants) to ${files.prBody}.
`;
}

/** Prompt for a repo-mode graft (the fork is the product): resolve the merged branch in place. */
export function renderStandaloneAgentPrompt({ candidate, report, files }) {
  const needs = report.grafts.filter((g) => g.outcome === 'needs-agent');
  const conflicts = needs.flatMap((g) => g.agentStart?.conflicts ?? []);
  return `Graft sync needs an agent.

Upstream ${candidate.package} moved to ${candidate.version} (${candidate.tag}); this repository is a fork of it, verified against ${candidate.verified}.
The working tree on branch ${files.branch} already holds git's merge of the fork's change onto ${candidate.version}, and the graft files say so.
${conflicts.length ? `These files still have conflict markers: ${conflicts.join(', ')}.` : 'It merged without conflicts, but sync could not finish: read the reasons in the report.'}

Follow the graft-sync skill: ${files.skill}
The sync report is at ${files.reportMarkdown} (JSON: ${files.reportJson}); what upstream changed in the files the fork touches is in .grafts/.report/<id>/diff.patch.
Drive Graft with its CLI, \`${files.graftCommand}\` (also in $GRAFT_COMMAND).

- Resolve every conflict by behavior: keep upstream's new content and re-apply the fork's change to it (the graft's Why / Invariants say what that means here). Remove every marker.
- Verify the graft's Invariants with the project's own tests (and add a test where none covers one): upstream changes that merged cleanly can still break an invariant. Graft only checks that the change fits.
- Then run \`${files.graftCommand} sync --version ${candidate.version}\`; it checks the working tree in place.
- Do NOT commit, push, or open a pull request; the action does that after re-verifying your work. Do not edit variants.
- If an invariant cannot be satisfied, mark the graft conflicted (\`mark <id> --status conflicted --history "…"\`) instead of forcing a pass.
- Write the pull request description to ${files.prBody}, including how you verified the Invariants.
`;
}

/** Prompt handed to the agent command (also exported as GRAFT_PROMPT_FILE). */
export function renderAgentPrompt({ candidate, report, files }) {
  const needs = report.grafts.filter((g) => g.outcome === 'needs-agent').map((g) => g.id);
  return `Graft sync needs an agent.

Upstream ${packageLabel(candidate)} was released as ${candidate.version} (${sourceLabel(candidate).replaceAll('`', '"')}); the grafts were verified against ${candidate.verified}.
The deterministic first pass could not re-verify these grafts: ${needs.join(', ')}.

Follow the graft-sync skill: ${files.skill}
The sync report is at ${files.reportMarkdown} (JSON: ${files.reportJson}); scoped upstream diffs are under .grafts/.report/<id>/diff.patch.
Drive Graft with its CLI, \`${files.graftCommand}\` (also in $GRAFT_COMMAND; every command takes --json): \`check\`, \`diff\`, \`show\`, \`preview\`, \`capture\`, \`variant add\`, \`apply\`, \`sync\`, \`mark\`.

You are running inside the Graft GitHub Action on branch ${files.branch}:
- Do NOT commit, push, or open a pull request; the action does that after re-verifying your work.
- Make the grafts pass for ${packageLabel(candidate)}@${candidate.version} by adding new variants (never edit existing ones), registering them with \`variant add --verify-version ${candidate.version}\`, and checking them with \`${files.graftCommand} sync --version ${candidate.version} --package ${candidate.package}${ecosystemFlag(candidate)} --install\`.
- Verify each graft's Invariants with the project's own tests at ${candidate.version} (add a test where none covers one). Graft only checks that a variant fits and installs; the behavior is yours to prove.
- If an invariant cannot be satisfied, mark the graft conflicted (\`mark <id> --status conflicted --history "…"\`) instead of forcing a pass.
- Write the pull request description (the skill's format, including how you verified the Invariants) to ${files.prBody}.
`;
}

/** gh's way of saying GitHub Actions (or this token) may not open pull requests here. */
export const isPrRefusal = (output) =>
  /not permitted to create or approve pull requests|Resource not accessible by integration|HTTP 403|must have (push|write) access/i.test(
    output,
  );

/** https://github.com/<owner>/<repo>, from the Actions environment or the origin remote. */
export function repoWebUrl(env, originUrl) {
  if (env.GITHUB_REPOSITORY) return `${(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/$/, '')}/${env.GITHUB_REPOSITORY}`;
  const m = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(originUrl ?? '');
  return m ? `https://github.com/${m[1]}` : undefined;
}

/**
 * Run the action. `deps` is injectable for tests: { sh, git, gh, log, writeOutput, writeSummary, tmpDir, cwd }.
 */
export async function runAction(rawOptions, deps) {
  const options = { ...rawOptions, graftCommand: resolveGraftCommand(rawOptions, deps) };
  const { cwd, log } = deps;
  const run = (command, extra = {}) => deps.sh(command, { cwd, ...extra });
  // The action's own git operations (branch switches, merges, the sync commit, the push) run
  // without the repository's hooks: a commitlint `commit-msg` hook rejects `graft: sync …`, and
  // `post-checkout` or `pre-push` hooks aren't meant for a bot (#32). An empty hooks directory
  // disables them on every platform; the action re-runs `graft sync` and CI checks the PR instead.
  const noHooks = `-c core.hooksPath=${quote(path.join(deps.tmpDir, 'no-hooks'))}`;
  const gitCmd = (rest) => `git ${noHooks} ${rest}`;
  const git = async (...args) => {
    const r = await deps.sh(gitCmd(args.map(quote).join(' ')), { cwd });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  const titleSearch = (s) => `in:title "${s.replaceAll('"', ' ').replace(/\s+/g, ' ').trim()}"`;
  const issueMarker = (branch) => (branch ? `<!-- graft-sync: ${branch} -->` : '');
  /** Open an issue once per title (or legacy title / branch marker). Returns { url, existing }. */
  const openIssue = async (title, body, file, branch, legacyTitles = []) => {
    const marker = issueMarker(branch);
    const matches = new Set([title, ...legacyTitles]);
    for (const q of [...matches].map(titleSearch)) {
      const existing = await run(`gh issue list --state open --search ${quote(q)} --json title,url,body`);
      const open =
        existing.code === 0
          ? JSON.parse(existing.stdout || '[]').find((i) => matches.has(i.title) || (marker && i.body?.includes(marker)))
          : undefined;
      if (open) return { url: open.url, existing: true };
    }
    const bodyFile = path.join(deps.tmpDir, file);
    const fullBody = marker && !body.includes(marker) ? `${body.trimEnd()}\n\n${marker}\n` : body;
    await writeFile(bodyFile, fullBody);
    const issue = await run(
      [`gh issue create --title ${quote(title)} --body-file ${quote(bodyFile)}`, ...options.labels.map((l) => `--label ${quote(l)}`)].join(
        ' ',
      ),
    );
    if (issue.code !== 0) throw new Error(`gh issue create failed: ${issue.stderr || issue.stdout}`);
    return { url: issue.stdout.trim().split('\n').pop(), existing: false };
  };
  /**
   * Open the pull request for a pushed sync branch. If Actions may not open PRs here, open an
   * issue with a one-click link instead. Any other `gh pr create` failure throws; the branch stays
   * pushed and the next run resumes it (see the existing-branch check).
   */
  const proposeBranch = async (result, { branch, base, title, issueTitle, legacyTitles, body, draft, file }) => {
    const bodyFile = path.join(deps.tmpDir, `body-${file}.md`);
    await writeFile(bodyFile, body);
    const pr = await run(
      [
        'gh pr create',
        `--base ${quote(base)}`,
        `--head ${quote(branch)}`,
        `--title ${quote(title)}`,
        `--body-file ${quote(bodyFile)}`,
        draft ? '--draft' : '',
        ...options.labels.map((l) => `--label ${quote(l)}`),
      ]
        .filter(Boolean)
        .join(' '),
    );
    if (pr.code !== 0 && isPrRefusal(`${pr.stderr}\n${pr.stdout}`)) {
      // Actions (or this token) may not open PRs here. The work is pushed; hand it over through
      // an issue with a one-click link to open the PR, rather than failing.
      const web = repoWebUrl(deps.env ?? process.env, (await run(gitCmd('remote get-url origin'))).stdout.trim());
      const compare = web ? `${web}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}?expand=1` : undefined;
      const note = [
        '> [!NOTE]',
        `> GitHub Actions may not open pull requests in this repository, so the change is on branch \`${branch}\`.`,
        compare
          ? `> **[Open the pull request](${compare})**${draft ? ' (as a draft: grafts still need attention)' : ''}.`
          : `> Open a pull request from \`${branch}\` into \`${base}\`${draft ? ' (as a draft: grafts still need attention)' : ''}.`,
        '> To let the action open pull requests itself, allow it under Settings → Actions → General, or pass a GitHub App token or a fine-grained PAT as `github-token` (PRs opened with those also trigger CI).',
        '',
      ].join('\n');
      const issue = await openIssue(issueTitle || title, `${note}\n${body}`, `pr-refused-${file}.md`, branch, legacyTitles);
      result.issue = issue.url;
      result.compareUrl = compare;
      result.outcome = 'pr-refused-issue';
      result.reasons.push(
        `pull request not allowed from Actions; branch ${branch} pushed, ${issue.existing ? 'issue already open' : 'issue opened'}: ${issue.url}`,
      );
      return;
    }
    if (pr.code !== 0) {
      throw new Error(`gh pr create failed: ${pr.stderr || pr.stdout}\nBranch ${branch} is pushed; the next run opens its pull request.`);
    }
    result.pullRequest = pr.stdout.trim().split('\n').pop();
    result.outcome = draft ? 'draft-pr' : 'pr';
  };
  /** The URL of a pull request (any state) from `branch`, or of an open issue matching `titlePrefixes` / `customTitles`. Throws if gh fails. */
  const findProposal = async (branch, titlePrefixes, customTitles = []) => {
    const prs = await run(`gh pr list --head ${quote(branch)} --state all --json url --limit 1`);
    if (prs.code !== 0) throw new Error(`gh pr list failed: ${prs.stderr || prs.stdout}`);
    const pr = JSON.parse(prs.stdout || '[]')[0];
    if (pr) return pr.url;
    const marker = issueMarker(branch);
    const exact = new Set(customTitles);
    const prefixes = Array.isArray(titlePrefixes) ? titlePrefixes : [titlePrefixes];
    const queries = [...new Set([...customTitles, ...prefixes])].map(titleSearch);
    for (const q of queries) {
      const issues = await run(`gh issue list --state open --search ${quote(q)} --json title,url,body`);
      if (issues.code !== 0) throw new Error(`gh issue list failed: ${issues.stderr || issues.stdout}`);
      const issue = JSON.parse(issues.stdout || '[]').find(
        (i) => exact.has(i.title) || prefixes.some((p) => i.title === p || i.title.startsWith(`${p} (`)) || i.body?.includes(marker),
      );
      if (issue) return issue.url;
    }
    return undefined;
  };
  const [authorName, authorEmail] = (() => {
    const m = /^(.*?)\s*<(.+)>$/.exec(options.author);
    return m ? [m[1], m[2]] : [options.author, 'graft@users.noreply.github.com'];
  })();

  // 1. Check the project as the workflow installed it, before any branch is touched: are the
  //    grafts actually applied (config, anchors, installed files = pristine + variant)?
  const check = options.check === 'off' ? undefined : await runCheck(options, run);
  const checkFailed = !!check && !check.ok;
  if (check) {
    const level = options.check === 'fail' ? 'error' : 'warning';
    for (const f of check.failures) log(`::${level} title=graft check::${f.replaceAll('\n', ' ')}`);
    if (check.ok) log(`graft: check passed (${check.reports.length} graft(s) applied as selected)`);
  }
  if (!options.sync) {
    await deps.writeOutput('check', JSON.stringify(check ?? null));
    await deps.writeOutput('results', '[]');
    await deps.writeOutput('pull-requests', '[]');
    await deps.writeSummary(check ? renderCheck(check, options.check) : '');
    return { results: [], check, failed: options.check === 'fail' && checkFailed };
  }

  // 2. Sync: look for newer upstream versions and propose them.
  const base = options.baseBranch || (await git('rev-parse', '--abbrev-ref', 'HEAD'));
  const skill = options.skillPath || path.resolve(deps.actionPath ?? '.', '../skill/SKILL.md');
  await mkdir(path.join(deps.tmpDir, 'no-hooks'), { recursive: true });

  const outdatedCmd = `${options.graftCommand} outdated --json${options.tags.length ? ` --tags ${quote(options.tags.join(','))}` : ''}`;
  const outdated = await run(outdatedCmd);
  if (outdated.code !== 0) throw new Error(`\`${outdatedCmd}\` failed (exit ${outdated.code}):\n${outdated.stderr || outdated.stdout}`);
  const entries = JSON.parse(outdated.stdout);
  // `packages` names a package (`lib`), or one in an ecosystem (`cargo:lib`).
  const wanted = (e) => !options.packages.length || options.packages.includes(e.package) || options.packages.includes(packageLabel(e));
  const candidates = entries
    .filter((e) => e.candidate && wanted(e))
    .map((e) => ({
      package: e.package,
      ecosystem: ecosystemOf(e),
      mechanism: e.mechanism,
      version: e.candidate.version,
      tag: e.candidate.tag,
      verified: e.verified,
      grafts: e.grafts,
      standalone: !!e.standalone,
    }));

  const results = entries
    .filter((e) => !e.candidate && wanted(e))
    .map((e) => ({ package: e.package, ecosystem: ecosystemOf(e), from: e.verified, outcome: 'up-to-date' }));
  if (!candidates.length) log('graft: all rootstock packages are up to date');

  // Syncing switches branches and resets the working tree (`checkout -f`, `clean -fd`), and
  // commits everything it finds with `add -A`. On anything but a clean checkout that would
  // silently discard work, or carry stray files into the sync PR (#24), so refuse first.
  if (candidates.length) {
    const tmpRel = path.relative(cwd, deps.tmpDir).split(path.sep).join('/');
    const tmpTop = tmpRel && !tmpRel.startsWith('..') ? tmpRel.split('/')[0] : undefined;
    const status = await run(gitCmd('status --porcelain --untracked-files=all'));
    if (status.code !== 0) throw new Error(`git status failed: ${status.stderr || status.stdout}`);
    const pending = status.stdout
      .split('\n')
      .filter((l) => l.trim() && !(tmpTop && (l.slice(3) === tmpTop || l.slice(3).startsWith(`${tmpTop}/`))));
    if (pending.length) {
      const shown = pending
        .slice(0, 10)
        .map((l) => l.slice(3))
        .join(', ');
      throw new Error(
        `the working tree has uncommitted changes or untracked files: ${shown}${pending.length > 10 ? ` and ${pending.length - 10} more` : ''}. ` +
          'Syncing switches branches and resets the working tree, so it would discard them (or commit them into a sync PR). ' +
          'Commit, stash or gitignore them, or run the action on a fresh checkout, as in CI.',
      );
    }
  }

  let dirty = false;
  let previous;
  for (const candidate of candidates) {
    const result = {
      package: candidate.package,
      ecosystem: candidate.ecosystem,
      from: candidate.verified,
      to: candidate.version,
      tag: candidate.tag,
      outcome: 'error',
      reasons: [],
    };
    results.push(result);
    // Outside npm the branch names the ecosystem too, so an npm `ms` and a crate `ms` never share one.
    // Watch grafts include the graft id so multiple watch grafts (or a watch + patch graft) on the same package never collide.
    const ecoPart = candidate.ecosystem === 'npm' ? '' : `${candidate.ecosystem}-`;
    const branchKey = isWatch(candidate) ? slug(candidate.grafts[0] || candidate.package) : slug(candidate.package);
    const branch = `${options.branchPrefix}${ecoPart}${branchKey}-${candidate.version}`;
    result.branch = branch;
    log(`graft: ${packageLabel(candidate)} ${candidate.verified} → ${candidate.version} (${candidate.tag}) on ${branch}`);
    try {
      const remote = await run(gitCmd(`ls-remote --exit-code --heads origin ${quote(branch)}`));
      if (remote.code === 0) {
        // The branch alone doesn't mean it was handled: an earlier run may have pushed it and then
        // failed to open its pull request (#33). Skip it only when it has a pull request (in any
        // state) or an open issue for this package@version; otherwise resume by proposing it.
        const defaultPrefix = `build: graft sync ${packageLabel(candidate)} to ${candidate.version}`;
        const legacyPrefix = `graft: sync ${packageLabel(candidate)} to ${candidate.version}`;
        const customTitles = options.issueTitle
          ? [
              formatTitle(options.issueTitle, { candidate, outcome: 'green' }),
              formatTitle(options.issueTitle, { candidate, outcome: 'needs-agent' }),
            ]
          : [];
        const handled = await findProposal(branch, [defaultPrefix, legacyPrefix], customTitles);
        if (handled) {
          result.outcome = 'skipped-existing';
          result.reasons.push(`branch ${branch} already exists on origin: ${handled}`);
          if (handled.includes('/pull/')) result.pullRequest = handled;
          else result.issue = handled;
          continue;
        }
        if (options.dryRun) {
          result.outcome = 'would-resume';
          result.reasons.push(`branch ${branch} exists on origin with no pull request or issue; would open its pull request`);
          continue;
        }
        await git('fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
        const commitSubject = await git('log', '-1', '--format=%s', `refs/remotes/origin/${branch}`);
        const commitBody = await git('log', '-1', '--format=%b', `refs/remotes/origin/${branch}`);
        const draft = /^Graft-Sync-Status:\s*needs-agent\s*$/m.test(commitBody) || commitSubject.includes('(needs attention)');
        const resumeOutcome = draft ? 'needs-agent' : 'green';
        const title = formatTitle(options.prTitle, { candidate, outcome: resumeOutcome });
        const issueTitle = formatTitle(options.issueTitle, { candidate, outcome: resumeOutcome });
        const legacyTitles = [formatTitle(LEGACY_TITLE, { candidate, outcome: resumeOutcome })];
        const body = [
          `## Graft sync: ${packageLabel(candidate)} ${candidate.verified} → ${candidate.version}`,
          '',
          `An earlier run of the Graft action pushed \`${branch}\` but could not open its pull request, so this run opens it. ` +
            'The sync report from that run is in its job log; run `graft sync` on this branch to see it again.',
          '',
        ].join('\n');
        result.resumed = true;
        await proposeBranch(result, {
          branch,
          base,
          title,
          issueTitle,
          legacyTitles,
          body,
          draft,
          file: branchKey,
        });
        continue;
      }

      const runSync = async (cmd) => {
        // Graft's progress and the output of the commands it runs (an upgrade command such as
        // `nx migrate`) go to stderr; stdout is the JSON report.
        deps.streamSync?.(`::group::${cmd}\n`);
        const r = await run(cmd, deps.streamSync ? { onStderr: deps.streamSync } : {});
        deps.streamSync?.('::endgroup::\n');
        let report;
        try {
          report = JSON.parse(r.stdout);
        } catch {
          throw new Error(`\`${cmd}\` did not print a JSON report (exit ${r.code}):\n${(r.stderr || r.stdout).slice(-4000)}`);
        }
        return { code: r.code, report };
      };

      let preNeedsAgent;
      if (options.onUnchanged === 'skip' && !options.probeObsolete && (!candidate.standalone || isWatch(candidate))) {
        const dryRunCmd = isWatch(candidate)
          ? `${options.graftCommand} sync --json --dry-run --version ${quote(candidate.version)} --id ${quote(candidate.grafts.join(','))}`
          : `${options.graftCommand} sync --json --dry-run --version ${quote(candidate.version)} --package ${quote(candidate.package)}${ecosystemFlag(candidate)}`;
        const pre = await runSync(dryRunCmd);
        if (pre.code === 2) {
          result.syncExitCode = 2;
          result.reasons.push(...pre.report.grafts.filter((g) => g.outcome === 'error').flatMap((g) => g.reasons));
          throw new Error(`graft sync reported a tooling error for ${packageLabel(candidate)}@${candidate.version}`);
        }
        const regenerated = pre.report.grafts.some((g) => g.regenerated && !g.regenerated.rolledBack);
        if (pre.code === 0 && !regenerated) {
          result.syncExitCode = 0;
          result.grafts = pre.report.grafts.map((g) => ({ id: g.id, outcome: g.outcome }));
          result.outcome = 'skipped-unchanged';
          result.reasons.push(
            isWatch(candidate)
              ? `no watched upstream files changed in ${packageLabel(candidate)}@${candidate.version}; skipping (on-unchanged: skip)`
              : `existing variant(s) already fit ${packageLabel(candidate)}@${candidate.version}; skipping upgrade (on-unchanged: skip)`,
          );
          for (const g of pre.report.grafts.filter((x) => x.nearbyChanges)) {
            result.reasons.push(
              `${g.id}: nearby upstream changes in ${g.nearbyChanges.files.join(', ')} (${g.nearbyChanges.hunks} hunk(s)); review whether this graft is still needed`,
            );
          }
          continue;
        }
        if (pre.code === 1 && !options.agentCommand) {
          result.syncExitCode = 1;
          result.grafts = pre.report.grafts.map((g) => ({ id: g.id, outcome: g.outcome }));
          result.reasons.push(
            ...pre.report.grafts.filter((g) => g.outcome === 'needs-agent').map((g) => `${g.id}: ${g.reasons.join('; ')}`),
          );
          if (options.onNeedsAgent === 'skip') {
            result.outcome = 'needs-agent';
            continue;
          }
          const issueTitle = formatTitle(options.issueTitle, { candidate, outcome: 'needs-agent' });
          const legacyTitles = [formatTitle(LEGACY_TITLE, { candidate, outcome: 'needs-agent' })];
          const body = renderPrBody({ candidate, report: pre.report, outcome: 'needs-agent' });
          if (options.dryRun) {
            result.outcome = 'would-open-issue';
            result.body = body;
            continue;
          }
          const issue = await openIssue(issueTitle, body, `issue-${branchKey}.md`, branch, legacyTitles);
          result.issue = issue.url;
          if (issue.existing) {
            result.outcome = 'skipped-existing';
            result.reasons.push(`issue already open: ${issue.url}`);
          } else result.outcome = 'issue';
          continue;
        }
        if (pre.code === 1) preNeedsAgent = pre;
      }

      if (dirty) {
        await git('checkout', '-f', base);
        await git('clean', '-fd');
        // Reset what the previous candidate installed outside git, in its own ecosystem. A repo-mode
        // graft installs nothing, and Cargo and Go keep everything they install in git.
        const reset = previous && !previous.standalone ? detectResetCommand(cwd, previous.ecosystem, options.installCommand) : null;
        if (reset) {
          const r = await run(reset);
          if (r.code !== 0) throw new Error(`\`${reset}\` failed:\n${r.stderr || r.stdout}`);
        }
      }
      dirty = true;
      previous = candidate;
      await git('checkout', '-B', branch, base);

      const probeFlag = options.probeObsolete ? ' --probe-obsolete' : '';
      const syncCmd = candidate.standalone
        ? `${options.graftCommand} sync --json --version ${quote(candidate.version)} --id ${quote(candidate.grafts.join(','))}${probeFlag}`
        : `${options.graftCommand} sync --json --version ${quote(candidate.version)} --package ${quote(candidate.package)}${ecosystemFlag(candidate)} --install${probeFlag}`;
      // Repo mode: Graft leaves its result (or, for an agent, git's merge with conflict markers)
      // as a branch in its cache clone; the PR branch takes that whole tree. When Graft names the
      // upstream commit the result sits on, the commit is a merge of it (with the result's tree),
      // so the fork keeps upstream in its history, as `git merge upstream/main` would.
      const adopt = async (ref) => {
        await git('fetch', '--quiet', ref.repo, ref.ref);
        if (ref.upstream) {
          const merging = (await run(gitCmd('rev-parse -q --verify MERGE_HEAD'))).stdout.trim();
          if (!merging)
            await git(
              '-c',
              `user.name=${authorName}`,
              '-c',
              `user.email=${authorEmail}`,
              'merge',
              '--quiet',
              '--no-ff',
              '--no-commit',
              '-s',
              'ours',
              '--allow-unrelated-histories',
              ref.upstream,
            );
          else if (merging !== ref.upstream)
            throw new Error(`adopting ${ref.ref}: already merging ${merging}, not upstream ${ref.upstream}`);
        }
        await git('read-tree', '-u', '--reset', 'FETCH_HEAD');
      };
      const adoptFrom = async (report, code) => {
        if (!candidate.standalone) return;
        const g = report.grafts.find((x) => x.outcome !== 'skipped');
        if (code === 0 && g?.materialized?.fetch) await adopt(g.materialized.fetch);
        else if (code === 1 && g?.agentStart?.ref) await adopt(g.agentStart);
      };
      const syncOnce = () => runSync(syncCmd);

      let { code, report } = preNeedsAgent ?? (await syncOnce());
      result.syncExitCode = code;
      if (code === 2) {
        result.reasons.push(...report.grafts.filter((g) => g.outcome === 'error').flatMap((g) => g.reasons));
        throw new Error(`graft sync reported a tooling error for ${packageLabel(candidate)}@${candidate.version}`);
      }
      await adoptFrom(report, code);

      let agentBody;
      if (code === 1 && options.agentCommand) {
        const files = {
          skill,
          reportJson: path.join(cwd, '.grafts/.report/sync.json'),
          reportMarkdown: path.join(cwd, '.grafts/.report/sync.md'),
          prBody: path.join(deps.tmpDir, `pr-body-${branchKey}.md`),
          prompt: path.join(deps.tmpDir, `prompt-${branchKey}.md`),
          graftCommand: options.graftCommand,
          branch,
        };
        const renderPrompt = isWatch(candidate)
          ? renderWatchAgentPrompt
          : candidate.standalone
            ? renderStandaloneAgentPrompt
            : renderAgentPrompt;
        await writeFile(files.prompt, renderPrompt({ candidate, report, files }));
        log(`graft: handing ${packageLabel(candidate)}@${candidate.version} to the agent`);
        const agent = await run(options.agentCommand, {
          env: {
            GRAFT_PROMPT_FILE: files.prompt,
            GRAFT_SKILL_PATH: files.skill,
            GRAFT_COMMAND: options.graftCommand,
            GRAFT_REPORT_JSON: files.reportJson,
            GRAFT_REPORT_MD: files.reportMarkdown,
            GRAFT_PR_BODY_FILE: files.prBody,
            GRAFT_PACKAGE: candidate.package,
            GRAFT_ECOSYSTEM: candidate.ecosystem,
            GRAFT_TARGET_VERSION: candidate.version,
            GRAFT_BRANCH: branch,
          },
          onOutput: deps.streamAgent ? (c) => process.stdout.write(c) : undefined,
        });
        result.agentExitCode = agent.code;
        if (agent.code !== 0) result.reasons.push(`agent command exited ${agent.code}`);
        // Never trust the agent's word: re-run the deterministic pass on its work.
        ({ code, report } = await syncOnce());
        result.syncExitCode = code;
        if (code === 2) throw new Error(`graft sync reported a tooling error after the agent ran`);
        // Green: take Graft's result (it records the verification). Still failing: keep the agent's work.
        if (code === 0) await adoptFrom(report, code);
        if (existsSync(files.prBody)) agentBody = await readFile(files.prBody, 'utf8');
        result.agent = true;
      }

      const outcome = code === 0 ? 'green' : 'needs-agent';
      result.grafts = report.grafts.map((g) => ({ id: g.id, outcome: g.outcome }));
      if (outcome === 'needs-agent')
        result.reasons.push(...report.grafts.filter((g) => g.outcome === 'needs-agent').map((g) => `${g.id}: ${g.reasons.join('; ')}`));
      if (outcome === 'needs-agent' && options.onNeedsAgent === 'skip') {
        result.outcome = 'needs-agent';
        continue;
      }

      const tmpRel = path.relative(cwd, deps.tmpDir).split(path.sep).join('/');
      const changed =
        (await git('status', '--porcelain'))
          .split('\n')
          .filter((l) => l.trim() && !(tmpRel && !tmpRel.startsWith('..') && l.slice(3).startsWith(tmpRel.split('/')[0]))).length > 0;
      const title = formatTitle(options.prTitle, { candidate, outcome });
      const issueTitle = formatTitle(options.issueTitle, { candidate, outcome });
      const legacyTitles = [formatTitle(LEGACY_TITLE, { candidate, outcome })];
      const body = renderPrBody({ candidate, report, agentBody, outcome });
      if (!changed && outcome === 'green') {
        result.outcome = 'no-changes';
        result.reasons.push('sync made no file changes; nothing to propose');
        continue;
      }
      if (!changed) {
        // Static checks failed, so nothing was installed and there is nothing to commit:
        // hand off through an issue carrying the report (once per package@version).
        if (options.dryRun) {
          result.outcome = 'would-open-issue';
          result.body = body;
          continue;
        }
        const issue = await openIssue(issueTitle, body, `issue-${branchKey}.md`, branch, legacyTitles);
        result.issue = issue.url;
        if (issue.existing) {
          result.outcome = 'skipped-existing';
          result.reasons.push(`issue already open: ${issue.url}`);
        } else result.outcome = 'issue';
        continue;
      }
      if (options.dryRun) {
        result.outcome = outcome === 'green' ? 'would-open-pr' : 'would-open-draft-pr';
        result.body = body;
        continue;
      }
      await git('add', '-A');
      if (tmpRel && !tmpRel.startsWith('..')) await run(gitCmd(`reset -q -- ${quote(tmpRel.split('/')[0])}`));
      const commitBody =
        outcome === 'needs-agent'
          ? `Upstream ${packageLabel(candidate)}@${candidate.version} (${candidate.tag}). Generated by graft sync.\n\nGraft-Sync-Status: needs-agent`
          : `Upstream ${packageLabel(candidate)}@${candidate.version} (${candidate.tag}). Generated by graft sync.`;
      await deps
        .sh(
          gitCmd(
            `-c user.name=${quote(authorName)} -c user.email=${quote(authorEmail)} commit -q -m ${quote(title)} -m ${quote(commitBody)}`,
          ),
          { cwd },
        )
        .then((r) => {
          if (r.code !== 0) throw new Error(`git commit failed: ${r.stderr}`);
        });
      await git('push', '-u', 'origin', branch);
      await proposeBranch(result, {
        branch,
        base,
        title,
        issueTitle,
        legacyTitles,
        body,
        draft: outcome === 'needs-agent',
        file: branchKey,
      });
    } catch (err) {
      result.outcome = 'error';
      result.reasons.push(err.message);
      log(`graft: ${packageLabel(candidate)}@${candidate.version} failed: ${err.message}`);
    }
  }

  if (dirty) {
    // Leave the workspace on the base branch with no files left over from sync runs.
    await run(gitCmd(`checkout -f ${quote(base)}`));
    await run(gitCmd('clean -fd'));
  }
  await deps.writeOutput('check', JSON.stringify(check ?? null));
  await deps.writeOutput('results', JSON.stringify(results));
  await deps.writeOutput('pull-requests', JSON.stringify(results.filter((r) => r.pullRequest).map((r) => r.pullRequest)));
  await deps.writeSummary((check ? renderCheck(check, options.check) : '') + renderSummary(results));
  return { results, check, failed: results.some((r) => r.outcome === 'error') || (options.check === 'fail' && checkFailed) };
}

/**
 * Run `graft check --json` against the installed tree. Never throws: a tooling error (exit 2,
 * or output that is not a JSON report) is itself a failed check.
 */
export async function runCheck(options, run) {
  const command = `${resolveGraftCommand(options)} check --json`;
  const r = await run(command);
  let reports;
  try {
    reports = JSON.parse(r.stdout);
    if (!Array.isArray(reports)) throw new Error('not an array');
  } catch {
    const detail = (r.stderr || r.stdout).trim().split('\n').slice(-5).join(' ') || `exit ${r.code}`;
    return { ok: false, exitCode: r.code, reports: [], failures: [`\`${command}\` failed: ${detail}`] };
  }
  const failures = [];
  const rows = reports.map((rep) => {
    const problems = [
      ...(rep.errors ?? []),
      ...(rep.anchors ?? []).filter((a) => !a.matched).map((a) => `anchor ${a.name} missed in ${a.file}${a.error ? ` (${a.error})` : ''}`),
    ];
    for (const p of problems) failures.push(`${rep.graft} (${rep.package}@${rep.version}): ${p}`);
    return {
      graft: rep.graft,
      package: rep.package,
      version: rep.version,
      variant: rep.variant?.module ?? null,
      ok: !!rep.ok && problems.length === 0,
      problems,
    };
  });
  return { ok: r.code === 0 && rows.every((x) => x.ok), exitCode: r.code, reports: rows, failures };
}

export function renderCheck(check, mode) {
  const lines = ['## Graft check', ''];
  if (!check.reports.length && check.failures.length) {
    lines.push(`❌ ${check.failures[0]}`, '');
    return `${lines.join('\n')}\n`;
  }
  if (!check.reports.length) return `${[...lines, 'No active grafts.', ''].join('\n')}\n`;
  lines.push('| Graft | Installed | Variant | Result |', '|---|---|---|---|');
  for (const r of check.reports)
    lines.push(
      `| ${r.graft} | ${r.package}@${r.version} | ${r.variant ?? '—'} | ${r.ok ? '✅ applied' : `❌ ${r.problems.length} problem(s)`} |`,
    );
  const bad = check.reports.filter((r) => !r.ok);
  for (const r of bad) lines.push('', `**${r.graft}**`, ...r.problems.map((p) => `- ${p.split('\n')[0]}`));
  if (bad.length) {
    lines.push(
      '',
      mode === 'fail' ? 'The job fails because the installed tree does not match the grafts.' : '_Reported as a warning (`check: warn`)._',
    );
  }
  return `${lines.join('\n')}\n\n`;
}

const ICON = {
  'pr-refused-issue': '📝',
  pr: '✅',
  'draft-pr': '🛠️',
  issue: '🛠️',
  'would-open-issue': '🛠️ (dry run)',
  'needs-agent': '🛠️',
  'skipped-existing': '⏭️',
  'skipped-unchanged': '⏭️',
  'up-to-date': '✔️',
  'no-changes': '➖',
  'would-open-pr': '✅ (dry run)',
  'would-open-draft-pr': '🛠️ (dry run)',
  'would-resume': '🔁 (dry run)',
  error: '❌',
};

export function renderSummary(results) {
  const lines = ['## Graft sync', '', '| Package | Verified → Candidate | Outcome | Link |', '|---|---|---|---|'];
  for (const r of results)
    lines.push(
      `| ${packageLabel(r)} | ${r.from} → ${r.to ?? '—'} | ${ICON[r.outcome] ?? ''} ${r.outcome} | ${r.pullRequest ?? r.issue ?? ''} |`,
    );
  const notes = results.filter((r) => r.reasons?.length);
  for (const r of notes) lines.push('', `**${packageLabel(r)}**`, ...r.reasons.map((x) => `- ${x.split('\n')[0]}`));
  return `${lines.join('\n')}\n`;
}
