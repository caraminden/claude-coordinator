// A route's answer without a socket: collected whole, for the reader thread's own answers (src/reader.ts) and for a
// card that saves through a page's route (pageCall, #3111).
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Session } from './auth.ts';
import { HttpError, type App, type router } from './http.ts';

export type Answer = { status: number; headers: Record<string, string | string[]>; body: Uint8Array };

/** Just enough of a ServerResponse for json() and send(): the answer is collected and posted back whole. */
export class Collect {
  headersSent = false;
  destroyed = false;
  private status = 200;
  private headers: Record<string, string | string[]> = {};
  private done: (a: Answer) => void;
  constructor(done: (a: Answer) => void) {
    this.done = done;
  }
  setHeader(k: string, v: string | string[]) {
    this.headers[k.toLowerCase()] = v;
    return this;
  }
  getHeader(k: string) {
    return this.headers[k.toLowerCase()];
  }
  writeHead(status: number, headers: Record<string, string | number | string[]> = {}) {
    this.status = status;
    for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = typeof v === 'number' ? String(v) : v;
    this.headersSent = true;
    return this;
  }
  end(body?: string | Uint8Array) {
    this.headersSent = true;
    this.done({ status: this.status, headers: this.headers, body: typeof body === 'string' ? Buffer.from(body) : (body ?? new Uint8Array()) });
    return this;
  }
}

/** A Collect where a route wants its response: it has all that json() and send() call. */
export const asResponse = (c: Collect) => c as unknown as ServerResponse;

/** One of this server's own routes called in-process as `session`: every check the page's request meets, its answer handed back. A refusal comes as its HttpError. */
export async function pageCall(app: App, routes: ReturnType<typeof router>, session: Session, method: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  // An agent's session would be answered as the agent: this is for the person pressing the button.
  if (session.agent !== undefined) throw new HttpError(403, 'Only people save a setting this way');
  const req = new IncomingMessage(new Socket());
  Object.assign(req, { method, url: path, headers: { 'content-type': 'application/json' } });
  req.push(JSON.stringify(body));
  req.push(null);
  const answered = Promise.withResolvers<Answer>();
  await routes(app, req, asResponse(new Collect(answered.resolve)), new URL(path, 'http://localhost'), session);
  const { status, body: bytes } = await answered.promise;
  return { status, body: JSON.parse(Buffer.from(bytes).toString() || 'null') };
}
