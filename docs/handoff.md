# Graft — Handoff

> Agent-first tooling for keeping local modifications to upstream software in sync, automatically.

This is the current handoff for the project as built (November 2026, after the 0.1.1 release). It replaces the original design brief, which is in git history ([`docs/handoff.md` at `458f321`](https://github.com/brandonroberts/graft/blob/458f321/docs/handoff.md)). The *Decisions since the original brief* section lists every place the build differs from that plan, with the reason. The normative format is in [`docs/spec.md`](spec.md) (draft v1, ready to freeze: #6).

## 1. Problem

Teams modify upstream dependencies through patch files, vendored copies, build transforms and forks. All of these store the modification as a diff, or as code shaped to one upstream version. When upstream changes, the modification breaks, and a person has to notice, understand what moved and fix it.

Coding agents can do the fixing, but nothing triggers them and nothing tells them *why* the modification exists or what must stay true. Graft supplies the trigger (the GitHub Action) and the intent (`graft.md`, with its Invariants), and checks mechanically whether each modification still fits. Verifying behavior is the agent's job, with the project's own tests (there is no Graft-run oracle since 0.2).

## 2. Core concepts

- **Graft:** one local modification to an upstream package, described by `.grafts/<id>/graft.md`.
- **Rootstock:** the upstream package, its ecosystem (`rootstock.ecosystem`: npm, cargo, go or pypi) and the last version the graft was verified against (`rootstock.verified`).
- **Intent:** the `graft.md` body: Why, Invariants, Where to look, Anchors, History. It's written for an agent to act on.
- **Mechanism:** how the modification is applied. Three exist: `patch` (a diff against the published package), `fork` (commits on a fork of the upstream source repo), and `watch` (tracking upstream commits/diffs into a clean-room reimplementation or behavioral port).
- **Applier:** for the `patch` mechanism, how a package manager is made to apply the patch (§6).
- **Anchors:** what a variant matches on in upstream code. For patches, every hunk is an anchor.
- **Variant:** one implementation of the mechanism for a version range. Variants are added, never edited.
- **Invariants:** the observable behaviors a graft guarantees, and which of the project's tests cover them. Sync checks fit; whoever changes a graft verifies the Invariants.
- **Generator:** optional. A command that produces variants mechanically, so `sync` can regenerate one without an agent.

## 3. Goals and non-goals

**Goals (unchanged):**
- an open, agent-readable spec;
- deterministic tooling that applies grafts, detects breakage and scopes upstream changes;
- a sync loop that resolves most upstream bumps with no person or agent involved, and hands the rest to any agent with full context;
- agent-agnostic.

**Non-goals:**
- Graft doesn't ship an agent or call an LLM.
- No hosted service.
- Package ecosystems beyond npm, Cargo, Go and PyPI (#26) for installed dependencies. (A fork in repo mode is any git repository, so the product can be a docs site or a tool in any language.)
- No ordering between overlapping grafts. Two active `patch` (or two `fork`) grafts on one package are an error instead (§6).
- Graft never sets `upstreamed` itself; it only *flags* likely absorption for a person to confirm.

## 4. Architecture

```
workspace.blood / package.lock                 Blood workspace + locked official packages (yaml, toml, semver, diff, git, tar, zip, regex, walk, verify)
packages/
  spec/             graft_spec (Blood, caps: [])        graft.md schema, parser, validator, semver + PEP 440 schemes, comment-preserving YAML editor
  patchfile/        graft_patchfile (Blood, caps: [])   zero-fuzz unified patch parser, anchor matcher, apply/reverse, hunk utilities, three-way merge
  core/             graft_core (Blood)                  project loading, upstream sources (npm/Cargo/Go/PyPI), pure-Blood tar/gzip/zip/SRI,
                                                        all mechanisms (patch + 9 appliers, fork + repo mode, watch), scoped diffs, sync
                                                        transaction/rollback (pkg/verify model-checked), replay, outdated, capture, init/add
  wasm/             graft_wasm (Blood, caps: [])        freestanding wasm32-unknown-unknown build -> packages/kody/wasm/graft_kody.wasm (zero imports)
  cli/              graft_cli (Blood)                   standalone native `graft` CLI (dist/graft) for people, CI and agents
  skill/            @graftsync/skill                    SKILL.md teaching agents the sync loop through the CLI
  action/           (private, ESM .mjs)                 composite GitHub Action, plain ESM .mjs, no build step; invokes dist/graft (or dist/bin.js fallback)
  kody/             (private, TS + WASM)                Kody package (@brandontroberts/sync-fork): subscribes to `follow.published`, syncs forked Kody community packages natively in Kody Cloud (workerd) over Git Smart HTTP v1 using freestanding wasm/graft_kody.wasm, plus optional Execution Context delegation for testCommand/agentCommand (#109)
tools/cjs-to-esm/                                       converter used as the generator for the dogfood grafts
examples/angular-tr/                                    a drop-in repo-mode setup for a real fork, tested against it (§6)
.grafts/                                                this repo's own grafts (dogfood, §10)
```

Rules:
- **Logic lives in Blood `core` and pure packages (`spec`, `patchfile`, `wasm`).** The CLI is a thin native front-end, the Action and agents drive Graft through it, and Kody Cloud invokes the pure spec/patch/merge engine via freestanding WASM.
- **Capability-free pure packages (`caps: []`):** `graft_spec`, `graft_patchfile`, and `graft_wasm` carry `caps: []` so the compiler statically enforces zero ambient I/O and guarantees freestanding WASM compilation.
- **Requirements:** Blood `v0.0.22` (+ `lld` on Linux), Node `^22.22.2 || ^24.15.0 || >=26` (or Bun `>=1.4.0`), vitest.

## 5. The graft format

[`docs/spec.md`](spec.md) defines it precisely. In summary:

```yaml
---
id: request-retry
rootstock: { package: example-http-lib, verified: 4.2.0 }
mechanism: patch
targets: [dist/index.mjs]            # optional
variants:
  - range: ">=3.0.0 <4.0.0"
    module: ./variants/v3.patch
  - range: ">=4.0.0-0"
    module: ./variants/v4.patch
generator: { command: "node tools/make-variant.mjs example-http-lib {version} {out}" }   # optional
status: applied                      # applied | conflicted | upstreamed | obsolete
---
## Why / ## Invariants / ## Where to look / ## Anchors / ## History
```

Validation fails loudly on:
- a missing body section;
- an `id` that doesn't match its directory;
- overlapping variant ranges, compared with prereleases included;
- a duplicate variant module;
- an unknown mechanism, or `mechanism: fork` without a `fork:` block;
- two active grafts on the same package whose mechanism allows only one (`patch`, `fork`).

Variant selection is the first range that satisfies the version, prereleases included; use a `-0` floor for prerelease targets. Registering a variant narrows overlapping open-ended older ranges and never edits existing variants. A verify version must lie inside the new range.

There is no oracle (removed in 0.2): sync checks that a graft still fits and installs, and the agent verifies the Invariants with the project's tests. A leftover `oracle:` block is ignored with a warning.

## 6. Mechanism adapters

```ts
interface MechanismAdapter {
  name: string;
  apply(ctx, options?): Promise<ApplyResult>;                 // apply to pristine upstream (optionally write files)
  checkAnchors(ctx, version): Promise<AnchorReport>;           // strictly static: pristine upstream only
  checkInstalled?(ctx, version): Promise<InstalledCheckReport>;// config and installed-copy checks at the installed version
  scopeDiff(ctx, from, to): Promise<ScopedDiff>;               // upstream diff narrowed to anchors; candidates for removed files
  beforeInstall?(ctx, version): Promise<void | { install?: 'reinstall' }>;
  afterInstall?(ctx, version): Promise<void>;
  applyInstalled?(ctx): Promise<InstalledApplyReport>;         // the built-in postinstall applier
  // Standalone grafts (fork repo mode): nothing installed; a green sync materializes a workspace.
  standalone?(graft): boolean;
  workspace?(ctx, version): Promise<Workspace>;                 // { dir, result?, fetch?, dispose }
  recordsInResult?(ctx, version): Promise<boolean>;            // record a green sync in the result, not graft.md
  afterVerified?(ctx, version, update?): Promise<void>;
  newerVersion?(ctx): Promise<{ version, tag } | undefined>;   // `outdated` without dist-tags
  prepareAgent?(ctx, version): Promise<AgentStart | undefined>; // e.g. the -agent branch with conflict markers
  validateVariant?(ctx, variant): Promise<void>;
  exclusivePerPackage?: boolean;                                // patch, fork: one graft per package
  variantExtension?: string;                                    // patch: '.patch', fork: '.json'
  variantTemplate?(input): string;                              // input: id, package, targets, root, modes, options
  scaffoldFrontmatter?(input): Record<string, unknown>;         // e.g. the fork: block (graft add flags)
}
```

Every adapter must:
1. **fail loudly on no-match;**
2. **anchor by behavior;**
3. **add variants, never rewrite them;**
4. **diff what the mechanism sees.** Upstream content always comes from the **pristine published tarball**, never the installed copy, because appliers modify the installed copy.

### The `patch` mechanism

Variants are git-style patches with package-relative paths. Each hunk must fit exactly (fuzz 0; the position may shift). A file the patch creates must not already exist upstream. The same variant works with every package manager; the *applier* decides how it is applied:

| Package manager | Default applier | How | Silent failure Graft guards against |
|---|---|---|---|
| pnpm | `pnpm` | `pnpm-workspace.yaml` `patchedDependencies[pkg]` (or `pkg@installed` when `mechanisms.patch.pinKeys: true` or other versions exist in `.pnpm`) + `ignorePatchFailures: false` on pnpm < 11 | on pnpm < 11 a failed patch is only a warning; pnpm 11+ removed `ignorePatchFailures` and fails by default; name-only keys break multi-version workspaces; `allowUnusedPatches: true` is rejected when keys are pinned |
| npm ≥ 12 | `npm` | root `patchedDependencies[pkg]` (or `pkg@installed` when `mechanisms.patch.pinKeys: true`) | npm < 12 ignores the field silently, so the version is checked |
| npm < 12, yarn classic | `graft` (built-in) | `graft apply --installed` in `postinstall`: offline, idempotent (reverse-patch check), hardlink-safe (new inode), every installed copy | targeted installs skip `postinstall`, so `sync` applies the patch itself after installing |
| yarn 2+ | `yarn` | root `resolutions` → `patch:` protocol | built-in and patch-package appliers are refused under PnP |
| bun | `bun` | `patchedDependencies["pkg@installed"]` | bun ignores other keys, so the key is rewritten on every upgrade |
| upm | `vendor` | pristine + variant built into `.grafts/.vendor/<pkg>-<v>.tgz`; overrides and the root dependency point at it | upm never runs `postinstall`, and `--verify` "repairs" patched files |
| (opt-in) | `patch-package` | generated file + `--error-on-fail --error-on-warn` | plain patch-package exits 0 on a failed patch |

**How the package manager is detected:**
- an explicit `packageManager` field wins;
- otherwise lockfiles, in the order pnpm, npm, upm, then yarn (classic or berry) and bun;
- with no signal, npm.

`mechanisms.patch.applier` in `.grafts/config.json` overrides the choice, `mechanisms.patch.pinKeys: true` keeps exact `<pkg>@<version>` keys in `pnpm` and `npm` ≥ 12 `patchedDependencies`, and `ecosystems.npm.registryClient` (`npm` | `pnpm` | `bun`, default `npm`, #124) chooses which CLI reads the npm registry and packs npm fork tarballs (for `"pnpm"` / `"bun"`, `pnpm view` / `bun info` resolves `dist`, Graft downloads `dist.tarball` with `fetch()` and verifies `dist.integrity`/`shasum`, and fails loudly on `401`/`403`; pristine fetch failures report as tooling errors, exit 2, never `needs-agent`).

**Checks that apply whatever the applier:** at the installed version, `graft check` compares installed files with *pristine + variant*, reading through PnP's zip cache where needed (and verifying every covered nested copy under `node_modules` for the built-in `graft` applier, warning on uncovered ones). It catches dropped patches, including installs with `--ignore-scripts`.

**Other patch-mechanism behavior:**
- **Likely upstreamed:** when the reverse patch applies to the pristine target, the graft is flagged "likely upstreamed".
- **Removed files:** the scoped diff lists candidate files a removed target's code moved to.

### Ecosystems (#26)

`rootstock.ecosystem` (default `npm`, so existing grafts are unchanged) selects an `Ecosystem` in core: a version scheme (semver for npm, cargo and go; PEP 440 for pypi, implemented in `@graftsync/spec` and checked against Python's `packaging` 26), the pristine source, the installed-copy lookup, and install/reinstall. Mechanisms reach it through `project.upstreamFor(graft)`, `ecosystemFor` and `schemeFor`; `project.upstream` stays as npm's source. Sync, `outdated` and `graft/duplicate-rootstock` key on `(ecosystem, package)`. The `patch` adapter picks appliers per ecosystem; none of these tools applies patch files, so each applier commits pristine + variant under `.grafts/.vendor/` and points the tool's own override at it:

| Ecosystem | Pristine | Applier | Silent failure it checks for |
|---|---|---|---|
| cargo | the `.crate` via `cargo fetch` of a throwaway package under `.grafts/.cache` | `cargo-vendor`: vendored dir + `[patch.crates-io]` (line-based TOML editor, comments kept) | `[[patch.unused]]` (cargo exits 0); `cargo metadata` must show the vendored copy |
| go | `go mod download` (verified, read-only module cache), run outside the module | `go-replace`: vendored dir + version-qualified `replace` (go.mod or go.work) | a replace for an unselected version is ignored (go build exits 0); `go list -m` must show it |
| pypi | the wheel via `pip download`, extracted with a built-in zip reader | `wheel-vendor`: repacked wheel + `[tool.uv.sources]` (uv, direct deps only) or the requirements line (pip) | pip's "already satisfied" for a rebuilt wheel (exit 0); uv's stale hash on a plain `uv lock`, skipped same-version reinstall without `--reinstall-package`, and hardlinked cache archives on same-filesystem installs (`uv cache clean` + `uv lock --upgrade-package` + `uv sync --reinstall-package`, #95) |

Verified in CI with real tools against the real registries (`itoa`, `golang.org/x/sync`, `packaging`; CI installs uv, runners ship cargo, go and pip), and live-validated against real upstream repos: Cargo on `BurntSushi/ripgrep` (`anyhow`, `serde` with transitive lockstep siblings `serde_core`/`serde_derive`, #93), Go on `caddyserver/caddy` (`cobra`, OTel siblings), `junegunn/fzf` (`golang.org/x/term`), and `spf13/cobra` (`pflag`, `go-md2man/v2`, `go.yaml.in/yaml/v3`), and PyPI/`uv` on `pallets/flask` (`click`, `werkzeug`, 494 `pytest` tests, #95). The Action resets between packages per ecosystem (nothing for cargo and go, whose installs are in git; `uv sync --locked`, `poetry install` or `pip install -r` for pypi; the npm reinstall otherwise), names non-npm branches `graft/sync-<ecosystem>-<package>-<version>`, and passes `--ecosystem` to `graft sync`. The `fork` mechanism's package mode (`npm pack` / `pnpm pack` / `bun pm pack`) is npm only (`fork/ecosystem`). The proposal and its findings are in [`ecosystems.md`](ecosystems.md).

### The `fork` mechanism

The modification lives as commits on a fork (`fork: { repo, upstream, tag, dir?, build? }`). A variant is a JSON file `{ ref, base }`; the change is the fork's diff `tag(base)..ref`.

- **Anchors:** its hunks, located in the upstream *source* at `tag(version)`. "Likely upstreamed" uses the reverse diff.
- **Installing a version:**
  1. Rebase the diff onto the target tag in a fresh checkout.
  2. Run `build`, if set.
  3. Pack without lifecycle scripts via `ecosystems.npm.registryClient` (default `npm pack --ignore-scripts`; also `pnpm pack` / `bun pm pack`), checking the packed `package.json` matches `<package>@<version>`.
  4. Commit the tarball as `.grafts/.vendor/<pkg>-<version>.tgz` and install it through the same override logic as the `vendor` applier (shared code).
- **Graft never pushes to the fork.**
- **Agent path:** on a conflict, sync prepares `graft/<id>/<version>-agent` in the cache clone: git's merge of the change onto the target, with conflict markers in just the conflicting files. The agent resolves them on a fork branch, then registers a new variant.

Verified against the real `vercel/ms` repo, with a local fork, on npm and pnpm:
- `sync --version 2.1.3 --install` rebased the fork from 2.1.2 automatically and went green;
- fresh installs keep the build;
- a tampered install is caught.

**Repo mode** (`fork.install: none`, #16) covers forks that are the product (e.g. [angular-tr](https://github.com/erkamyaman/angular-tr), the Turkish angular.dev):
- The graft is *standalone* (new optional adapter hooks `standalone` / `workspace`): nothing is installed, the current version is `verified`, and a green `sync` keeps the rebased checkout as its result: as the local branch `graft/<id>/<version>` in the cache clone.
- `base` may be any upstream commit; `fork.repo` may be a local path (`.`); `.grafts/` is excluded; binary files and executable bits carry over.
- Hunks at the start or end of a file miss when upstream added lines right against them, matching git's merge.
- Targets can be upstream commits (`X+<sha>`, semver build metadata); a green result carries the fork's own `.grafts/`; a needs-agent sync prepares `graft/<id>/<version>-agent`, git's merge with conflict markers (new hooks `afterVerified` / `prepareAgent`).
- In place: one permanent variant `{ "ref": "@worktree", "base": "@verified" }`; a green sync records the verification in the result only (`recordsInResult`), and the `-agent` branch's graft.md is at the target (status conflicted), so it verifies in place. `outdated` lists repo-mode grafts from upstream tags or `fork.track` (`newerVersion`). The Action adopts results and agent branches into PRs, as a **merge** of the upstream commit the result sits on (named as `upstream` in the report), so the fork keeps upstream in its history (#22).
- A local `fork.repo` (or `upstream`) that is a partial clone (including `file://` URLs) is refused with `fork/partial-clone` instead of git's "repository corruption" error (#23). Fetch, partial-clone, and missing commit/base (`fork/no-commit`, `fork/no-base`) failures report as tooling errors (`error`, exit 2), not `needs-agent` (#92, #107). `newerVersion` falls back cleanly to tags / `verified` when upstream's `package.json` is malformed JSON or lacks a valid version string (#107).
- Scaffold: `graft add <id> --package <name> --mechanism fork --in-place --version <X[+sha]>` from the fork's checkout (upstream from its `upstream` remote), writing `./variants/fork.json` with an all-version range (`>=0.0.0-0` / `>=0.dev0`) and omitting `fork.tag` when `--track` is set without `--tag` (#107).
- On angular-tr's real trees: a byte-identical result at its base, and exactly git's 7 conflicting files onto `v22.3.0-next.3`, with a 364-line scoped diff for the agent.
- [`examples/angular-tr`](../examples/angular-tr) is a drop-in setup, tested with the published CLI on a shallow clone against real angular/angular. Its `check-pages.mjs` (run by the agent, and in PR checks) fails when a translated page reverts to English, gains English headings or prose, loses upstream structure, or keeps conflict markers, baselined on the fork's last commit. It caught a careless conflict resolution (English merged cleanly into `deploy.md`, sections dropped from `ssr.md` and `locale-id.md`). What no check catches: an upstream wording change inside a paragraph replaced by stale Turkish.
- Also run on [ScriptedAlchemy/t3code](https://github.com/ScriptedAlchemy/t3code), a product fork of pingdotgg/t3code that merges upstream every day or two. A fork like this always takes the agent path.
  - First run (435 commits ahead, 1,635 files): in place at the merge base, `check` matched 3,975 anchors (20s). `sync` to upstream main 240 commits later was needs-agent, with markers in exactly git's 50 conflicting files (42s); even +5 commits conflicts in 2. It showed that adopting by tree swap dropped upstream from the fork's history (fixed in #22) and that partial clones failed cryptically (#23).
  - Rechecked 2026-11-10 (577 commits ahead, 1,811 files): `check` matched 5,018 anchors in 1,823 files (72s with the first upstream fetch, 12s after). `outdated` offered main's tip, 118 commits on. `sync` to it was needs-agent in 26s: 67 anchors missed in 38 files, and the `-agent` branch had markers in exactly the 28 files `git merge-tree` reports. The scoped diff was 139 files and 1,895 changed lines, against about 250,000 in upstream's full diff. After resolving, `sync` in place was green (36s), and the adopted commit's parents were the fork and upstream, with a clean `merge-tree` against upstream main and `check` green (13s). It found two gaps in the manual flow, now fixed: the needs-agent "Next" line said to write a new variant for the permanent in-place one, and committing after the green sync left graft.md `conflicted` (take the green result's tree into the open merge with `git read-tree`; the report now says so).

### The `watch` mechanism (#131)

For clean-room reimplementations, behavioral ports, or local mirrors that track upstream releases without patching `node_modules` or sharing git ancestry with upstream (e.g. `@analogjs/router/signals` tracking `@angular/router`).

- **Standalone and variantless:** `standalone` and `variantless` are `true`, `exclusivePerPackage` is `false`, `variants` is optional in `graft.md`, and `graft add` writes no variant stub. `probe:` keeps its without-variant obsolescence semantics (`probe/unsupported` on `watch`, consistent with `fork`); behavioral tests stay in `## Invariants`.
- **Two upstream sources:** git-backed (`watch.upstream`, preferring `--filter=blob:none` for remote URLs, supporting `tag`, `track`, `dir`, `include`, `exclude`, and extracting both the scoped commit log and unified diff) or tarball-backed (`watch.upstream` omitted, diffing pristine published artifacts via `project.upstreamFor(graft)` across all 4 ecosystems).
- **Deterministic skip & guardrails:** at `verified`, `graft check` runs offline and verifies every `watch.localTargets` pattern matches ≥ 1 local file. On a version bump, 0 watched upstream changes (ignoring trivial manifest `"version"` bumps) → `green` (skipped by the Action under `on-unchanged: skip`); ≥ 1 watched change → `needs-agent` with commit log + scoped diff and a watch-specific Action prompt. Empty upstream watch matches fail loudly, and missing tags/commits or fetch/partial-clone failures report as tooling errors (`error`, exit 2).

## 7. CLI

| Command | Behavior |
|---|---|
| `graft init [--package P] [--agent] [--skills-dir D]` | Create `.grafts/`. With `--agent`, install the skill into the project's agent skills folders (detected; fails rather than guesses) |
| `graft add <id> --package P [--target F] [--mechanism fork [--in-place \| --repo-mode] [--upstream U] [--fork-repo R] [--tag T] [--track B]]` | Scaffold `graft.md` and a variant stub that fails loudly; fork flags fill in the `fork:` block |
| `graft status` · `graft check [<id>] [--version X]` | Anchor, config and installed-copy health |
| `graft show <id>` | Intent sections, variants with resolved paths, the variant selected for the installed version |
| `graft diff <id> [from] [to]` | Scoped upstream diff |
| `graft preview <id> [--version X] [--out D]` | Apply a variant to pristine upstream and write the files for inspection |
| `graft capture <id> [--version X]` | Write the edit of the installed package as the variant (diff against pristine); replaces the scaffold stub or adds a new variant |
| `graft variant add <id> --range R --module M [--verify-version X] [--note N] [--no-narrow]` | Register a variant |
| `graft apply [<id>]` · `graft apply --installed` | Wire the package manager to the selected variants and reinstall · the built-in applier |
| `graft mark <id> [--status S] [--verified X] [--history H] [--delete] [--no-install]` | Bookkeeping, or `--delete` a retired graft (unwires the mechanism via `unconfigure`, checks for leftover references, removes `.grafts/<id>`, reinstalls) |
| `graft sync [--version X] [--install] [--probe-obsolete] [--dry-run]` | The deterministic first pass (plus nearby-upstream-change detection and opt-in without-variant `probe`); writes `.grafts/.report/sync.{json,md}` |
| `graft outdated` · `graft replay <id> [--range R]` | Newer dist-tagged versions (latest, next, rc, beta; not canary), or for repo-mode forks the newest upstream tag or `fork.track` tip · static checks across every published version |

All commands take `--json` and `--root`. Exit codes: `0` ok, `1` needs attention, `2` tooling error.

## 8. The sync loop

1. **Deterministic first pass** (`graft sync`), per package:
   1. **Static checks** against the pristine target: variant selection, anchors, apply. If they fail and the graft has a `generator`, it regenerates a variant, registers it, and re-checks. A generator that exits `GRAFT_EXIT_UPSTREAMED` (3) says upstream already does the graft's job; the graft is then flagged "likely upstreamed".
   2. **Install** (`--install`), only if every graft on that package passed its static checks. Before installing, `beforeInstall` rewires the applier.
   3. **Record** (and, for repo mode, materialize the result). No tests run: behavior is the agent's, and the project CI's, to check.

   Green grafts get `verified` bumped and a History entry (in place, in the materialized result). Everything else is `needs-agent`, with reasons (missed anchors grouped by file), a scoped diff, a starting point from the adapter (`agentStart`) and the "likely upstreamed" flag when that applies. A regenerated variant that doesn't end green is rolled back. Standalone grafts sync on their own, with no install.
2. **Agent path,** taught by the skill:
   1. Read the intent with `graft show`, the anchor report and the diff.
   2. Write a new variant.
   3. Register it with `graft variant add --verify-version`.
   4. Prove it with `graft sync --install`.
   5. Write the PR description.
   6. If an invariant can't be satisfied, `graft mark --status conflicted` and a draft PR.

## 9. GitHub Action (`packages/action`)

1. **Check:** `graft check` on the installed tree (`check: fail | warn | off`). With `sync: false`, it only checks, for ordinary CI.
2. **Poll:** dist-tags, one branch per package@version.
3. **Sync:** `graft sync --install`. It runs the project's `upgrade` command for the package when `.grafts/config.json` sets one (#39: analogjs/analog's nx upgrade is `nx migrate`, which also runs migrations). Like `upstream` and `resolveFrom`, it can also live under `ecosystems.<name>`, which wins. An entry can be `{ command, timeoutMinutes, needsAgentIf }` (default 30 min) for long upgrades, such as nx's agentic migrations. Its output streams to stderr (also with `--json`; `--quiet` silences it), and the Action shows each `graft sync`'s stderr in a log group: analogjs/analog's agentic trial was green with no way to see what nx did (#49). The end of that output is also kept in the report (`installOutput`, a section of `sync.md`), and the skill tells agents to read it: run from inside an agent, nx's agentic mode leaves the migrations to the calling agent and exits 0 (#53). Configuring `needsAgentIf` (`exists`, `output`, or `command`) turns that into a `needs-agent` hand-off (exit 1, `verified` unbumped) instead of a false green (#57). A timed-out command used to keep running: `runCommand` killed only its shell, whose children held the output pipes open, so Graft waited for them. It now kills the whole process tree (`/proc` or `ps` to find descendants, `taskkill /T` on Windows), which also fixes generator, install and fork-build timeouts. Otherwise packages released with the rootstock move with it across npm, Cargo, Go, and PyPI (#40, #56), and pnpm catalog entries pinning the installed version are updated in `pnpm-workspace.yaml` while unmoved `catalog:`-referenced packages fail loudly with `install/catalog` instead of letting `pnpm update` overwrite `catalog:` references (#42, #55).
   - **Green:** a PR.
   - **Needs an agent, with `agent-command` set:** run the agent with `GRAFT_PROMPT_FILE`, `GRAFT_SKILL_PATH`, `GRAFT_COMMAND`, the report paths and `GRAFT_PR_BODY_FILE`. Then **re-run sync** rather than trusting the agent. Green opens a PR; still failing opens a draft PR.
   - **Nothing to commit:** an issue, created only once.
   - **Repo-mode forks:** sync by graft id with no install; the PR branch takes Graft's rebased result (green) or the `-agent` branch (conflicts; the agent resolves in place, or a draft PR lists the files).
   - **PRs refused** (Actions may not open PRs, #18): the branch is pushed and an issue links a one-click compare page; not an error. A GitHub App token or fine-grained PAT as `github-token` avoids that and makes the PRs trigger CI.

The action's git operations run without the repository's hooks (`core.hooksPath` pointed at an empty directory): analogjs/analog's commitlint hook rejected the `graft: sync …` commit (#32). Both PR/commit titles (`pr-title`, #100) and issue titles (`issue-title`, #82) are customizable with `{package}`, `{version}`, and `{status}` placeholders, defaulting to `build: graft sync {package} to {version}{status}`. A package@version is skipped when its branch has a pull request (any state) or an open issue for it; a pushed branch with neither, left by a run whose `gh pr create` failed, is resumed by opening its PR as pushed (using `pr-title` and a `Graft-Sync-Status` commit trailer to preserve draft status), without syncing again (#33, raised in analogjs/analog's review). When there is something to sync, the action first requires a clean working tree (#24). Its branch switching and `checkout -f` / `clean -fd` otherwise discarded uncommitted work, even in `dry-run` (found running it locally on the blog), and `add -A` would commit stray files into the sync PR. The docs recommend a plain `graft check` run step in ordinary CI (not the action with `sync: false`), the action pinned to a release tag with the CLI at the same version, and `tags: latest` for stable-only sync PRs, as analogjs/analog's setup needed (#34). This repo's workflow (`.github/workflows/graft-sync.yml`) is manual-trigger only. Its first real run (#3) found `yaml@3.0.0-2` and opened #17.

## 10. Dogfood

Graft keeps three of its own CommonJS dependencies converted to native ESM, as real grafts in `.grafts/`, verified in CI:

| Graft | Variant | Check (`pnpm test:grafts`) |
|---|---|---|
| `pacote-esm` | 15 files converted | named exports, `require()` compatibility, `manifest`/`extract`/`tarball`, the CLI |
| `semver-esm` | 50 files | 14,060-case comparison against pristine CommonJS |
| `yaml-esm` | 75 files | comparison against pristine `dist/`, including `!!binary` and warnings |

`tools/cjs-to-esm` is their `generator`. It keeps live bindings, makes export-then-require cycles lazy, avoids the dual-package hazard via `createRequire`, and refuses unfaithful cases. Every check uses `module.registerHooks` to fail if anything loads as CommonJS. yaml 3.0.0-2 (on `next`) is already native ESM: the generator exits `GRAFT_EXIT_UPSTREAMED`, so sync flags `yaml-esm` "likely upstreamed" (#17). When 3.0.0 is stable: upgrade Graft's `yaml`, confirm, mark it `upstreamed` and remove it.

## 11. Decisions since the original brief

| Original plan | Now | Why |
|---|---|---|
| `vite-transform` adapter + `@graft/vite` plugin as v1 | Removed; `patch` is the only mechanism | Out of scope by maintainer decision |
| `@graft/*` npm scope | `@graftsync/*` | `@graft` is owned by an existing npm org |
| `gray-matter` for frontmatter | `yaml` Document API | Tool edits must keep the YAML comments people wrote |
| MCP server exposing the core operations | Built, then removed; agents use the CLI (`show`, `preview`, `variant add`, `mark` added for parity) | One interface to maintain; any agent with a shell can use it. It's in git history if it's needed again |
| `apply(ctx)` | `apply(ctx, { version, outDir })` plus install hooks | Applying needs a version, and appliers need to act around installs |
| `patch` adapter = pnpm patch / patch-package | Six appliers (§6) | Each package manager drops patches silently in a different way; the defaults are the safe native option where one exists |
| Sync: anchors, then apply, then an oracle against the *installed* target | Static checks against the *pristine* target before installing | A graft that no longer fits must never break the install, and the installed copy is already patched |
| Humans mark `upstreamed` | Still, but Graft flags likely absorption | Cheap, deterministic signal (the reverse patch applies) |
| Agent-only handling of every non-green sync | Optional `generator` regenerates mechanical variants first | Generated variants (e.g. the ESM conversions) break on most releases and need no judgment |
| "Second mechanism" left for M4 | `fork` mechanism built | Forks are a common way teams carry modifications, and they test the abstraction: anchors on upstream *source* tags instead of the published package |
| Scheduled Action + publish on push | Both manual-trigger only | Maintainer preference: no unattended PRs, issues or publishes yet |
| Node 20+ | Node ≥ 22.22 / 24.15 / 26, ESM only, TypeScript 7; CI on 22, 24 and 26 with Node 24 action runtimes | Dependency requirements (vitest 5); Node 20 is end-of-life |
| pacote for pristine packages | The project's own `npm` (`npm pack`, `npm view`) | pacote was 92 of the CLI's 103 packages (#20); npm also applies the project's `.npmrc`. The CLI installs 18 packages |
| Adopt a repo-mode result by tree swap | A merge of the upstream commit the result sits on, with the result's tree (#22) | Forks that sync by merging (t3code) need upstream in their history, or the next manual merge replays it |
| npm packages only | `rootstock.ecosystem`: npm, cargo, go, pypi (#26) | The format and sync loop were never npm-specific; only the pristine source, versions, installed copy and appliers were. Each new ecosystem lands behind the `Ecosystem` interface without touching `MechanismAdapter` |
| Forks as dependencies only | Repo mode: forks that are the product, verified in place with one permanent variant (`@worktree` / `@verified`) | Translated docs sites and the like are long-lived forks with no consumer to install into (angular-tr) |
| The oracle: a per-graft command, run by sync, as the only proof | Removed (0.2). Sync checks fit (anchors, apply, install); the agent verifies the Invariants with the project's own tests | Projects already have verification tests, and a separate oracle duplicated them heavily (the blog's needed Playwright, a build and a dev server). Behavior belongs to the project's tests and CI; Graft's job is the mechanical part |
| Publish with provenance, tags per package | Branch-based distribution on `latest` (standalone native Blood CLI `dist/graft` + thin zero-dependency `dist/bin.js` launcher + freestanding `dist/graft_kody.wasm` + Action + skill) stamped with UTC timestamps (`YYYYMMDDTHHMMSSZ`, `0.0.0-<timestamp>`) instead of npm / Changesets | Zero npm registry dependency or token/OIDC maintenance; instant git installs with no transitive deps; Action on `@latest` / `@<timestamp>` automatically runs the native CLI |
| TypeScript/Node core, adapters, and CLI (`tsc -b`, Rolldown bundle) | Full cutover to [Blood](https://blood-lang.org) `v0.0.22` (#133): `packages/{spec,patchfile,core,wasm,cli}` compiled to native `dist/graft` (4.7 MB) + freestanding `wasm32-unknown-unknown` (`packages/kody/wasm/graft_kody.wasm`, 0 imports), with thin JS/TS retained only for host runtimes (`packages/action`, `packages/kody`, `evals/`, `tools/`) | Measured CLI speedups on dogfood grafts: `--version` 341.5 ms → 5.7 ms (60×), `status` 695.4 ms → 33.6 ms (20.7×), `check` 699.2 ms → 52.0 ms (13.4×); statically enforced purity (`caps: []`) on spec/patchfile/wasm; built-in `pkg/verify` finite-state model checking + property testing of sync rollback/range invariants; 100% JSON parity with the TS baseline |

## 12. Milestones

| Milestone | Status |
|---|---|
| M0: spec and skeleton | Done (spec draft v1 in `docs/spec.md`) |
| M1: first mechanism with a design partner | `patch` done and dogfooded on pacote/semver/yaml and tested on real `ms` projects across pnpm, npm 10/12, yarn 1/4 (PnP and node-modules), bun and upm. **Design partner pending (#5)** |
| M2: deterministic pass in CI | Done: CLI, reports, `graft check` in CI, the Action, its first real run (#3, which produced #17) |
| M3: agent path | CLI commands, skill and Action hand-off done. **Real-agent evaluation pending (#4)** |
| M4: second, unrelated mechanism | Done: `fork` (#15) with repo mode (#16) and `watch` (#131), through the same adapter invariants. Spec reviewed and brought in line with the code; **freezing v1 is the open decision (#6)** |
| Blood native & WASM cutover | Done (#133): full rewrite of `spec`, `patchfile`, `core`, adapters (`patch`, `fork`, `watch`), `wasm` (freestanding `workerd` module), and `cli` in Blood `v0.0.22`, verified with 27 Blood tests (`pkg/verify` model checking + properties + real-git/CLI tests), 110 Vitest tests (Kody WASM, Action, release dist, eval harness, tools), 8/8 offline evals, 3/3 dogfood grafts, and 100% JSON differential parity |

## 13. Success metrics (unchanged)

- % of upstream bumps resolved by the deterministic pass alone (now including generator regeneration);
- % of agent-path syncs that land green without human edits;
- silent drift rate: variants that fit but change behavior (caught later, or not, by project tests);
- lead time from an upstream prerelease to a green graft PR.

## 14. Risks

- **Unverified behavior.** With no oracle, a variant that fits can still be wrong, and an agent can skip verifying. Mitigation: Invariants that name the tests covering them, the skill's rules (verify before recording, never weaken a test), project CI on every sync PR, differential tests where possible (as in the dogfood), and review during the eval.
- **Package-manager drift.** The silent failures in §6 are each tool's real behavior as of pnpm 10.28, npm 12.2, bun 1.4, yarn 4.18, upm 1.5, cargo 1.97, go 1.24, pip 24 and uv 0.11. New versions can change them. `graft check` (installed-copy comparison) in CI is the backstop.
- **Premature generalization.** A second mechanism now exists; the remaining risk is freezing hooks that only repo mode uses (#6).
- **Incumbents** (Renovate, Dependabot) adding agent-driven patch rebasing. Mitigation: the open spec; make them consumers of graft files.

## 15. Open work

**Latest:** Full Blood cutover (#133) complete and verified across Blood native CLI (`dist/graft`), freestanding WASM (`packages/kody/wasm/graft_kody.wasm`), GitHub Action, Kody Cloud tests, release packaging, offline eval suite, and all 3 dogfood grafts. Earlier releases through `0.3.5` and live-validations across all four ecosystems (`openclaw`, `vitest`, `ripgrep`, `tapes-crates`, `tapesctl`, `caddy`, `fzf`, `cobra`, `flask`) established the baseline parity contract.

- **#4:** real-agent evaluation (needs agent and API credentials). The Vitest-based eval harness is built under [`evals/`](../evals) (`pnpm test:eval`): 8 self-contained offline cases (deterministic shift, anchor refactor, silent-drift trap, likely-upstreamed, impossible/conflicted invariant, removed-file move, fork package rebase, and repo-mode conflict + clean-merge breakages), plus opt-in real-world cases (`GRAFT_EVAL_REAL=1`: `angular-tr` onto `v22.3.0-next.3` and published npm `ms` `2.1.1` → `2.1.3`), using the Action's `GRAFT_*` agent-command contract, independent fit + hidden invariant grading, rule-violation checks, and JSON/Markdown scorecards. Running it against real coding agents with API credentials remains open.
- **#5:** a design partner. angular-tr is ready to pitch (`examples/angular-tr`, 0.1.1); contacting its maintainer is the owner's call.
- **#6:** freeze spec v1. The spec matches the code; the decision is whether to keep the repo-mode hooks flat or group them (see the spec review in #6).
- **#26, ecosystems beyond npm:** cargo, go and pypi are implemented and live-validated for the `patch` mechanism (§6, [`ecosystems.md`](ecosystems.md)). Not yet: poetry (refused with a reason), uv for transitive dependencies (`[tool.uv.sources]` applies to direct ones only), the `fork` mechanism's package mode outside npm (`cargo package`, a module copy, a wheel build), and freezing `rootstock.ecosystem` into spec v1 (#6).
- **#17:** waiting for yaml 3.0.0 stable (retire `yaml-esm`).
- **Known gaps:**
  - the built-in and patch-package appliers are untested on yarn 2+ with node-modules;
  - the skills-folder list in `graft init --agent` comes from my knowledge, not each agent's docs;
  - the Action's Claude Code `agent-command` example is untested;
  - repo mode fetches the whole upstream (angular/angular: ~680 MB, ~1 min) on every Action run; a cache or a partial clone would help;
  - the angular-tr example's `check-pages.mjs` doesn't run the docs build (it needs a full install).
  - multi-platform native release binaries (`linux-arm64`, `macos-arm64`, `windows-x86_64`) can be added to `release.yml` as follow-up work (currently `release.yml` builds `linux-x86_64` on `ubuntu-latest`).
- **Open questions carried over:**
  - Can one graft target several packages, or is that two grafts? (Today: one package per graft, one patch graft per package.)
  - Should upstream-authored migration notes feed the agent?
  - `graft capture` for forks (today it captures `patch` grafts from `node_modules`; a fork's change is its commits already).

## 16. Working in this repo

Agents working on Graft itself: see [`AGENTS.md`](../AGENTS.md) (commands, rules, gotchas, release flow).

```sh
pnpm install --frozen-lockfile
pnpm typecheck                               # blood check --all-errors && tsc --noEmit
pnpm build                                   # Blood native CLI (dist/graft) + freestanding WASM + tsc --noEmit
pnpm test                                    # blood test (27 tests incl. pkg/verify) + vitest (Kody WASM, Action, dist, evals, tools)
./dist/graft check                           # the dogfood grafts must be applied
./dist/graft sync --quiet                    # and green
pnpm test:grafts                             # and still behave like the pristine packages
pnpm lint                                    # blood lint && oxlint --deny-warnings
pnpm format:check                            # oxfmt; `pnpm format` rewrites
```

- **CI** (`.github/workflows/ci.yml`) installs Blood `v0.0.22` + `lld` via `.github/actions/setup-blood`, runs the build, Blood tests, Vitest suites, evals, and dogfood checks on Node 22, 24 and 26, runs Vitest and native CLI dogfood checks under Bun (≥ 1.4; `pnpm test:grafts` stays on Node because Bun lacks `node:module` `registerHooks`), and runs typecheck, lint and format once on Node 24.
- **Releases** publish the standalone native Blood CLI (`dist/graft`) + thin zero-dependency `dist/bin.js` launcher (+ freestanding `dist/graft_kody.wasm`, Action, and skill) to the `latest` branch with a UTC timestamp tag (`YYYYMMDDTHHMMSSZ`, `package.json` version `0.0.0-<timestamp>`) via `tools/release/build-dist.mjs` and `tools/release/publish-branch.mjs`. Run **Release** manually (`gh workflow run release.yml`, with optional `dry_run`): it builds `dist/graft` and `packages/kody/wasm/graft_kody.wasm`, writes `SHA256SUMS.txt`, smoke-tests `dist/bin.js --version` and `dist/bin.js check`, attests SLSA build provenance via `actions/attest@v4`, fast-forwards `latest`, tags `<timestamp>`, and creates the GitHub release with verification links and checksums. See [`development.md`](development.md#releasing). `tools/package-readme` rewrites the root README's relative links and images to the source commit on GitHub.
- **Dogfood:** `pnpm install` applies the dogfood patches through pnpm. Don't edit a variant by hand; regenerate with the generator, or add a new variant with `graft variant add`.
