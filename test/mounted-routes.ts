// Every route server.ts mounts, for the tests that ask all of them (access-matrix, list-bounds): a new one can't be missed.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Route } from '../src/http.ts';

/** Every route server.ts hands to router(), read from its source: importing it would boot the server. */
export async function mountedRoutes(): Promise<Route[]> {
  const routeNames = (file: string, call: RegExp) => [...readFileSync(join(import.meta.dirname, '..', file), 'utf8').matchAll(call)].flatMap((m) => m[1].match(/\w+Routes\b/g) ?? []);
  // apiRoutes is src/routes/all.ts's one table of them, which the readers match too (#1628).
  const names = routeNames('server.ts', /\brouter\(([^)]*)\)/g).flatMap((n) => (n === 'apiRoutes' ? routeNames('src/routes/all.ts', /apiRoutes = \[([^\]]*)\]/g) : [n]));
  const exported: Record<string, Route[]> = {};
  for (const f of readdirSync(join(import.meta.dirname, '..', 'src', 'routes'))) Object.assign(exported, await import(`../src/routes/${f}`));
  assert.ok(names.length >= 9, `server.ts should hand its route arrays to router(); found ${names.join(', ') || 'none'}`);
  // An array server.ts mounts that isn't one of src/routes' exports would go unprobed.
  assert.deepEqual(
    names.filter((n) => !Array.isArray(exported[n])),
    [],
    'route arrays server.ts mounts that src/routes/ does not export',
  );
  return names.flatMap((n) => exported[n]);
}
