// The admin switches for every scheme's Claude Code cloud use on the Settings page: cloud sessions (#2193) and cloud
// helpers (#2200), both off by default.
import { api, h } from './base.js';
import { settingsHelp } from './settings.js';
import { optimistic } from './ui/optimistic.js';

/**
 * An admin switch for every scheme, off by default: cloud sessions (#2193) or cloud helpers (#2200), each a boolean in
 * api/app/settings. The switch and its words are one button, so the whole line is the tap target.
 * @param {{ field: 'cloud_sessions' | 'cloud_helpers' | 'sched_outside' | 'sched_perigee', id: string, part: string, title: string, label: string, help: [string, string], on: string, off: string }} c
 */
function cloudSwitchField(c) {
  const state = h('span', {}, 'Loading…');
  /** @type {boolean | null} */
  let on = null;
  const flip = h('button', { type: 'button', class: 'cloud-flip', role: 'switch', 'aria-checked': 'false', 'aria-label': `${c.title} for every scheme`, disabled: true }, h('span', { class: 'rules-switch', 'aria-hidden': 'true' }), state);
  const show = (/** @type {boolean} */ v) => {
    on = v;
    flip.setAttribute('aria-checked', String(v));
    flip.disabled = false;
    state.textContent = v ? c.on : c.off;
  };
  flip.onclick = () => {
    const was = !!on;
    optimistic({
      key: c.id,
      sets: c.id,
      apply: () => show(!was),
      send: () => api('api/app/settings', { method: 'PUT', body: { [c.field]: !was } }),
      undo: () => {
        if (on === !was) show(was);
      },
      label: `turn ${c.label} ${was ? 'off' : 'on'}`,
    });
  };
  api('api/app/settings').then(
    (/** @type {{ cloud_sessions?: boolean, cloud_helpers?: boolean, sched_outside?: boolean, sched_perigee?: boolean }} */ s) => show(!!s[c.field]),
    (err) => {
      state.textContent = `Could not load it: ${err.message}`;
    },
  );
  return h('div', { class: 'cloud-sessions settings-anchor', id: `${c.id}-section`, 'data-part': c.part }, h('h3', { class: 'settings-label' }, c.title), settingsHelp(...c.help), flip);
}

/** Off, a minion's turns run at perigee or a machine; a running session keeps its follow-ups. */
export const cloudSessionsField = () =>
  cloudSwitchField({
    field: 'cloud_sessions',
    id: 'cloud-sessions',
    part: 'cloud-sessions',
    title: 'Cloud sessions',
    label: 'cloud sessions',
    help: ["Whether a minion's first turn may start as a Claude Code cloud session, in every scheme.", 'Off, a session already running keeps its follow-ups, and a minion that runs a turn here stays here once it is back on.'],
    on: 'On: research, ideation and marked minions start as cloud sessions.',
    off: 'Off: no new cloud sessions; sessions already running keep their follow-ups.',
  });

/** citadel-cloud's switch: off, a minion's long step runs on CI or perigee, never a cloud session. */
export const cloudHelpersField = () =>
  cloudSwitchField({
    field: 'cloud_helpers',
    id: 'cloud-helpers',
    part: 'cloud-helpers',
    title: 'Cloud helpers',
    label: 'cloud helpers',
    help: [
      "Whether a minion's long step (a test run, a build, a research brief) may go through citadel-cloud, in every scheme: to a machine with room, to GitHub's free runners, or to a Claude Code cloud session on its sender's login.",
      "Off, minions aren't told of it, and a step handed to it anyway runs on Citadel's own server, as before.",
    ],
    on: "On: minions are told of citadel-cloud, which picks a machine, GitHub's runners or a cloud session, in that order.",
    off: "Off: minions aren't told of citadel-cloud; a step handed to it runs on Citadel's own server.",
  });

/** The scheduler's switch for GitHub's runners and cloud sessions (Plot 13 S6): off, both behave as before it. */
export const schedOutsideField = () =>
  cloudSwitchField({
    field: 'sched_outside',
    id: 'sched-outside',
    part: 'sched-outside',
    title: "Scheduler: GitHub's runners and cloud sessions",
    label: "the scheduler's GitHub and cloud places",
    help: [
      "Whether the job scheduler counts Citadel's jobs on GitHub's runners and places citadel-cloud's steps itself, in every scheme.",
      "On, a job no machine can take waits while a ship's tests wait for a slot on GitHub, and a step goes to a cloud session only on its own person's Claude login. Off, CI overflow and citadel-cloud pick as before. It never changes Cloud sessions or Cloud helpers.",
    ],
    on: "On: the scheduler counts GitHub's runners and places cloud steps.",
    off: 'Off: CI overflow and citadel-cloud pick as before.',
  });

/** Perigee's heavy jobs booked by the scheduler (Plot 13 S5): off, citadel-heavy keeps its file locks, as before. */
export const schedPerigeeField = () =>
  cloudSwitchField({
    field: 'sched_perigee',
    id: 'sched-perigee',
    part: 'sched-perigee',
    title: 'Perigee in the scheduler',
    label: 'perigee in the scheduler',
    help: ["Whether a minion's heavy builds and test runs on perigee are booked by Citadel's scheduler, on perigee's measured room with the server's own share set aside, alongside its turns and CI.", 'Off, they wait for a heavy slot as before. With the server down or restarting they wait for a slot either way.'],
    on: "On: heavy jobs on perigee wait in the scheduler's line for measured room.",
    off: 'Off: heavy jobs on perigee wait for a heavy slot, as before.',
  });
