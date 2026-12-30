// The down alert's way to people's phones while Citadel or Mandate is down (#3098; Cara, 2026-12-29: "It should use
// mandate to send me the notification like we do with CI issues"). While both are up, src/down-alerts.ts makes it an
// alert item in Mandate, as CI health does. With either down, tools/watchdog.ts sends it from here to the devices
// people turned on in Mandate, with the code, keys and device lists of the installed Mandate, all of which are files.
// Mandate keeps its secrets: they are read by its own src/push.ts, at the paths its citadel-app.json names.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { MANIFEST, parseManifest, tilde } from './app-services.ts';
import type { PushMessage } from './push.ts';
import { thrown } from './thrown.ts';

/** One device's send: null once its push service took it, else why not. */
type Send = (msg: PushMessage) => Promise<string | null>;

/** What this uses of Mandate's src/push.ts. The watchdog loads it every round, so a Mandate that changes it is a finding while Mandate can still say so. */
interface MandatePush {
  readVapidKeys(path: string): unknown;
  readServiceAccount(path: string): unknown;
  webPushSender(keys: unknown): (sub: Sub, m: object) => Promise<{ ok: boolean; status: number }>;
  fcmSender(account: unknown): (sub: Sub, m: object) => Promise<{ ok: boolean; status: number }>;
  configurePush(p: { keys: unknown; fcm: unknown }): void;
  pushable(db: DatabaseSync): Sub[];
}
type Sub = { id: string; kind: 'webpush' | 'fcm' };

/** Each person's devices in the Mandate installed at `root`, or why theirs can't be read; throws when its code or keys can't be. */
export async function mandateDevices(root: string, home: string, userIds: number[]): Promise<Map<number, Send[] | Error>> {
  const { env } = parseManifest(readFileSync(join(root, MANIFEST), 'utf8'));
  const push = (await import(pathToFileURL(join(root, 'src/push.ts')).href)) as MandatePush;
  const path = (name: string) => tilde(env[name] ?? '', home);
  const keys = push.readVapidKeys(path('VAPID_KEYS'));
  const web = push.webPushSender(keys);
  // Without a Firebase key Mandate's Android app gets no pushes at all, and pushable() leaves it out.
  const fcm = existsSync(path('FCM_KEY')) ? push.fcmSender(push.readServiceAccount(path('FCM_KEY'))) : null;
  push.configurePush({ keys, fcm });
  const out = new Map<number, Send[] | Error>();
  for (const id of userIds) {
    const file = join(home, '.local/share/mandate/users', `${id}.db`);
    if (!existsSync(file)) {
      out.set(id, []); // Mandate is on for them, never opened
      continue;
    }
    try {
      const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
      try {
        out.set(
          id,
          push.pushable(db).map(
            (sub): Send =>
              async ({ title, body, tag, silent }) => {
                try {
                  // An all-clear makes no sound: a browser swaps it in for the down push (a nag, in Mandate's words), and the
                  // Android app, which would ring for one, takes the down push away (it clears by item, tagged item-<id>).
                  const quiet = sub.kind === 'fcm' ? { clear: [tag] } : { nag: true };
                  const r = await (sub.kind === 'fcm' ? fcm! : web)(sub, { title, body, tag: `item-${tag}`, ...(silent ? quiet : { alert: true }) });
                  return r.ok ? null : `answered ${r.status || 'nothing'}`;
                } catch (err) {
                  return thrown(err).message ?? 'failed';
                }
              },
          ),
        );
      } finally {
        db.close();
      }
    } catch (err) {
      out.set(id, new Error(thrown(err).message)); // the others still hear
    }
  }
  return out;
}
