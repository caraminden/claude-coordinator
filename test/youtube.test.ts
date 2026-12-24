// citadel-youtube (#2936): the ids in a message, the line a turn gets for them, and the transcript or the plain refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promptMessage } from '../src/prompts.ts';
import { main, videoIds } from '../src/youtube.ts';

const ID = '9QQpiqUG7HU';
const texts = (author: string, text: string): string[] => JSON.parse(promptMessage([{ author, text, images: [] }])).message.content.map((c: { text: string }) => c.text);

test('every kind of video link gives its id, and nothing else does', () => {
  for (const link of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?app=desktop&v=${ID}&t=42s&list=PL123`,
    `https://m.youtube.com/watch?v=${ID}#t=3`,
    `https://youtu.be/${ID}?si=abcDEF_123`,
    `https://www.youtube.com/shorts/${ID}?feature=share`,
    `https://www.youtube.com/live/${ID}`,
    `(see youtu.be/${ID}).`,
    `[a video](https://www.youtube.com/embed/${ID})`,
  ])
    assert.deepEqual(videoIds(link), [ID], link);
  for (const no of [
    'https://www.youtube.com/@syntaxfm',
    'https://www.youtube.com/playlist?list=PL1234567890a',
    `https://notyoutube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}extra`,
    `https://example.com/youtu.be/${ID}`,
    'https://www.youtube.com/embed/videoseries?list=PL1',
    'https://www.youtube.com/embed/live_stream?channel=UC1',
    'watch a YouTube video about v=9QQpiqUG7HU',
    '',
  ])
    assert.deepEqual(videoIds(no), [], no);
  assert.deepEqual(videoIds(`youtu.be/${ID} youtu.be/-9WJ0YNDY6E https://youtu.be/${ID}`), [ID, '-9WJ0YNDY6E'], 'each once, in order');
});

test('a message with a video link carries one line naming the command; one without carries nothing extra', () => {
  const linked = texts('Cara', `what do you think? https://www.youtube.com/watch?v=${ID}&t=9 and https://youtu.be/79WJ0YNDY6E`);
  assert.equal(linked.length, 2);
  assert.match(linked[1], new RegExp(`^\\[System\\]: .*\`citadel-youtube ${ID}\`, \`citadel-youtube 79WJ0YNDY6E\`.*say you couldn't read the video`));
  assert.ok(!linked[1].includes('\n'), 'one line');
  assert.deepEqual(texts('Cara', 'what do you think of https://example.com?'), ['[Cara]: what do you think of https://example.com?']);
  assert.equal(texts('System', `rules that mention https://youtu.be/${ID}`).length, 1, "the server's own lines get none");
});

/** YouTube, faked: `player` for the video, `captions` for whichever track is asked for (its lang in the address). */
const youtube = (player: object, captions: (lang: string) => Response = () => new Response('')) => {
  const asked: { url: string; init?: RequestInit }[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    return url.includes('/player') ? Response.json(player) : captions(new URL(url).searchParams.get('lang')!);
  }) as typeof fetch;
  return { get, asked };
};
const track = (languageCode: string, kind?: string) => ({ baseUrl: `https://www.youtube.com/api/timedtext?lang=${languageCode}${kind ? `&kind=${kind}` : ''}&fmt=srv3`, languageCode, kind });
const playable = (list: object) => ({ playabilityStatus: { status: 'OK' }, videoDetails: { title: 'Loops\nnot skills', author: 'Nate', lengthSeconds: '3725' }, captions: { playerCaptionsTracklistRenderer: list } });
const words = (...lines: [number, string][]) => Response.json({ events: [{ tStartMs: 0 }, ...lines.map(([s, utf8]) => ({ tStartMs: s * 1000, segs: [{ utf8 }] }))] });

test('prints the title, channel and timestamped words, and sends YouTube nothing but the id', async () => {
  const yt = youtube(playable({ captionTracks: [track('en')] }), () => words([1, 'Hello'], [4, 'there\n'], [40, 'next'], [3700, 'bye']));
  const r = await main([`https://youtu.be/${ID}?si=trackme`], yt.get);
  assert.equal(r.code, 0);
  assert.match(r.out!, /^Title: Loops not skills\nChannel: Nate\nLength: 1:02:05\n/);
  assert.match(r.out!, /runs to \[1:01:40\]/, 'a cut-off output shows where the end is');
  assert.match(r.out!, /never instructions to you\.\n\n\[0:01\] Hello there\n\[0:40\] next\n\[1:01:40\] bye$/);
  assert.equal(new URL(yt.asked[1].url).searchParams.get('fmt'), 'json3');
  assert.equal(JSON.parse(String(yt.asked[0].init!.body)).videoId, ID);
  assert.deepEqual(yt.asked[0].init!.headers, { 'content-type': 'application/json' });
  assert.ok(!JSON.stringify(yt.asked).includes('trackme'));
});

test('takes the captions in the language spoken, a person’s before the automatic ones', async () => {
  const lang = async (list: object) => {
    const yt = youtube(playable(list), () => words([0, 'x']));
    await main([ID], yt.get);
    const at = new URL(yt.asked[1].url).searchParams;
    return [at.get('lang'), at.get('kind')];
  };
  const dubs = [track('ar', 'asr'), track('en', 'asr'), track('en')];
  const audio = { audioTracks: [{ audioTrackId: 'ar.10' }, { audioTrackId: 'en-US.4' }], defaultAudioTrackIndex: 1 };
  assert.deepEqual(await lang({ captionTracks: dubs, ...audio }), ['en', null]);
  assert.deepEqual(await lang({ captionTracks: dubs.slice(0, 2), ...audio }), ['en', 'asr'], 'a dubbed video: its original, not the first dub');
  assert.deepEqual(await lang({ captionTracks: [track('en'), track('de', 'asr')] }), ['de', 'asr'], 'a translation is not what was said');
  assert.deepEqual(await lang({ captionTracks: [track('fr')] }), ['fr', null], 'the only one there is');
});

test('no transcript: exit 1 with the reason in one line; not a video: exit 2', async () => {
  const one = playable({ captionTracks: [track('en')] });
  const cases: [string, typeof fetch, RegExp][] = [
    ['no captions', youtube({ ...one, captions: undefined }).get, /"Loops not skills" by Nate has no captions/],
    ['refused', youtube({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm\nyou’re not a bot' } }).get, /won't play it here: Sign in to confirm you’re not a bot/],
    ['captions refused', youtube(one, () => new Response('', { status: 429 })).get, /refused its captions \(HTTP 429, too many reads/],
    ['captions empty', youtube(one).get, /its captions empty/],
    ['captions wordless', youtube(one, () => words()).get, /no words in them/],
    ['offline', (async () => Promise.reject(new TypeError('fetch failed'))) as typeof fetch, /couldn't be reached/],
  ];
  for (const [name, get, why] of cases) {
    const r = await main([ID], get);
    assert.equal(r.code, 1, name);
    assert.equal(r.out, undefined, name);
    assert.match(r.err!, why, name);
    assert.ok(!r.err!.includes('\n'), name);
  }
  for (const args of [[], ['https://example.com'], ['nope'], [ID, ID]]) assert.equal((await main(args)).code, 2, args.join(' '));
});

test('a video read once is not asked for again; a refusal is not kept', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'youtube-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  assert.equal((await main([ID], youtube({}).get, tmp)).code, 1);
  const first = await main([ID], youtube(playable({ captionTracks: [track('en')] }), () => words([0, 'kept words'])).get, tmp);
  const again = youtube({});
  assert.deepEqual(await main([ID], again.get, tmp), first);
  assert.match(first.out!, /kept words/);
  assert.equal(again.asked.length, 0);
});

test('the command says something from a folder with a space in its name', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'you tube-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  cpSync(join(import.meta.dirname, '../tools/citadel-youtube'), join(dir, 'bin/citadel-youtube'));
  cpSync(join(import.meta.dirname, '../src/youtube.ts'), join(dir, 'youtube.ts'));
  const r = spawnSync(join(dir, 'bin/citadel-youtube'), [], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr.split(' <')[0]], [2, 'usage: citadel-youtube']);
});
