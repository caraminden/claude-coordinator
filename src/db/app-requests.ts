// Requests from minions to contraptions (#2459): the app_requests rows. The logic is src/app-requests.ts.
import type { Store } from '../db.ts';

export type RequestStatus = 'open' | 'answered' | 'declined' | 'cancelled' | 'failed';

/** One app_requests row; args, steps, progress and files are JSON text. */
export type AppRequest = {
  id: string;
  project_id: number;
  ticket_id: number;
  contraption: string;
  request: string;
  title: string;
  args: string;
  why: string;
  asked: number | null;
  claimed_by: number | null;
  status: RequestStatus;
  open_path: string | null;
  says: string | null;
  steps: string | null;
  progress: string | null;
  note: string | null;
  files: string | null;
  created_at: number;
  ended_at: number | null;
  ended_by: string | null;
};

export const appRequestQueries = {
  addAppRequest(this: Store, r: Pick<AppRequest, 'id' | 'project_id' | 'ticket_id' | 'contraption' | 'request' | 'title' | 'args' | 'why' | 'asked' | 'created_at'>) {
    this.db.prepare('INSERT INTO app_requests (id, project_id, ticket_id, contraption, request, title, args, why, asked, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r.id, r.project_id, r.ticket_id, r.contraption, r.request, r.title, r.args, r.why, r.asked, r.created_at);
  },
  appRequest(this: Store, id: string): AppRequest | undefined {
    return this.db.prepare('SELECT * FROM app_requests WHERE id = ?').get(id) as AppRequest | undefined;
  },
  /** A minion's requests, newest first; `open` only those still open. */
  ticketAppRequests(this: Store, ticketId: number, open = false): AppRequest[] {
    return this.db.prepare(`SELECT * FROM app_requests WHERE ticket_id = ? ${open ? "AND status = 'open'" : ''} ORDER BY created_at DESC`).all(ticketId) as AppRequest[];
  },
  /** A contraption's open requests, oldest first. */
  openAppRequests(this: Store, contraption: string): AppRequest[] {
    return this.db.prepare("SELECT * FROM app_requests WHERE contraption = ? AND status = 'open' ORDER BY created_at").all(contraption) as AppRequest[];
  },
  /** A waiting request's page and words, only while it is still open: false when it ended meanwhile. */
  async setAppRequestWaiting(this: Store, id: string, open: string, says: string | null, steps: string | null): Promise<boolean> {
    return this.db.prepare("UPDATE app_requests SET open_path = ?, says = ?, steps = ? WHERE id = ? AND status = 'open'").run(open, says, steps, id).changes === 1;
  },
  async setAppRequestProgress(this: Store, id: string, progress: string): Promise<boolean> {
    return this.db.prepare("UPDATE app_requests SET progress = ? WHERE id = ? AND status = 'open'").run(progress, id).changes === 1;
  },
  /** The first to claim an "anyone" request has it: false when someone else claimed it first. */
  async claimAppRequest(this: Store, id: string, person: number): Promise<boolean> {
    return this.db.prepare("UPDATE app_requests SET claimed_by = ? WHERE id = ? AND status = 'open' AND asked IS NULL AND (claimed_by IS NULL OR claimed_by = ?)").run(person, id, person).changes === 1;
  },
  /** The one move out of 'open': true for the call that made it, so only that one wakes the minion. */
  async endAppRequest(this: Store, id: string, status: Exclude<RequestStatus, 'open'>, by: string, note: string | null, at: number): Promise<boolean> {
    return this.db.prepare("UPDATE app_requests SET status = ?, ended_by = ?, note = ?, ended_at = ? WHERE id = ? AND status = 'open'").run(status, by, note, at, id).changes === 1;
  },
  /**
   * The requests waiting on person `uid` at a page (Needs-you and the rail's count, #2460), oldest first: asked of
   * them, or "anyone" ones on a scheme they're in with the app enabled, someone else's claim included.
   */
  waitingAppRequests(this: Store, uid: number): AppRequest[] {
    const rows = this.db.prepare("SELECT * FROM app_requests WHERE status = 'open' AND open_path IS NOT NULL AND (asked = ? OR asked IS NULL) ORDER BY created_at").all(uid) as AppRequest[];
    return rows.filter((r) => r.asked === uid || (this.inScheme(uid, r.project_id) && this.contraptionEnabled(r.contraption, uid)));
  },
  setAppRequestFiles(this: Store, id: string, files: string) {
    this.db.prepare('UPDATE app_requests SET files = ? WHERE id = ?').run(files, id);
  },
};
