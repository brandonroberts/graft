# Development, architecture and releases

Contributions are welcome: see [`CONTRIBUTING.md`](../CONTRIBUTING.md), and report security issues by opening an issue ([`SECURITY.md`](../SECURITY.md)). For the current project state, design decisions and open work, see [`handoff.md`](handoff.md).

## Packages

Graft's core engine, spec parser, patch engine, mechanism adapters, freestanding WASM module, and CLI are written in [Blood](https://blood-lang.org). Thin JS/TS packages remain only where the host runtime requires JavaScript (GitHub Actions, Kody Cloud `workerd`, Vitest evals, and release tooling).

| Package | Language | Purpose |
|---|---|---|
| [`packages/spec`](../packages/spec) (`graft_spec`) | Blood (`caps: []`) | `graft.md` schema, parser and validator, semver + PEP 440 version schemes, comment-preserving YAML editor, starter template. |
| [`packages/patchfile`](../packages/patchfile) (`graft_patchfile`) | Blood (`caps: []`) | Zero-fuzz unified patch parser, anchor matcher, apply/reverse, hunk utilities, and three-way merge. |
| [`packages/core`](../packages/core) (`graft_core`) | Blood | Project loading, upstream sources (npm/Cargo/Go/PyPI), pure-Blood tar/gzip/zip/SRI, all mechanism adapters (`patch` + 9 appliers, `fork` + repo mode, `watch`), scoped diffs, transactional rollback, `sync`, `outdated`, `replay`, `capture`, `init`/`add`. |
| [`packages/wasm`](../packages/wasm) (`graft_wasm`) | Blood (`caps: []`) | Freestanding `wasm32-unknown-unknown` binary compiled to `packages/kody/wasm/graft_kody.wasm` (zero WASM imports). |
| [`packages/cli`](../packages/cli) (`graft_cli`) | Blood | Standalone native `graft` CLI (`dist/graft`) for humans, CI, and agents. |
| [`packages/skill`](../packages/skill) | Markdown | [`SKILL.md`](../packages/skill/SKILL.md) teaching agents the sync loop. |
| [`packages/action`](../packages/action) | ESM JS | GitHub Action: poll upstream versions, run sync, open PRs, and hand failures to your agent. |
| [`packages/kody`](../packages/kody) | TypeScript + WASM | Kody Cloud (`workerd`) fork sync package backed by freestanding `graft_kody.wasm`. |

All core logic lives in Blood (`packages/spec`, `packages/patchfile`, `packages/core`). The CLI is a thin front-end over `graft.core`; the GitHub Action and agents drive Graft through it, and Kody Cloud calls the pure spec/patch/merge logic through `packages/wasm`.

## Mechanism adapter rules

Every mechanism (`patch`, `fork`, `watch`) in [`packages/core`](../packages/core) follows four invariants:

1. **Fail loudly on no-match.** An anchor that's missing or matches ambiguously is an error. A graft must never silently apply nothing.
2. **Anchor by behavior.** Prefer stable exported symbols over the shape of the code, and never match on formatting.
3. **Add variants, don't rewrite them.** Older version ranges keep their variants and tests.
4. **Diff what the mechanism sees.** Work on the pristine upstream artifact the mechanism modifies, never the installed copy: the published package for `patch`, the upstream source at the release tag for `fork`, and pristine git/tarball sources for `watch`.

## Local setup

Requires the [Blood](https://blood-lang.org) toolchain (`v0.0.22`, plus `lld` on Linux), Node `22.22+` / `24.15+` / `26+` (or Bun `1.4+`), and pnpm `10`.

```sh
pnpm install
pnpm typecheck                                    # blood check --all-errors && tsc --noEmit
pnpm build                                        # build native dist/graft + freestanding graft_kody.wasm + tsc --noEmit
pnpm dist                                         # package standalone native CLI + Action into .dist-branch/
pnpm test:blood                                   # Blood unit, real-git, CLI, and pkg/verify model-checking tests
pnpm test                                         # Blood tests + vitest (Kody WASM, Action, release dist, eval harness, tools)
bun --bun node_modules/vitest/vitest.mjs run      # vitest suites on Bun (>= 1.4)
pnpm test:eval                                    # agent eval suite (see evals/README.md)
pnpm lint                                         # blood lint && oxlint --deny-warnings
pnpm format                                       # oxfmt (pnpm format:check in CI)
./dist/graft status
```

## Releasing

Graft is distributed from the **`latest` branch** as a standalone native Blood CLI (`dist/graft`) paired with a thin zero-dependency `dist/bin.js` launcher (alongside `dist/graft_kody.wasm`, `packages/action`, and `SKILL.md`), stamped with a compact UTC timestamp (`YYYYMMDDTHHMMSSZ`, `package.json` version `0.0.0-<timestamp>`) instead of publishing semver releases to npm.

1. Run the **Release** workflow manually from the Actions tab (or `gh workflow run release.yml`) on `main`. It doesn't run on push, and supports a `dry_run` input.
2. The workflow installs Blood `v0.0.22`, builds the native CLI and freestanding WASM (`pnpm build`), runs `tools/release/build-dist.mjs` to assemble `dist/graft`, `dist/graft_kody.wasm`, `dist/bin.js`, `dist/SKILL.md`, `packages/action/`, `packages/skill/SKILL.md`, `skills/graft-sync/SKILL.md`, `.claude-plugin/`, `LICENSE`, and a link-rewritten `README.md` (`tools/package-readme`, pointing links and images at the source commit), writes `SHA256SUMS.txt`, and smoke-tests `dist/bin.js --version` and `dist/bin.js check`.
3. `actions/attest@v4` generates a Sigstore-signed SLSA build provenance attestation for the subjects in `SHA256SUMS.txt`, then `tools/release/publish-branch.mjs` commits that tree onto the `latest` branch via git plumbing (linear history, fast-forward), tags the commit with the UTC timestamp (`YYYYMMDDTHHMMSSZ`), pushes both refs, and creates a GitHub release attaching `SHA256SUMS.txt` and linking the source commit, dist commit, workflow run, and attestation.

Users install or run Graft via `github:brandonroberts/graft#latest` (or pin `#<timestamp>` / `#<sha>`), and use `brandonroberts/graft/packages/action@latest` (or `@<timestamp>`), which automatically runs the bundled native `dist/graft` CLI shipped alongside it.

## Roadmap

- **M0 — Spec and skeleton:** schema, parser, validator, adapter interface, `graft init/add/status`. *(Done.)*
- **M1 — First mechanism adapter, with a design partner.** Capture one real modification as a graft, with Invariants its project's tests cover. *(The `patch` adapter is done and dogfooded on pacote, semver and yaml; an external design partner is still to come.)*
- **M2 — Deterministic first pass in CI:** `graft check/diff/sync/verify`, reports, and a GitHub Action that opens PRs when everything passes. *(Done.)*
- **M3 — Agent path:** agent-facing CLI commands, skill file, and the action's hand-off to an agent. Evaluated by replaying historical prereleases. *(The CLI commands, skill, Action hand-off, and Vitest eval harness in [`evals/`](../evals) are done; running the eval against real coding agents with API credentials is pending. The brief's MCP server was built and then removed: agents use the CLI.)*
- **M4 — Second, unrelated mechanism,** to prove the abstraction generalizes. Spec v1 is frozen only after this. *(The `fork` and `watch` mechanisms are done. Freezing spec v1 is still open.)*
- **Blood native cutover (#133):** Full rewrite of spec, patchfile, core, adapters (`patch`, `fork`, `watch`), freestanding WASM (`packages/wasm`), and native CLI (`packages/cli`) in Blood with effect-enforced purity (`caps: []`) and `pkg/verify` formal model checking. *(Done.)*
