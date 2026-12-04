import type { Diagnostic, GraftFrontmatter, Section, VariantRef } from '@graftsync/spec';
import type { Project } from './project.js';

/** A graft loaded from `.grafts/<id>/graft.md`. */
export interface Graft {
  id: string;
  /** Absolute path of the graft directory. */
  dir: string;
  /** Absolute path of graft.md. */
  file: string;
  frontmatter: GraftFrontmatter;
  body: string;
  sections: Section[];
  diagnostics: Diagnostic[];
}

/** A graft directory that failed to parse. */
export interface InvalidGraft {
  id: string;
  dir: string;
  file: string;
  diagnostics: Diagnostic[];
}

export interface GraftContext {
  project: Project;
  graft: Graft;
}

export interface ResolvedVariant extends VariantRef {
  /** Absolute path of the variant module. */
  path: string;
}

export interface AnchorResult {
  /** Anchor name as declared by the variant. */
  name: string;
  /** Target file (relative to the package root) the anchor is matched in. */
  file: string;
  matched: boolean;
  description?: string;
  /** 1-based line/column of the match, when matched. */
  location?: { line: number; column: number; start: number; end: number };
  /** Why the anchor missed, or why it could not be evaluated. */
  error?: string;
}

export interface AnchorReport {
  graft: string;
  package: string;
  version: string;
  /** Variant selected for `version`, or null when no variant range matches. */
  variant: ResolvedVariant | null;
  anchors: AnchorResult[];
  /** Problems not tied to a single anchor (missing variant, missing target, load error). */
  errors: string[];
  /** Checks that could not be made (e.g. installed files unreadable); they do not fail the report. */
  warnings?: string[];
  ok: boolean;
  /**
   * Set when the variant does not apply to this version but upstream already contains its
   * change (e.g. the reverse patch applies cleanly). `ok` stays false: a human confirms and
   * sets `status: upstreamed`.
   */
  upstreamed?: { evidence: string[] };
}

export interface AppliedFile {
  file: string;
  changed: boolean;
  /** Where the modified output was written, if an output directory was requested. */
  outputPath?: string;
  error?: string;
}

export interface ApplyResult {
  graft: string;
  version: string;
  variant: ResolvedVariant | null;
  files: AppliedFile[];
  errors: string[];
  ok: boolean;
}

export interface ApplyOptions {
  /** Upstream version to apply against. Defaults to the installed version. */
  version?: string;
  /** Write modified files here (mirrors package layout) for inspection. */
  outDir?: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Unified-diff lines, each prefixed with ' ', '+' or '-'. */
  lines: string[];
  /** Anchor names this hunk is near or mentions. */
  anchors: string[];
}

export interface ScopedFileDiff {
  file: string;
  /** New path when a removed target matched a renamed file (e.g. a content-hashed bundler chunk). */
  newFile?: string;
  status: 'modified' | 'unchanged' | 'added' | 'removed';
  /** Total hunks in the full file diff. */
  totalHunks: number;
  /** Hunks kept after narrowing to anchor regions. */
  hunks: DiffHunk[];
  /** False when no anchor could be located and the full diff is returned. */
  narrowed: boolean;
  /** For removed targets: files in the new version that contain anchor symbols. */
  candidates?: string[];
}

export interface ScopedCommit {
  /** Full commit hash. */
  sha: string;
  /** Short commit hash. */
  shortSha: string;
  /** Commit date (YYYY-MM-DD). */
  date: string;
  /** Commit subject line. */
  subject: string;
  /** Scoped files touched by this commit, if available. */
  files?: string[];
}

export interface ScopedDiff {
  graft: string;
  package: string;
  from: string;
  to: string;
  files: ScopedFileDiff[];
  /** Upstream commits touching the scoped files between `from` and `to` (git-backed mechanisms). */
  commits?: ScopedCommit[];
  /** Unified patch text of the kept hunks, ready to show an agent. */
  patch: string;
}

export interface VariantInput {
  range: string;
  /** Module path relative to the graft directory (e.g. ./variants/v5.ts). */
  module: string;
  /**
   * Narrow open-ended ranges of existing variants that overlap the new range
   * (e.g. ">=4.0.0" becomes ">=4.0.0 <5.0.0-0"). Variant modules are never edited.
   * Defaults to true.
   */
  narrow?: boolean;
}

export interface BeforeInstallResult {
  /**
   * 'reinstall': the mechanism already pointed the package manager at the target (e.g. a
   * vendored tarball override), so run a bare install instead of `add <pkg>@<version>`,
   * which would replace that configuration.
   */
  install?: 'reinstall';
}

/** One installed copy of the rootstock package, as handled by `applyInstalled`. */
export interface InstalledCopyResult {
  /** Real path of the installed package directory. */
  dir: string;
  version: string;
  /** True for the copy the project itself resolves (the one the project runs). */
  primary: boolean;
  action: 'patched' | 'already-patched' | 'skipped' | 'failed';
  /** Files written (or that were already patched). */
  files: string[];
  variant?: string;
  /** Why it was skipped or failed. */
  reason?: string;
}

export interface InstalledApplyReport {
  graft: string;
  package: string;
  copies: InstalledCopyResult[];
  /** Failures that must fail the install (primary copy uncovered, a patch that does not fit…). */
  errors: string[];
  /** Non-fatal notes (e.g. a nested copy of another version that no variant covers). */
  warnings: string[];
}

/** What `graft add` knows when an adapter scaffolds a graft. */
export interface ScaffoldInput {
  id: string;
  package: string;
  /** The rootstock's ecosystem (default npm). */
  ecosystem?: string;
  targets?: string[];
  /** Project root. */
  root: string;
  /** Mechanism-specific options (e.g. the fork mechanism's `upstream`, `inPlace`). */
  options: Record<string, string | boolean>;
}

/** A change to graft.md bookkeeping (see `updateGraft`). */
export interface GraftUpdate {
  status?: 'applied' | 'conflicted' | 'upstreamed' | 'obsolete';
  /** Set rootstock.verified. */
  verified?: string;
  /** Appended to `## History`. */
  history?: string;
}

/** A git ref someone can fetch (e.g. a branch in the cache clone). */
export interface FetchableRef {
  /** Repository path, relative to the project root. */
  repo: string;
  ref: string;
  /**
   * The upstream commit the result sits on (repo mode). Adopting the result into the fork records
   * it as a second parent, a merge, so the fork keeps upstream in its history.
   */
  upstream?: string;
}

/** Where an agent should start on a graft that needs one (see `MechanismAdapter.prepareAgent`). */
export interface AgentStart extends Partial<FetchableRef> {
  /** One sentence for the report. */
  description: string;
  /** Files left with conflict markers, if any. */
  conflicts?: string[];
  /**
   * What to do next, when it isn't the usual "write a new variant" (e.g. a permanent in-place
   * variant); shown as the report's "Next" line.
   */
  next?: string;
}

/** A standalone graft's materialized result (see `MechanismAdapter.workspace`). */
export interface Workspace {
  /** Directory holding the upstream source with the graft applied. */
  dir: string;
  /** How to get the result afterwards (e.g. a git ref kept in the cache clone). */
  result?: string;
  /** The same, as a ref to fetch. */
  fetch?: FetchableRef;
  dispose(): Promise<void>;
}

/** What `MechanismAdapter.unconfigure` removed (see `deleteGraft`). */
export interface UnconfigureResult {
  /** Files it changed or removed (configuration, vendored builds, restored installed files). */
  files: string[];
  /** True when the project must reinstall for the installed copy to drop the graft (and lockfiles to follow). */
  reinstall?: boolean;
  /** What a human may want to revisit (e.g. a dependency pinned to the exact version the graft was on). */
  notes?: string[];
}

export interface InstalledCheckReport {
  /** Configuration or installed-copy problems (fail `graft check` and `sync` at the installed version). */
  errors: string[];
  /** Checks that could not be made (e.g. installed files unreadable under PnP); they do not fail the check. */
  warnings?: string[];
}

/** A mechanism (build transform, patch file, vendored copy, fork) that applies grafts. */
export interface MechanismAdapter {
  name: string;
  /** Apply the matching variant for the resolved upstream version. */
  apply(ctx: GraftContext, options?: ApplyOptions): Promise<ApplyResult>;
  /** Report which anchors match/miss in the pristine upstream at `version` (static checks only). */
  checkAnchors(ctx: GraftContext, version: string): Promise<AnchorReport>;
  /**
   * Verify that the project's configuration and installed copy at `version` actually apply the
   * selected variant (e.g. package-manager patch config and installed files vs pristine + variant).
   * Separate from `checkAnchors` so static callers (`replay`, `variant add --verify-version`)
   * never fail on local install state.
   */
  checkInstalled?(ctx: GraftContext, version: string): Promise<InstalledCheckReport>;
  /** Diff only the upstream regions this graft targets, between two versions. */
  scopeDiff(ctx: GraftContext, from: string, to: string): Promise<ScopedDiff>;
  /**
   * Prepare the package manager to apply the variant for `version` on the next install
   * (e.g. point pnpm patchedDependencies at it). Called by `sync --install` before installing.
   */
  beforeInstall?(ctx: GraftContext, version: string): Promise<void | BeforeInstallResult>;
  /**
   * Called by `sync --install` right after installing `version`. Mechanisms that apply
   * themselves (rather than through the package manager) do so here, because package
   * managers do not reliably run the project's lifecycle scripts on a targeted install.
   */
  afterInstall?(ctx: GraftContext, version: string): Promise<void>;
  /**
   * Apply the selected variants directly to the installed package copies (run from the
   * project's postinstall). Must be idempotent, work offline, and never modify files shared
   * with a package-manager store (write new inodes).
   */
  applyInstalled?(ctx: GraftContext): Promise<InstalledApplyReport>;
  /**
   * Temporarily present pristine upstream (without this graft's variant applied) at `version`
   * while `fn` runs, then restore the patched state in `finally`. Used by the without-variant
   * obsolescence probe. Throw `GraftError` (`probe/unsupported`) when in-place swapping is not
   * supported by the mechanism or applier.
   */
  withPristine?<T>(ctx: GraftContext, version: string, fn: () => Promise<T>): Promise<T>;
  /**
   * True when the graft installs nothing into the project (e.g. a fork that is the product
   * itself, not a dependency). Its current version is then `rootstock.verified`, `sync` skips
   * the install step, and a green sync materializes `workspace(version)` as its result.
   */
  standalone?(graft: Graft): boolean;
  /**
   * For standalone grafts: materialize the graft applied to `version` (e.g. the fork's change
   * rebased onto the upstream tag), e.g. as a branch to fetch. Throw when it can't be.
   */
  workspace?(ctx: GraftContext, version: string): Promise<Workspace>;
  /**
   * True when a green sync at `version` must be recorded in the materialized result instead of
   * the project's graft.md (e.g. a fork whose variant is relative to `rootstock.verified`: the
   * checkout only moves to `version` once the result is adopted). `sync` then leaves graft.md
   * alone and passes the update to `afterVerified`.
   */
  recordsInResult?(ctx: GraftContext, version: string): Promise<boolean>;
  /**
   * Called by `sync` after a green result (not on dry runs), e.g. to carry the graft files into a
   * standalone graft's materialized result. `update` is set when `recordsInResult` said so: the
   * graft.md change to apply there.
   */
  afterVerified?(ctx: GraftContext, version: string, update?: GraftUpdate): Promise<void>;
  /**
   * Called by `sync` when a graft needs an agent at `version`: prepare a starting point (e.g. a
   * branch with the change merged and conflict markers left in place).
   */
  prepareAgent?(ctx: GraftContext, version: string): Promise<AgentStart | undefined>;
  /**
   * `graft capture`: the change made to the installed copy of the graft's package at `version`,
   * as the contents of a variant module. Throw when there is nothing (or nothing capturable).
   */
  capture?(ctx: GraftContext, version: string): Promise<string>;
  /**
   * For standalone grafts (which have no npm dist-tags): the newest upstream version to sync to,
   * if newer than `rootstock.verified`. `tag` says where it came from (a tag, a branch, a dist-tag).
   */
  newerVersion?(ctx: GraftContext, options?: { tags?: string[] }): Promise<{ version: string; tag: string } | undefined>;
  /**
   * Undo what the mechanism wired into the project for this graft (package-manager configuration,
   * vendored builds, installed files it patched in place), so its directory can be deleted
   * (`graft mark --delete`). Removes only what points at this graft, is idempotent, and never
   * reinstalls (the caller does, when `reinstall` says so). Throw `GraftError` (`delete/unsupported`)
   * when it can't be undone safely. Without this hook, a graft of the mechanism can't be deleted.
   */
  unconfigure?(ctx: GraftContext): Promise<UnconfigureResult>;
  /** Validate a new variant module before it is registered. Throw to reject. */
  validateVariant?(ctx: GraftContext, variant: ResolvedVariant): Promise<void>;
  /**
   * True when the mechanism does not use variant modules (e.g. `watch`, which tracks upstream
   * changes into local implementation files directly). `variants` is optional in `graft.md`,
   * `sync` skips variant selection, and `graft add` writes no variant stub.
   */
  variantless?: boolean;
  /**
   * True when the mechanism can apply only one graft per package (e.g. one pnpm
   * patchedDependencies entry, one vendored tarball). Two active grafts with this mechanism on
   * the same rootstock package are then reported invalid (`graft/duplicate-rootstock`).
   */
  exclusivePerPackage?: boolean;
  /** File extension of variant modules, used when scaffolding (e.g. `.patch`). Default `.ts`. */
  variantExtension?: string;
  /** Scaffold a variant module stub. Returns file contents. */
  variantTemplate?(graft: ScaffoldInput): string;
  /** Extra frontmatter for a scaffolded graft (e.g. the fork mechanism's `fork:` block). */
  scaffoldFrontmatter?(graft: ScaffoldInput & { version: string }): Record<string, unknown>;
}
