// The weekly area review (#1784, kit/schedules/area-review.md): the seeded-once rule is in standard-audit-schedules.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTemplates } from '../src/schedules.ts';

test('the template runs weekly, gated on activity', () => {
  const t = loadTemplates().get('area-review')!;
  assert.equal(t.cron, '0 6 * * 1', 'weekly');
  assert.equal(t.min_minions, 10);
});

test('the review reads fixes and new big modules, not the whole area (review wave 4)', () => {
  const body = loadTemplates().get('area-review')!.body;
  assert.match(body, /fix commit/i, 'reads the fix commits since the baseline');
  assert.match(body, /review finding/i, 'prefers commits that fix a review finding');
  assert.match(body, /added since the baseline[^.]*300 lines|over (about |~)?300 lines[^.]*added/i, 'reads each new module over ~300 lines');
  assert.match(body, /not the whole area/i, 'says it does not reread the area');
});

test('once a month the run also has the ship pipeline read by a different model', () => {
  const body = loadTemplates().get('area-review')!.body;
  assert.match(body, /pipeline-second-read-/, 'its own report name, so the next run can date it');
  assert.match(body, /28 days/, 'monthly gate');
  assert.match(body, /tools\/pipeline-files\.txt/, 'the list of pipeline files');
  assert.match(body, /land\.sh/, 'a scheme without the list uses its land.sh and deploy scripts');
  assert.match(body, /different model/i, 'a model other than the last read');
  assert.match(body, /Model:/, 'the report records its model');
  assert.match(body, /not (for )?pages or templates/i, 'only pipeline files');
});

test('the monthly read is wired into the rest of the run', () => {
  const body = loadTemplates().get('area-review')!.body;
  assert.doesNotMatch(body, /review that area\./, 'the whole-area wording is gone');
  assert.match(body, /do step 5 first if it is due/, 'a quiet week still does the monthly read');
  assert.match(body, /step 7 card for those findings alone/, 'a quiet week still files the pipeline findings');
  assert.match(body, /Reviewed commit: <current main sha>`, `Model:/, 'the pipeline report dates itself and names its model');
  assert.match(body, /pass `model`/, 'the reviewer gets a model');
  assert.match(body, /write the report anyway so it dates the next one/, 'no changed pipeline file still writes the report');
});

test('reviewer reports stay unedited, outside the glob that dates an area, and dropped findings are listed (#2773)', () => {
  const body = loadTemplates().get('area-review')!.body;
  assert.match(body, /reports\/raw\/area-review-/);
  assert.match(body, /stays as the reviewer wrote it/);
  assert.match(body, /refuted listed with its reason/);
});
