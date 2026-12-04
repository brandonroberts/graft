// Minimal POSIX glob matcher for filtering upstream repository / package paths.
// Zero dependencies so it behaves identically on Node 22/24/26 and Bun.

function escapeRegex(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Compile a POSIX glob pattern (`*`, `?`, `**`, `{a,b}`, `[abc]`) into a RegExp matching POSIX paths. */
export function compileGlob(pattern: string): RegExp {
  const norm = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  let out = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        // Consume any extra consecutive stars
        while (norm[i + 1] === '*') i++;
        if (norm[i + 1] === '/') {
          // `**/` matches zero or more directory segments
          out += '(?:.*/)?';
          i += 2;
          continue;
        }
        out += '.*';
        i++;
        continue;
      }
      out += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i++;
      continue;
    }
    if (ch === '[') {
      const close = norm.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = norm.slice(i + 1, close);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        out += `[${body}]`;
        i = close + 1;
        continue;
      }
    }
    if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i + 1) {
        const alts = norm
          .slice(i + 1, close)
          .split(',')
          .map((alt) => alt.split('').map(escapeRegex).join(''));
        out += `(?:${alts.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    out += escapeRegex(ch);
    i++;
  }
  out += '$';
  return new RegExp(out);
}

export interface PathMatcher {
  (relPath: string): boolean;
}

/** Match POSIX paths relative to `dir` against optional `include` and `exclude` globs. */
export function createPathMatcher(include?: readonly string[], exclude?: readonly string[]): PathMatcher {
  const inc = include?.length ? include.map(compileGlob) : undefined;
  const exc = exclude?.length ? exclude.map(compileGlob) : undefined;
  return (relPath: string) => {
    const p = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (inc && !inc.some((re) => re.test(p))) return false;
    if (exc && exc.some((re) => re.test(p))) return false;
    return true;
  };
}
