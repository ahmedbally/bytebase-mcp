/**
 * Line diff (Myers O(ND)) with unified-style hunks. Used to compare schema
 * dumps locally: Bytebase's DiffSchema is classified WRITE for agents, while
 * comparing two dumps we already read is a pure read.
 */

export interface Hunk {
  header: string;
  lines: string[];
}

type Op = { kind: ' ' | '-' | '+'; line: string; a: number; b: number };

function myers(a: string[], b: string[], maxD: number): Op[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)) x = v[off + k + 1]!;
      else x = v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[off + k] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        return backtrack(trace, a, b, off, d);
      }
    }
    v = next;
  }
  return undefined;
}

function backtrack(trace: Int32Array[], a: string[], b: string[], off: number, dEnd: number): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[off + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) ops.push({ kind: ' ', line: a[--x]!, a: x, b: --y });
    if (x === prevX) ops.push({ kind: '+', line: b[--y]!, a: x, b: y });
    else ops.push({ kind: '-', line: a[--x]!, a: x, b: y });
  }
  while (x > 0 && y > 0) ops.push({ kind: ' ', line: a[--x]!, a: x, b: --y });
  return ops.reverse();
}

export interface DiffResult {
  identical: boolean;
  added: number;
  removed: number;
  hunks: Hunk[];
  truncated?: boolean;
}

/** Unified diff of two texts, ignoring trailing whitespace; `context` lines around changes. */
export function diffLines(before: string, after: string, opts: { context?: number; maxHunks?: number; maxD?: number } = {}): DiffResult {
  const norm = (s: string) => s.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, ''));
  const a = norm(before);
  const b = norm(after);
  if (a.join('\n') === b.join('\n')) return { identical: true, added: 0, removed: 0, hunks: [] };
  const ops = myers(a, b, opts.maxD ?? 4000);
  if (!ops) {
    return { identical: false, added: b.length, removed: a.length, hunks: [], truncated: true };
  }
  const context = opts.context ?? 2;
  const changed = ops.map((o, i) => (o.kind !== ' ' ? i : -1)).filter((i) => i >= 0);
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < changed.length) {
    let start = Math.max(0, changed[i]! - context);
    let end = Math.min(ops.length - 1, changed[i]! + context);
    while (i + 1 < changed.length && changed[i + 1]! - context <= end + 1) {
      i++;
      end = Math.min(ops.length - 1, changed[i]! + context);
    }
    const slice = ops.slice(start, end + 1);
    const first = slice[0]!;
    hunks.push({
      header: `@@ -${first.a + 1} +${first.b + 1} @@`,
      lines: slice.map((o) => `${o.kind}${o.line}`),
    });
    i++;
    start = end;
  }
  const max = opts.maxHunks ?? 60;
  return {
    identical: false,
    added: ops.filter((o) => o.kind === '+').length,
    removed: ops.filter((o) => o.kind === '-').length,
    hunks: hunks.slice(0, max),
    ...(hunks.length > max ? { truncated: true } : {}),
  };
}
