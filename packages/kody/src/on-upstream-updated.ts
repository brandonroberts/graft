import { events, kody, packageStorage, workflows } from 'kody:runtime';
import { emitCompletionOrScheduleCloud } from './completion-event.ts';
import {
  isFollowPublishedEvent,
  routeFollowPublishedEvent,
  routeUpstreamUpdatedEvent,
  type FollowPublishedRouteResult,
  type RouteDependencies,
  type RoutedSyncResult,
} from './route.ts';
import type { CommunityForkUpstreamUpdatedEvent } from './types.ts';

/**
 * Subscription handler for `follow.published` (also accepts legacy per-fork payloads).
 *
 * Fans out to matching forked packages via `kody.packageList`, runs Graft's repo-mode `fork` sync
 * natively in Kody Cloud (`workerd`) by default over Git Smart HTTP v1 (`kody.packageGetGitRemote`),
 * opens Kody Merge Requests via `kody.packageMergeRequestOpen` for topic branches and protected
 * default branches, and dispatches `@brandontroberts/sync-fork.completed` directly. When a fork's
 * policy opts into host shell commands (`testCommand`, `agentCommand`, or `execution: 'context'`),
 * automatically delegates to `./sync-on-context` on an Execution Context.
 */
export default async function onUpstreamUpdated(params?: Record<string, unknown>): Promise<FollowPublishedRouteResult | RoutedSyncResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('follow.published handler requires an event payload');
  }
  const storage = packageStorage();
  const hasHostCommand = typeof kody.command?.run === 'function';
  const deps: RouteDependencies = {
    storage,
    storageId: storage.id,
    listPackages: () => kody.packageList({}),
    gitRemote: {
      getGitRemote: (input) => kody.packageGetGitRemote(input),
    },
    ...(hasHostCommand ? { command: kody.command } : {}),
    resolvePackageName: async (packageId) => (await kody.packageGet({ package_id: packageId })).name,
    mergeRequestOpener: {
      open: (input) => kody.packageMergeRequestOpen(input),
    },
    publisher: {
      publish: (input) => kody.packagePublishExternalPush(input),
    },
    scheduleContextWorkflow: workflows?.create ? (input) => workflows.create(input) : undefined,
    listExecutionContexts: () => kody.executionContextList({ limit: 100 }),
    emitter: {
      async emit(record) {
        await emitCompletionOrScheduleCloud(record, {
          dispatch: events?.dispatch ? (input) => events.dispatch(input) : undefined,
          scheduleWorkflow: workflows?.create ? (input) => workflows.create(input) : undefined,
          storageId: storage.id,
        });
      },
    },
  };
  if (isFollowPublishedEvent(params)) {
    return routeFollowPublishedEvent(params, deps);
  }
  return routeUpstreamUpdatedEvent(params as unknown as CommunityForkUpstreamUpdatedEvent, deps);
}
