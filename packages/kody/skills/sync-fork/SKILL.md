---
name: sync-fork
description: Set up @brandontroberts/sync-fork in Kody Cloud, onboard forked Kody community packages into Graft repo mode, configure sync policies (cloud-default or optional Execution Context for testCommand/agentCommand), and resolve needs-agent sync runs.
---

# Sync Fork for Kody Packages

Use this skill when:
1. Setting up Sync Fork in a user's Kody account for the first time.
2. Onboarding forked Kody community packages into Graft repo mode.
3. Resolving a `needs-agent` run reported by `sync-fork` (`listRuns` / `getRun`).

## 1. Account setup (first time)

1. Fork `/@brandontroberts/sync-fork` into the user's org (`communityFork`), review, and publish it (becomes `@<you>/sync-fork`).
2. Enable `@<you>/sync-fork`'s `follow.published` subscription (Kody does not auto-enable subscriptions on publish):
   ```ts
   enablementEnable({
     packageId: '<sync-fork-package-id>',
     triggerKind: 'subscription',
     triggerName: 'follow.published',
   });
   ```
3. **No Execution Context is required for cloud-default sync.** The subscription runs directly in Kody Cloud (`workerd`) using `packageList`, `packageGetGitRemote`, and `packageMergeRequestOpen`, and dispatches `@<you>/sync-fork.completed` directly.
4. **Only if the user opts into `testCommand` or `agentCommand` on a fork:** check Execution Contexts (`executionContextList`). A context must be online when upstream publishes, because these syncs do not queue. Verify one context is online with host commands enabled (`commands.enabled`) and `kody auth setup-git` configured (otherwise give the user the one-time setup commands: `kody login`, `kody auth setup-git`, `kody connect --name <name>`, `kody context commands on`), and optionally pass `executionContext: '<context-name>'` in `setPolicy`.

## 2. Onboarding forked Kody packages

1. List forked packages (`packageList`), inspect how each diverges from its upstream listing, and confirm with the user which forks to track and what policy each should use (`branch` default — pushes `graft/sync-<sha>` and opens a Kody Merge Request — `push`, or `publish`, plus optional `openMergeRequest`, `allowZeroConflictPackageJson`, or optional Execution Context `testCommand` / `agentCommand`). Note that forks with a protected default branch (`locked_at` set) automatically fall back to pushing a topic branch and opening a Merge Request.
2. For each selected fork:
   - Ensure the org has an active follow with `published` enabled on the upstream listing (forking creates one automatically; if it was paused or removed, call `followAdd({ target: '@<origin>/<leaf>', events: ['published'] })`).
   - Clone locally (`git clone https://kody.codes/@<you>/<leaf>.git`).
   - Check any `leftover_origin_references` reported by `communityFork` and run the fork's own tests first; fix any remaining origin-scope references (e.g. from older forks or runtime-constructed strings) in a separate commit before baselining the graft, so broken behavior isn't baked into `graft.md`.
   - Find its `origin_commit` (from `packageGet` or the listing's `pinned_commit` when forked).
   - Scaffold the permanent in-place repo-mode graft:
     ```sh
     npx -y --allow-git=all github:brandonroberts/graft#latest add upstream-sync \
       --package @<origin>/<leaf> \
       --mechanism fork \
       --in-place \
       --upstream https://kody.codes/@<origin>/<leaf>.git \
       --track main \
       --version 0.0.0+<origin_commit>
     ```
   - Edit `.grafts/upstream-sync/graft.md`:
     - Fill in **Why** (the `communityFork` scope/topic rewrites plus behavioral customizations), **Invariants** (observable behaviors + which tests cover them), **Where to look** (by behavior, not line numbers), and **Anchors**.
     - **Never write `kody:` followed by another user's `@scope/`** inside `graft.md` — Kody's publish cross-scope check scans docs too. Use plain `@<origin>/<leaf>` and `https://kody.codes/@<origin>/<leaf>.git`.
   - Run `npx -y --allow-git=all github:brandonroberts/graft#latest sync` and the fork's own tests until both pass, confirm `.grafts/.cache/` and `.grafts/.report/` are gitignored, commit, push, and publish.
   - Save the chosen policy via `setPolicy({ forkKodyId: '@<you>/<leaf>', ... })`.
3. Smoke-test one onboarded fork end-to-end via `packageSubscriptionDispatch` with topic `follow.published` and payload `{ event: "follow.published", event_id: "smoke-1", target: { kind: "package", name: "@<origin>/<leaf>" }, previous_commit: null, published_commit: "<origin_commit>", published_at: "<iso>" }` (Kody adds `synthetic: true`), then confirm `getRun({ id })` shows `outcome: "green"`, `warnings: []`, and a populated `reportMd`.

## 3. Resolving a `needs-agent` run

1. Read the run with `getRun({ id })` — inspect `conflicts`, `reasons`, `branch` (`graft/agent-<sha>`), and `reportMd` (which includes the missed anchors and scoped upstream diff).
2. Read the fork's `.grafts/upstream-sync/graft.md` (**Why** and **Invariants**).
3. In a full local clone of the fork:
   - Fetch the pushed `-agent` branch (`git fetch origin <branch>`) and start the open merge onto upstream's `toCommit`:
     ```sh
     git merge --no-ff --no-commit -s ours --allow-unrelated-histories <toCommit>
     git read-tree -u --reset FETCH_HEAD
     ```
   - Resolve conflict markers in the listed files while preserving every Invariant. Do not weaken tests.
   - Re-verify in place with `npx -y --allow-git=all github:brandonroberts/graft#latest sync --version <targetVersion>` (keep the permanent `./variants/fork.json` variant; do not write a new one).
   - Once green, take the verified tree (which records `status: applied` in `graft.md`) into the open merge:
     ```sh
     git fetch .grafts/.cache/fork/upstream-sync graft/upstream-sync/<targetVersion>
     git read-tree -u --reset FETCH_HEAD
     ```
   - Run the fork's own tests to prove every Invariant holds, commit to conclude the merge, push, and publish (or push a branch and open a Kody Merge Request via `packageMergeRequestOpen` if the default branch is protected, or publish via `packagePublishExternalPush` / `repoPublishSession` with `absorbed_upstream_commit: <toCommit>`).
4. If an Invariant can no longer hold, mark the graft `conflicted` (`graft mark upstream-sync --status conflicted`) and explain why instead of forcing a pass.
