// A card that sends a person to find a Citadel setting, with no button and no link, goes back to its author (#3107).
import type { ChildProcess } from 'node:child_process';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { agentToken, bootServer, mintedAgentToken, ok, stopProcs, tempRoot } from './helpers.ts';
import { settingAsk } from '../src/setting-asks.ts';

// TWIReader #122's card, word for word: Cara, 2026-12-29, "A card like this should always include a link to the spot".
const TWI = `Can you let TWIReader use your desktop's graphics card for the narrator's voice trial? On Citadel's Machines page, open cara-desktop, find the "GPU jobs" part and click the TWIReader chip so it lights up. Nothing runs from that click: the test itself comes to you as a separate Run now / Run in job hours / No card.`;

test('the card that started it is caught, and passes with the link', () => {
  assert.match(settingAsk([TWI]) ?? '', /^On Citadel's Machines page, open cara-desktop/);
  assert.equal(settingAsk([TWI, '[GPU jobs on cara-desktop](#/p/10/machines/cara-desktop?show=gpu-cara-desktop)']), null);
  assert.notEqual(settingAsk([TWI, '[Machines](#/p/10/machines)']), null, 'the page alone leaves the computer and the chip to find');
  assert.notEqual(settingAsk([TWI, '[cara-desktop](#/p/10/machines/cara-desktop)']), null, 'the computer alone leaves the chip to find');
  assert.notEqual(settingAsk([TWI, '[CI](#/p/10/machines/cara-desktop?show=ci-cara-desktop)']), null, "another job's row is not the spot");
  assert.equal(settingAsk(['Builds are queueing, so please open the Machines page and turn on GPU jobs for desk.', '[GPU jobs](#/p/10/machines/desk?show=gpu-desk)']), null, 'any job it names');
  assert.notEqual(settingAsk([TWI, '[the card](#/p/10/t/122?e=5)']), null, 'a link to a chat is not the spot');
});

test('a computer not there yet needs only the page', () => {
  const ask = 'Open the Machines page and press Connect a computer.';
  assert.notEqual(settingAsk([ask]), null);
  assert.equal(settingAsk([ask, '[Machines](#/p/10/machines)']), null);
  assert.equal(settingAsk(['On the Machines page, add a computer.', '[Machines](#/p/10/machines)']), null);
});

test("a settings page takes its own link, not another page's", () => {
  const ask = 'Open Settings → People and invite Josh.';
  assert.notEqual(settingAsk([ask, '[Notifications](#/p/10/notifications)']), null);
  assert.equal(settingAsk([ask, '[People](#/p/10/people?show=invite-someone)']), null);
});

test('real cards that sent someone looking are caught, and the same asks in other words', () => {
  for (const t of [
    "Open Settings > Machines, go to the citadel-test-vm card, open its 'Choose what it shares' list and run Set up on GPU jobs.",
    'William opens Settings → Your account in Citadel and links GitHub, then says so here; I hand it off again and it pushes and deploys.',
    'Can you sign in to Claude again under Settings → Your account → Claude?',
    'On Citadel, find the "GPU jobs" chip and click TWIReader so it lights up.',
    'In Citadel, open Machines > cara-desktop > GPU jobs and tick TWIReader.',
    'Open Settings → People and invite Josh.',
    'In the Citadel app, open Settings → Notifications and turn on Needs you.',
    'On the Machines page, turn on GPU jobs for the app.',
    'You add a folder on cara-desktop on the Machines page (Add folder), then I ask you to tick it for Citadel.',
  ])
    assert.notEqual(settingAsk([t]), null, t);
});

test('real cards that only mention a page, or name another app, pass', () => {
  for (const t of [
    'Any member can flip a scheme later on its Minion rules page.',
    "While you were signed out (before 8:30 PM), what did cara-desktop's card on Settings > Machines say?",
    'Build a "Sign in again" button for each computer on the Machines page, so you can renew an expired Claude login from any browser, as long as that computer is on?',
    "On the Machines page, each Claude account on a connected computer gets a button: open Anthropic's page, paste the code back, done, from any browser while that computer is on.",
    "When you press Set up on one of your computers and it fails, Citadel says so only inside that computer's row on the Machines page.",
    'In Windows Settings > System > Display, with the ultrawide picked, is "Use HDR" on?',
    'Open Windows Settings > Notifications and turn on Do not disturb.',
    'In the app, open Settings → Notifications and turn on Spam alerts.',
    'On your phone open Settings > Notifications and turn on Peek Auras.',
    'Add a Builds row',
    'It opens Settings → Usage when you click the meter.',
  ])
    assert.equal(settingAsk([t]), null, t);
});

const tmp = tempRoot('setting-asks-');
const procs: ChildProcess[] = [];
let srv: Awaited<ReturnType<typeof bootServer>> | undefined;
after(async () => {
  try {
    await srv?.settled(); // the minion's first turn may still be starting
  } finally {
    await stopProcs(procs);
    await tmp.teardown();
  }
});

test('ask_question and ask_steps refuse it once, with the tool and the link to use; sent again it posts', async () => {
  const booted = (srv = await bootServer({ root: tmp.dir }));
  procs.push(booted.proc);
  const person = async (path: string, body?: unknown) => ok(await booted.call(path, body));
  const project = await person('/api/projects', { name: 'Cantrips' });
  const minion = await person(`/api/projects/${project.id}/tickets`, { message: 'Try the voice' });
  // Its first turn's token replaces the one read before it: a post sent in between got a 401 (#3121).
  await mintedAgentToken(booted.data, minion.id);
  const post = async (path: string, body: unknown) => ok(await booted.as({ token: agentToken(booted.data, minion.id) })(`/api/tickets/${minion.id}/${path}`, body));
  const cards = async () => (await person(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'question').length;
  const options = [
    { label: 'Done', recommended: true },
    { label: 'Later', why_not: 'It waits' },
  ];

  const asked = { questions: [{ header: 'Lend', question: TWI, options }] };
  await assert.rejects(post('questions', asked), /409 Not posted: .*open cara-desktop.*propose_machine_lend.*citadel-where/s);
  assert.equal(await cards(), 0, 'nobody saw it');
  const other = { questions: [{ header: 'Pause', question: 'Please open the Machines page and pause the box. Done?', options }] };
  await assert.rejects(post('questions', other), /409 Not posted/);
  await post('questions', asked);
  assert.equal(await cards(), 1, 'the same card again posts, another refused in between');

  await post('questions', asked).catch((e) => assert.match(String(e), /not_duplicate/, 'only the twin check stands in a resend now'));

  const steps = (more: string) => ({ title: 'Pause the box', why: 'To see it stop', steps: [{ title: 'Pause', do: `On the Machines page, press Pause on its card.${more}`, see: 'Paused' }] });
  await assert.rejects(post('steps', steps('')), /409 Not posted/);
  await post('steps', steps(` [Open it](#/p/${project.id}/machines/box)`));
  assert.equal(await cards(), 2, 'with the link it posts');
});
