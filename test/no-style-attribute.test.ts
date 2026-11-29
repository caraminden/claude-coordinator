// The page's CSP (default-src 'self', no style-src) blocks a style attribute, and the boot check fails on it only when
// the element renders (#2424). Set styles through the CSSOM (el.style.x, setProperty) or a class, never h(.., { style }).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../public/', import.meta.url);
const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js') && !f.startsWith('ui/'));

test('no public/*.js gives a style attribute through h() or setAttribute', () => {
  const found: string[] = [];
  for (const f of files) {
    readFileSync(new URL(f, dir), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(\*|\/\/|\/\*)/.test(line)) return; // a comment
        if (/(^|[\s{,])['"]?style['"]?\s*[:,}]/.test(line) || /setAttribute\(\s*['"]style['"]/.test(line)) found.push(`public/${f}:${i + 1}`);
      });
  }
  assert.deepEqual(found, [], 'use el.style.setProperty(..) or a class');
});
