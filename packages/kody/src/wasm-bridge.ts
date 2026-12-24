// Thin zero-dependency WebAssembly bridge to Graft's freestanding Blood core (`graft_kody.wasm`).
// Zero `node:*` static imports so `@brandontroberts/sync-fork` bundles cleanly for Cloudflare Workers (`workerd`).

interface BloodWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  graft_wasm_abi_version: () => number;
  graft_parse_md: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_edit_md: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_merge3: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_diff_unified: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_version_op: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_zlib_deflate: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  graft_zlib_inflate: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedExports: BloodWasmExports | undefined;

/** Explicitly supply a precompiled `WebAssembly.Module` (e.g., static `.wasm` import in `workerd`). */
export function initGraftWasm(mod: WebAssembly.Module): void {
  const inst = new WebAssembly.Instance(mod);
  const exports = inst.exports as unknown as BloodWasmExports;
  exports.__wasm_call_ctors?.();
  cachedExports = exports;
}

function loadDefaultWasm(): BloodWasmExports {
  if (cachedExports) return cachedExports;
  const g = globalThis as unknown as {
    process?: { getBuiltinModule?: (name: string) => unknown };
  };
  const fsMod = g.process?.getBuiltinModule?.('fs') as { readFileSync: (p: URL) => Uint8Array } | undefined;
  if (!fsMod) {
    throw new Error('graft_kody.wasm not initialized: call initGraftWasm(wasmModule) in non-Node runtimes');
  }
  const bytes = fsMod.readFileSync(new URL('../wasm/graft_kody.wasm', import.meta.url));
  const mod = new WebAssembly.Module(bytes as BufferSource);
  initGraftWasm(mod);
  return cachedExports!;
}

type WasmFnName =
  | 'graft_parse_md'
  | 'graft_edit_md'
  | 'graft_merge3'
  | 'graft_diff_unified'
  | 'graft_version_op'
  | 'graft_zlib_deflate'
  | 'graft_zlib_inflate';

export function callWasmBytes(fnName: WasmFnName, input: Uint8Array, initialOutCap = 65_536): Uint8Array {
  const e = loadDefaultWasm();
  const inLen = input.length;
  const inPtr = inLen > 0 ? e.blood_alloc(inLen, 16) >>> 0 : 0;
  if (inLen > 0) {
    new Uint8Array(e.memory.buffer, inPtr, inLen).set(input);
  }
  try {
    let cap = Math.max(initialOutCap, inLen * 2, 1024);
    for (let attempt = 0; attempt < 3; attempt++) {
      const outPtr = e.blood_alloc(cap, 16) >>> 0;
      try {
        const res = e[fnName](inPtr, inLen, outPtr, cap);
        if (res >= 0) {
          return new Uint8Array(e.memory.buffer, outPtr, res).slice();
        }
        if (res === -1) {
          throw new Error(`graft_kody.wasm: ${fnName} rejected input`);
        }
        // Negative value `-needed` indicates exact required output capacity.
        cap = -res;
      } finally {
        e.blood_free(outPtr, cap);
      }
    }
    throw new Error(`graft_kody.wasm: ${fnName} exceeded buffer resize attempts`);
  } finally {
    if (inLen > 0) e.blood_free(inPtr, inLen);
  }
}

export function callWasmJson<T>(fnName: WasmFnName, payload: unknown): T {
  const input = encoder.encode(JSON.stringify(payload));
  const out = callWasmBytes(fnName, input);
  return JSON.parse(decoder.decode(out)) as T;
}

export function callWasmText(fnName: WasmFnName, payload: unknown): string {
  const input = encoder.encode(JSON.stringify(payload));
  const out = callWasmBytes(fnName, input);
  return decoder.decode(out);
}
