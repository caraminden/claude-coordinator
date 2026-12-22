// Steps cards (#2847), apart from tools/dev-seeds.ts, which lists them as `steps-card`.
import { chat, hex, minion, route, type SeedCtx } from './dev-seeds.ts';

export const stepsCardSeed = {
  about: "steps cards (#2847): one closed at Something's off, and the one that carries on from it, a step ticked and the second open",
  seed(c: SeedCtx) {
    const t = minion(c, 'Aura overlay after alt-tab', { note: 'needs a try in the game' });
    const next = minion(c, 'Release the aura overlay');
    const w = chat(c, t, 40);
    w.asked('The aura vanishes after alt-tab. Fix it.');
    w.init();
    w.said('Fixed in the test build. It needs a try in the game; the steps are on the card below.');
    const by = { by: 'Josh', at: Date.now() - 1_800_000 };
    const base = { title: 'Does the aura survive alt-tab?', why: 'It only breaks in the real game, which the test boxes cannot run.', unblocks: [next.number] };
    const list = [
      { title: 'Update Peek', do: 'Open Peek and press **Update**.', see: 'The corner says 1.4.2.', worked: by },
      { title: 'Turn the aura on', do: 'In PowerShell, with the game running:\n\n```powershell\npeek --aura demonflame --window "Path of Exile 2"\n```', see: 'A red flame around your character.' },
      { title: 'Alt-tab away and back', do: 'Leave the game for 30 seconds, then come back.', see: 'The flame is still there.' },
    ];
    w.put('question', { id: hex(), questions: [], steps: { ...base, list: [list[0], { ...list[1], off: { ...by, note: 'The flame is blue, not red.' } }, list[2]] }, settled: by });
    const e = w.put('question', { id: hex(), questions: [], steps: { ...base, changed: 'The flame reads its colour from the aura now, so it draws red.', list } });
    w.done('Asked with a steps card.');
    return route(c, t, e);
  },
};
