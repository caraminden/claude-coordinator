// The proposal and approval routes (#1715, moved out of tickets.ts): what a minion or Taskmaster asks a person for in its
// chat (a plan, a machine's notes or lending, a host tool, a release key, an approval of a tool call) and the person's
// verdict on it.
import { join } from 'node:path';
import { lines, mcpMerge, mergeTarget, plainMerge } from '../approvals.ts';
import { lendsRole, lendsToEveryone, managesMachine, ownerAsked } from '../access.ts';
import { APP_NAME } from '../appname.ts';
import { cardHref } from '../card-links.ts';
import type { Value } from '../settings-registry.ts';
import { approveSetting, type SettingCard } from '../setting-cards.ts';
import { keyFiles } from '../release-key.ts';
import { originRepo } from '../github.ts';
import { judgedFirst, planCheck } from '../judge-gate.ts';
import { lineDiff } from '../instructions.ts';
import { parseMerge, prInfo } from '../merge-card.ts';
import { judge } from '../tripwire-judge.ts';
import { tripwireConfig, turnPins } from '../turn-launch.ts';
import { tmpDirFor } from '../turn-tmp.ts';
import { callOf, saidBefore } from '../card-wait.ts';
import { kindOf } from '../taskmaster-cards.ts';
import { boxSettles } from '../command-box.ts';
import { askRules, misread } from '../scratch.ts';
import type { Machine } from '../db.ts';
import type { TurnState } from '../runner.ts';
import { turnKey } from '../turn-keys.ts';
import { claudeConfigDir } from '../sessions.ts';
import { isMinionsNote } from '../memory-files.ts';
import { type Ctx, HttpError, isRecord, json, ownWrites, readJson, str, ticketView, type Route } from '../http.ts';
import { homeApp, makeKey } from './app.ts';
import { deciding, postPlan } from '../plan-cards.ts';
import { saveInstructions, type HeldEdit } from '../instructions-save.ts';
import { APP_TEXT_BUDGET, overBudget, SCHEME_TEXT_BUDGET } from '../prompt-cost.ts';
import { jobLink } from '../show-parts.ts';
import { storedReport } from '../machine-join.ts';
import { machineNotes, patchMachine, patchRoles } from './machines.ts';
import { jobNeed, jobPatches, type LendChange, lendAfter, lendLines, lendPatch, parseLendChange } from '../machine-lend.ts';
import { type Role, ROLE_NAMES, roleCannot, runnerSeen, setupFailed } from '../machine-roles.ts';
import { addFolder, folderRejected, type FolderCard } from '../folder-asks.ts';
import { installCommand, LIVE_MANIFEST, listed, parseHostTool, readManifest, sourceName, toolLabel } from '../host-tools.ts';
import { approveHostTool } from '../host-tool-ship.ts';
import { addressee, deliverAnswer, personWrote } from './tickets.ts';
import { thrown } from '../thrown.ts';
import { decideTidy } from './memory-curator.ts';

// How long one wait for an approval card's outcome holds the request open.
const APPROVAL_POLL_MS = 25_000;

/** What still keeps each job a lending card lends from starting work for its scheme (src/machine-lend.ts jobNeed), in words. */
function jobNeeds(app: Ctx['app'], machine: Machine, change: LendChange, scheme: { id: number; name: string }, pending = false): string[] {
  const { store, machines } = app;
  const roles = store.machineRoles(machine.id);
  const view = machines.view(machine);
  const owner = store.getUser(machine.owner_id ?? -1);
  const lends = lendAfter(change, { projects: [], lend: view.lend, workspace_tools: false, always_on: false }, scheme.id);
  const needs = roles.flatMap((r) => {
    if (!change.lend_jobs?.includes(r.role)) return [];
    const run = r.setup?.run as { ok?: unknown; steps?: { text: string; state: string; scheme?: number }[] } | undefined;
    const done = run?.ok === true;
    const need = jobNeed(
      {
        role: r.role,
        on: r.on || (pending && !!change.switch_on?.includes(r.role)),
        paused: !!view.paused?.includes(r.role),
        // The proof each job has that it can start there; a computer that joined before Set up has no run to show.
        ready: { tools: machine.last_seen_at !== null, screen: done || !!view.screen, ci: done || view.runners || runnerSeen(roles), turns: !!view.worker, gpu: machines.gpuFound(machine), builds: done }[r.role],
        failed: setupFailed(r, scheme.id, () => new Map(store.listProjects().map((p) => [p.id, p.name]))),
        failure: run?.steps?.find((s) => s.state === 'fail' && (s.scheme ?? scheme.id) === scheme.id)?.text.slice(0, 200),
        ownerIn: ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], scheme.id),
        owner: owner?.name ?? null,
        lendsNothing: r.role === 'tools' && !!(view.managed || (view.lend && !view.lend.before_ticks)) && !lends.workspaces.length && !lends.server,
      },
      machine.name,
      scheme.name,
    );
    return need ? [need] : [];
  });
  return [...new Set(needs)]; // an owner outside the scheme is one need, however many jobs
}

export const proposalRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/plans',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can propose a plan in its chat',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // Claude proposes a plan: an Approve / Revise card that waits, across restarts, for a person.
      const body = await readJson(req);
      const plan = str(body.plan, 'Plan', 20_000);
      const summary = str(body.summary, 'Summary', 200);
      const to = addressee(app, ticket, body.to);
      judgedFirst(app, ticket, await planCheck(store, ticket));
      const event = postPlan(app, id, { summary, plan, ...(to ? { to } : {}) });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/machine-notes',
    who: ['minion'],
    refuse: "Only the minion itself can propose a machine's notes in its chat",
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { store } = app;
      // A minion proposes a machine's whole new notes (#617, Josh: "Minion proposes, owner approves"): a plan card
      // only the machine's owner or an admin can approve, which writes them through the Machines page's PATCH.
      const body = await readJson(req);
      const name = str(body.machine, 'Machine', 30).toLowerCase();
      const notes = machineNotes(body.notes);
      const project = store.getProject(ticket.project_id)!;
      const asker = store.turnAsker(ticket.id);
      const machine = store.listMachines().find((m) => m.name === name);
      // As a turn of this minion's gets it (src/runner.ts): lent to this scheme, and someone's own only on its owner's ask.
      if (!machine || !lendsRole(store, machine, 'tools', project, asker === null ? [] : [asker])) throw new HttpError(404, `No machine called ${name} that this minion gets`);
      if (notes === machine.notes) throw new HttpError(400, `Those are already ${name}'s notes`);
      const owner = store.getUser(machine.owner_id ?? -1)?.name ?? null;
      const event = postPlan(app, ticket.id, {
        summary: `New notes for ${name}`,
        plan: notes,
        machine: { id: machine.id, name, owner },
        old: machine.notes,
        diff: lineDiff(machine.notes, notes),
      });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id), owner });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/machine-lend',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can propose machine lending in its chat',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { store } = app;
      // propose_machine_lend (#1638): a card whose Approve saves the change through the Machines page's PATCH (src/machine-lend.ts).
      const body = await readJson(req);
      const name = str(body.machine, 'Machine', 30).toLowerCase();
      let change;
      try {
        change = parseLendChange(body);
      } catch (err) {
        throw new HttpError(400, thrown(err).message!);
      }
      const why = body.why === undefined ? '' : str(body.why, 'Why', 500);
      const project = store.getProject(ticket.project_id)!;
      // Any machine by name, lent here or not: asking for one not lent yet is the point. Approving is who can save it on the page.
      // Someone else's machine stays out of sight (#306): only the turn's asker's own, and those whose owner lent their tools to everyone.
      // One job of theirs lent to everyone shows its name to a card for jobs alone, never its folders.
      const jobsOnly = Object.keys(change).length > 0 && Object.keys(change).every((k) => k === 'lend_jobs' || k === 'take_jobs');
      const asker = store.turnAsker(ticket.id);
      const seen = store.listMachines().filter((m) => (asker !== null && m.owner_id === asker) || lendsToEveryone(store, m, 'tools') || (jobsOnly && [...(change.lend_jobs ?? []), ...(change.take_jobs ?? [])].some((r) => lendsToEveryone(store, m, r))));
      const machine = seen.find((m) => m.name === name);
      const view = machine && app.machines.view(machine);
      // A CI runner host lends runner tokens and nothing else, so CI runners is the one job to ask of it (#3107).
      const ciOnly = jobsOnly && [...(change.lend_jobs ?? []), ...(change.take_jobs ?? [])].every((r) => r === 'ci');
      if (!machine || !view || (view.runners && !ciOnly)) {
        const names = seen.filter((m) => !app.machines.view(m).runners).map((m) => (m.vm_of != null ? `${m.name} (a VM on ${store.getMachine(m.vm_of)?.name ?? 'another machine'})` : m.name));
        throw new HttpError(404, machine ? `${name} is a CI runner host: it lends no tools, only CI runners (lend_jobs: ['ci'])` : `No machine called ${name}; there are ${names.join(', ') || 'none'}`);
      }
      // An online agent says what it has, so a typo is caught here, not after a person approves it. Offline, nobody knows.
      // A VM (Build 10 H4) is changed from its host's card.
      const job = change.lend_jobs?.[0] ?? change.take_jobs?.[0];
      const page = job ? jobLink(project.id, name, job) : `#/p/${project.id}/machines/${(machine.vm_of != null && store.getMachine(machine.vm_of)?.name) || name}`;
      if (view.managed === false && (change.tick || change.untick || change.server !== undefined)) {
        throw new HttpError(400, `${name}'s agent is from before ticks: it lends what its own command line says. Propose workspace_tools instead, or ask its owner to reinstall it from [${name} on the Machines page](${page})`);
      }
      if (view.managed) {
        const missing = (change.tick ?? []).filter((w) => !view.workspaces.some((f) => f.name === w));
        if (missing.length) throw new HttpError(400, `${name} has no workspace called ${missing.join(', ')}; it has ${view.workspaces.map((w) => w.name).join(', ') || 'none'}`);
        if (change.server && !view.found.some((f) => f.name === change.server)) throw new HttpError(400, `${name} has no MCP server called ${change.server}; it found ${view.found.map((f) => f.name).join(', ') || 'none'}`);
      }
      const roles = store.machineRoles(machine.id);
      const owner = store.getUser(machine.owner_id ?? -1)?.name ?? null;
      if (change.lend_jobs?.length && app.machineCopies?.removing(machine.id)) throw new HttpError(409, `${name} is being removed: nothing new starts there`);
      for (const role of change.lend_jobs ?? []) {
        // What the computer is rules it out, so no press could make it work: no card.
        const cannot = roles.find((r) => r.role === role)?.on ? null : roleCannot(storedReport(machine), role, app.machines.gpuFound(machine));
        if (cannot) throw new HttpError(409, `${ROLE_NAMES[role]} can't go on for ${name}: ${cannot}`);
      }
      // Cara, 2026-12-29: "a button to just do it": Approve switches on a job that is off too, and the card says so. A paused one stays paused.
      const off = roles.filter((r) => change.lend_jobs?.includes(r.role) && !r.on && !view.paused?.includes(r.role)).map((r) => r.role);
      if (off.length) change.switch_on = off;
      const now = { projects: view.projects, lend: view.lend, workspace_tools: view.workspace_tools, always_on: view.always_on, managed: view.managed, roles, owner };
      const scheme = { id: project.id, name: project.name };
      const lines = lendLines(change, now, scheme, name);
      const needs = jobNeeds(app, machine, change, scheme, true);
      if (!lines.length) throw new HttpError(400, `Nothing to change: ${name} already ${Object.keys(change).length ? 'has all of that' : 'is as it is; name what should change'}${needs.length ? `. ${needs.join(' ')} Link the person to [${name} on the Machines page](${page})` : ''}`);
      // A card for jobs alone changes no folder, so it doesn't list them.
      const after = jobsOnly ? undefined : lendAfter(change, now, project.id);
      const names = (r: Role[] | undefined) => (r ?? []).filter((x) => jobPatches(change, roles, project.id).some((p) => p.role === x)).map((x) => ROLE_NAMES[x]);
      const [lent, taken] = [names(change.lend_jobs), names(change.take_jobs)];
      const was = view.projects.includes(project.id);
      const event = postPlan(app, ticket.id, {
        summary:
          jobsOnly && !(lent.length && taken.length)
            ? `${lent.length ? 'Lend' : 'Take'} ${[...lent, ...taken].join(' and ')} on ${name} ${lent.length ? 'to' : 'from'} ${project.name}`
            : change.here === false && was
              ? `Take ${name} from ${project.name}`
              : change.here && !was
                ? `Lend ${name} to ${project.name}`
                : `Change what ${name} lends`,
        plan: [
          ...lines,
          ...needs.flatMap((n) => ['', `Still needed: ${n}`]),
          ...(after ? ['', view.managed === false ? 'It goes on lending what its own command line says.' : `After this it lends: ${after.server ? `the ${after.server} MCP server; ` : ''}${after.workspaces.length ? `workspaces ${after.workspaces.join(', ')}` : 'no workspaces'}.`] : []),
          ...(why ? ['', `Why: ${why}`] : []),
          '',
          `[${name} on the Machines page](${page})`,
        ].join('\n'),
        machineLend: { id: machine.id, name, owner, scheme, change, lines, ...(needs.length ? { needs } : {}), ...(after ? { after } : {}), why, page },
      });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id), owner, page, needs });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/host-tool',
    who: ['minion'],
    refuse: 'Only the minion itself can propose a host tool in its chat',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      // propose_host_tool (#1147; Josh, 2026-11-19): a card showing the exact install; only a member of the Citadel scheme approves it.
      let tool;
      try {
        tool = parseHostTool(await readJson(req));
      } catch (err) {
        throw new HttpError(400, thrown(err).message!);
      }
      if (listed(readManifest(LIVE_MANIFEST), tool)) throw new HttpError(400, `${toolLabel(tool)} is on the server already: it's in the host tools list`);
      const command = installCommand(tool);
      const byHand = tool.source === 'pacman';
      const event = postPlan(app, ticket.id, {
        summary: `Install ${toolLabel(tool)} on the server`,
        plan: `${tool.why}\n\n${byHand ? 'A person runs, by hand (the server has no root)' : 'Approve runs, on the server'}:\n\n\`\`\`\n${command}\n\`\`\`\n\n${byHand ? `pacman takes no version: it installs the repo's current one, and the list's check flags it unless that is ${tool.version}. ` : ''}From ${sourceName(tool.source)}. It is listed in the host tools list, which a rebuild of the server installs from.`,
        hostTool: { ...tool, command },
      });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/release-key',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can ask for a release key in its chat',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      // make_release_key (#837; Cara, 2026-11-17, "Both"): a card a member approves, which makes the key on the server.
      // Neither the key nor its password goes through the chat; the card only names where they are.
      const c = await homeApp(app, ticket.project_id, str((await readJson(req))?.contraption, 'contraption', 100));
      const { jks, pass } = keyFiles(app.apkBuilds.keyDir, c.name);
      const event = postPlan(app, ticket.id, {
        summary: `Make ${c.title}'s release key`,
        plan: `Approve makes ${c.title}'s Android signing key on the server: \`${jks}\`, with a random password in \`${pass}\` beside it, both readable only by ${APP_NAME}. Neither goes in a repo or a chat. It signs every APK from now on, so it is never replaced, and it goes off-box with the nightly backup. Its first APK builds once it's made.`,
        releaseKey: { app: c.name, title: c.title },
      });
      return json(res, 201, { id: JSON.parse(event.data).id, href: cardHref(ticket, event.id) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/verdict',
    who: ['person'],
    refuse: 'Only people approve plans',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // A person approves a plan card (the go) or sends it back with notes; never the minion or the Taskmaster.
      const body = await readJson(req);
      if (body.verdict !== 'approve' && body.verdict !== 'revise' && body.verdict !== 'reject') throw new HttpError(400, 'verdict must be approve, revise or reject');
      const event = store.eventsOfKinds(id, ['plan']).find((e) => JSON.parse(e.data).id === body.planId);
      if (!event) throw new HttpError(404, 'No such plan');
      const card = JSON.parse(event.data);
      // A held instructions edit (#1162): Save anyway, Work it in (notes optional) or Cancel edit; only it has a reject of its own.
      const ins = card.instructions as HeldEdit | undefined;
      if (body.verdict === 'reject' && !ins) throw new HttpError(400, 'verdict must be approve or revise');
      // A machine's notes card (#617) or a release key card (#837): a reason to reject is optional, and a reject is final.
      // A host tool card (#1147) too.
      // A machine lending card (#1638) too, and a memory tidy card (#1803).
      // A folder card (#2599) too: its owner's Approve clones the scheme's repo onto their PC.
      const fixed = card.machine || card.releaseKey || card.hostTool || card.machineLend || card.memory || card.folderAdd || card.setting;
      const st = card.setting as SettingCard | undefined;
      const ml = card.machineLend;
      const fa = card.folderAdd as FolderCard | undefined;
      const notes = body.verdict === 'approve' ? null : (fixed || ins) && !String(body.notes ?? '').trim() ? '' : str(body.notes, 'Notes', 10_000);
      if (card.status === 'withdrawn') throw new HttpError(409, 'Its minion withdrew this card: nothing to answer');
      if (card.status === 'dismissed') throw new HttpError(409, `${card.by} dismissed this card`);
      if (card.status === 'settled') throw new HttpError(409, 'Nothing to answer: the folder is there now');
      if (card.status === 'superseded')
        throw new HttpError(
          409,
          st
            ? `A newer ask for ${st.label} replaced this one`
            : card.machine
              ? `A newer proposal for ${card.machine.name}'s notes replaced this one`
              : ml
                ? `A newer proposal for ${ml.name}'s lending replaced this one`
                : fa
                  ? `A newer card for ${fa.scheme.name}'s folder on ${fa.name} replaced this one`
                  : card.releaseKey
                    ? 'A newer card for this key replaced this one'
                    : card.hostTool
                      ? `A newer proposal for ${card.hostTool.package} replaced this one`
                      : 'A newer plan replaced this one',
        );
      if (ins && card.status !== 'pending') throw new HttpError(409, `${card.by} already ${card.status === 'approved' ? 'saved' : card.status === 'rejected' ? 'cancelled' : 'sent back'} this edit`);
      if (card.status !== 'pending')
        throw new HttpError(
          409,
          fixed
            ? `${card.by} already ${card.status === 'approved' ? 'approved' : 'rejected'} ${st ? 'this change' : card.machine ? 'these notes' : ml ? 'this change' : fa ? 'this clone' : card.hostTool ? 'this tool' : card.memory ? 'this memory tidy' : 'this key'}`
            : `${card.by} already ${card.status === 'approved' ? 'approved this plan' : 'asked for changes'}`,
        );
      // One answer per card: the key, the notes and the install each take time (keytool, a write) before the card says "approved",
      // so a second click in that gap would run them again after the first one's answer. Held until the card's new status is readable.
      if (deciding.has(event.id)) throw new HttpError(409, `${card.by}'s card is being answered right now`);
      deciding.add(event.id);
      try {
        let settingSaid = '';
        let saved: Value | undefined;
        if (st) {
          // One person's own setting: theirs alone to answer (#3111).
          if (st.scope === 'Your own' && card.to && card.to !== session.name) throw new HttpError(403, `Only ${card.to} can answer this: it's their own setting`);
          const done = notes === null ? await approveSetting(app, session, st, body.value, body.was) : null;
          if (done && 'newer' in done) {
            // Changed since the card showed it: nothing saved, and the card asks again with what it is now.
            store.setEventData(event.id, { ...card, setting: done.newer });
            runner.emit(id, 'plan_result', { id: card.id, status: 'pending', setting: done.newer });
            throw new HttpError(409, `${done.now === null ? `What ${st.label} also changes is not what the card said` : `Someone changed ${st.label} to ${done.now} since this was asked`}. Nothing was saved: the card shows it now, so look again`);
          }
          settingSaid = done?.said ?? '';
          saved = done?.saved;
        }
        if (card.machine && notes === null) {
          const machine = store.getMachine(card.machine.id);
          if (!machine) throw new HttpError(409, `${card.machine.name} was removed`);
          if (!managesMachine(session, machine)) throw new HttpError(403, `Only ${card.machine.owner ? `${card.machine.owner}, who owns ${card.machine.name},` : 'an admin'}${card.machine.owner ? ' or an admin' : ''} can approve its notes`);
          // Approve writes what the card showed, or nothing: notes changed since (on the Machines page) aren't overwritten unseen.
          if (machine.name !== card.machine.name || machine.notes !== card.old) throw new HttpError(409, `${card.machine.name}'s notes changed since this was proposed; ask the minion to propose them again`);
          await patchMachine(app, session, machine, { notes: card.plan });
        }
        if (fa && notes === null) {
          const machine = store.getMachine(fa.id);
          if (!machine || machine.name !== fa.name) throw new HttpError(409, `${fa.name} was removed or renamed`);
          // As the page's clone (routes/machine-folders.ts): only its owner, since it's their computer and their GitHub login.
          if (machine.owner_id !== session.uid) throw new HttpError(403, `Only ${fa.owner ?? 'its owner'} clones onto ${fa.name}: it's their computer`);
          if (!app.machines.isOnline(machine.id)) throw new HttpError(409, `${fa.name} is offline: approve once it's back`);
          if (!app.machines.view(machine).tasks_here) throw new HttpError(409, `${fa.name}'s agent is too old to add a folder's tasks: update it, then approve`);
          if (app.machines.folderEdits.clones.get(machine.id)?.state === 'cloning') throw new HttpError(409, `${fa.name} is already cloning a repo: approve once it's done`);
        }
        let lendResult = '';
        let lendNeeds: string[] = [];
        if (ml && notes === null) {
          const machine = store.getMachine(ml.id);
          if (!machine || machine.name !== ml.name) throw new HttpError(409, `${ml.name} was removed or renamed; ask for it again`);
          // Who can save it on the Machines page (Cara, 2026-11-22, "Who can save the page"): an admin, or its owner for their own.
          if (!managesMachine(session, machine)) throw new HttpError(403, `Only ${ml.owner ? `${ml.owner}, who owns ${ml.name},` : 'an admin'}${ml.owner ? ' or an admin' : ''} can change what it lends`);
          const v = app.machines.view(machine);
          const patch = lendPatch(ml.change, { projects: v.projects, lend: v.lend, workspace_tools: v.workspace_tools, always_on: v.always_on, managed: v.managed }, ml.scheme.id);
          // One paused since the card was posted stays paused: its Pause is the newer word.
          const lent: LendChange = { ...ml.change, switch_on: (ml.change as LendChange).switch_on?.filter((r) => !v.paused?.includes(r)) };
          const jobs = jobPatches(lent, store.machineRoles(machine.id), ml.scheme.id);
          if ((patch.projects?.includes(ml.scheme.id) || jobs.some((j) => j.projects?.includes(ml.scheme.id))) && !store.canSee(session, ml.scheme.id)) throw new HttpError(403, `You aren't in ${ml.scheme.name}, so you can't lend ${ml.name} to it`);
          // Refused before anything is saved, as the page's switch refuses it.
          if (jobs.some((j) => j.on && j.role === 'turns') && machine.owner_id !== session.uid) throw new HttpError(403, `Only ${ml.owner ?? 'its owner'} can switch Minion turns on: it's their computer and their Claude login`);
          // The same save as the page's: the agent is told the ticks, and sessions on what is no longer lent end.
          if (Object.keys(patch).length) await patchMachine(app, session, machine, patch);
          // As its scheme chips do, one job at a time, each on its list as it is once the save above is in.
          for (const { role } of jobs) for (const p of jobPatches(lent, store.machineRoles(machine.id), ml.scheme.id)) if (p.role === role) await patchRoles(app, session, machine, p);
          lendNeeds = jobNeeds(app, store.getMachine(machine.id)!, ml.change, ml.scheme);
          lendResult = Object.keys(patch).length || jobs.length ? '' : ' (it already had all of that: someone saved it on the Machines page meanwhile)';
        }
        // A memory tidy card (#1803): Approve wakes the run, which applies it all with apply_memory through the page's own
        // decideTidy; Reject turns it down here. Either way only while the tidy is open: one ticked on the page is decided.
        if (card.memory) {
          const p = store.memoryProposals.get(card.memory.proposal);
          if (p && p.status !== 'open') {
            // The tidy was decided but its card never was (a kill between the two, 2ME7): settle the card now, so its buttons go.
            const settled = { status: p.status === 'applied' ? 'approved' : p.status === 'superseded' ? 'superseded' : 'rejected', by: p.decided_by ?? 'Citadel', at: Date.now() };
            store.setEventData(event.id, { ...card, ...settled });
            runner.emit(id, 'plan_result', { id: card.id, ...settled });
          }
          if (!p || p.status !== 'open') throw new HttpError(409, !p ? 'That memory tidy is gone' : p.status === 'superseded' ? 'A newer tidy replaced this one' : `${p.decided_by} already ${p.status === 'applied' ? 'applied' : 'turned down'} this tidy on the Memory page`);
          if (notes !== null) decideTidy(app, store.getProject(p.project_id)!, p, [], session.name);
        }
        // A host tool installs software on the server every scheme's turns share: a member of the Citadel scheme approves it (Josh, 2026-11-19).
        if (card.hostTool && notes === null && !session.admin) throw new HttpError(403, `Only a member of the ${APP_NAME} scheme can approve installing software on the server`);
        if (ins && notes === null) {
          // Save anyway writes what the card showed, or nothing: a Settings save since then isn't overwritten unseen.
          if (ins.scope === 'citadel' && !session.admin) throw new HttpError(403, `Only a ${APP_NAME} admin or a member of the ${APP_NAME} scheme can save the ${APP_NAME}-wide text`);
          const now = ins.scope === 'citadel' ? store.appInstructions().text : store.getProject(ins.project)?.instructions;
          if (now !== ins.old) throw new HttpError(409, 'The instructions changed since this edit was held; ask the minion to make it again');
          await saveInstructions(app, id, ins, `${ins.by}, saved by ${session.name}`);
        }
        // A release key card (#837): any member of the app's home scheme makes the key, as the Releases page's button does.
        if (card.releaseKey && notes === null) await makeKey(app, session, card.releaseKey.app);
        const result = { status: body.verdict === 'approve' ? 'approved' : fixed || body.verdict === 'reject' ? 'rejected' : 'revising', by: session.name, at: Date.now(), ...(saved !== undefined ? { saved } : {}) };
        store.setEventData(event.id, { ...card, ...result });
        runner.emit(id, 'plan_result', { id: card.id, ...result });
        runner.echoOverlordAnswer(ticket, session.name, `${card.summary}\n→ ${notes === null ? (ins ? 'Saved anyway' : settingSaid || 'Approved') : body.verdict === 'reject' ? `Cancelled${notes ? `: ${notes}` : ''}` : `Sent back${notes ? `: ${notes}` : ''}`}`, undefined, session.uid);
        deliverAnswer(
          app,
          id,
          session.name,
          ins
            ? notes === null
              ? `Saved anyway: your instructions edit is saved as it was, beside what already said it.${overBudget(ins.text.length, ins.scope === 'citadel' ? APP_TEXT_BUDGET : SCHEME_TEXT_BUDGET)}`
              : body.verdict === 'reject'
                ? `Cancelled: your instructions edit is dropped and nothing was saved. Don't make it again unless asked.${notes ? `\n\n${notes}` : ''}`
                : `Work it in: nothing was saved. Put your change where the card shows it is already said, or reword it to point there in a few words, then call edit_instructions again.${notes ? `\n\n${notes}` : ''}`
            : card.hostTool
              ? notes === null
                ? card.hostTool.source === 'pacman'
                  ? `Approved: ${toolLabel(card.hostTool)} goes in the host tools list. You get a message saying who runs the install.`
                  : `Approved: ${toolLabel(card.hostTool)} is installing on the server now (\`${card.hostTool.command}\`). You get a message once it's in. Keep working on what doesn't depend on it.`
                : `Rejected installing ${toolLabel(card.hostTool)}; nothing was installed.${notes ? `\n\n${notes}` : ''}`
              : card.releaseKey
                ? notes === null
                  ? `Approved: ${card.releaseKey.title}'s release key is made on the server, and its APK is building now. The key and its password stay out of chats and repos.`
                  : `Rejected the release key card for ${card.releaseKey.title}; no key was made.${notes ? `\n\n${notes}` : ''}`
                : fa
                  ? notes === null
                    ? `Approved: ${fa.name} is cloning ${fa.repo} now and adds its tasks. You get a message here when the folder is ready (a big repo can take minutes): do what doesn't need Windows meanwhile, or end your turn.`
                    : `${session.name} turned down cloning ${fa.scheme.name} onto ${fa.name}, so the Windows tools have no folder of this scheme's there.${notes ? `\n\n${notes}` : ''} Ask the Taskmaster if you still need it.`
                  : ml
                    ? notes === null
                      ? `Approved: ${ml.name}'s lending is saved as the card showed${lendResult}. Its agent has it now, and minion turns that start from now get it: a minion that needs it ends its turn and carries on in the next.${lendNeeds.length ? `\n\nStill needed before work starts there: ${lendNeeds.join(' ')} Link the person to [${ml.name} on the Machines page](${ml.page}).` : ''}`
                      : `Rejected your proposed lending for ${ml.name}; nothing changed.${notes ? `\n\n${notes}` : ''}`
                    : st
                      ? notes === null
                        ? settingSaid
                        : `${session.name} turned down changing ${st.label}; nothing changed. Don't ask again unless something new comes up.${notes ? `\n\n${notes}` : ''}`
                      : card.memory
                        ? notes === null
                          ? `Approved: ${session.name} approved your memory tidy (${card.memory.counts}). Call apply_memory now: it applies every change on the card, deletes too, and says what changed. Then report that in a few lines and close yourself with close_self.`
                          : `${session.name} turned the memory tidy down; nothing on its card was applied.${notes ? `\n\n${notes}` : ''} Close yourself with close_self.`
                        : card.machine
                          ? notes === null
                            ? `Approved: ${card.machine.name}'s new notes are saved, and turns read them from their next start.`
                            : `Rejected your proposed notes for ${card.machine.name}; they are unchanged.${notes ? `\n\n${notes}` : ''}`
                          : notes === null
                            ? `Plan approved: build it this way. ("${card.summary}")`
                            : `Revise the plan ("${card.summary}") before building:\n\n${notes}\n\nPost the revised plan with propose_plan, and write no code until it is approved.`,
          { plan: { planId: card.id, verdict: body.verdict } },
        );
        // After the answer, so its message comes first; it runs behind the click (an install can take minutes).
        if (card.hostTool && notes === null) void approveHostTool(app, id, card.hostTool, session.name);
        if (fa) {
          if (notes === null) void addFolder(app, fa);
          else folderRejected(app, fa, session.name);
        }
        personWrote(ctx);
        return json(res, 202, ticketView(app, id));
      } finally {
        await ownWrites();
        deciding.delete(event.id);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/approvals',
    who: ['self'],
    refuse: 'Only the minion itself can ask for approval in its chat',
    async handler(ctx) {
      const { req, res, ticket, app } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // Claude Code asks before a tool call (a tripwire ask or an approval rule): an Approve / Deny card, or a refusal.
      if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
      const body = await readJson(req);
      const tool = str(body.tool_name, 'Tool name', 300);
      const input = isRecord(body.input) ? body.input : {};
      const use = typeof body.tool_use_id === 'string' ? body.tool_use_id.slice(0, 200) : undefined;
      const project = store.getProject(ticket.project_id)!;
      // A Taskmaster's access rules left this call open, so it gets a card (#2762) unless its box (#3028) or a note's folder (#3059) settles it below; a typed go covers minions' merges only.
      const taskmaster = ticket.kind === 'coordinator';
      const rules = taskmaster || lines(project.approval_rules).length > 0;
      const goes = !taskmaster && rules && runner.approvals.hasGo(project.id);
      // A merge's card shows the PR, looked up once now as the turn's own GitHub login.
      const merge = rules && tool === 'Bash' && typeof input.command === 'string' ? parseMerge(input.command) : null;
      const env = merge && runner.turnGithubEnv(id);
      const pr = merge && env ? await prInfo(merge, ticket.cwd, env) : null;
      // With a person's typed go standing in the scheme (#201, #260), a plain merge's PR decides whether it skips the card.
      const goCall = goes ? (tool === 'Bash' ? (plainMerge(String(input.command), merge) ? merge : null) : mcpMerge(tool, input)) : null;
      const goEnv = goCall && goCall !== merge ? runner.turnGithubEnv(id) : null;
      const goPr = goCall === merge ? pr : goCall && goEnv ? await prInfo(goCall, ticket.cwd, goEnv) : null;
      // A merge in another shape (chained, a cd, no --repo) may be its PR's: then it's sent back once with the plain command (#209).
      const near = goes && !goCall && merge && env && !merge.admin && merge.method !== 'rebase' ? merge : null;
      const schemeRepo = (goCall || near) && project.repo_dir ? await originRepo(project.repo_dir) : null;
      const target = goCall ? mergeTarget(goPr, schemeRepo) : null;
      // The card's lookup skips a moved shell's PR; a refusal runs nothing, so the worktree's answer does here.
      const nearPr = near ? (pr ?? (near.moved && !near.repo ? await prInfo({ ...near, moved: false }, ticket.cwd, env!) : null)) : null;
      const nearTarget = near ? mergeTarget(nearPr, schemeRepo) : null;
      const retry = nearTarget && { target: nearTarget, command: `gh pr merge ${nearTarget.number} --repo ${schemeRepo} ${near!.method === 'merge' ? '--merge' : '--squash'}${near!.auto ? ' --auto' : ''}` };
      if ((merge || goCall) && !runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
      // Judged with the turn's TMPDIR (src/turn-launch.ts), as its hook judged it, not the server's own.
      const cfg = { ...tripwireConfig(project.id, claudeConfigDir(process.env), !taskmaster, [], taskmaster ? [turnPins().dataDir] : []), env: { ...process.env, TMPDIR: tmpDirFor(runner.tmpRoot(project.id), id) } };
      // The tripwire's verdict reads the disk and runs git: a worker works it out, so the server's thread never waits on it (#2151).
      const judged = await judge({ tool_name: tool, tool_input: input, cwd: ticket.cwd }, cfg);
      if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
      if ('failed' in judged) return json(res, 200, { refused: `The tripwire couldn't check this call (${judged.failed}), so it was not run. Try it once more; if it fails again, hand the commands to a person.` });
      // Claude Code's own caution on a script it misread, with nothing in it that removes anything: it runs, with no card (#2855).
      if (!taskmaster && !judged.verdict && tool === 'Bash' && !merge && misread(String(input.command), lines(project.approval_rules))) {
        const turn = store.getSetting<TurnState>(turnKey(id));
        const settings = [join(ticket.cwd, '.claude/settings.json'), join(ticket.cwd, '.claude/settings.local.json'), join(turn?.configDir ?? claudeConfigDir(process.env), 'settings.json')];
        const own = turn?.dir ? await askRules([join(turn.dir, 'settings.json'), ...settings]) : null;
        if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
        if (own && misread(String(input.command), own)) return json(res, 200, { allowed: true });
      }
      // The same caution on a Taskmaster's command, which its turn's box holds whatever Claude Code took it for (#3028).
      if (taskmaster && !judged.verdict && tool === 'Bash' && !merge) {
        const turn = store.getSetting<TurnState>(turnKey(id));
        const settled = !!turn?.dir && (await boxSettles(String(input.command), turn.dir, turn.configDir ?? claudeConfigDir(process.env), lines(project.approval_rules)));
        if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
        if (settled) return json(res, 200, { allowed: true });
      }
      // Claude Code asks about any edit under ~/.claude but its auto-memory folder's, whatever the rules allow (real runs, 2.1.335 to
      // 2.1.358): a Taskmaster's note for its scheme's minions is one, and only this answer lifts it (#3059).
      if (taskmaster && !judged.verdict && (tool === 'Write' || tool === 'Edit') && project.repo_dir) {
        const note = await isMinionsNote(input.file_path, claudeConfigDir(process.env), project.repo_dir);
        const turn = store.getSetting<TurnState>(turnKey(id));
        const asks = note && turn?.dir ? await askRules([join(turn.dir, 'settings.json'), join(turn.configDir ?? claudeConfigDir(process.env), 'settings.json')]) : null;
        if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
        if (asks && ![...lines(project.approval_rules), ...asks].some((r) => /^(Edit|Write|\*)/.test(r))) return json(res, 200, { allowed: true });
      }
      // What it wrote ahead of this call, for the card's why (#3058): before `settled`, so nothing waits between that and the card.
      const said = judged.verdict || !use ? undefined : await saidBefore(() => runner.turns.get(id)?.calls, use);
      if (!runner.isRunning(id)) throw new HttpError(409, 'The minion is not mid-turn');
      const always = taskmaster && tool === 'Bash' && !merge ? kindOf(input.command, project.approval_rules, project.repo_dir) : taskmaster ? null : undefined;
      const shown = merge ? { ...merge, pr } : undefined;
      if (taskmaster && !judged.verdict) {
        // Before the saved kinds: an Allow always on a late card has a message on its way that runs the call.
        const now = runner.taskmasterCards.settled(ticket, callOf({ id: '', tool, input, merge: shown }, ticket.cwd), always ?? null);
        if (now) return json(res, 200, now);
      }
      const r = runner.approvals.ask(id, tool, input, ticket.cwd, cfg, rules, shown, target, retry, use, judged, always, said);
      return json(res, 'id' in r ? 201 : 200, r);
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket/approvals',
    who: ['self'],
    refuse: 'Only the minion itself can wait on its approvals',
    async handler(ctx) {
      const { res, url, app, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // The thread's MCP server waits here for the card's outcome, half a minute at a time.
      const card = url.searchParams.get('id') ?? '';
      if (ticket.kind === 'coordinator') return json(res, 200, await runner.taskmasterCards.wait(ticket, card, APPROVAL_POLL_MS));
      return json(res, 200, await runner.approvals.wait(id, card, APPROVAL_POLL_MS));
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/approve',
    who: ['person'],
    refuse: 'Only people approve tool calls',
    async handler(ctx) {
      const { req, res, session, app, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // Only a signed-in person's click settles a card; the coordinator and threads cannot.
      const body = await readJson(req);
      if (typeof body.allow !== 'boolean') throw new HttpError(400, 'allow must be true or false');
      const approvalId = String(body.approvalId ?? '');
      const before = runner.approvals.get(id, approvalId);
      if (before.state === 'expired') throw new HttpError(409, 'This request expired; the turn that asked has ended');
      if (before.state !== 'pending') throw new HttpError(409, `${before.by} already ${before.state === 'allowed' ? 'approved' : 'denied'} this`);
      if (body.allow && runner.approvals.isTripwire(approvalId) && !session.admin) throw new HttpError(403, 'Only an admin can approve a tripwire card');
      const always = body.always === true ? runner.approvals.cards(id).find((c) => c.id === approvalId)?.always || undefined : undefined;
      if (body.always === true && (!body.allow || !always)) throw new HttpError(400, 'This card has no kind of command to always allow');
      runner.startNow.touch(id, session.uid);
      if (always) runner.taskmasterCards.allow(ticket.project_id, always, session.name);
      return json(res, 200, runner.approvals.decide(id, approvalId, body.allow, session.name, always));
    },
  },
];
