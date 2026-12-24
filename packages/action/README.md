# Graft sync GitHub Action

First runs **`graft check`** on the installed tree, then polls for a newer version of each graft's rootstock package: npm dist-tags, the newest release and prerelease for Cargo, Go and PyPI packages (`latest`, `next`), or, for [repo-mode forks](#repo-mode-forks-that-are-the-product) and [watch grafts](#watch-mode-clean-room-reimplementations), the upstream's git tags, tracked branch, or registry dist-tags. When there's a newer version, it runs
Graft's deterministic first pass and then does one of the following:

| `graft sync` result | Action |
|---|---|
| ✅ every graft green with existing variants unchanged (or zero watched upstream changes) | Skips the upgrade by default (`on-unchanged: skip`) — nothing in the graft needs work. Set `on-unchanged: pr` to upgrade/bump `verified` and open a PR anyway (generator regenerations and repo-mode forks always open a **PR**) |
| 🛠️ needs an agent, `agent-command` set | Runs your agent with the report and the skill (the agent drives Graft through its CLI). Then **re-runs `graft sync`** itself, never trusting the agent's word. Green → PR (with the agent's description). Still failing → **draft PR** |
| 🛠️ needs an agent, no agent (or nothing to commit) | Opens an **issue** with the sync report, once per package@version |
| 📝 a PR to open, but Actions may not open PRs here | Pushes the branch anyway and opens an **issue** with the report and a one-click "Open the pull request" link (see [Tokens](#tokens-and-pull-requests)). Not an error |
| ❌ tooling error | Fails the job for that package and still processes the others |

Each package@version gets its own branch (`graft/sync-<package>-<version>`; outside npm, `graft/sync-<ecosystem>-<package>-<version>`; for `watch` grafts, `graft/sync-<graft-id>-<version>` so multiple watches or a watch + patch on the same package never collide). A package@version whose branch already has a pull request (open or closed) or an open issue is skipped, so the action is safe to run on a schedule. A branch with neither (an earlier run pushed it but couldn't open its pull request) is **resumed**: the action opens its pull request as pushed, without syncing again.

Syncing switches branches and resets the working tree, so when there is something to sync the action **requires a clean working tree**. That's what CI gives it. If the tree has uncommitted changes or untracked files that aren't gitignored, it stops before touching any branch and lists them. This includes `dry-run`. Without the check it would discard them, or commit them into a sync PR. Check-only runs (`sync: false`) and runs with nothing to sync don't need a clean tree.

The action's own git operations (switching branches, the sync commit, the push) run **without the repository's git hooks**. A commitlint `commit-msg` hook would reject the `graft: sync …` commit, and `pre-push` or `post-checkout` hooks aren't meant for a bot. The action re-runs `graft sync` itself, and your CI checks the PR. The repository's hook configuration isn't changed, and an `agent-command` runs with your hooks as usual.

## `graft check`

Before touching any branch, the action checks the project as the workflow installed it. For every active graft:
- **the package-manager configuration** must apply the selected variant;
- **anchors** must match;
- **each patched file in the installed copy** (`node_modules`, the crate or module cargo and go resolve, site-packages) must equal pristine upstream + that variant.

This catches grafts that were silently dropped: an `--ignore-scripts` install, a stale vendored tarball, a hand-edited lock, a patch reverted by a "repair" pass, a Cargo `[patch]` listed under `[[patch.unused]]`, a Go `replace` the go command ignores, a wheel pip left "already satisfied".

- `check: fail` (default) annotates each problem and fails the job, after the sync work is done.
- `check: warn` annotates only. `check: off` skips it.
- `sync: false` runs only the check, with annotations and the job summary.

In ordinary CI you don't need the action for this: run the CLI right after installing. Some organizations only allow approved third-party actions, and a `run` step needs no approval.

```yaml
      - run: npm ci --ignore-scripts
      - run: npx graft check                                                   # the project depends on @graftsync/cli
      # or, without the dependency:
      #   pnpm dlx github:brandonroberts/graft#latest check
      #   npx -y --allow-git=all github:brandonroberts/graft#latest check
      #   bunx --bun github:brandonroberts/graft#latest check                  # Bun >= 1.4
```

## Usage

```yaml
name: Graft sync
on:
  schedule: [{ cron: '23 7 * * 1' }]
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
  issues: write
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npm ci
      - uses: brandonroberts/graft/packages/action@latest
        with:
          tags: latest         # only stable releases (see below)
```

Use **`@latest`** to follow the distribution branch, or **pin to a UTC timestamp tag** (e.g. `@20261203T204500Z`, or that tag's commit SHA). The `latest` branch and timestamp tags ship the compiled native Blood CLI (`dist/graft`) alongside the zero-dependency `dist/bin.js` launcher and action, so when `graft-command` is omitted the action runs `dist/graft` (falling back to `dist/bin.js`) automatically — no project dependency on `@graftsync/cli` required. On `@main` (or when neither binary is present), omitted `graft-command` falls back to `npx --no-install graft`.

**Bun projects** (Bun ≥ 1.4) can run the CLI under Bun by setting `graft-command` (GitHub-hosted runners already include `node` and `npm`, which the action harness and registry fetches still use):

```yaml
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - uses: brandonroberts/graft/packages/action@latest
        with:
          graft-command: bunx --bun github:brandonroberts/graft#latest
          tags: latest
```

**Prereleases:** the default `tags` (`latest,next,rc,beta`) proposes the highest newer version on any of them, so a beta of your dependency gets a sync PR. Set `tags: latest` to follow stable releases only.

Enable **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**, or use a GitHub App token (below).

**Cargo, Go and PyPI projects** have no `package.json` to install the CLI from, so set up the project's own tool first (cargo, go, and uv or pip with the project's virtualenv: Graft reads the installed copy through `.venv/bin/python` by default) and let `@latest` run its bundled CLI:

```yaml
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: uv sync --locked            # or: python -m venv .venv && .venv/bin/pip install -r requirements.txt
      - uses: brandonroberts/graft/packages/action@latest
```

## Tokens and pull requests

With the default `GITHUB_TOKEN`, two GitHub rules apply:

- **Actions may not be allowed to open PRs.** That's the default for new repositories and organizations, and some organizations lock it. The action then still pushes the sync branch, and opens an issue linking a one-click compare page to open the PR yourself (outcome `pr-refused-issue`, not an error).
- **PRs opened with `GITHUB_TOKEN` don't trigger other workflows.** Your `on: pull_request` CI won't run on the sync PR until someone pushes to it. With Graft running no tests of its own, that CI is what checks the sync PR's behavior, so this matters.

A **GitHub App token** (or a fine-grained PAT with contents, pull requests and issues write) avoids both: PR creation isn't governed by that repository setting, and its PRs trigger CI like anyone's.

```yaml
      - uses: actions/create-github-app-token@v3
        id: app-token
        with:
          app-id: ${{ vars.GRAFT_APP_ID }}
          private-key: ${{ secrets.GRAFT_APP_PRIVATE_KEY }}
      - uses: brandonroberts/graft/packages/action@latest
        with:
          github-token: ${{ steps.app-token.outputs.token }}
```

The app needs repository permissions *Contents*, *Pull requests* and *Issues*: read and write.

## Repo mode (forks that are the product)

For a `fork` graft with `install: none` that lives in the fork itself (e.g. a translated docs site), the action:

- finds the target with `graft outdated`: the newest upstream release tag, or the tip of `fork.track` as `<version>+<commit>`;
- runs `graft sync --version <target> --id <graft>` (nothing is installed);
- **green:** takes Graft's rebased result (`graft/<id>/<version>` in the cache clone) as the whole tree of the PR branch, graft.md included, and opens a PR. The commit is a **merge** of the upstream commit the result sits on (with the result's tree), so the fork keeps upstream in its history, as a manual `git merge upstream/main` would, and later syncs, by Graft or by hand, start from there;
- **conflicts:** takes Graft's `-agent` branch (git's merge, conflict markers in the listed files, graft.md at the new version), as the same merge. With `agent-command`, the agent resolves the markers in place and the action re-runs `graft sync`; green → PR with Graft's result. Otherwise → a **draft PR** listing the files to resolve.

The project must gitignore `.grafts/.cache/` and `.grafts/.report/`.

## Watch mode (clean-room reimplementations)

For a `watch` graft tracking upstream commits or pristine artifacts into a clean-room reimplementation:

- **Zero watched upstream changes:** skipped by default under `on-unchanged: skip` without branching, running an agent, or opening a PR (set `on-unchanged: pr` to open a PR bumping `rootstock.verified`).
- **Watched upstream files changed:** without `agent-command`, opens an issue carrying the upstream commit list and sync report. With `agent-command`, hands off a watch-specific prompt telling the agent to classify each commit as port vs. skip, port applicable fixes with regression tests into `localTargets`, verify the tests in `## Invariants`, and record `rootstock.verified` + `## History` via `graft mark`; the action then re-runs `graft sync --version <target> --id <id>` and opens a PR on green (or a draft PR if still failing).

## Logs

Each `graft sync` run shows in the job log as a collapsible group with Graft's progress and the output of the commands it runs, such as an `upgrade` command (`nx migrate`, and any agent it starts). The JSON report it parses isn't printed.

## Handing failures to an agent

`agent-command` is any shell command. The action doesn't assume a particular agent. The command runs on the sync branch with these variables set:

| Variable | Contents |
|---|---|
| `GRAFT_PROMPT_FILE` | The task, written for an agent |
| `GRAFT_SKILL_PATH` | The `graft-sync` SKILL.md |
| `GRAFT_COMMAND` | How to run the graft CLI (the `graft-command` input) |
| `GRAFT_REPORT_MD`, `GRAFT_REPORT_JSON` | The sync report |
| `GRAFT_PR_BODY_FILE` | Where the agent writes the PR description |
| `GRAFT_PACKAGE`, `GRAFT_ECOSYSTEM`, `GRAFT_TARGET_VERSION`, `GRAFT_BRANCH` | What's being synced |

Example with Claude Code. Adjust the flags to your agent:

```yaml
      - uses: brandonroberts/graft/packages/action@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          agent-command: >
            npx -y @anthropic-ai/claude-code -p "$(cat "$GRAFT_PROMPT_FILE")"
            --append-system-prompt "$(cat "$GRAFT_SKILL_PATH")"
            --permission-mode acceptEdits
            --allowedTools "Bash($GRAFT_COMMAND:*)"
```

The agent must not commit, push or open PRs. The action does that after re-verifying the agent's work.

## Inputs

| Input | Default | |
|---|---|---|
| `github-token` | `${{ github.token }}` | Used by `gh` for PRs and issues |
| `working-directory` | `.` | Directory containing `.grafts/` |
| `graft-command` | bundled CLI on `latest` / timestamp tags, else `npx --no-install graft` | How to run the CLI |
| `tags` | `latest,next,rc,beta` | Dist-tags to consider. The highest newer version wins, so prereleases are preferred |
| `packages` | all | Restrict to these rootstock packages (`cargo:itoa` names one outside npm) |
| `agent-command` | — | See above |
| `on-needs-agent` | `report` | `report`: a draft PR if there are changes, otherwise an issue. `skip`: job summary only |
| `on-unchanged` | `skip` | `skip`: skip the upgrade (without running install/upgrade commands) when existing variants already fit unchanged, and only act when a graft needs a new or regenerated variant, or looks upstreamed (repo-mode forks still open PRs). `pr`: also upgrade and open a PR when variants are unchanged |
| `install-command` | from lockfile | Reinstall used between npm packages. Other ecosystems reset themselves between packages: nothing for Cargo and Go (their lockfiles and vendored copies are in git), `uv sync --locked`, `poetry install` or `pip install -r requirements.txt` for PyPI |
| `base-branch` | checked-out branch | PR base |
| `branch-prefix` | `graft/sync-` | |
| `labels` | — | Labels for PRs and issues; they must already exist |
| `pr-title` | `build: graft sync {package} to {version}{status}` | Title template for pull requests and sync commits (`{package}`, `{version}`, and `{status}`, which expands to ` (needs attention)` when grafts need attention) |
| `issue-title` | `build: graft sync {package} to {version}{status}` | Title template for opened issues (`{package}`, `{version}`, and `{status}`, which expands to ` (needs attention)` when grafts need attention) |
| `commit-author` | `github-actions[bot]` | |
| `skill-path` | bundled `SKILL.md` | |
| `dry-run` | `false` | Run sync without pushing or opening anything |
| `probe-obsolete` | `false` | Pass `--probe-obsolete` to `graft sync` and install unchanged candidates so grafts with a `probe` command run their without-variant obsolescence check. When `false` (default), probes only run when the action already installs (`on-unchanged: pr` or a regenerated variant); `on-unchanged: skip` still surfaces any `nearbyChanges` in the job summary |
| `check` | `fail` | `fail`, `warn` or `off`: run `graft check` on the installed tree first |
| `sync` | `true` | `false` runs only the check |

## Outputs

- `check`: the JSON check result (`ok`, per-graft reports, failures), or `null` when the check is off.
- `results`: a JSON array with one entry per package: `outcome` (`pr`, `draft-pr`, `issue`, `pr-refused-issue`, `skipped-existing`, `skipped-unchanged`, `up-to-date`, `no-changes`, `needs-agent`, `would-resume` in a dry run, or `error`; `resumed: true` marks a PR opened for a branch an earlier run pushed), versions, the link, and reasons.
- `pull-requests`: a JSON array of the PR URLs that were opened.

A summary table is also written to the job summary.
