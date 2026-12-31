// A new token on the Machines page (newMachineToken) must also drop CI's Set up cached install lines, as it does the
// worker row's link: otherwise Set up keeps showing the revoked token until a reload.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// The card builds DOM through h(); a bare element that keeps its text is all this test reads.
class FakeNode {
  tag = '';
  text: string[] = [];
  className = '';
  append(...kids: unknown[]) {
    for (const k of kids) this.text.push(k instanceof FakeNode ? k.textContent : String(k));
  }
  setAttribute() {}
  addEventListener() {}
  get textContent(): string {
    return this.text.join(' ');
  }
}
Object.assign(globalThis, { Node: FakeNode, document: { createElement: () => new FakeNode(), createElementNS: () => new FakeNode(), addEventListener() {}, querySelector: () => null, getElementById: () => null } });
const { forgetRunnerInstall, runnerInstall } = await import('../public/role-setup-card.js');
const { installPart } = await import('../public/machine-worker-row.js');

test('forgetRunnerInstall: the next Set up asks again, not from the cache the old token sits in', async () => {
  let asked = 0;
  // Every answer is a refusal so the card draws plain text (a ready card renders markdown, which needs a real DOM); the
  // cache holds a refusal exactly as it holds a token, and forgetRunnerInstall clears either.
  mock.method(globalThis, 'fetch', async () => (asked++, new Response(JSON.stringify({ error: `answer ${asked}` }), { status: 400, headers: { 'content-type': 'application/json' } })));
  const m = { id: 7, report: { os: 'linux' } } as Parameters<typeof runnerInstall>[0];
  const tick = () => new Promise((r) => setTimeout(r, 20)); // timing-ok: lets the stubbed fetch settle
  runnerInstall(m, () => {});
  await tick();
  assert.equal(asked, 1);
  runnerInstall(m, () => {});
  assert.equal(asked, 1, 'cached: no second ask');
  forgetRunnerInstall(7);
  runnerInstall(m, () => {});
  await tick();
  assert.equal(asked, 2, 'forgotten: asked again');
});

test('the New token advice shows only when the agent cannot install the worker itself (#3172)', () => {
  const text = (online: boolean, agent: number) => {
    const el = installPart({ id: 8, online, token_showable: false, report: { os: 'windows', agent }, worker: { host: null } } as Parameters<typeof installPart>[0], () => {});
    return el?.textContent ?? '';
  };
  assert.equal(text(true, 4), 'Nothing to run on that PC: its agent installs the worker when you press Set up.');
  assert.match(text(true, 3), /Press "New token"/);
  assert.match(text(false, 11), /Press "New token"/);
});
