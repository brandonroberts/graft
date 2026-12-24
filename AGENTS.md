# AGENTS.md

Guidance for coding agents working **on Graft itself**. To *use* Graft in another project, read
the [`graft-sync` skill](packages/skill/SKILL.md) and the README's "hand it to your coding
agent" prompts instead.

Graft keeps local modifications to upstream software ("grafts") working across upstream
releases. Before changing anything, read these:
- [`docs/handoff.md`](docs/handoff.md): current state, decisions, open work.
- [`docs/spec.md`](docs/spec.md): the normative format and tooling contract.

## Commands

Requires the [Blood](https://blood-lang.org) toolchain (`v0.0.22`, with `lld` on Linux), Node
`^22.22.2 || ^24.15.0 || >=26`, and pnpm `10`.

```sh
pnpm install --frozen-lockfile
pnpm typecheck                               # blood check --all-errors && tsc --noEmit
pnpm build                                   # Blood native CLI (dist/graft) + freestanding WASM (packages/kody/wasm/graft_kody.wasm) + tsc --noEmit
pnpm test:blood                              # blood test (spec, patchfile, core + pkg/verify model checks, CLI)
pnpm test                                    # pnpm run test:blood && vitest run (Kody WASM, Action, release dist, eval harness, tools)
pnpm test:eval                               # vitest agent eval suite (GRAFT_EVAL_AGENT=claude|codex|gemini|stub, GRAFT_EVAL_REAL=1)
./dist/graft check                           # the dogfood grafts must be applied
./dist/graft sync --quiet                    # and green
pnpm test:grafts                             # and still behave like the pristine packages
pnpm lint                                    # blood lint (workspace packages) && oxlint --deny-warnings
pnpm format:check                            # oxfmt; `pnpm format` rewrites
```

- **CI** runs Blood typecheck/lint/tests/build, JS/TS tests (Kody WASM, Action, dist packaging, eval harness), and dogfood checks on Node 22, 24 and 26, runs Vitest + native CLI dogfood checks under Bun (≥ 1.4), and runs typecheck, lint and format once on Node 24. Run them all before every push.
- **Lint and format:** `blood lint` (`blood-lint.json`), `oxlint` (`.oxlintrc.json`), and `oxfmt` (`.oxfmtrc.json`: 140 columns, single quotes). `oxfmt` skips Markdown, HTML, `pnpm-lock.yaml` and `.grafts/`; `oxlint` skips the generated variants.
- **Build first:** JS/TS tests, evals, and dogfood CLI checks invoke `dist/graft` and `packages/kody/wasm/graft_kody.wasm`, so run `pnpm build` before running them.
- **Running one Blood test or package:** `blood test packages/core` or `blood test '<test name>' --engine native`.
- **Running one Vitest file:** `npx vitest run packages/action/test/action.test.ts`.

## Layout

| Path | What |
|---|---|
| `workspace.blood` / `package.lock` | Blood workspace manifest and locked official Blood packages (`yaml`, `toml`, `semver`, `diff`, `git`, `tar`, `zip`, `regex`, `walk`, `verify`) |
| `packages/spec` | Blood (`graft_spec`, `caps: []`): `graft.md` schema, parser, validator, semver + PEP 440 version schemes, comment-preserving YAML editor |
| `packages/patchfile` | Blood (`graft_patchfile`, `caps: []`): zero-fuzz unified patch parser, anchor matcher, apply/reverse, hunk utilities, three-way merge |
| `packages/core` | Blood (`graft_core`): project loading, upstream sources (npm/Cargo/Go/PyPI), pure-Blood tar/gzip/zip/SRI, all mechanism adapters (`patch` + 9 appliers, `fork` + repo mode, `watch`), scoped diffs, sync transaction/rollback (`pkg/verify` model-checked), outdated, replay, scaffold, capture |
| `packages/wasm` | Blood (`graft_wasm`, `caps: []`, `wasm32-unknown-unknown`): freestanding zero-import WASM module compiled to `packages/kody/wasm/graft_kody.wasm` |
| `packages/cli` | Blood (`graft_cli`): thin native CLI front-end (`dist/graft`) implementing all 14 subcommands with `--json`, `--root`, `GRAFT_VERSION`, and exit codes `0`/`1`/`2` |
| `packages/skill` | `SKILL.md`, which teaches agents to use Graft |
| `packages/action` | The GitHub Action: plain ESM `.mjs`, no build step, private, invokes `dist/graft` (or `dist/bin.js` fallback) |
| `packages/kody` | The Kody package (`@brandontroberts/sync-fork`): private, keeps forked Kody community packages in sync natively in Kody Cloud (`workerd`) over Git Smart HTTP v1 using freestanding `wasm/graft_kody.wasm`, with optional Execution Context delegation for `testCommand`/`agentCommand` |
| `evals/` | Vitest-based agent eval suite (`pnpm test:eval`): offline patch/fork/repo-mode/silent-drift/upstreamed/conflicted fixtures, opt-in real-world cases (`GRAFT_EVAL_REAL=1`), Action-compatible runner presets, rule/drift grader, and JSON/Markdown scorecards |
| `tools/cjs-to-esm` | Generator for the dogfood grafts |
| `tools/release` | Packages the standalone native CLI (`dist/graft`) + thin zero-dependency `dist/bin.js` launcher (+ freestanding WASM, Action, and skill) and publishes to the `latest` branch with UTC timestamp tags |
| `tools/package-readme` | Rewrites the root README's relative links and images to absolute GitHub URLs for the `latest` distribution branch |
| `.grafts/` | This repo's own grafts: pacote, semver and yaml converted to native ESM; their behavior checks are `check.mjs`, run by `pnpm test:grafts` |
| `examples/angular-tr` | A repo-mode setup tested against a real fork |

## Rules

### Code

- **Logic lives in Blood `core` and pure packages (`spec`, `patchfile`, `wasm`).** The CLI, Action, and Kody WASM bridge only call them. Agents drive Graft through the CLI, and every command takes `--json`.
- **Keep pure packages capability-free (`caps: []`).** `packages/spec`, `packages/patchfile`, and `packages/wasm` must declare `caps: []` in `package.blood` so the Blood compiler statically enforces zero ambient I/O and guarantees freestanding `wasm32-unknown-unknown` builds.
- **ESM only for JS/TS wrappers.** Node `^22.22.2 || ^24.15.0 || >=26`.
- **Fail loudly.** A graft must never silently apply nothing.
  - A missed anchor, an unsupported case, or a package manager that would drop a patch is an error with a reason, never a warning or a pass.
  - When you find a silent failure mode, add a check for it.
- **Graft checks fit, not behavior.** Sync proves a graft still fits and installs; there is no runtime check (the oracle was removed in 0.2). Behavior is verified by the agent with the project's own tests. Never let Graft output claim it verified behavior, and never weaken a test to make a graft pass.
- **Never edit an existing variant.** Add a new one (`graft variant add`). This applies to the dogfood grafts in `.grafts/` too; regenerate those with their generator.
- **Diff what the mechanism sees.** Work on the pristine artifact (the published tarball, or the upstream source tag), never on the installed copy.
- **Preserve the normative spec and CLI JSON contract.** The spec is near freeze (#6), so discuss schema or JSON output shape changes there first.

### Tests

- **Test with real tools and formal models.** Blood tests run `pkg/verify` finite-state model checking + property tests plus real `git` and filesystem tests; Vitest runs real `git`, real `pnpm`, real `dist/graft`, and the freestanding `graft_kody.wasm` module; the Action's tests use a fake `gh` and a fake `graft`.
  - Prove a fix on a real project too when you can.
  - Earlier real targets: `ms` across pnpm, npm, yarn, bun and upm; `vercel/ms` as a fork; angular-tr against real angular/angular.
  - Record what you verified in the commit message.
- **Every behavior change gets a test,** including the failure path.

### Docs

Keep these in step with the code, in the same commit:
- the spec (normative: every diagnostic code, hook and environment variable);
- the README;
- the skill, for anything an agent using Graft must do differently;
- the Action README, for Action behavior;
- the handoff, for state and decisions.

## Gotchas this repo has hit

- **Blood `test` capability provisioning.** Inside `test "..."` blocks that touch the filesystem/process/env/clock/random, wrap the body in `provide { std.sys.SystemFs, std.sys.SystemProcess, std.sys.SystemEnv, std.sys.Stdio.Null, std.sys.Clock.Live, std.sys.Random.Live } { ... }` rather than putting `needs` on the test header.
- **Blood JSON number formatting.** `std.json.Value.Number { value }` carries `value.text`; interpolating `${value}` invokes `Show` (`Number { text: ... }`), so always read `value.text`.
- **YAML in test fixtures.** Fixture frontmatter is often built with single-quoted YAML. A `'` inside a command breaks it, so put scripts in files instead.
- **Fake `gh` and `graft` scripts** are written from TypeScript template literals. `\'` becomes `'` there and breaks the generated script.
- **Shell commands blocked by the safety check.** Heredocs containing `rm -rf` patterns or `$${…}` get blocked. Use the Write/Edit tools, and `"${VAR:?}"` in `rm` paths.
- **`graft.md` edits must keep comments and formatting.** Go through `graft.spec.editor_*` (`GraftDocumentEditor`), never string-replace YAML.
- **Repo mode (fork):**
  - Checks that compare "before" with "after" (like `examples/angular-tr`'s `check-pages.mjs`) must baseline on the fork's last commit (`HEAD`), not the working tree: after an `-agent` branch is adopted, the working tree *is* the result.
- **npm stages new publishes** for a few minutes. Don't treat `npm view` returning 404 right after a publish as failure.
- **GitHub Actions status can lag** during incidents, showing `queued` for runs that already finished. Check job step timestamps before assuming anything is stuck.

## Commits, branches and releases

- **Commit messages:** an imperative subject (an optional `area:` prefix is fine), then a body saying *what* and *why*, and what was verified. Reference issues (`Closes #N`). Never put model names or IDs in commits, code or docs.
- **Commit trailers:** follow the attribution instructions you're given.
- **Don't push automatically.** Commit locally and stop. Push only when the person you're working for explicitly asks, and only to the branch they name.
  - Contributors work on a branch and open a pull request. Only the maintainer lands changes on `main`, and CI must be green first.
  - Never push to `main`, tags, other people's forks or upstream repositories unless the maintainer asks.
  - Graft itself never pushes on a user's behalf either.
- **Releases (branch-based, `latest`):** Graft is distributed as a standalone native Blood CLI (`dist/graft`) + thin zero-dependency `dist/bin.js` launcher (+ freestanding `dist/graft_kody.wasm`, Action, and skill) on the `latest` branch, stamped with a compact UTC timestamp (`YYYYMMDDTHHMMSSZ`, `package.json` version `0.0.0-<timestamp>`) instead of npm / Changesets.
  1. Verify locally with `pnpm build && pnpm dist` (outputs `.dist-branch/`).
  2. Run the **Release** workflow manually (`gh workflow run release.yml`, optional `dry_run: true`). It builds `dist/graft` and `packages/kody/wasm/graft_kody.wasm`, packages the tree with `tools/release/build-dist.mjs`, generates `SHA256SUMS.txt`, smoke-tests `dist/bin.js --version` and `dist/bin.js check`, attests SLSA build provenance via `actions/attest@v4`, fast-forwards `latest` + pushes the UTC timestamp tag via `tools/release/publish-branch.mjs`, and creates the GitHub release with verification links and checksums.
  3. Confirm with the maintainer before running a live release.
- **The sync workflow** (`.github/workflows/graft-sync.yml`) and Release are manual-trigger only. Don't add schedules unless asked.
- **GitHub posts:** comment on issues and PRs only when asked or when it records a result. Close issues with a comment saying what was done and verified.
