import { packageStorage } from 'kody:runtime';
import { getSyncRun, listSyncRuns } from './storage.ts';
import type { SyncRunRecord } from './types.ts';

export type { SyncPushMode, SyncRunOutcome, SyncRunRecord } from './types.ts';

/** List recent Graft sync runs (optionally filtered to one fork). */
export async function listRuns(input: { forkKodyId?: string; limit?: number } = {}): Promise<SyncRunRecord[]> {
  return listSyncRuns(packageStorage(), input);
}

/** Fetch one Graft sync run record by id, including its `.grafts/.report/sync.md` markdown report. */
export async function getRun(input: { id: string }): Promise<SyncRunRecord | undefined> {
  return getSyncRun(packageStorage(), input.id);
}
