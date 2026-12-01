---
'@graftsync/cli': patch
'@graftsync/core': patch
'@graftsync/spec': patch
'@graftsync/adapter-patch': patch
'@graftsync/adapter-fork': patch
'@graftsync/skill': patch
---

Support and test running the Graft CLI and packages under Bun ≥ 1.4 (#125): declare `engines.bun: ">=1.4.0"`, run the test suite and dogfood CLI checks under Bun in CI, and document `bunx --bun @graftsync/cli` and `pnpm dlx @graftsync/cli` alongside `npx` in the README, agent guide, skill, and GitHub Action docs.
