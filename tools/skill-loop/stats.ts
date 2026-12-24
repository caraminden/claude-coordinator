// The arithmetic behind a skill-loop verdict: RULES.md, as code. Pure.
/** `quality` is the share of the case's hidden checks the run passed, 0 when it broke an old test. */
export type Row = { version: string; case: string; held: boolean; run: number; pass: boolean; quality: number; broke: number; judge: number | null; cost: number; calls: number; minutes: number };

export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
export const sd = (xs: number[]) => (xs.length < 2 ? 0 : Math.sqrt(xs.reduce((a, x) => a + (x - mean(xs)) ** 2, 0) / (xs.length - 1)));

/** A repeatable random source (mulberry32), so a report run twice says the same. */
export function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Pick = (r: Row) => number;
const byCase = (rows: Row[], f: Pick) => {
  const m = new Map<string, number[]>();
  for (const r of rows) m.set(r.case, [...(m.get(r.case) ?? []), f(r)]);
  return m;
};
/** Mean over cases of (candidate's mean - base's mean), so a case with more runs weighs no more. */
function gap(base: Map<string, number[]>, cand: Map<string, number[]>): number {
  return mean([...cand].filter(([c]) => base.has(c)).map(([c, xs]) => mean(xs) - mean(base.get(c)!)));
}

/** Two-sided permutation test: how often shuffling runs between versions inside each case gives a gap at least this big. */
export function permutation(base: Row[], cand: Row[], f: Pick, times = 5000): number {
  const b = byCase(base, f),
    c = byCase(cand, f);
  const seen = Math.abs(gap(b, c));
  if (Number.isNaN(seen)) return 1;
  const rand = rng(2928);
  let hits = 0;
  for (let i = 0; i < times; i++) {
    const b2 = new Map<string, number[]>(),
      c2 = new Map<string, number[]>();
    for (const [id, xs] of c) {
      const all = [...xs, ...(b.get(id) ?? [])];
      for (let k = all.length - 1; k > 0; k--) {
        const j = Math.floor(rand() * (k + 1));
        [all[k], all[j]] = [all[j], all[k]];
      }
      c2.set(id, all.slice(0, xs.length));
      b2.set(id, all.slice(xs.length));
    }
    if (Math.abs(gap(b2, c2)) >= seen - 1e-12) hits++;
  }
  return (hits + 1) / (times + 1);
}

const quality: Pick = (r) => r.quality;
const cost: Pick = (r) => r.cost;
/** A version's mean over cases (each case weighing the same) of `f`. */
export const caseMean = (rows: Row[], f: Pick) => mean([...byCase(rows, f).values()].map(mean));

/**
 * The smallest rise in mean quality this many runs would call better 8 times in 10, drawn from the unchanged skill's own
 * runs: a stand-in candidate closes a share of what they missed. `most` is the rise if it closed all of it; `rise` is null
 * when not even that would show.
 */
export function smallestGain(base: Row[], runs: number, times = 100): { rise: number | null; most: number } {
  const pool = byCase(base, quality);
  const most = 1 - caseMean(base, quality);
  const rand = rng(1);
  const draw = (id: string, xs: number[], n: number, closes: number): Row[] => Array.from({ length: n }, () => ({ ...base[0], case: id, quality: rand() < closes ? 1 : xs[Math.floor(rand() * xs.length)] }));
  for (let share = 0.1; share < 1.05; share += 0.1) {
    let found = 0;
    for (let i = 0; i < times; i++) {
      const set = (n: number, closes: number) => [...pool].flatMap(([id, xs]) => draw(id, xs, n, closes));
      const a = set(runs, 0),
        b = set(runs, 0),
        c = set(runs, share);
      const [qa, qb, qc] = [a, b, c].map((r) => caseMean(r, quality));
      if (qc - Math.max(qa, qb) > Math.abs(qa - qb) && permutation([...a, ...b], c, quality, 300) <= 0.05) found++;
    }
    if (found >= times * 0.8) return { rise: share * most, most };
  }
  return { rise: null, most };
}

export type Verdict = { verdict: 'better' | 'as good and cheaper' | 'worse' | "can't tell"; why: string[] };
const pts = (x: number) => `${(x * 100).toFixed(1)}%`;
/** RULES.md on the held-out rows: two sets of the unchanged skill, and the candidate, on every case in `cases`. */
export function decide(rows: Row[], origA: string, origB: string, cand: string, cases: string[]): Verdict {
  const held = rows.filter((r) => r.held);
  const of = (v: string) => held.filter((r) => r.version === v);
  const [a, b, c] = [of(origA), of(origB), of(cand)];
  // A verdict over uneven sets would compare numbers that can't be compared.
  const shape = (rs: Row[]) => JSON.stringify([...byCase(rs, quality)].map(([id, xs]) => [id, xs.length]).sort());
  if (!c.length || shape(a) !== shape(c) || shape(b) !== shape(c)) throw new Error(`held-out runs are uneven: ${origA} ${a.length}, ${origB} ${b.length}, ${cand} ${c.length}. Finish the runs first`);
  const none = cases.filter((id) => !c.some((r) => r.case === id));
  if (none.length) throw new Error(`no held-out run on ${none.join(', ')}. Finish the runs first`);
  const unjudged = [...a, ...b, ...c].filter((r) => r.judge === null);
  if (unjudged.length) throw new Error(`no judge's score on ${unjudged.map((r) => `${r.version} ${r.case}-${r.run}`).join(', ')}. Run those again: only the judge is asked`);
  const [qa, qb, qc] = [a, b, c].map((r) => caseMean(r, quality));
  const noise = Math.abs(qa - qb);
  const broke = (rs: Row[]) => rs.filter((r) => r.broke).length;
  const judge = (rs: Row[]) => mean(rs.map((r) => r.judge ?? NaN));
  const [ja, jb, jc] = [a, b, c].map(judge);
  const p = permutation([...a, ...b], c, quality),
    pc = permutation([...a, ...b], c, cost);
  const [ca, cb, cc] = [a, b, c].map((r) => caseMean(r, cost));
  const why = [
    `checks passed: ${pts(qc)}, against ${pts(qa)} and ${pts(qb)} for the unchanged skill (noise ${pts(noise)}); p = ${p.toFixed(3)}`,
    `runs that broke an old test: ${broke(c)}, against ${broke(a)} and ${broke(b)}`,
    `judge: ${jc.toFixed(2)}, against ${ja.toFixed(2)} and ${jb.toFixed(2)}`,
    `cost a run: $${cc.toFixed(2)}, against $${ca.toFixed(2)} and $${cb.toFixed(2)}; p = ${pc.toFixed(3)}`,
  ];
  const judgeFell = jc < Math.min(ja, jb) - Math.max(Math.abs(ja - jb), 0.5);
  if (Math.min(qa, qb) - qc > noise || broke(c) > Math.max(broke(a), broke(b)) || judgeFell) return { verdict: 'worse', why };
  if (qc - Math.max(qa, qb) > noise && p <= 0.05) return { verdict: 'better', why };
  if (qc >= Math.min(qa, qb) && cc < Math.min(ca, cb) && pc <= 0.05) return { verdict: 'as good and cheaper', why };
  return { verdict: "can't tell", why };
}

/** What `b` adds over `a` on the held-out cases, or that it can't be told: beyond the noise between the two original sets, and p of 0.05 or less. */
export function added(rows: Row[], origA: string, origB: string, a: string, b: string): { rise: number; p: number; told: boolean } {
  const of = (v: string) => rows.filter((r) => r.held && r.version === v);
  const q = (v: string) => caseMean(of(v), quality);
  const rise = q(b) - q(a),
    p = permutation(of(a), of(b), quality);
  return { rise, p, told: Math.abs(rise) > Math.abs(q(origA) - q(origB)) && p <= 0.05 };
}
