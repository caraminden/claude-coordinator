// A Plot's colour comes from its number (public/plot-colour.js): stable, never purple, never a type or state hue, readable on the panel.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PLOT_HUES, plotHue } from '../public/plot-colour.js';

const css = readFileSync(new URL('../public/sidebar.css', import.meta.url), 'utf8');
const typeHues = [...css.matchAll(/^\.g-(?:feature|bug|design|art|research|chore|other|ideation|promoted|build) \{ --gc: hsl\((\d+)/gm)].map((m) => Number(m[1]));
const stateHues = [263, 221, 32, 192]; // held, running, waiting, deploying
const dist = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

test('the number picks the hue, the same every time, cycling after the palette', () => {
  assert.ok(PLOT_HUES.length >= 6);
  assert.deepEqual([...Array(12).keys()].map(plotHue), [...PLOT_HUES, ...PLOT_HUES]);
  assert.equal(plotHue(11), plotHue(11));
  assert.equal(plotHue(null), PLOT_HUES[0]);
});

test('no hue is purple, near a type colour or near a state colour', () => {
  assert.equal(typeHues.length, 10);
  for (const hue of PLOT_HUES) {
    assert.ok(hue < 255 || hue > 290, `${hue} is purple`);
    for (const t of [...typeHues, ...stateHues]) assert.ok(dist(hue, t) >= 15, `${hue} is within 15 of ${t}`);
  }
  assert.equal(new Set(PLOT_HUES).size, PLOT_HUES.length);
  PLOT_HUES.forEach((hue, i) => assert.ok(dist(hue, PLOT_HUES[(i + 1) % PLOT_HUES.length]) >= 30, `${hue} and the next Plot's hue look alike`));
});

const lum = (h: number, s: number, l: number) => {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  const [r, g, b] = [f(0), f(8), f(4)].map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const hex = (x: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

test('heading text and chip are 4.5:1 on the panel and page in light and dark', () => {
  const [, ls, ll] = css.match(/^\.g-cabal \{ --gc: hsl\(var\(--plot-h, \d+\) (\d+)% (\d+)%\)/m)!.map(Number);
  const [, ds, dl] = css.match(/prefers-color-scheme: dark\) \{ \.g-cabal \{ --gc: hsl\(var\(--plot-h, \d+\) (\d+)% (\d+)%\)/)!.map(Number);
  for (const hue of PLOT_HUES) {
    for (const bg of ['#ffffff', '#f6f5f2']) assert.ok(ratio(lum(hue, ls, ll), hex(bg)) >= 4.5, `light ${hue}`);
    for (const bg of ['#201f1d', '#161514']) assert.ok(ratio(lum(hue, ds, dl), hex(bg)) >= 4.5, `dark ${hue}`);
  }
});
