#!/usr/bin/env node
// The meter's nightly replay of one day (friends' PCs F6, src/pc-meter.ts): reads the ask the server wrote (the day, the
// machines lending CI, the schemes), opens the database read-only, replays the line through place() with every machine
// and once per machine left out, and prints the result as one JSON line. The server runs it on perigee's heavy slot
// (tools/citadel-heavy) and writes what it prints. Usage: node tools/pool-replay.ts <ask.json>
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { replayDay, type ReplayAsk } from '../src/pc-meter.ts';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/pool-replay.ts <ask.json>');
  process.exit(2);
}
const ask = JSON.parse(readFileSync(file, 'utf8')) as ReplayAsk;
const db = new DatabaseSync(ask.db, { readOnly: true });
try {
  process.stdout.write(`${JSON.stringify(replayDay(db, ask))}\n`);
} finally {
  db.close();
}
