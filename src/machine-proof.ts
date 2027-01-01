// F9 (friends' PCs): setup proves itself with a real job. Switching a PC's CI on starts .github/workflows/machine-proof.yml
// in the public claude-coordinator repo (GitHub's own runners cost nothing there) for the PC and its runner agent's OS, and
// reads how it ended. The workflow's `proof-pc-<id>` label keeps the job to that PC (src/runner-pool.ts needsOf, place).
import { promisify } from 'node:util';
import { asEnv, type GithubEnv } from './scheme-repo.ts';
import { thrown } from './thrown.ts';
import { execFile } from './program-thread.ts';

const run = promisify(execFile);

export const PROOF_WORKFLOW = 'machine-proof.yml';
/** The repo the proof lives in: only here, never in another scheme's repo. */
export const PROOF_REPO = 'caraminden/claude-coordinator';

export interface Proof {
  ok: boolean;
  /** Seconds from starting the run to its end. */
  seconds: number;
  /** What failed and why, for the card; null when ok. */
  why: string | null;
}

/** GitHub's REST, as `gh api` answers: parsed JSON (a string `method` and fields as -f flags). */
export type Gh = (path: string, o?: { method?: string; fields?: Record<string, string> }) => Promise<unknown>;

export const ghApi =
  (as: GithubEnv): Gh =>
  async (path, o = {}) => {
    const fields = Object.entries(o.fields ?? {}).flatMap(([k, v]) => ['-f', `${k}=${v}`]);
    const { stdout } = await run('gh', ['api', '-X', o.method ?? 'GET', path, ...fields], { env: asEnv(as), timeout: 30_000 });
    return stdout.trim() ? JSON.parse(stdout) : {};
  };

interface RunRow {
  id: number;
  display_title?: string;
  status?: string;
  conclusion?: string | null;
}
interface JobRow {
  name: string;
  status?: string;
  conclusion?: string | null;
  steps?: { name: string; conclusion?: string | null }[];
}

export interface ProofDeps {
  gh: Gh;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** How long the run may take in all (its job lasts seconds; the rest is a runner starting). */
  limitMs?: number;
  pollMs?: number;
}

/** Starts the proof for one machine and OS and waits for its end; never throws: a failure is `ok: false` with why. */
export async function proveMachine(d: ProofDeps, machine: number, os: 'windows' | 'linux'): Promise<Proof> {
  const began = d.now();
  const secs = () => Math.max(1, Math.round((d.now() - began) / 1000));
  const fail = (why: string): Proof => ({ ok: false, seconds: secs(), why });
  const title = `machine-proof pc ${machine} ${os}`;
  const limit = d.limitMs ?? 5 * 60_000;
  const runsPath = `repos/${PROOF_REPO}/actions/workflows/${PROOF_WORKFLOW}/runs?event=workflow_dispatch&per_page=20`;
  // Only a run newer than every one listed now is this press's: ids, not clocks, tell a cancelled older press from it.
  const before = await d.gh(runsPath).then(
    (r) => Math.max(0, ...((r as { workflow_runs?: RunRow[] }).workflow_runs ?? []).map((x) => x.id)),
    () => 0,
  );
  try {
    await d.gh(`repos/${PROOF_REPO}/actions/workflows/${PROOF_WORKFLOW}/dispatches`, { method: 'POST', fields: { ref: 'main', 'inputs[machine]': String(machine), 'inputs[os]': os } });
  } catch (err) {
    return fail(
      `GitHub wouldn't start the proof job: ${String(thrown(err).stderr || thrown(err).message || err)
        .trim()
        .slice(0, 200)}`,
    );
  }
  let found: RunRow | undefined;
  while (d.now() - began < limit) {
    await d.sleep(d.pollMs ?? 3000);
    try {
      const r = (await d.gh(runsPath)) as { workflow_runs?: RunRow[] };
      // Newest first. One older than this press doesn't count, nor does one cancelled by a second press (its concurrency group
      // replaces the first) while the new one isn't listed yet.
      found = r.workflow_runs?.find((x) => x.display_title === title && x.id > before && x.conclusion !== 'cancelled');
    } catch {
      continue;
    }
    if (found?.status === 'completed') break;
  }
  if (!found) return fail(`GitHub showed no proof run within ${Math.round(limit / 60_000)} minutes`);
  if (found.status !== 'completed') return fail(`The proof job didn't finish in ${Math.round(limit / 60_000)} minutes: no runner on this PC took it (the CI page's line says why it waits: the PC may be paused, busy with its own work, or have every runner slot taken)`);
  if (found.conclusion === 'success') return { ok: true, seconds: secs(), why: null };
  let why = `the proof run ${found.conclusion ?? 'ended badly'}`;
  try {
    const j = (await d.gh(`repos/${PROOF_REPO}/actions/runs/${found.id}/jobs`)) as { jobs?: JobRow[] };
    const bad = j.jobs?.find((x) => x.conclusion && x.conclusion !== 'success' && x.conclusion !== 'skipped');
    const step = bad?.steps?.find((x) => x.conclusion && x.conclusion !== 'success' && x.conclusion !== 'skipped');
    if (bad) why = `${step ? `step "${step.name}"` : `job "${bad.name}"`} ${step?.conclusion ?? bad.conclusion}`;
  } catch {
    // The run's own conclusion says enough.
  }
  return fail(why);
}
