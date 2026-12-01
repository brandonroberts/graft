---
'@graftsync/core': patch
'@graftsync/adapter-patch': patch
'@graftsync/adapter-fork': patch
'@graftsync/cli': patch
'@graftsync/skill': patch
---

Allow deleting retired grafts with `graft mark <id> --delete` (plus `--no-install`) via a new optional `MechanismAdapter.unconfigure` hook implemented across all `patch` appliers and `fork`.
