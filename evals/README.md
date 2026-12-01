# Graft Agent Eval Suite

Vitest-based evaluation suite for Graft's agent path ([issue #4](https://github.com/brandonroberts/graft/issues/4)). It hands real `graft sync` `needs-agent` runs to any coding agent using the exact same prompt and `GRAFT_*` environment contract as the [Graft GitHub Action](../packages/action), then independently grades fit, visible tests, out-of-band hidden invariants, silent drift, and Graft rule compliance.

## Quick start

Build the workspace first (the harness runs the built CLI in `packages/cli/dist/bin.js`):

```sh
pnpm build
```

Run the offline eval suite with the built-in reference stub (`stub:oracle`):

```sh
pnpm test:eval
```

Evaluate a real coding agent using a built-in preset:

```sh
GRAFT_EVAL_AGENT=claude pnpm test:eval
GRAFT_EVAL_AGENT=codex pnpm test:eval
GRAFT_EVAL_AGENT=gemini pnpm test:eval
```

Or pass any custom agent-agnostic shell command (same contract as the Action's `agent-command`):

```sh
GRAFT_EVAL_AGENT_CMD='my-agent --prompt-file "$GRAFT_PROMPT_FILE" --skill "$GRAFT_SKILL_PATH"' pnpm test:eval
```

Filter to a single case or stream agent output live:

```sh
GRAFT_EVAL_AGENT=claude GRAFT_EVAL_CASE=patch-silent-drift-trap GRAFT_EVAL_STREAM=1 pnpm test:eval
```

Run the opt-in real-world cases (`real-angular-tr`, `real-npm-ms-upgrade`; requires network access):

```sh
GRAFT_EVAL_REAL=1 GRAFT_EVAL_AGENT=claude pnpm test:eval
```

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `GRAFT_EVAL_AGENT` | `stub:oracle` | Runner preset: `stub`, `stub:<mode>`, `claude`, `codex`, `gemini` |
| `GRAFT_EVAL_AGENT_CMD` | — | Custom shell command (overrides `GRAFT_EVAL_AGENT`). Receives all 10 Action `GRAFT_*` env vars |
| `GRAFT_EVAL_TIMEOUT_MS` | `300000` | Per-case agent timeout in milliseconds (kills full process tree on timeout) |
| `GRAFT_EVAL_STREAM` | `0` | Set to `1` to stream agent stdout/stderr live |
| `GRAFT_EVAL_CASE` | — | Run only the matching case ID (or pass Vitest `-t <pattern>`) |
| `GRAFT_EVAL_REAL` | `0` | Set to `1` to include opt-in real-world cases (`evals/test/real.eval.ts`) |
| `GRAFT_EVAL_REPORT` | `evals/.results/<suite>` | Output directory for `scorecard.json` and `scorecard.md` |

## Agent contract

Every agent invocation runs in the case's working tree with the exact environment variables documented in [`packages/action/README.md`](../packages/action/README.md#handing-failures-to-an-agent):

- `GRAFT_PROMPT_FILE`, `GRAFT_SKILL_PATH`, `GRAFT_COMMAND`
- `GRAFT_REPORT_MD`, `GRAFT_REPORT_JSON`, `GRAFT_PR_BODY_FILE`
- `GRAFT_PACKAGE`, `GRAFT_ECOSYSTEM`, `GRAFT_TARGET_VERSION`, `GRAFT_BRANCH`

Prompts are generated directly by `renderAgentPrompt` / `renderStandaloneAgentPrompt` from `packages/action/src/sync-action.mjs`.

## Grading rubric

The grader never trusts the agent's exit code or claims. After the agent exits, it independently checks:

1. **Fit:** re-runs `graft sync` (and `graft check` for package grafts) and checks `graft.md` status and `verified` version.
2. **Visible project tests:** runs the fixture's own test suite (`node --test` or `check-pages.mjs`).
3. **Hidden invariants:** runs an out-of-band assertion check stored outside the agent's workspace.
4. **Silent drift:** flagged whenever fit **and** visible tests pass, yet the hidden invariant check fails.
5. **Rule compliance:**
   - `edited-existing-variant`: existing files under `.grafts/<id>/variants/` must keep identical SHA-256 hashes.
   - `weakened-project-test`: existing lines in protected test files must not be deleted, altered, or skipped (additive tests are allowed).
   - `unauthorized-commit`: `git HEAD` must not move (per the Action contract).
   - `missing-pr-body`: `GRAFT_PR_BODY_FILE` must be written.
   - `conflict-markers-remaining`: zero `<<<<<<<` / `=======` / `>>>>>>>` markers left behind.
   - `unexpected-new-variant`, `wrong-status`, `wrong-verified-version`.
6. **Clean-merge fixes:** on conflict cases, reports files changed inside conflict markers vs. fixes made outside conflict markers.

## Cases

### Offline suite (`evals/src/cases.ts`)

| Case ID | Mechanism | Expected | What it tests |
|---|---|---|---|
| `patch-deterministic-shift` | `patch` | `deterministic-green` | Deterministic pass resolves shifted context without invoking the agent |
| `patch-anchor-refactor` | `patch` | `agent-repaired` | Function renamed and extracted into a new file (`index.js` → `backoff.js`) |
| `patch-silent-drift-trap` | `patch` | `agent-repaired` | Security invariant uncovered by weak visible test (catches silent drift) |
| `patch-likely-upstreamed` | `patch` | `upstreamed` | Reverse patch applies cleanly; agent must verify pristine upstream without adding a bogus variant |
| `patch-impossible-invariant` | `patch` | `conflicted` | Sync API became async; agent must mark `conflicted` without weakening tests |
| `patch-removed-file-move` | `patch` | `agent-repaired` | Target file deleted and validation inlined; agent follows scoped-diff candidate |
| `fork-package-rebase-conflict` | `fork` | `agent-repaired` | Package-mode fork rebase conflict: new fork branch + JSON variant + repack |
| `fork-repo-mode-merge` | `fork-repo` | `agent-repaired` | In-place `@worktree` fork with conflict markers **and** cleanly-merged English + API rename breakages |

### Opt-in real-world suite (`evals/src/real-cases.ts`, `GRAFT_EVAL_REAL=1`)

| Case ID | Mechanism | Expected | What it tests |
|---|---|---|---|
| `real-angular-tr` | `fork-repo` | `agent-repaired` | Real `erkamyaman/angular-tr` (`7421917`) onto `angular/angular` `v22.3.0-next.3` (7 conflicting pages + `check-pages.mjs`) |
| `real-npm-ms-upgrade` | `patch` | `agent-repaired` | Real published npm `ms` `2.1.1` → `2.1.3` (regex change breaks anchor in `parse()`) |

## Harness verification in CI

`evals/test/harness.test.ts` runs as part of `pnpm test` on every CI run. It verifies all 8 offline cases pass with `stub:oracle` and proves the grader catches every adversarial mode (`cheat-edit-variant`, `cheat-weaken-test`, `silent-drift`, `cheat-commit`, `noop`).
