---
'@graftsync/core': patch
'@graftsync/adapter-patch': patch
'@graftsync/adapter-fork': patch
'@graftsync/skill': patch
---

Add `ecosystems.npm.registryClient` (`npm` | `pnpm` | `bun`, default `npm`) so npm registry queries and `fork` package-mode packing can run through `pnpm` or `bun` without requiring `npm` on `PATH` (resolving `dist` via `pnpm view` / `bun info` and verifying tarball `dist.integrity`/`shasum`, extracting local `file:*.tgz` specs directly, and verifying packed fork manifests from the `.tgz`). Also rethrow `upstream/fetch` and tooling/config errors in the `patch` adapter so missing clients or fetch failures report as tooling errors (`outcome: 'error'`, exit code `2`) instead of `needs-agent` (#124).
