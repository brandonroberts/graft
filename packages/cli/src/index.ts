import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCommand, type CommandDef } from 'citty';
import {
  addGraft,
  applyGraft,
  applyInstalled,
  applyToProject,
  captureVariant,
  checkAnchors,
  deleteGraft,
  GraftError,
  initProject,
  outdated,
  Project,
  projectStatus,
  recordVariant,
  replay,
  resolveVersion,
  scopeDiff,
  setupAgent,
  sync,
  updateGraft,
  type AnchorReport,
  type MechanismAdapter,
} from '@graftsync/core';
import { patchAdapter } from '@graftsync/adapter-patch';
import { forkAdapter } from '@graftsync/adapter-fork';
import { watchAdapter } from '@graftsync/adapter-watch';
import { GRAFT_STATUSES, REQUIRED_SECTIONS, type GraftStatus } from '@graftsync/spec';

/** Mechanisms the CLI knows about. */
export const defaultAdapters: MechanismAdapter[] = [patchAdapter, forkAdapter, watchAdapter];

const EXIT = { ok: 0, attention: 1, tooling: 2 } as const;

const common = {
  root: { type: 'string', description: 'Project root (default: nearest directory with .grafts/)' },
  json: { type: 'boolean', description: 'Print machine-readable JSON' },
} as const;

async function open(root: string | undefined): Promise<Project> {
  const resolved = root ? path.resolve(root) : (Project.findRoot(process.cwd()) ?? process.cwd());
  return Project.open({ root: resolved, adapters: defaultAdapters });
}

const print = (json: boolean | undefined, value: unknown, human: () => void) => {
  if (json) console.log(JSON.stringify(value, null, 2));
  else human();
};

/** Reject unknown flags and unexpected positional arguments (citty ignores both by default, #80). */
function validateCliArgs(cmd: { args?: unknown }, rawArgs: string[], positionals?: string[]): void {
  const defs =
    typeof cmd.args === 'object' && cmd.args !== null ? (cmd.args as Record<string, { type?: string; alias?: string | string[] }>) : {};
  const longOpts = new Map<string, 'boolean' | 'string'>([
    ['help', 'boolean'],
    ['version', 'boolean'],
  ]);
  const shortOpts = new Map<string, 'boolean' | 'string'>([['h', 'boolean']]);
  let positionalCount = 0;
  for (const [name, def] of Object.entries(defs)) {
    if (def.type === 'positional') {
      positionalCount++;
      continue;
    }
    const kind: 'boolean' | 'string' = def.type === 'boolean' ? 'boolean' : 'string';
    longOpts.set(name, kind);
    if (kind === 'boolean') longOpts.set(`no-${name}`, 'boolean');
    const aliases = def.alias ? (Array.isArray(def.alias) ? def.alias : [def.alias]) : [];
    for (const a of aliases) {
      if (a.length === 1) shortOpts.set(a, kind);
      else longOpts.set(a, kind);
    }
  }

  let expectValue = false;
  for (const token of rawArgs) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (token === '--') break;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const kind = longOpts.get(name);
      if (!kind) throw new GraftError(`unknown option "--${name}" (pass --help for usage)`, 'cli/usage');
      if (kind === 'string' && eq < 0) expectValue = true;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const eq = token.indexOf('=');
      const flags = eq >= 0 ? token.slice(1, eq) : token.slice(1);
      for (let i = 0; i < flags.length; i++) {
        const ch = flags[i]!;
        const kind = shortOpts.get(ch);
        if (!kind) throw new GraftError(`unknown option "-${ch}" (pass --help for usage)`, 'cli/usage');
        if (kind === 'string') {
          if (i === flags.length - 1 && eq < 0) expectValue = true;
          break;
        }
      }
    }
  }

  const extras = (positionals ?? []).slice(positionalCount);
  if (extras.length) {
    throw new GraftError(
      `unexpected argument${extras.length > 1 ? 's' : ''}: ${extras.map((a) => JSON.stringify(a)).join(', ')} (pass --help for usage)`,
      'cli/usage',
    );
  }
}

/** Run a command body, mapping errors to exit code 2 (tooling error). */
const guarded =
  <A>(fn: (args: A) => Promise<number>) =>
  async ({ args, rawArgs, cmd }: { args: A; rawArgs: string[]; cmd: { args?: unknown } }) => {
    try {
      validateCliArgs(cmd, rawArgs, (args as { _?: string[] })._);
      process.exitCode = await fn(args);
    } catch (err) {
      console.error(err instanceof GraftError ? `graft: ${err.message}` : err);
      process.exitCode = EXIT.tooling;
    }
  };

/** A package as people read it: `name`, or `ecosystem:name` outside npm. */
const pkgLabel = (p: { package: string; ecosystem?: string }) =>
  !p.ecosystem || p.ecosystem === 'npm' ? p.package : `${p.ecosystem}:${p.package}`;

function printAnchors(report: AnchorReport): void {
  console.log(`${report.graft}: ${report.package}@${report.version} → ${report.variant ? report.variant.module : '(no variant)'}`);
  for (const a of report.anchors) {
    const where = a.location ? `:${a.location.line}` : '';
    console.log(
      `  ${a.matched ? '✓' : '✗'} ${a.name} ${a.file}${where}${a.description ? ` — ${a.description}` : ''}${a.error ? ` (${a.error})` : ''}`,
    );
  }
  for (const e of report.errors) console.log(`  ✗ ${e}`);
  if (report.upstreamed) {
    console.log(
      `  ⇡ likely upstreamed: ${report.package}@${report.version} already contains this graft's change; confirm and set status: upstreamed`,
    );
    for (const e of report.upstreamed.evidence) console.log(`    ${e}`);
  }
  for (const w of report.warnings ?? []) console.log(`  ! ${w}`);
}

const init = defineCommand({
  meta: { name: 'init', description: 'Create .grafts/ (and a starter graft with --package; agent setup with --agent)' },
  args: {
    ...common,
    agent: {
      type: 'boolean',
      description:
        "Also onboard coding agents: install the graft-sync skill (it drives Graft through this CLI) into the project's agent skills folders",
    },
    'skills-dir': {
      type: 'string',
      description: 'With --agent: install into this skills folder instead of detecting (comma-separated for several), e.g. .agents/skills',
    },
    package: { type: 'string', description: 'Upstream package for a starter graft' },
    ecosystem: { type: 'string', default: 'npm', description: "The starter graft's ecosystem: npm | cargo | go | pypi" },
    id: { type: 'string', description: 'Starter graft id (default: <package>-graft)' },
    mechanism: { type: 'string', default: 'patch', description: 'Mechanism for the starter graft' },
  },
  run: guarded(async (args) => {
    const root = path.resolve(args.root ?? process.cwd());
    // Agent setup first: if no skills folder can be found, fail before creating anything.
    const skillsDirs = args['skills-dir']
      ?.split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    const agent = args.agent ? await setupAgent(root, { skill: await readBundledSkill(), skillsDirs }) : undefined;
    const created = await initProject(root);
    if (args.package) {
      const project = await open(root);
      const id =
        args.id ??
        `${args.package
          .replace(/^@/, '')
          .replace(/[^a-z0-9]+/gi, '-')
          .toLowerCase()}-graft`;
      created.push(...(await addGraft(project, { id, package: args.package, ecosystem: args.ecosystem, mechanism: args.mechanism })));
    }
    print(args.json, { created, agent }, () => {
      for (const f of created) console.log(`created ${path.relative(process.cwd(), f)}`);
      for (const d of agent?.skillsDirs ?? []) if (d.reason !== 'requested') console.log(`skills    ${d.dir} (${d.reason})`);
      for (const f of agent?.files ?? []) {
        const what = { created: 'created', updated: 'updated', unchanged: 'up to date' }[f.action];
        console.log(`${what.padEnd(10)} ${path.relative(process.cwd(), f.file)}`);
      }
      for (const n of agent?.notes ?? []) console.log(`note: ${n}`);
      if (!args.package) console.log('next: graft add <id> --package <upstream>');
    });
    return EXIT.ok;
  }),
});

/** The graft-sync skill shipped alongside the bundled CLI or in @graftsync/skill. */
async function readBundledSkill(): Promise<string> {
  const adjacent = fileURLToPath(new URL('./SKILL.md', import.meta.url));
  if (existsSync(adjacent)) return readFile(adjacent, 'utf8');
  const file = createRequire(import.meta.url).resolve('@graftsync/skill/SKILL.md');
  return readFile(file, 'utf8');
}

const add = defineCommand({
  meta: { name: 'add', description: 'Scaffold graft.md and a variant stub' },
  args: {
    ...common,
    id: { type: 'positional', required: true, description: 'Graft id (kebab-case)' },
    package: { type: 'string', required: true, description: 'Upstream package (npm name, crate, Go module path or PyPI project)' },
    ecosystem: { type: 'string', default: 'npm', description: "The package's ecosystem: npm | cargo | go | pypi" },
    version: { type: 'string', description: 'Upstream version (default: installed)' },
    mechanism: { type: 'string', default: 'patch', description: 'Mechanism adapter' },
    target: { type: 'string', description: 'Comma-separated target files in the package' },
    'in-place': {
      type: 'boolean',
      description: 'fork: the graft lives in the fork itself (repo: ., repo mode, variant { @worktree, @verified })',
    },
    'repo-mode': { type: 'boolean', description: 'fork: the fork is the product, nothing is installed (install: none)' },
    'fork-repo': { type: 'string', description: 'fork: git URL (or path) of the fork' },
    upstream: {
      type: 'string',
      description: "fork/watch: git URL of the upstream repo (fork in place defaults to the checkout's `upstream` remote)",
    },
    tag: { type: 'string', description: 'fork/watch: upstream release tag pattern (default: v{version})' },
    track: { type: 'string', description: 'fork (repo mode) / watch: upstream branch whose tip `outdated` offers' },
    dir: { type: 'string', description: 'watch: subdirectory inside the upstream repo or package to watch' },
    include: { type: 'string', description: 'watch: comma-separated globs (relative to --dir) of upstream files to watch' },
    exclude: { type: 'string', description: 'watch: comma-separated globs (relative to --dir) of upstream files to exclude' },
    'local-target': {
      type: 'string',
      description: 'watch: comma-separated local file paths or globs (relative to project root) where ported changes land',
    },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const split = (s?: string) =>
      s
        ?.split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    const options = Object.fromEntries(
      Object.entries({
        inPlace: args['in-place'],
        repoMode: args['repo-mode'],
        repo: args['fork-repo'],
        upstream: args.upstream,
        tag: args.tag,
        track: args.track,
        dir: args.dir,
        include: args.include,
        exclude: args.exclude,
        localTargets: args['local-target'],
      }).filter(([, v]) => v !== undefined && v !== false && v !== ''),
    ) as Record<string, string | boolean>;
    const flagMeta: Record<string, { flag: string; mechanisms: string[] }> = {
      inPlace: { flag: '--in-place', mechanisms: ['fork'] },
      repoMode: { flag: '--repo-mode', mechanisms: ['fork'] },
      repo: { flag: '--fork-repo', mechanisms: ['fork'] },
      upstream: { flag: '--upstream', mechanisms: ['fork', 'watch'] },
      tag: { flag: '--tag', mechanisms: ['fork', 'watch'] },
      track: { flag: '--track', mechanisms: ['fork', 'watch'] },
      dir: { flag: '--dir', mechanisms: ['watch'] },
      include: { flag: '--include', mechanisms: ['watch'] },
      exclude: { flag: '--exclude', mechanisms: ['watch'] },
      localTargets: { flag: '--local-target', mechanisms: ['watch'] },
    };
    const invalid = Object.keys(options).filter((k) => !flagMeta[k]?.mechanisms.includes(args.mechanism));
    if (invalid.length) {
      const used = invalid.map((k) => flagMeta[k]!.flag);
      const allowed = [...new Set(invalid.flatMap((k) => flagMeta[k]!.mechanisms))].map((m) => `--mechanism ${m}`).join(' or ');
      throw new GraftError(`${used.join(', ')} ${used.length > 1 ? 'apply' : 'applies'} only to ${allowed}`, 'add/options');
    }
    const files = await addGraft(project, {
      id: args.id,
      package: args.package,
      ecosystem: args.ecosystem,
      version: args.version,
      mechanism: args.mechanism,
      targets: split(args.target),
      options,
    });
    print(args.json, { created: files }, () => files.forEach((f) => console.log(`created ${path.relative(process.cwd(), f)}`)));
    return EXIT.ok;
  }),
});

const status = defineCommand({
  meta: { name: 'status', description: 'List grafts, rootstock versions, status, and anchor health' },
  args: common,
  run: guarded(async (args) => {
    const project = await open(args.root);
    const result = await projectStatus(project);
    const unhealthy = result.invalid.length > 0 || result.grafts.some((g) => g.error || (g.anchors && !g.anchors.ok));
    print(args.json, result, () => {
      if (!result.grafts.length && !result.invalid.length) console.log('no grafts (run `graft add`)');
      for (const g of result.grafts) {
        const health = g.error
          ? `✗ ${g.error}`
          : !g.anchors
            ? g.installed
              ? '—'
              : 'not installed'
            : g.anchors.ok
              ? '✓ anchors ok'
              : g.anchors.upstreamed
                ? '✗ anchors miss (likely upstreamed)'
                : '✗ anchors miss';
        console.log(`${g.id}  ${pkgLabel(g)}  verified ${g.verified}  installed ${g.installed ?? '—'}  ${g.status}  ${health}`);
        if (g.anchors && !g.anchors.ok) printAnchors(g.anchors);
      }
      for (const g of result.invalid) {
        console.log(`${g.id}  ✗ invalid`);
        for (const e of g.errors) console.log(`  - ${e}`);
      }
    });
    return result.invalid.length ? EXIT.tooling : unhealthy ? EXIT.attention : EXIT.ok;
  }),
});

const check = defineCommand({
  meta: { name: 'check', description: 'Check anchors against the installed or a specified upstream version' },
  args: {
    ...common,
    id: { type: 'positional', required: false, description: 'Graft id (default: all active grafts)' },
    version: { type: 'string', description: 'Upstream version (default: installed)' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const { grafts, invalid } = await project.loadAll();
    const ids = args.id ? [args.id] : grafts.filter((g) => ['applied', 'conflicted'].includes(g.frontmatter.status)).map((g) => g.id);
    const reports: AnchorReport[] = [];
    // An invalid graft is never skipped: it fails the check (a graft must not silently apply nothing).
    for (const g of invalid.filter((g) => !args.id || g.id === args.id)) {
      const errors = g.diagnostics.filter((d) => d.severity === 'error').map((d) => `invalid graft.md: ${d.message}`);
      reports.push({ graft: g.id, package: '?', version: '?', variant: null, anchors: [], errors, ok: false });
    }
    for (const id of ids) reports.push(await checkAnchors(project, id, args.version));
    print(args.json, reports, () => reports.forEach(printAnchors));
    return reports.every((r) => r.ok) ? EXIT.ok : EXIT.attention;
  }),
});

const apply = defineCommand({
  meta: { name: 'apply', description: "Point the package manager at each graft's selected variant, reinstall, and re-check" },
  args: {
    ...common,
    id: { type: 'positional', required: false, description: 'Graft id (default: all active grafts)' },
    install: { type: 'boolean', default: true, description: 'Reinstall afterwards (--no-install to only write config)' },
    installed: {
      type: 'boolean',
      description:
        "Apply variants directly to installed packages (Graft's built-in applier; run from postinstall). Offline and idempotent; exits 1 if any graft does not fit.",
    },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    if (args.installed) {
      const { reports, ok } = await applyInstalled(project, { ids: args.id ? [args.id] : undefined });
      print(args.json, { reports, ok }, () => {
        for (const r of reports) {
          for (const c of r.copies) {
            const where = c.primary ? '' : ` (nested: ${path.relative(project.root, c.dir)})`;
            if (c.action === 'patched' || c.action === 'already-patched')
              console.log(
                `graft: ${c.action === 'patched' ? 'patched' : 'already patched'} ${r.package}@${c.version} with ${r.graft}${where}`,
              );
          }
          for (const w of r.warnings) console.log(`graft: warning: ${w}`);
          for (const e of r.errors) console.error(`graft: error: ${e}`);
        }
        if (!ok)
          console.error(
            'graft: one or more grafts could not be applied; failing the install so the package is never left silently unmodified',
          );
      });
      return ok ? EXIT.ok : EXIT.attention;
    }
    const result = await applyToProject(project, { ids: args.id ? [args.id] : undefined, install: args.install });
    print(args.json, result, () => {
      for (const c of result.configured) console.log(`configured ${c.id}: ${c.package}@${c.version} → ${c.variant}`);
      if (result.installCommand) console.log(`ran ${result.installCommand}`);
      result.anchors.forEach(printAnchors);
      for (const e of result.errors) console.log(`✗ ${e.id}: ${e.error}`);
    });
    return result.errors.length ? EXIT.tooling : result.anchors.every((a) => a.ok) ? EXIT.ok : EXIT.attention;
  }),
});

const diff = defineCommand({
  meta: { name: 'diff', description: 'Print the scoped upstream diff for a graft' },
  args: {
    ...common,
    id: { type: 'positional', required: true },
    from: { type: 'positional', required: false, description: 'From version (default: rootstock.verified)' },
    to: { type: 'positional', required: false, description: 'To version (default: installed)' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const result = await scopeDiff(project, args.id, args.from, args.to);
    print(args.json, result, () =>
      process.stdout.write(result.patch || `no changes in target files between ${result.from} and ${result.to}\n`),
    );
    return EXIT.ok;
  }),
});

const syncCmd = defineCommand({
  meta: { name: 'sync', description: 'Re-verify grafts against an upstream version (deterministic first pass)' },
  args: {
    ...common,
    version: { type: 'string', description: 'Target upstream version (default: installed)' },
    package: { type: 'string', description: 'Only grafts on this upstream package' },
    ecosystem: { type: 'string', description: 'Only grafts on packages of this ecosystem (npm | cargo | go | pypi)' },
    id: { type: 'string', description: 'Comma-separated graft ids' },
    install: { type: 'boolean', description: 'Install the target version if it is not installed' },
    'probe-obsolete': { type: 'boolean', description: 'Run configured `probe` commands even when the version did not change' },
    'dry-run': { type: 'boolean', description: 'Do not update graft.md on success' },
    quiet: { type: 'boolean', description: 'Do not stream the output of generators, probes, and upgrade commands' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const report = await sync(project, {
      version: args.version,
      package: args.package,
      ecosystem: args.ecosystem,
      ids: args.id
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      install: args.install,
      probeObsolete: args['probe-obsolete'],
      dryRun: args['dry-run'],
      onProgress: args.json ? undefined : (m) => console.error(`graft: ${m}`),
      // stderr, so --json keeps stdout to the report.
      onOutput: args.quiet ? undefined : (c) => process.stderr.write(c),
    });
    print(args.json, report, () => {
      for (const g of report.grafts) {
        const tags = [
          g.likelyUpstreamed ? ' (likely upstreamed)' : '',
          g.likelyObsolete ? ' (likely obsolete)' : '',
          g.outcome === 'green' && g.nearbyChanges ? ' (nearby upstream changes)' : '',
        ].join('');
        console.log(
          `${g.outcome === 'green' ? '✓' : g.outcome === 'skipped' ? '-' : '✗'} ${g.id}  ${g.from} → ${g.to ?? '?'}  ${g.outcome}${tags}`,
        );
        if (g.regenerated)
          console.log(
            `    ${g.regenerated.rolledBack ? 'rolled back regenerated' : 'regenerated'} variant ${g.regenerated.module} with \`${g.regenerated.command}\``,
          );
        if (g.likelyObsolete)
          console.log(
            `    probe \`${g.probe?.command ?? 'probe'}\` passed on pristine upstream; confirm and retire with \`graft mark ${g.id} --status obsolete --history "…"\``,
          );
        if (g.outcome === 'green' && g.nearbyChanges)
          console.log(
            `    upstream changed ${g.nearbyChanges.hunks} hunk(s) near anchors in ${g.nearbyChanges.files.join(', ')}${g.nearbyChanges.diffPath ? ` (${path.relative(process.cwd(), g.nearbyChanges.diffPath)})` : ''}`,
          );
        for (const r of g.reasons) console.log(`    ${r}`);
      }
      if (report.reportFiles) console.log(`report: ${path.relative(process.cwd(), report.reportFiles.markdown)}`);
    });
    return report.exitCode;
  }),
});

const outdatedCmd = defineCommand({
  meta: { name: 'outdated', description: 'Find newer upstream versions (dist-tags) to sync against' },
  args: { ...common, tags: { type: 'string', description: 'Comma-separated dist-tags (default: latest,next,rc,beta)' } },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const entries = await outdated(project, { tags: args.tags?.split(',') });
    print(args.json, entries, () => {
      for (const e of entries) {
        console.log(
          `${pkgLabel(e)}  verified ${e.verified}  ${e.candidate ? `→ ${e.candidate.version} (${e.candidate.tag})` : 'up to date'}  [${e.grafts.join(', ')}]`,
        );
      }
    });
    return EXIT.ok;
  }),
});

const replayCmd = defineCommand({
  meta: { name: 'replay', description: "Replay a graft's static checks across published upstream versions" },
  args: {
    ...common,
    id: { type: 'positional', required: true },
    range: { type: 'string', description: "Only versions in this range (the ecosystem's syntax: semver, or PEP 440 for pypi)" },
    prerelease: { type: 'boolean', description: 'Include prereleases' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const entries = await replay(project, args.id, {
      range: args.range,
      prerelease: args.prerelease,
      onProgress: args.json
        ? undefined
        : (e) => console.log(`${e.ok ? '✓' : '✗'} ${e.version.padEnd(12)} ${e.variant ?? '—'}  ${e.ok ? '' : e.summary}`),
    });
    if (args.json) console.log(JSON.stringify(entries, null, 2));
    else console.log(`${entries.filter((e) => e.ok).length}/${entries.length} versions pass static checks`);
    return EXIT.ok;
  }),
});

const show = defineCommand({
  meta: { name: 'show', description: "A graft's intent, variants (resolved paths) and the variant selected for the installed version" },
  args: { ...common, id: { type: 'positional', required: true, description: 'Graft id' } },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const graft = await project.get(args.id);
    const fm = graft.frontmatter;
    const installed = await project.currentVersion(graft);
    const selected = installed ? project.selectVariant(graft, installed) : null;
    const sections = Object.fromEntries(
      REQUIRED_SECTIONS.map((name) => [name, graft.sections.find((x) => x.title.toLowerCase() === name.toLowerCase())?.content ?? null]),
    );
    const value = {
      id: graft.id,
      file: graft.file,
      dir: graft.dir,
      frontmatter: fm,
      sections,
      variants: fm.variants.map((v) => project.resolveVariant(graft, v)),
      installed: installed ?? null,
      selectedForInstalled: selected?.module ?? null,
      diagnostics: graft.diagnostics,
    };
    print(args.json, value, () => {
      console.log(
        `${graft.id}: ${pkgLabel({ package: fm.rootstock.package, ecosystem: fm.rootstock.ecosystem })} (verified ${fm.rootstock.verified}, installed ${installed ?? '—'}) · ${fm.mechanism} · ${fm.status}`,
      );
      for (const v of value.variants)
        console.log(`  ${v.module === value.selectedForInstalled ? '▶' : ' '} ${v.range.padEnd(20)} ${v.module}`);
      for (const d of graft.diagnostics) console.log(`  ${d.severity}: ${d.message}`);
      console.log(`  intent: ${path.relative(process.cwd(), graft.file)}`);
    });
    return EXIT.ok;
  }),
});

const preview = defineCommand({
  meta: {
    name: 'preview',
    description:
      "Apply a graft's selected variant to pristine upstream and write the modified files to a folder for inspection (installs nothing)",
  },
  args: {
    ...common,
    id: { type: 'positional', required: true, description: 'Graft id' },
    version: { type: 'string', description: 'Upstream version (default: installed)' },
    out: { type: 'string', description: 'Output folder (default: .grafts/.report/<id>/applied)' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const outDir = args.out ? path.resolve(args.out) : path.join(project.reportDir, args.id, 'applied');
    const result = await applyGraft(project, args.id, { version: args.version, outDir });
    print(args.json, result, () => {
      console.log(`${result.graft}: ${result.variant?.module ?? '(no variant)'} on ${result.version}`);
      for (const f of result.files)
        console.log(
          `  ${f.error ? '✗' : '✓'} ${f.file}${f.outputPath ? ` → ${path.relative(process.cwd(), f.outputPath)}` : ''}${f.error ? ` (${f.error})` : ''}`,
        );
      for (const e of result.errors) console.log(`  ✗ ${e}`);
    });
    return result.ok ? EXIT.ok : EXIT.attention;
  }),
});

const variantAdd = defineCommand({
  meta: {
    name: 'add',
    description:
      'Register a variant file you wrote for a version range. Never edits existing variants; narrows overlapping open-ended older ranges; appends History',
  },
  args: {
    ...common,
    id: { type: 'positional', required: true, description: 'Graft id' },
    range: { type: 'string', required: true, description: 'Semver range the variant is valid for, e.g. ">=5.0.0-0"' },
    module: { type: 'string', required: true, description: 'Variant path relative to the graft directory, e.g. ./variants/v5.patch' },
    'verify-version': { type: 'string', description: 'Refuse (and roll back) unless all anchors match at this version' },
    narrow: { type: 'boolean', default: true, description: 'Narrow overlapping older ranges (--no-narrow to refuse instead)' },
    note: { type: 'string', description: 'History note: what moved upstream and how the variant differs' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const result = await recordVariant(
      project,
      args.id,
      { range: args.range, module: args.module, narrow: args.narrow },
      { verifyVersion: args['verify-version'], note: args.note },
    );
    const value = { variants: result.graft.frontmatter.variants, narrowed: result.narrowed, anchors: result.anchors };
    print(args.json, value, () => {
      console.log(`recorded ${args.module} for "${args.range}"`);
      for (const n of result.narrowed) console.log(`  narrowed ${n.module}: "${n.from}" → "${n.to}"`);
      if (result.anchors) printAnchors(result.anchors);
    });
    return EXIT.ok;
  }),
});

const variant = defineCommand({
  meta: { name: 'variant', description: 'Manage variants (add)' },
  subCommands: { add: variantAdd },
});

const capture = defineCommand({
  meta: {
    name: 'capture',
    description: "Turn your edit of the installed package into the graft's variant (diff against the published package)",
  },
  args: {
    ...common,
    id: { type: 'positional', required: true, description: 'Graft id' },
    version: { type: 'string', description: 'Installed upstream version (default: installed)' },
  },
  run: guarded(async (args) => {
    const project = await open(args.root);
    const result = await captureVariant(project, args.id, { version: args.version });
    print(args.json, result, () => {
      const files = result.apply.files.map((f) => f.file);
      console.log(
        result.replacedStub
          ? `captured ${result.module} (${files.length} file(s): ${files.join(', ')})`
          : `captured ${result.module} as a new variant for "${result.range}" (${files.length} file(s): ${files.join(', ')})`,
      );
      console.log(`next: graft apply (so installs apply it), then verify the Invariants with the project's tests`);
    });
    return EXIT.ok;
  }),
});

const mark = defineCommand({
  meta: {
    name: 'mark',
    description: `Set a graft's status (${GRAFT_STATUSES.join(' | ')}) and/or verified version, append a History entry, or --delete a retired graft`,
  },
  args: {
    ...common,
    id: { type: 'positional', required: true, description: 'Graft id' },
    status: { type: 'string', description: GRAFT_STATUSES.join(' | ') },
    verified: { type: 'string', description: 'Set rootstock.verified (only after you verified the Invariants at that version)' },
    history: { type: 'string', description: 'History entry to append' },
    delete: {
      type: 'boolean',
      description: 'Delete the graft directory and remove its package-manager configuration (only when retired as upstreamed or obsolete)',
    },
    install: {
      type: 'boolean',
      default: true,
      description: 'With --delete: reinstall afterwards so installed packages and lockfiles drop the graft (--no-install to skip)',
    },
  },
  run: guarded(async (args) => {
    if (args.delete) {
      if (args.verified || args.history) {
        throw new GraftError('--delete removes the graft directory, so --verified and --history cannot be used with it', 'cli/usage');
      }
      const project = await open(args.root);
      const result = await deleteGraft(project, args.id, {
        status: args.status as GraftStatus | undefined,
        install: args.install,
      });
      print(args.json, result, () => {
        console.log(`deleted ${result.id} (${result.status}): removed ${result.deleted}`);
        if (result.files.length) console.log(`unwired: ${result.files.join(', ')}`);
        if (result.installCommand) console.log(`ran ${result.installCommand}`);
        else if (result.needsReinstall)
          console.log('skipped reinstall (--no-install); reinstall to drop the graft from installed packages and lockfiles');
        for (const note of result.notes) console.log(`note: ${note}`);
      });
      return EXIT.ok;
    }
    if (!args.status && !args.verified && !args.history)
      throw new GraftError('nothing to change: pass --status, --verified, --history and/or --delete', 'cli/usage');
    const project = await open(args.root);
    if (args.verified) await resolveVersion(project, await project.get(args.id, { allowConflicts: true }), args.verified);
    const graft = await updateGraft(project, args.id, {
      status: args.status as GraftStatus | undefined,
      verified: args.verified,
      history: args.history,
    });
    const value = { id: graft.id, status: graft.frontmatter.status, verified: graft.frontmatter.rootstock.verified };
    print(args.json, value, () => console.log(`${value.id}: status ${value.status}, verified ${value.verified}`));
    return EXIT.ok;
  }),
});

/** This package's version, from its own package.json (next to dist/, in the repo and when published). */
const CLI_VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

export const main: CommandDef = defineCommand({
  meta: { name: 'graft', version: CLI_VERSION, description: 'Keep local modifications to upstream packages in sync' },
  subCommands: {
    init,
    add,
    capture,
    show,
    apply,
    preview,
    status,
    check,
    diff,
    sync: syncCmd,
    variant,
    mark,
    outdated: outdatedCmd,
    replay: replayCmd,
  },
}) as CommandDef;
