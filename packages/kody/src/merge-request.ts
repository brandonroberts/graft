// Pure helpers for Kody Merge Request creation and external-publish status handling.
import type { ExternalPublisher, MergeRequestOpener, SyncRunRecord } from './types.ts';

const DEFAULT_KODY_ORIGIN = 'https://kody.codes';
const MAX_MR_DESCRIPTION_CHARS = 19_000;

/** True when a git push error indicates Kody rejected a direct push to a protected default branch. */
export function isProtectedBranchPushError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\bprotected\b/i.test(msg);
}

/** Build Kody's canonical package merge-request URL (`/@owner/leaf?merge_request=<id>`). */
export function buildMergeRequestUrl(kodyOrigin: string | undefined, forkKodyId: string, requestId: string): string {
  const origin = (kodyOrigin ?? DEFAULT_KODY_ORIGIN).replace(/\/+$/, '');
  return `${origin}/${forkKodyId}?merge_request=${encodeURIComponent(requestId)}`;
}

/** Open a Kody Merge Request for a pushed sync branch, recording its ID/URL or a warning on failure. */
export async function maybeOpenMergeRequest(input: {
  opener?: MergeRequestOpener;
  packageId?: string;
  branch: string;
  forkKodyId: string;
  upstreamKodyId: string;
  shortSha: string;
  reportMd?: string;
  kodyOrigin?: string;
  record: SyncRunRecord;
}): Promise<void> {
  if (!input.opener || !input.packageId) return;
  try {
    const title = `chore(graft): sync ${input.upstreamKodyId} to ${input.shortSha}`.slice(0, 200);
    const description = input.reportMd?.trim() ? input.reportMd.trim().slice(0, MAX_MR_DESCRIPTION_CHARS) : undefined;
    const mr = await input.opener.open({
      package_id: input.packageId,
      branch: input.branch,
      title,
      ...(description ? { description } : {}),
    });
    input.record.mergeRequestId = mr.id;
    input.record.mergeRequestUrl = mr.url ?? buildMergeRequestUrl(input.kodyOrigin, input.forkKodyId, mr.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    input.record.warnings.push(`could not open merge request for ${input.branch}: ${msg}`);
  }
}

/** Record Kody `packagePublishExternalPush` response fields onto a `SyncRunRecord`. */
export function recordPublishResult(pub: Awaited<ReturnType<ExternalPublisher['publish']>>, record: SyncRunRecord): void {
  record.publishStatus = pub.status;
  const approvalUrl = pub.approval_url ?? pub.approval_bundle_url;
  if (approvalUrl) record.approvalUrl = approvalUrl;
  if (pub.merge_request_url) record.mergeRequestUrl = pub.merge_request_url;
  if (pub.status !== 'published' && pub.status !== 'already_published' && pub.status !== 'dispatched') {
    const detail = pub.error || pub.message;
    record.warnings.push(`publish returned status "${pub.status}"${detail ? `: ${detail}` : ''}`);
  }
}
