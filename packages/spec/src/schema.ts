import { z } from 'zod';
import { DEFAULT_ECOSYSTEM, isEcosystem, versionScheme } from './versions.js';

/** Lifecycle of a graft. */
export const GRAFT_STATUSES = ['applied', 'conflicted', 'upstreamed', 'obsolete'] as const;
export type GraftStatus = (typeof GRAFT_STATUSES)[number];

/** Statuses for which tooling still applies and verifies the graft. */
export const ACTIVE_STATUSES: readonly GraftStatus[] = ['applied', 'conflicted'];

/** Body sections every graft.md must contain, in recommended order. */
export const REQUIRED_SECTIONS = ['Why', 'Invariants', 'Where to look', 'Anchors', 'History'] as const;
export type RequiredSection = (typeof REQUIRED_SECTIONS)[number];

export const GRAFT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const RootstockSchema = z.object({
  /** Name of the upstream package in its ecosystem (npm name, crate, Go module path, PyPI project). */
  package: z.string().min(1),
  /**
   * The package ecosystem (`npm`, `cargo`, `go`, `pypi`). Selects the version scheme, where pristine
   * upstream comes from, and the appliers. Checked by the parser (`frontmatter/unknown-ecosystem`).
   */
  ecosystem: z.string().min(1).default(DEFAULT_ECOSYSTEM),
  /** Last upstream version this graft was verified against (by sync's checks, or by an agent). Validated by the ecosystem's scheme. */
  verified: z.string().min(1),
});

export const VariantRefSchema = z.object({
  /** Upstream version range this variant is valid for, in the ecosystem's range syntax. */
  range: z.string(),
  /** Path to the variant module, relative to the graft directory. */
  module: z.string().min(1),
});

export const ForkSchema = z.object({
  /** Git URL (or path, relative to the project root) of the fork that carries the modification as commits. */
  repo: z.string().min(1),
  /** Git URL of the upstream source repository the fork tracks. */
  upstream: z.string().min(1),
  /** Upstream release tag for a version; `{version}` is substituted. */
  tag: z
    .string()
    .min(1)
    .default('v{version}')
    .refine((t) => t.includes('{version}'), { message: 'must contain {version}' }),
  /**
   * Repo mode: an upstream branch to follow (e.g. `main`). `graft outdated` then offers its tip as
   * `<version>+<commit>` instead of the newest release tag.
   */
  track: z.string().min(1).optional(),
  /** Package directory inside the repositories (for monorepos). Default: the repo root. */
  dir: z.string().min(1).optional(),
  /**
   * How the rebased fork is consumed. `package` (default): built, packed and installed into the
   * project as a vendored tarball. `none`: the fork is the product itself (e.g. a translated docs
   * site); nothing is installed, and sync's result is the rebased checkout.
   */
  install: z.enum(['package', 'none']).default('package'),
  /** Command run in the package directory of the rebased source before packing (e.g. `npm ci && npm run build`). */
  build: z.string().min(1).optional(),
  /** Optional timeout for the build, in seconds. */
  timeout: z.number().int().positive().optional(),
});

const hasPathTraversal = (p: string): boolean => {
  const normalized = p.replaceAll('\\', '/');
  return normalized.startsWith('/') || normalized.split('/').includes('..');
};

export const WatchSchema = z
  .object({
    /**
     * Optional git URL (or local path relative to the project root) of the upstream source
     * repository. When set, Graft reads commits and diffs from git history (tags or `track`
     * branch). When omitted, Graft diffs pristine published artifacts from `rootstock.ecosystem`.
     */
    upstream: z.string().min(1).optional(),
    /** Upstream release tag pattern when `upstream` is set; `{version}` is substituted. */
    tag: z
      .string()
      .min(1)
      .default('v{version}')
      .refine((t) => t.includes('{version}'), { message: 'must contain {version}' }),
    /**
     * Optional upstream branch to follow (e.g. `main`) when `upstream` is set. `graft outdated`
     * then offers its tip as `<version>+<commit>` instead of the newest release tag.
     */
    track: z.string().min(1).optional(),
    /** Subdirectory inside the upstream repository or published package to watch. Default: root. */
    dir: z
      .string()
      .min(1)
      .refine((d) => !hasPathTraversal(d), { message: 'must be a relative path without ".."' })
      .optional(),
    /** Optional globs relative to `dir` selecting upstream files to watch. Default: all files under `dir` (or `targets`). */
    include: z.array(z.string().min(1)).optional(),
    /** Optional globs relative to `dir` excluding noisy upstream files (e.g. `**\/*.spec.ts`). */
    exclude: z.array(z.string().min(1)).optional(),
    /** Local file paths or globs (relative to the project root) where ported changes land; verified to exist by `graft check`. */
    localTargets: z
      .array(
        z
          .string()
          .min(1)
          .refine((p) => !hasPathTraversal(p), { message: 'must be a relative path without ".."' }),
      )
      .optional(),
  })
  .superRefine((w, ctx) => {
    if (w.track && !w.upstream) {
      ctx.addIssue({
        code: 'custom',
        path: ['track'],
        message: 'requires `watch.upstream` to be set',
      });
    }
  });

export const GeneratorSchema = z.object({
  /**
   * Shell command that writes a new variant module for an upstream version, run from the
   * project root. `{version}` is replaced with the target upstream version and `{out}` with
   * the path to write the variant to (also exported as GRAFT_UPSTREAM_VERSION and
   * GRAFT_VARIANT_OUT). `graft sync` runs it when no existing variant fits a new version.
   */
  command: z
    .string()
    .min(1)
    .refine((c) => c.includes('{out}') || c.includes('GRAFT_VARIANT_OUT'), {
      message: 'must write the variant to {out} (or $GRAFT_VARIANT_OUT)',
    }),
  /** Optional timeout, in seconds. */
  timeout: z.number().int().positive().optional(),
});

export const ProbeSchema = z.union([
  z
    .string()
    .min(1)
    .transform((command): { command: string; timeout?: number } => ({ command })),
  z.object({
    /**
     * Shell command that exercises this graft's Invariants, run from the project root by
     * `graft sync` (with and without the variant) to detect grafts that still apply but are no
     * longer needed. Disable test-runner caching in the command (e.g. `--skip-nx-cache`, `--no-cache`).
     */
    command: z.string().min(1),
    /** Optional timeout, in seconds (default 600). */
    timeout: z.number().int().positive().optional(),
  }),
]);

const FrontmatterObject = z.object({
  id: z.string().regex(GRAFT_ID_PATTERN, 'must be lowercase kebab-case'),
  rootstock: RootstockSchema,
  /** Name of the mechanism adapter that applies this graft (e.g. patch). */
  mechanism: z.string().min(1),
  /** Upstream files the mechanism operates on, relative to the package root. */
  targets: z.array(z.string().min(1)).optional(),
  variants: z.array(VariantRefSchema).default([]),
  /** Optional command that regenerates a variant for a new upstream version. */
  generator: GeneratorSchema.optional(),
  /** Optional command that exercises the graft's Invariants for the without-variant obsolescence probe. */
  probe: ProbeSchema.optional(),
  /** For `mechanism: fork`: where the modification lives as commits, and how to build it. */
  fork: ForkSchema.optional(),
  /** For `mechanism: watch`: upstream source/globs to monitor and local implementation targets. */
  watch: WatchSchema.optional(),
  status: z.enum(GRAFT_STATUSES).default('applied'),
});

/** Versions and ranges are checked with the rootstock ecosystem's version scheme (semver, or PEP 440 for pypi). */
export const GraftFrontmatterSchema = FrontmatterObject.superRefine((fm, ctx) => {
  if (!isEcosystem(fm.rootstock.ecosystem)) return; // reported as frontmatter/unknown-ecosystem
  const scheme = versionScheme(fm.rootstock.ecosystem);
  const label = scheme.name === 'pep440' ? 'PEP 440' : 'semver';
  if (!scheme.valid(fm.rootstock.verified)) {
    ctx.addIssue({
      code: 'custom',
      path: ['rootstock', 'verified'],
      message: `must be a valid ${label} version (e.g. "${scheme.example.version}")`,
    });
  }
  fm.variants.forEach((v, i) => {
    if (!scheme.validRange(v.range)) {
      ctx.addIssue({
        code: 'custom',
        path: ['variants', i, 'range'],
        message: `must be a valid ${label} range (e.g. "${scheme.example.range}")`,
      });
    }
  });
});

export type Rootstock = z.infer<typeof RootstockSchema>;
export type VariantRef = z.infer<typeof VariantRefSchema>;
export type ForkConfig = z.infer<typeof ForkSchema>;
export type WatchConfig = z.infer<typeof WatchSchema>;
export type Generator = z.infer<typeof GeneratorSchema>;
export type Probe = z.infer<typeof ProbeSchema>;
export type GraftFrontmatter = z.infer<typeof GraftFrontmatterSchema>;
/** Frontmatter as authored, before defaults are applied. */
export type GraftFrontmatterInput = z.input<typeof GraftFrontmatterSchema>;
