// 3-way line merge powered by Graft's freestanding Blood WASM core (`pkg/diff.merge_lines_3way`).
import { callWasmJson } from './wasm-bridge.ts';

export interface Merge3Result {
  content: string;
  conflicted: boolean;
}

/**
 * Three-way line merge emitting standard Git conflict markers (`<<<<<<<` / `=======` / `>>>>>>>`).
 * Delegates directly to Blood's `graft_kody.wasm` (`pkg/diff.merge_lines_3way`).
 */
export function merge3(base: string, ours: string, theirs: string, labels: { ours?: string; theirs?: string } = {}): Merge3Result {
  const res = callWasmJson<{ content: string; conflicted: boolean }>('graft_merge3', {
    base,
    ours,
    theirs,
    oursLabel: labels.ours ?? 'ours',
    theirsLabel: labels.theirs ?? 'theirs',
  });
  return { content: res.content, conflicted: res.conflicted };
}
