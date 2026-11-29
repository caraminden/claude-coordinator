// What the runner agent's and the machine agent's self-update tests both build: a temp folder holding the agent's
// files, a fake Citadel that serves files (and records what was asked), the reports and exits the updater makes, and a
// clock a test moves. The two agents keep their own SelfUpdate copy (public/runner-agent.mjs, public/machine-agent.mjs);
// test/self-update-drift.test.ts runs the same cases against both.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export type UpdateReport = { state: string; version: string; why: string };

/** `files` are written under a new temp folder (a name may hold a subfolder); `served` is what the fake Citadel answers by path. */
export function updateHarness(prefix: string, files: Record<string, string>, served: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  const fetched: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  /** Called on each fetch, before it answers: a test makes something happen while a download is under way. */
  const hooks = { onGet: () => {} };
  const get = async (url: URL, init?: RequestInit) => {
    fetched.push(url.pathname);
    inits.push(init);
    hooks.onGet();
    const body = served[url.pathname];
    return body === undefined ? new Response('no', { status: 404 }) : new Response(body);
  };
  const reports: UpdateReport[] = [];
  const exits: number[] = [];
  let clock = 1_000_000;
  return {
    dir,
    served,
    fetched,
    inits,
    hooks,
    get,
    reports,
    exits,
    report: async (b: UpdateReport) => void reports.push(b),
    exit: (c: number) => void exits.push(c),
    now: () => clock,
    tick: (ms: number) => (clock += ms),
    done: () => rmSync(dir, { recursive: true, force: true }), // timing-ok: own temp dir
  };
}
