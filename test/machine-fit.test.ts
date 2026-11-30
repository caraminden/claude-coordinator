// One check for "can this machine take this job now" (#2515, src/machine-fit.ts): a table over machine states and kinds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FitKind, type MachineFacts, machineOff } from '../src/machine-fit.ts';
import type { OwnerUse } from '../src/owner-busy.ts';

const up = { agent: true, runner: true };
const paused: OwnerUse = { pause: { until: null, by: 'Cara', at: 0, words: 'until resumed' }, busy: null };
const held: OwnerUse = { pause: null, busy: null, held: 'outside its lending hours' };
const short: OwnerUse = { pause: null, busy: { why: 'short on memory', since: 0, anyway: false, memory: true } };

test('one answer per machine state and job kind, in the order removal, offline, then that kind’s own holds', () => {
  const rows: [string, MachineFacts, FitKind | undefined, string | null][] = [
    ['all well, CI', { removing: false, links: up }, 'ci', null],
    ['all well, any kind', { removing: false, links: up }, undefined, null],
    ['being removed takes no CI', { removing: true, links: up }, 'ci', 'is being removed'],
    ['being removed takes no build', { removing: true, links: up }, 'build', 'is being removed'],
    ['being removed takes no GPU job', { removing: true, links: up }, 'gpu', 'is being removed'],
    ['being removed takes no screen session', { removing: true, links: up }, 'screen', 'is being removed'],
    ['being removed, as a whole place', { removing: true, links: up }, undefined, 'is being removed'],
    ['being removed wins over offline', { removing: true, links: {} }, 'ci', 'is being removed'],
    ['CI needs a runner agent', { removing: false, links: { agent: true } }, 'ci', 'is offline'],
    ['a GPU job needs the machine agent, not a runner', { removing: false, links: { runner: true } }, 'gpu', 'is offline'],
    ['a build needs the machine agent', { removing: false, links: { runner: true } }, 'build', 'is offline'],
    ['a screen needs the machine agent', { removing: false, links: { runner: true } }, 'screen', 'is offline'],
    ['the whole place is judged by its machine agent', { removing: false, links: { runner: true } }, undefined, 'is offline'],
    ['CI holds to the PC’s Pause', { removing: false, links: up, use: paused }, 'ci', 'is paused until resumed'],
    ['CI holds to lending manners', { removing: false, links: up, use: held }, 'ci', 'is outside its lending hours'],
    ['a build holds to the PC’s Pause too', { removing: false, links: up, use: paused }, 'build', 'is paused until resumed'],
    ['a screen session is not held by CI’s holds (its pick reads lending on its own)', { removing: false, links: up, use: paused }, 'screen', null],
    ['CI steps back for short memory', { removing: false, links: up, use: short }, 'ci', 'is stepping back: short on memory'],
    ['a GPU job is not held by CI’s holds (its own Run now passes lending hours)', { removing: false, links: up, use: held }, 'gpu', null],
    ['a GPU job holds to the jobs’ own Pause', { removing: false, links: up, jobsPaused: true }, 'gpu', 'has its jobs paused'],
    ['a GPU job waits out a failed GPU Set up', { removing: false, links: up, setupFailed: true }, 'gpu', 'failed its GPU Set up'],
    ['CI ignores the GPU jobs’ Pause', { removing: false, links: up, jobsPaused: true }, 'ci', null],
    ['offline wins over paused', { removing: false, links: { agent: true }, use: paused }, 'ci', 'is offline'],
  ];
  for (const [name, facts, kind, want] of rows) assert.equal(machineOff(facts, kind), want, name);
});
