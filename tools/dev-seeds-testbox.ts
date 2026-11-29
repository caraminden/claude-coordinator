// The Machines page's Windows test box seed (friends' PCs F10), apart from tools/dev-seeds.ts, which lists it as `test-box`.
import { hashToken } from '../src/machines.ts';
import { seedOwner, type SeedCtx } from './dev-seeds.ts';

const hex = () => Math.random().toString(16).slice(2, 14).padEnd(12, '0');

export const testBoxSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: "the Windows test box option on PCs' cards (friends' PCs F10): a Pro PC with its box ticked, a Home PC greyed with the reason, and a Pro PC not ticked; each PC's token is ccm_<id>_ then 43 a's, so POST api/machines/test-box with it to set what its task says (needs-iso, running, saved)",
  seed(c) {
    const owner = seedOwner(c);
    const report = (host: string, os_name: string) => JSON.stringify({ host, os: 'windows', os_name, wsl: { present: true, version: '2.6.1' }, in_wsl: false, threads: 16, memory_gb: 32, disk_free_gb: 412, gpu: null, screen: true, admin: false, hyperv: { present: true, vms: [] }, agent: 9 });
    for (const [name, os] of [
      ['sams-pc', 'Windows 11 Pro'],
      ['mias-laptop', 'Windows 11 Home'],
      ['jos-desk', 'Windows 11 Pro'],
    ]) {
      const m = c.store.createMachine(`${name}-${hex().slice(0, 4)}`, hex(), c.who, owner);
      c.store.updateMachine(m.id, { report: report(name.toUpperCase(), os), token_hash: hashToken(`ccm_${m.id}_${'a'.repeat(43)}`) });
      c.store.setMachineRole(m.id, 'ci', { on: true, projects: [c.project.id] });
      if (name !== 'sams-pc') continue;
      const box = c.store.createMachine(`${m.name}-box`, '', c.who, owner);
      c.store.linkMachineVm(box.id, m.id);
      for (const role of ['screen', 'ci'] as const) c.store.setMachineRole(box.id, role, { on: true, projects: [c.project.id] });
      c.store.setSetting(`test_box:${m.id}`, { on: true, box: box.id, by: c.who, at: Date.now() });
    }
    return `#/p/${c.project.id}/machines`;
  },
};
