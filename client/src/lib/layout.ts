/**
 * Crossing minimization for a layered graph. Each node lives in a fixed column (x); this picks the
 * vertical order inside every column so edges cross as little as possible, then returns a home y per node.
 *
 * Columns are small (a handful of nodes), so we can afford to count real segment crossings and try
 * every permutation of a column, instead of relying on a heuristic alone.
 */

/** `block` is a containment path, outermost first (e.g. [catalog, schema]); every level must stay contiguous. */
export type LayoutNode = { key: string; x: number; block?: string[] };
export type LayoutEdge = { from: string; to: string };

type Pt = { x: number; y: number };

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(c, d, a);
  const d2 = o(c, d, b);
  const d3 = o(a, b, c);
  const d4 = o(a, b, d);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function* permutations<T>(items: T[]): Generator<T[]> {
  if (items.length <= 1) {
    yield items.slice();
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permutations(rest)) yield [items[i], ...p];
  }
}

const levelKey = (b: string[] | undefined, level: number) => (b && b.length > level ? b.slice(0, level + 1).join('/') : undefined);

/** Nodes sharing a block (a catalog, a schema, an auth cluster) must stay contiguous, at every level. */
function blocksContiguous(order: string[], blockOf: Map<string, string[] | undefined>): boolean {
  const depth = Math.max(0, ...order.map((k) => blockOf.get(k)?.length ?? 0));
  for (let level = 0; level < depth; level++) {
    const seen = new Set<string>();
    let prev: string | undefined;
    for (const k of order) {
      const b = levelKey(blockOf.get(k), level);
      if (b === undefined) {
        prev = undefined;
        continue;
      }
      if (b !== prev && seen.has(b)) return false;
      seen.add(b);
      prev = b;
    }
  }
  return true;
}

function hash(s: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function orderLayers(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  opts: {
    top: number;
    bottom: number;
    initial: (key: string) => number;
    minGap?: number;
    /** Column spread evenly with block gaps (the tables); defaults to the tallest column. */
    spineX?: number;
    /** Extra space before a node whose block differs from the previous one, by the outermost level that changed. */
    blockGap?: (level: number) => number;
  },
): Map<string, number> {
  const xs = [...new Set(nodes.map((n) => n.x))].sort((a, b) => a - b);
  const blockOf = new Map(nodes.map((n) => [n.key, n.block]));
  const xOf = new Map(nodes.map((n) => [n.key, n.x]));
  const cols = xs.map((x) =>
    nodes
      .filter((n) => n.x === x)
      .map((n) => n.key)
      .sort((a, b) => opts.initial(a) - opts.initial(b)),
  );
  const es = edges.filter((e) => xOf.has(e.from) && xOf.has(e.to) && xOf.get(e.from) !== xOf.get(e.to));

  const gapBefore = (col: string[], i: number) => {
    if (i === 0 || !opts.blockGap) return 0;
    const a = blockOf.get(col[i - 1]);
    const b = blockOf.get(col[i]);
    const depth = Math.max(a?.length ?? 0, b?.length ?? 0);
    for (let level = 0; level < depth; level++) if (levelKey(a, level) !== levelKey(b, level)) return opts.blockGap(level);
    return 0;
  };
  const ys = () => {
    const m = new Map<string, number>();
    for (const col of cols) {
      const gaps = col.map((_, i) => gapBefore(col, i));
      const total = gaps.reduce((s, g) => s + g, 0);
      const unit = (opts.bottom - opts.top - total) / Math.max(col.length, 1);
      let acc = 0;
      col.forEach((k, i) => {
        acc += gaps[i];
        m.set(k, opts.top + acc + (i + 0.5) * unit);
      });
    }
    return m;
  };
  // Final placement. The tallest column is spread evenly; every other column keeps its order but
  //    sits at the average height of its neighbours (so short columns hug what they connect to),
  //    with a minimum gap between nodes.
  const neighbours = (k: string) => es.filter((e) => e.from === k || e.to === k).map((e) => (e.from === k ? e.to : e.from));
  const place = () => {
  const y = ys();
  const tallest = Math.max(...cols.map((c) => c.length));
  const spineIdx = opts.spineX !== undefined ? xs.indexOf(opts.spineX) : -1;
  const isSpine = (ci: number) => (spineIdx >= 0 ? ci === spineIdx : cols[ci].length === tallest);
  const gap = opts.minGap ?? 110;
  for (let sweep = 0; sweep < 4; sweep++) {
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci];
      if (isSpine(ci)) continue;
      const want = col.map((k) => {
        const nb = neighbours(k).map((n) => y.get(n) ?? 0);
        return nb.length ? nb.reduce((s, v) => s + v, 0) / nb.length : (y.get(k) ?? 0);
      });
      // Forward then backward pass to enforce the gap while staying in bounds and in order.
      for (let i = 0; i < want.length; i++) want[i] = Math.max(want[i], i === 0 ? opts.top : want[i - 1] + gap);
      for (let i = want.length - 1; i >= 0; i--)
        want[i] = Math.min(want[i], i === want.length - 1 ? opts.bottom : want[i + 1] - gap);
      col.forEach((k, i) => y.set(k, Math.max(opts.top, want[i])));
    }
  }
  return y;
  };

  // Score: crossings first, then total vertical edge travel so lines stay as flat as possible.
  const score = () => {
    if (!cols.every((c) => blocksContiguous(c, blockOf))) return Infinity;
    const y = place();
    const pt = (k: string): Pt => ({ x: xOf.get(k) ?? 0, y: y.get(k) ?? 0 });
    let crossings = 0;
    let travel = 0;
    for (let i = 0; i < es.length; i++) {
      const a = pt(es[i].from);
      const b = pt(es[i].to);
      travel += Math.abs(a.y - b.y);
      for (let j = i + 1; j < es.length; j++) {
        const e = es[j];
        if (e.from === es[i].from || e.from === es[i].to || e.to === es[i].from || e.to === es[i].to) continue;
        if (segmentsCross(a, b, pt(e.from), pt(e.to))) crossings++;
      }
    }
    return crossings * 1e6 + travel;
  };

  const big = es.length > 150;

  // Barycenter sweeps: fast, gets close.
  const barycenter = () => {
    for (let iter = 0; iter < 6; iter++) {
      const sweep = iter % 2 === 0 ? cols.map((_, i) => i) : cols.map((_, i) => cols.length - 1 - i);
      for (const ci of sweep) {
        const y = ys();
        const bary = (k: string) => {
          const nb = neighbours(k).map((n) => y.get(n) ?? 0);
          return nb.length ? nb.reduce((s, v) => s + v, 0) / nb.length : (y.get(k) ?? 0);
        };
        const sorted = cols[ci].slice().sort((a, b) => bary(a) - bary(b));
        if (blocksContiguous(sorted, blockOf)) cols[ci] = sorted;
      }
    }
  };

  // Exact search per column (every permutation for small columns, adjacent swaps otherwise),
  // repeated until nothing improves. Returns the best score reached from the current start.
  const descend = () => {
    let best = score();
    for (let round = 0; round < 6; round++) {
      let improved = false;
      for (let ci = 0; ci < cols.length; ci++) {
        const original = cols[ci];
        if (original.length < 2) continue;
        let colBest = original;
        const candidates: string[][] = [];
        if (original.length <= 7) for (const p of permutations(original)) candidates.push(p);
        else
          for (let i = 0; i + 1 < original.length; i++) {
            const p = original.slice();
            [p[i], p[i + 1]] = [p[i + 1], p[i]];
            candidates.push(p);
          }
        for (const p of candidates) {
          if (!blocksContiguous(p, blockOf)) continue;
          cols[ci] = p;
          const s = score();
          if (s < best - 1e-6) {
            best = s;
            colBest = p;
            improved = true;
          }
        }
        cols[ci] = colBest;
      }
      if (!improved) break;
    }
    return best;
  };

  // Large graphs: crossing counting is O(edges^2) per candidate, so stop at the barycenter result.
  if (big) {
    barycenter();
    return place();
  }

  // Multi-start: from the given order (keeps the picture stable as overlays toggle), from a
  // barycenter order, and from a few deterministic shuffles. Keep the best; ties go to the first.
  const start = cols.map((c) => c.slice());
  const starts: string[][][] = [start];
  start.forEach((c, i) => (cols[i] = c.slice()));
  barycenter();
  starts.push(cols.map((c) => c.slice()));
  for (let seed = 1; seed <= 4; seed++)
    starts.push(start.map((c) => c.slice().sort((a, b) => hash(a, seed) - hash(b, seed))));
  // Make every start respect the block constraints: group by first appearance at each level
  // (catalog, then schema), keeping the original order inside a block.
  for (const st of starts)
    st.forEach((c, i) => {
      const depth = Math.max(0, ...c.map((k) => blockOf.get(k)?.length ?? 0));
      const firstSeen = new Map<string, number>();
      c.forEach((k, j) => {
        for (let level = 0; level < depth; level++) {
          const b = levelKey(blockOf.get(k), level);
          if (b !== undefined && !firstSeen.has(b)) firstSeen.set(b, j);
        }
      });
      const rank = (k: string) => [
        ...Array.from({ length: depth }, (_, level) => {
          const b = levelKey(blockOf.get(k), level);
          return b === undefined ? c.indexOf(k) : (firstSeen.get(b) ?? 0);
        }),
        c.indexOf(k),
      ];
      st[i] = c.slice().sort((x, y) => {
        const rx = rank(x);
        const ry = rank(y);
        for (let l = 0; l < rx.length; l++) if (rx[l] !== ry[l]) return rx[l] - ry[l];
        return 0;
      });
    });
  let bestScore = Infinity;
  let bestCols = start;
  for (const st of starts) {
    st.forEach((c, i) => (cols[i] = c.slice()));
    const sc = descend();
    if (sc < bestScore - 1e-6) {
      bestScore = sc;
      bestCols = cols.map((c) => c.slice());
    }
  }
  bestCols.forEach((c, i) => (cols[i] = c));
  return place();
}
