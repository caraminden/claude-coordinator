// Loaded in every process a recorded test starts (tools/test-reads.ts sets NODE_OPTIONS): notes each repo file the
// process opens itself, as text. A module's own load is not one: the coverage has those.
const fs = require('node:fs');
const { appendFileSync } = fs;
const { join, resolve, sep } = require('node:path');
const { fileURLToPath } = require('node:url');
const { syncBuiltinESMExports } = require('node:module');
const { CITADEL_READS_DIR: dir, CITADEL_READS_ROOT: root, CITADEL_READS_TEST: test } = process.env;
if (dir) {
  const who = process.argv[1] && resolve(process.argv[1]) === join(root, test) ? 'own' : 'child';
  const seen = new Set();
  const note = (p) => {
    try {
      const abs = resolve(p instanceof URL || (typeof p === 'string' && p.startsWith('file:')) ? fileURLToPath(p) : String(p));
      if (!abs.startsWith(root + sep) || seen.has(abs)) return;
      // The module loader reads through this same `fs`: just past this hook, then, is node's own loader.
      if (/node:internal\/modules/.test(new Error().stack.split('\n').slice(3, 7).join())) return;
      seen.add(abs);
      appendFileSync(join(dir, `reads.${who}`), `${abs.slice(root.length + 1)}\n`);
    } catch {} // the record folder is gone: the test outlived its recording
  };
  const wrap = (o, names) => {
    for (const n of names) {
      const real = o[n];
      o[n] = Object.assign(function (p, ...a) {
        if (typeof p === 'string' || p instanceof URL || Buffer.isBuffer(p)) note(p);
        return Reflect.apply(real, this, [p, ...a]);
      }, real);
    }
  };
  wrap(fs, ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'copyFileSync', 'cpSync']);
  wrap(fs.promises, ['readFile', 'open', 'copyFile', 'cp']);
  syncBuiltinESMExports();
}
