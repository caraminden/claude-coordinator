import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefNeeds } from '../src/routes/workers.ts';

test('a Machine needs line drops trailing sentence punctuation, never a dot inside a name or path', () => {
  assert.deepEqual(briefNeeds('Machine needs: mise, cargo.'), ['mise', 'cargo']);
  assert.deepEqual(briefNeeds('Machine needs: cargo, ~/data.'), ['cargo', '~/data']);
  assert.deepEqual(briefNeeds('Machine needs: `mise`, `cargo`!'), ['mise', 'cargo']);
  assert.deepEqual(briefNeeds('Machine needs: node.js, ~/.local/share/x'), ['node.js', '~/.local/share/x']);
  assert.deepEqual(briefNeeds('Machine needs: none.'), []);
  assert.equal(briefNeeds('no line'), undefined);
});
