// Pure routing helpers for `follow.published` fan-out, Kody Cloud sync, and Execution Context delegation.
import { policyRequiresExecutionContext, syncForkInCloud, type CloudSyncDependencies } from './cloud-sync.ts';
import { packageIdFromStorageId } from './completion-event.ts';
import { defaultPolicy, getForkPolicy, saveSyncRun } from './storage.ts';
import { syncForkFromUpstreamEvent } from './sync.ts';
import type {
  CommandRunner,
  CommunityForkUpstreamUpdatedEvent,
  ExecutionContextSummary,
  ExternalPublisher,
  FollowPublishedEvent,
  ForkPolicy,
  GitRemoteProvider,
  KodyPackageSummary,
  MergeRequestOpener,
  StorageBucket,
  SyncEventEmitter,
  SyncRunRecord,
} from './types.ts';

const KODY_ID_RE = /^@[a-z0-9._-]+\/[a-z0-9._-]+$/i;

export interface ContextWorkflowInput {
  packageId: string;
  exportName: string;
  execution: {
    context?: string;
    requires?: string[];
  };
  idempotencyKey: string;
  params: Record<string, unknown>;
}

export type RoutedSyncResult = SyncRunRecord | { delegated: true; workflowId: string; forkKodyId: string; target: string };

export interface FollowPublishedRouteResult {
  event: 'follow.published';
  target: string;
  publishedCommit: string;
  matchedForks: number;
  skippedUpToDate: string[];
  results: RoutedSyncResult[];
}

export interface RouteDependencies {
  storage: StorageBucket;
  storageId?: string;
  gitRemote?: GitRemoteProvider;
  command?: CommandRunner;
  publisher?: ExternalPublisher;
  mergeRequestOpener?: MergeRequestOpener;
  emitter?: SyncEventEmitter;
  listPackages?: () => Promise<{ packages: KodyPackageSummary[] }>;
  resolvePackageName?: (packageId: string) => Promise<string | undefined>;
  scheduleContextWorkflow?: (input: ContextWorkflowInput) => Promise<{ id: string; status?: string }>;
  listExecutionContexts?: () => Promise<{ contexts: ExecutionContextSummary[] }>;
  fetch?: CloudSyncDependencies['fetch'];
  upstreamGitUrl?: string;
  now?: () => Date;
}

/** Type guard distinguishing Kody's `follow.published` payload from legacy `community.fork.upstream_updated`. */
export function isFollowPublishedEvent(payload: Record<string, unknown>): payload is Record<string, unknown> & FollowPublishedEvent {
  return (
    payload.event === 'follow.published' ||
    (typeof payload.published_commit === 'string' && typeof payload.target === 'object' && payload.target !== null)
  );
}

/**
 * Fan out a `follow.published` event to every community fork in this org whose `listing_name`
 * matches `event.target.name`.
 *
 * - Non-package targets or followed packages with no local fork return cleanly with `matchedForks: 0`.
 * - Forks already up to date at `published_commit` (`listing_ahead === false` or `origin_commit === published_commit`)
 *   are skipped on live events, but always exercised on `synthetic: true` smoke tests.
 * - Each matching fork is routed through `routeUpstreamUpdatedEvent` (Kody Cloud by default, or
 *   `./sync-on-context` when the fork's policy configures `testCommand` / `agentCommand`).
 */
export async function routeFollowPublishedEvent(event: FollowPublishedEvent, deps: RouteDependencies): Promise<FollowPublishedRouteResult> {
  const targetName = event.target?.name ?? '';
  const publishedCommit = event.published_commit ?? '';
  if (event.target?.kind !== 'package' || !targetName) {
    return {
      event: 'follow.published',
      target: targetName,
      publishedCommit,
      matchedForks: 0,
      skippedUpToDate: [],
      results: [],
    };
  }
  if (!deps.listPackages) {
    throw new Error('follow.published handler requires packageList capability to match forks in this org');
  }

  const { packages } = await deps.listPackages();
  const targetLower = targetName.toLowerCase();
  const commitLower = publishedCommit.toLowerCase();

  const matched = packages.filter((pkg) => pkg.listing_name?.toLowerCase() === targetLower);
  const skippedUpToDate: string[] = [];
  const results: RoutedSyncResult[] = [];

  for (const pkg of matched) {
    const alreadyCurrent =
      !event.synthetic && (pkg.listing_ahead === false || (Boolean(pkg.origin_commit) && pkg.origin_commit!.toLowerCase() === commitLower));
    if (alreadyCurrent) {
      skippedUpToDate.push(pkg.name);
      continue;
    }

    const forkEvent: CommunityForkUpstreamUpdatedEvent = {
      event: 'community.fork.upstream_updated',
      event_id: event.event_id,
      listing: {
        id: targetName,
        name: targetName,
        kody_id: pkg.listing_kody_id ?? targetName,
        public_url: `https://kody.codes/${targetName}`,
      },
      publisher: { username: targetName.split('/')[0]?.replace(/^@/, '') ?? null },
      fork: {
        id: pkg.package_id,
        package_id: pkg.package_id,
        kody_id: pkg.name,
        origin_commit: pkg.origin_commit ?? event.previous_commit ?? '',
        forked_at: event.published_at,
        ...(pkg.locked_at ? { locked: true } : {}),
      },
      previous: {
        pinned_commit: event.previous_commit ?? pkg.origin_commit ?? '',
        package_version: null,
      },
      current: {
        pinned_commit: publishedCommit,
        package_version: null,
      },
      published_at: event.published_at,
      ...(event.synthetic ? { synthetic: true } : {}),
    };

    results.push(await routeUpstreamUpdatedEvent(forkEvent, deps));
  }

  return {
    event: 'follow.published',
    target: targetName,
    publishedCommit,
    matchedForks: matched.length,
    skippedUpToDate,
    results,
  };
}

/**
 * Explain why no Execution Context can take a delegated sync right now, or return `undefined` when one can.
 *
 * Workflow steps cannot queue for an offline context (`workflows.create` rejects `whenOffline: "queue"`), so the
 * step fails on Kody's side where this package never sees it. Checking first keeps that failure in `sync_runs`.
 */
async function contextUnavailableReason(policy: ForkPolicy, deps: RouteDependencies): Promise<string | undefined> {
  if (!deps.listExecutionContexts) return undefined;
  let contexts: ExecutionContextSummary[];
  try {
    ({ contexts } = await deps.listExecutionContexts());
  } catch {
    // The lookup is advisory: without it, scheduling still decides.
    return undefined;
  }
  const wanted = policy.executionContext;
  const candidates = wanted ? contexts.filter((ctx) => ctx.id === wanted || ctx.name === wanted) : contexts;
  if (candidates.some((ctx) => ctx.usable && ctx.status === 'online')) return undefined;
  const label = wanted ? `Execution Context "${wanted}"` : 'Execution Context';
  const problem = candidates.length === 0 ? `no ${label} is connected to this workspace` : `no usable ${label} is online`;
  return `${problem}. Connect one (\`kody connect\`, then \`kody context commands on\`) and re-run the sync, or clear the policy's testCommand/agentCommand to sync in Kody Cloud without them`;
}

/**
 * Route a per-fork upstream update event:
 * - Default (`cloud` policy, no `testCommand`/`agentCommand`): run natively in Kody Cloud (`syncForkInCloud`).
 * - Host policy (`testCommand`, `agentCommand`, or `execution: 'context'`):
 *   - If already running on an Execution Context (`deps.command` present and no cloud delegation requested),
 *     run `syncForkFromUpstreamEvent` directly.
 *   - Otherwise, delegate to `./sync-on-context` via `workflows.create` (failing loudly if no context is online
 *     or scheduling fails, never silently skipping `testCommand` or `agentCommand`).
 */
export async function routeUpstreamUpdatedEvent(
  event: CommunityForkUpstreamUpdatedEvent,
  deps: RouteDependencies,
): Promise<RoutedSyncResult> {
  let forkKodyId = event.fork.kody_id;
  if (!KODY_ID_RE.test(forkKodyId) && event.fork.package_id && deps.resolvePackageName) {
    const resolved = await deps.resolvePackageName(event.fork.package_id);
    if (resolved) forkKodyId = resolved;
  }

  const policy = (KODY_ID_RE.test(forkKodyId) ? await getForkPolicy(deps.storage, forkKodyId) : undefined) ?? defaultPolicy(forkKodyId);
  const needsContext = policyRequiresExecutionContext(policy);

  if (!needsContext && deps.gitRemote) {
    return syncForkInCloud(event, {
      gitRemote: deps.gitRemote,
      storage: deps.storage,
      publisher: deps.publisher,
      mergeRequestOpener: deps.mergeRequestOpener,
      emitter: deps.emitter,
      resolvePackageName: deps.resolvePackageName,
      policy,
      fetch: deps.fetch,
      upstreamGitUrl: deps.upstreamGitUrl,
      now: deps.now,
    });
  }

  if (needsContext && deps.command) {
    return syncForkFromUpstreamEvent(event, {
      command: deps.command,
      storage: deps.storage,
      publisher: deps.publisher,
      mergeRequestOpener: deps.mergeRequestOpener,
      emitter: deps.emitter,
      resolvePackageName: deps.resolvePackageName,
      policy,
      now: deps.now,
    });
  }

  // Policy requires an Execution Context, and we're running in Kody Cloud -> delegate via workflow.
  const packageId = packageIdFromStorageId(deps.storageId);
  const toCommit = event.current.pinned_commit || 'unknown';
  const shortSha = toCommit.slice(0, 12);
  const now = (deps.now ?? (() => new Date()))();
  if (deps.scheduleContextWorkflow && packageId) {
    try {
      const unavailable = await contextUnavailableReason(policy, deps);
      if (unavailable) throw new Error(unavailable);
      // No `whenOffline`/`queueMinutes`: `workflows.create` rejects queueing for workflow steps.
      const execution = policy.executionContext ? { context: policy.executionContext } : { requires: ['fs'] };
      const wf = await deps.scheduleContextWorkflow({
        packageId,
        exportName: './sync-on-context',
        execution,
        idempotencyKey: `sync-fork-ctx:${forkKodyId}:${toCommit}:${event.event_id || now.getTime()}`,
        params: { event },
      });
      return {
        delegated: true,
        workflowId: wf.id,
        forkKodyId,
        target: policy.executionContext ?? 'requires:fs',
      };
    } catch (err) {
      const record: SyncRunRecord = {
        id: `${event.event_id || 'manual'}-${shortSha}-${now.getTime()}`,
        eventId: event.event_id,
        forkKodyId,
        upstreamKodyId: event.listing.name || event.listing.kody_id,
        fromCommit: event.fork.origin_commit || event.previous.pinned_commit || '',
        toCommit,
        targetVersion: `${event.current.package_version ?? '0.0.0'}+${toCommit}`,
        outcome: 'error',
        mode: policy.mode,
        conflicts: [],
        reasons: [`Failed to schedule Execution Context workflow ./sync-on-context: ${(err as Error).message}`],
        warnings: [],
        createdAt: now.toISOString(),
      };
      await saveSyncRun(deps.storage, record);
      if (deps.emitter) {
        try {
          await deps.emitter.emit(record);
        } catch {
          // Best effort on delegation error.
        }
      }
      return record;
    }
  }

  // Fallback failure (neither cloud gitRemote nor context scheduling available).
  const record: SyncRunRecord = {
    id: `${event.event_id || 'manual'}-${shortSha}-${now.getTime()}`,
    eventId: event.event_id,
    forkKodyId,
    upstreamKodyId: event.listing.name || event.listing.kody_id,
    fromCommit: event.fork.origin_commit || event.previous.pinned_commit || '',
    toCommit,
    targetVersion: `${event.current.package_version ?? '0.0.0'}+${toCommit}`,
    outcome: 'error',
    mode: policy.mode,
    conflicts: [],
    reasons: [
      needsContext
        ? 'Fork policy requires an Execution Context (testCommand, agentCommand, or execution: "context"), but neither kody.command nor workflow scheduling is available'
        : 'Kody Cloud sync requires packageGetGitRemote capability',
    ],
    warnings: [],
    createdAt: now.toISOString(),
  };
  await saveSyncRun(deps.storage, record);
  if (deps.emitter) {
    try {
      await deps.emitter.emit(record);
    } catch {
      // Best effort.
    }
  }
  return record;
}
