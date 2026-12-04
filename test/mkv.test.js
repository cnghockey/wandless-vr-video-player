import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openMkv } from '../public/mkv.js';
import { parseSubtitles } from '../public/core.js';
import { findFfmpeg } from '../lib/thumbs.js';

// ---- a small Matroska writer, for files with exactly the shape a test needs

const buf = (x) => (Buffer.isBuffer(x) ? x : typeof x === 'string' ? Buffer.from(x, 'utf8') : Buffer.from(x));
const idBytes = (id) => Buffer.from(id.toString(16).padStart(id > 0xffffff ? 8 : id > 0xffff ? 6 : id > 0xff ? 4 : 2, '0'), 'hex');
// A size on `width` bytes (1, 4 or 8). null = "unknown size".
function sizeBytes(n, width = n < 127 ? 1 : 4) {
  const out = Buffer.alloc(width, n === null ? 0xff : 0);
  if (n !== null) out.writeUIntBE(n, Math.max(0, width - 6), Math.min(width, 6));
  out[0] = n === null ? (width === 1 ? 0xff : 0x100 >> width | (0xff >> width)) : out[0] | (0x100 >> width);
  return out;
}
const el = (id, ...parts) => {
  const data = Buffer.concat(parts.map(buf));
  return Buffer.concat([idBytes(id), sizeBytes(data.length), data]);
};
const open = (id, width = 8) => Buffer.concat([idBytes(id), sizeBytes(null, width)]); // an element of unknown size: its data follows
const uint = (n, width = 0) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(n));
  let first = 0;
  while (first < 7 && out[first] === 0) first++;
  return out.subarray(width ? 8 - width : first);
};

const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, SEEKHEAD: 0x114d9b74, SEEK: 0x4dbb, SEEKID: 0x53ab, SEEKPOS: 0x53ac,
  INFO: 0x1549a966, SCALE: 0x2ad7b1, TRACKS: 0x1654ae6b, ENTRY: 0xae, NUMBER: 0xd7, TYPE: 0x83, CODEC: 0x86, LANGUAGE: 0x22b59c,
  LANGUAGE_IETF: 0x22b59d, NAME: 0x536e, DEFAULT: 0x88, FORCED: 0x55aa, HEARING: 0x55ab, ENCODINGS: 0x6d80, ENCODING: 0x6240,
  ENC_TYPE: 0x5033, COMPRESSION: 0x5034, ALGO: 0x4254, SETTINGS: 0x4255, CLUSTER: 0x1f43b675, TIME: 0xe7, SIMPLE: 0xa3,
  GROUP: 0xa0, BLOCK: 0xa1, DURATION: 0x9b, CUES: 0x1c53bb6b, POINT: 0xbb, CUE_TIME: 0xb3, POSITIONS: 0xb7, CUE_TRACK: 0xf7,
  CUE_CLUSTER: 0xf1, CUE_REL: 0xf0, CUE_DURATION: 0xb2, VOID: 0xec, CRC: 0xbf, TAGS: 0x1254c367 };

const HEADER = el(ID.EBML, el(0x4282, 'matroska'));

function track({ number, type = 0x11, codec = 'S_TEXT/UTF8', language, ietf, name, forced, isDefault, hi, compression, encrypted, channels, wideType }) {
  const parts = [el(ID.NUMBER, uint(number)), el(ID.TYPE, uint(type, wideType ? 2 : 0)), el(ID.CODEC, codec)];
  if (channels !== undefined) parts.push(el(0xe1, el(0x9f, uint(channels))));
  if (language !== undefined) parts.push(el(ID.LANGUAGE, language));
  if (ietf !== undefined) parts.push(el(ID.LANGUAGE_IETF, ietf));
  if (name !== undefined) parts.push(el(ID.NAME, name));
  if (forced !== undefined) parts.push(el(ID.FORCED, uint(forced ? 1 : 0)));
  if (isDefault !== undefined) parts.push(el(ID.DEFAULT, uint(isDefault ? 1 : 0)));
  if (hi !== undefined) parts.push(el(ID.HEARING, uint(hi ? 1 : 0)));
  if (compression) {
    parts.push(el(ID.ENCODINGS, el(ID.ENCODING, el(ID.COMPRESSION,
      ...(compression.algo === 0 ? [] : [el(ID.ALGO, uint(compression.algo))]), // zlib is the format's default: often not written
      ...(compression.settings ? [el(ID.SETTINGS, compression.settings)] : [])))));
  }
  if (encrypted) parts.push(el(ID.ENCODINGS, el(ID.ENCODING, el(ID.ENC_TYPE, uint(1)))));
  return el(ID.ENTRY, ...parts);
}

const blockData = (number, rel, payload, flags = 0) => {
  const head = Buffer.alloc(4);
  head[0] = 0x80 | number;
  head.writeInt16BE(rel, 1);
  head[3] = flags;
  return Buffer.concat([head, buf(payload)]);
};
const simple = (number, rel, payload) => el(ID.SIMPLE, blockData(number, rel, payload, 0x80));
const line = (number, rel, payload, duration) => el(ID.GROUP, el(ID.BLOCK, blockData(number, rel, payload)), ...(duration ? [el(ID.DURATION, uint(duration))] : []));
const PICTURE = Buffer.alloc(300_000, 7); // one "video frame": far larger than what an index read may touch

// clusters: [{ time, items: [{ track, rel, text | bytes, duration, simple }] }]. A video frame comes first in each.
// index: 'exact' (each line with its place in its cluster), 'cluster' (the cluster only), 'none' (video only), false.
// shift: the index names each cluster this many bytes too far (an index that does not fit the file).
// crc: the track list starts with a CRC-32 of the rest of it, as ffmpeg writes it.
function mkv({ tracks, clusters, index = 'exact', scale = 1_000_000, live = false, lie = false, junk = false, shift = 0, crc = false }) {
  const info = el(ID.INFO, el(ID.SCALE, uint(scale)));
  const entries = Buffer.concat([track({ number: 1, type: 1, codec: 'V_TEST' }), ...tracks.map(track)]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32LE(zlib.crc32(entries));
  const trackList = el(ID.TRACKS, ...(junk ? [el(ID.CRC, Buffer.alloc(4))] : crc ? [el(ID.CRC, sum)] : []), entries);
  const built = clusters.map(({ time, items }) => {
    const parts = [el(ID.TIME, uint(time)), simple(1, 0, PICTURE)];
    const places = [];
    for (const it of items) {
      places.push(parts.reduce((n, p) => n + p.length, 0));
      const payload = it.bytes || it.text;
      if (it.laced) parts.push(el(ID.SIMPLE, blockData(it.track, it.rel, payload, 0x02))); // several frames in one block, as sound has them
      else parts.push(it.simple ? simple(it.track, it.rel, payload) : line(it.track, it.rel, payload, it.duration));
      if (!it.bare) parts.push(simple(1, it.rel, PICTURE.subarray(0, 50_000)));
    }
    const data = Buffer.concat(parts);
    return { time, items, places, bytes: live ? Buffer.concat([open(ID.CLUSTER), data]) : el(ID.CLUSTER, data) };
  });
  const SEEK_SIZE = 3 * (2 + 1 + (2 + 1 + 4) + (2 + 1 + 8)) + 4 + 1; // three entries with 8-byte places, written below
  const front = (junk ? el(ID.VOID, Buffer.alloc(40)).length : 0) + SEEK_SIZE + info.length + trackList.length;
  let at = front;
  const points = [];
  for (const c of built) {
    c.at = at;
    at += c.bytes.length;
    if (index === 'none') points.push(el(ID.POINT, el(ID.CUE_TIME, uint(c.time)), el(ID.POSITIONS, el(ID.CUE_TRACK, uint(1)), el(ID.CUE_CLUSTER, uint(c.at)))));
    else {
      c.items.forEach((it, i) => {
        points.push(el(ID.POINT, el(ID.CUE_TIME, uint(c.time + it.rel)), el(ID.POSITIONS,
          el(ID.CUE_TRACK, uint(it.track)), el(ID.CUE_CLUSTER, uint(c.at + shift)),
          ...(index === 'exact' ? [el(ID.CUE_REL, uint(it.pointsAt !== undefined ? c.places[it.pointsAt] : lie || it.lie ? c.places[i] + 3 : c.places[i]))] : []),
          ...(it.cueDuration ? [el(ID.CUE_DURATION, uint(it.cueDuration))] : []))));
      });
    }
  }
  const cues = index === false ? Buffer.alloc(0) : el(ID.CUES, ...points);
  const seekEntry = (id, place) => el(ID.SEEK, el(ID.SEEKID, idBytes(id)), el(ID.SEEKPOS, uint(place, 8)));
  const seekHead = el(ID.SEEKHEAD, seekEntry(ID.INFO, SEEK_SIZE + (junk ? 42 : 0)), seekEntry(ID.TRACKS, SEEK_SIZE + (junk ? 42 : 0) + info.length),
    index === false ? el(ID.VOID, Buffer.alloc(seekEntry(ID.CUES, 0).length - 2)) : seekEntry(ID.CUES, at));
  assert.equal(seekHead.length, SEEK_SIZE, 'the writer knows the size of its own table');
  const body = Buffer.concat([seekHead, ...(junk ? [el(ID.VOID, Buffer.alloc(40))] : []), info, trackList, ...built.map((c) => c.bytes), cues,
    ...(junk ? [el(ID.TAGS, Buffer.alloc(500))] : [])]);
  return Buffer.concat([HEADER, live ? open(ID.SEGMENT) : el(ID.SEGMENT, body), ...(live ? [body] : [])]);
}

// The file as the page reads it, counting what is read.
function reader(file) {
  const stats = { reads: 0, bytes: 0 };
  const read = async (offset, length) => {
    const part = file.subarray(offset, offset + length);
    stats.reads++;
    stats.bytes += part.length;
    return new Uint8Array(part);
  };
  return { read, size: file.length, stats };
}
const openFile = (file) => {
  const r = reader(file);
  return openMkv(r.read, r.size).then((m) => ({ m, stats: r.stats }));
};

const TWO_TRACKS = [
  { number: 2, language: 'fre', name: 'Français', forced: false },
  { number: 3, codec: 'S_TEXT/ASS', ietf: 'en-US', language: 'eng', name: 'Signs', forced: true, isDefault: false },
];
const ass = (words) => `0,0,Default,,0,0,0,,${words}`;
const STORY = [
  { time: 0, items: [{ track: 2, rel: 1000, text: 'Bonjour.', duration: 1500 }, { track: 3, rel: 1200, text: ass('{\\an8}Hello,\\Nworld'), duration: 2000 }] },
  { time: 10_000, items: [{ track: 2, rel: 500, text: '<i>Ça va ?</i>', duration: 2000 }] },
  { time: 20_000, items: [{ track: 3, rel: 0, text: ass('{\\p1}m 0 0 l 10 10{\\p0}'), duration: 1000 }, { track: 2, rel: 250, text: 'Au revoir.\r\nÀ demain.', duration: 3000 }] },
];
const FRENCH = [
  { start: 1, end: 2.5, text: 'Bonjour.' },
  { start: 10.5, end: 12.5, text: 'Ça va ?' },
  { start: 20.25, end: 23.25, text: 'Au revoir.\nÀ demain.' },
];
const ENGLISH = [{ start: 1.2, end: 3.2, text: 'Hello,\nworld' }]; // the drawing is not words

test('bytes that are not a Matroska file give null, and a cut-off file does not throw', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from('\0\0\0 ftypisom\0\0\0\0mp42'), Buffer.alloc(5000), HEADER, Buffer.concat([HEADER, el(ID.TRACKS)])]) {
    assert.equal((await openFile(bytes)).m, null, `${bytes.length} bytes`);
  }
  const file = mkv({ tracks: TWO_TRACKS, clusters: STORY });
  for (const keep of [60, 200, 400_000, file.length - 100]) {
    const { m } = await openFile(file.subarray(0, keep));
    if (m) await m.words([2, 3]); // any answer is fine: it must come back
  }
});

test('the subtitle tracks: language, name, flags, and which ones are words', async () => {
  const file = mkv({ clusters: [], tracks: [
    ...TWO_TRACKS,
    { number: 4, codec: 'S_HDMV/PGS', language: 'spa' },
    { number: 5, codec: 'S_TEXT/UTF8', hi: true },
    { number: 6, codec: 'S_TEXT/UTF8', language: 'ger', encrypted: true },
    { number: 7, codec: 'S_TEXT/UTF8', language: 'ita', compression: { algo: 1 } },
    { number: 8, type: 2, codec: 'A_AAC', language: 'jpn' },
  ] });
  const { m } = await openFile(file);
  assert.deepEqual(m.subtitles, [
    { number: 2, codec: 'S_TEXT/UTF8', language: 'fre', title: 'Français', default: true, forced: false, hi: false, text: true },
    { number: 3, codec: 'S_TEXT/ASS', language: 'en-US', title: 'Signs', default: false, forced: true, hi: false, text: true },
    { number: 4, codec: 'S_HDMV/PGS', language: 'spa', title: '', default: true, forced: false, hi: false, text: false },
    { number: 5, codec: 'S_TEXT/UTF8', language: 'eng', title: '', default: true, forced: false, hi: true, text: true },
    { number: 6, codec: 'S_TEXT/UTF8', language: 'ger', title: '', default: true, forced: false, hi: false, text: false },
    { number: 7, codec: 'S_TEXT/UTF8', language: 'ita', title: '', default: true, forced: false, hi: false, text: false },
  ], 'the video and the sound are not listed; a track with no language is English, as the format says');
  assert.deepEqual([...(await m.words([4, 6, 7, 8, 99])).cues.keys()], [], 'nothing to read for tracks that are not words');
});

test('with an index, the lines come from a few small reads', async () => {
  const file = mkv({ tracks: TWO_TRACKS, clusters: STORY });
  const { m, stats } = await openFile(file);
  const seen = [];
  const { cues, fromIndex } = await m.words([2, 3], { onProgress: (x) => seen.push(x) });
  assert.equal(fromIndex, true);
  assert.deepEqual(cues.get(2), FRENCH);
  assert.deepEqual(cues.get(3), ENGLISH);
  assert.ok(file.length > 1_000_000 && stats.bytes < file.length / 5, `read ${stats.bytes} of ${file.length} bytes`);
  assert.equal(seen.at(-1), 1);
  assert.ok(seen.every((x) => x >= 0 && x <= 1));
  assert.deepEqual([...(await m.words([2])).cues.keys()], [2], 'only the tracks asked for');
});

test('the index lines are read 12 at a time, each place once, the ones near where you watch first; a long line comes whole', async () => {
  const long = `A very long line. ${'word '.repeat(1200)}end`;
  const clusters = Array.from({ length: 20 }, (_, i) => ({ time: i * 10_000,
    items: Array.from({ length: 15 }, (_, k) => ({ track: 2, rel: k * 500, text: i === 7 && k === 3 ? long : `line ${i}.${k}`, duration: 400 })) }));
  const file = mkv({ tracks: TWO_TRACKS, clusters });
  let inFlight = 0;
  let most = 0;
  const places = new Map();
  const read = async (offset, length) => {
    assert.ok(offset >= 0 && length > 0 && offset + length <= file.length, `only places inside the file: ${offset}+${length}`);
    places.set(offset, (places.get(offset) || 0) + 1);
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1)); // a real read takes time: the pool fills
    inFlight--;
    return new Uint8Array(file.subarray(offset, offset + length));
  };
  const m = await openMkv(read, file.length);
  places.clear();
  most = 0;
  const batches = [];
  const got = await m.words([2], { from: 105, batchMs: 0, onLines: (cues) => batches.push(cues.get(2).map((c) => c.start)) });
  assert.equal(got.fromIndex, true);
  assert.equal(got.cues.get(2).length, 300);
  assert.equal(got.cues.get(2).find((c) => c.start === 71.5).text, long.trim(), 'longer than the first read of its place');
  assert.ok(most > 1 && most <= 12, `${most} reads at the same time`);
  assert.equal([...places.values()].filter((n) => n > 1).length, 1, 'each place once, but the long line twice');
  assert.equal(got.stats.reads, places.size + [...places.values()].reduce((a, n) => a + n - 1, 0), 'the log counts every read');
  assert.ok(got.stats.readMs > 0 && got.stats.bytes > 0);
  assert.ok(batches[0].length && Math.min(...batches[0]) >= 100 && Math.min(...batches[0]) < 120, `the first lines are where you watch: ${batches[0].slice(0, 3)}`);
  assert.ok(batches[0].every((t) => t >= 100), 'nothing from the start in the first round');
});

test('a line at the very end of the file, and an index that does not fit the file', async () => {
  const clusters = [{ time: 0, items: [{ track: 2, rel: 1000, text: 'the last bytes of the file', duration: 500, bare: true }] }];
  const want = [{ start: 1, end: 1.5, text: 'the last bytes of the file' }];
  const file = mkv({ tracks: TWO_TRACKS, clusters });
  const read = async (offset, length) => {
    assert.ok(offset >= 0 && length > 0 && offset + length <= file.length, `a place past the end: ${offset}+${length} of ${file.length}`);
    return new Uint8Array(file.subarray(offset, offset + length));
  };
  const got = await (await openMkv(read, file.length)).words([2]);
  assert.deepEqual([got.fromIndex, got.cues.get(2)], [true, want]);

  for (const shift of [1, 7, 100_000, 50_000_000]) {
    const { m } = await openFile(mkv({ tracks: TWO_TRACKS, clusters: STORY, shift }));
    const wrong = await m.words([2, 3]);
    assert.deepEqual([wrong.fromIndex, wrong.cues.get(2), wrong.cues.get(3)], [false, FRENCH, ENGLISH], `the index is ${shift} bytes off: the file is walked`);
  }
});

test('indexOnly: with no index for the track, nothing more is read', async () => {
  const file = mkv({ tracks: TWO_TRACKS, clusters: STORY, index: 'none' });
  const { m, stats } = await openFile(file);
  const before = stats.bytes;
  const got = await m.words([2, 3], { indexOnly: true });
  assert.deepEqual([got.fromIndex, got.cues.get(2), got.cues.get(3)], [false, [], []]);
  assert.ok(stats.bytes - before < 100_000, `read ${stats.bytes - before} bytes`);
  assert.deepEqual((await m.words([2, 3], { scan: true })).cues.get(2), FRENCH, 'the caller then reads the whole file, for every track at once');
});

test('with no index for the subtitles, the whole file is walked and gives the same lines', async () => {
  for (const index of ['none', false]) {
    const file = mkv({ tracks: TWO_TRACKS, clusters: STORY, index });
    const { m, stats } = await openFile(file);
    const seen = [];
    const { cues, fromIndex } = await m.words([2, 3], { onProgress: (x) => seen.push(x) });
    assert.equal(fromIndex, false, String(index));
    assert.deepEqual(cues.get(2), FRENCH);
    assert.deepEqual(cues.get(3), ENGLISH);
    assert.ok(stats.bytes > file.length / 2, 'this way reads the file');
    assert.ok(seen.length > 2 && seen.every((x, i) => i === 0 || x >= seen[i - 1]), 'progress only goes up');
  }
});

test('an index that names the cluster only, or a wrong place in it: that cluster is walked', async () => {
  for (const options of [{ index: 'cluster' }, { index: 'exact', lie: true }]) {
    const { m } = await openFile(mkv({ tracks: TWO_TRACKS, clusters: STORY, ...options }));
    const { cues, fromIndex } = await m.words([2, 3]);
    assert.equal(fromIndex, true, JSON.stringify(options));
    assert.deepEqual(cues.get(2), FRENCH);
    assert.deepEqual(cues.get(3), ENGLISH);
  }
});

test('a track that the index does not name is empty, until the whole file is read', async () => {
  // The index lists track 2 only (as a tool told to index one track would write it).
  const clusters = [{ time: 0, items: [{ track: 2, rel: 1000, text: 'Bonjour.', duration: 1500 }] }];
  const file = mkv({ tracks: TWO_TRACKS, clusters });
  // Put a line of track 3 in, after the index is made: the same cluster bytes plus one block.
  const withHidden = mkv({ tracks: TWO_TRACKS, index: 'none', clusters: [{ time: 0, items: [...clusters[0].items, { track: 3, rel: 1200, text: ass('Hello'), duration: 2000 }] }] });
  assert.deepEqual((await (await openFile(file)).m.words([2, 3])).cues.get(3), []);
  const { m } = await openFile(withHidden);
  assert.deepEqual((await m.words([3], { scan: true })).cues.get(3), [{ start: 1.2, end: 3.2, text: 'Hello' }]);
});

test('lines with no length end at the next line, or after 5 seconds', async () => {
  const clusters = [{ time: 0, items: [
    { track: 2, rel: 1000, text: 'one', simple: true },
    { track: 2, rel: 3000, text: 'two', simple: true },
    { track: 2, rel: 20_000, text: 'three', simple: true, cueDuration: 700 },
    { track: 2, rel: 30_000, text: 'last', simple: true },
  ] }];
  const want = (third) => [{ start: 1, end: 3, text: 'one' }, { start: 3, end: 8, text: 'two' }, third, { start: 30, end: 35, text: 'last' }];
  assert.deepEqual((await (await openFile(mkv({ tracks: TWO_TRACKS, clusters }))).m.words([2])).cues.get(2), want({ start: 20, end: 20.7, text: 'three' }),
    'the index can hold the length');
  assert.deepEqual((await (await openFile(mkv({ tracks: TWO_TRACKS, clusters, index: 'none' }))).m.words([2])).cues.get(2), want({ start: 20, end: 25, text: 'three' }));
});

test('packed tracks: zlib, and blocks with their first bytes left out', async () => {
  const tracks = [
    { number: 2, compression: { algo: 0 } },
    { number: 3, compression: { algo: 3, settings: Buffer.from('Dia') } },
  ];
  const clusters = [{ time: 0, items: [
    { track: 2, rel: 1000, bytes: zlib.deflateSync(Buffer.from('Packed words, é à ü')), duration: 1000 },
    { track: 3, rel: 2000, bytes: Buffer.from('logue'), duration: 1000 },
    { track: 2, rel: 4000, bytes: Buffer.from('not zlib at all'), duration: 1000 },
  ] }];
  for (const index of ['exact', 'none']) {
    const { cues } = await (await openFile(mkv({ tracks, clusters, index }))).m.words([2, 3]);
    assert.deepEqual(cues.get(2), [{ start: 1, end: 2, text: 'Packed words, é à ü' }], 'a block that does not unpack is left out');
    assert.deepEqual(cues.get(3), [{ start: 2, end: 3, text: 'Dialogue' }]);
  }
});

test('a recorded live stream: the segment and the clusters have no size', async () => {
  const { m } = await openFile(mkv({ tracks: TWO_TRACKS, clusters: STORY, index: false, live: true }));
  const { cues } = await m.words([2, 3]);
  assert.deepEqual(cues.get(2), FRENCH);
  assert.deepEqual(cues.get(3), ENGLISH);
});

test('filler and checksum elements between the parts change nothing', async () => {
  const { m } = await openFile(mkv({ tracks: TWO_TRACKS, clusters: STORY, junk: true }));
  assert.equal(m.subtitles.length, 2);
  const { cues, fromIndex } = await m.words([2, 3]);
  assert.equal(fromIndex, true);
  assert.deepEqual(cues.get(2), FRENCH);
});

test('a line found twice (by the index, and by the walk for its neighbour) shows once', async () => {
  const clusters = [{ time: 0, items: [
    { track: 2, rel: 1000, text: 'found by its place', duration: 500 },
    { track: 2, rel: 2000, text: 'its place is wrong', duration: 500, lie: true },
  ] }];
  const { cues } = await (await openFile(mkv({ tracks: TWO_TRACKS, clusters }))).m.words([2]);
  assert.deepEqual(cues.get(2), [{ start: 1, end: 1.5, text: 'found by its place' }, { start: 2, end: 2.5, text: 'its place is wrong' }]);
});

test('an index entry that points at another track\'s line does not put that line in this track', async () => {
  const clusters = [{ time: 0, items: [
    { track: 2, rel: 1000, text: 'French words', duration: 500, pointsAt: 1 },
    { track: 3, rel: 1000, text: ass('English words'), duration: 500 },
  ] }];
  const { cues } = await (await openFile(mkv({ tracks: TWO_TRACKS, clusters }))).m.words([2, 3]);
  assert.deepEqual(cues.get(2), [{ start: 1, end: 1.5, text: 'French words' }]);
  assert.deepEqual(cues.get(3), [{ start: 1, end: 1.5, text: 'English words' }]);
});

test('a line stored before its cluster\'s time, and a block of several frames', async () => {
  const clusters = [{ time: 10_000, items: [
    { track: 2, rel: -500, text: 'a little early', duration: 1000 },
    { track: 2, rel: 2000, text: 'two frames, not a line', laced: true },
    { track: 2, rel: 5000, text: 'in time', duration: 1000 },
  ] }];
  const { cues } = await (await openFile(mkv({ tracks: TWO_TRACKS, clusters, index: 'none' }))).m.words([2]);
  assert.deepEqual(cues.get(2), [{ start: 9.5, end: 10.5, text: 'a little early' }, { start: 15, end: 16, text: 'in time' }]);
});

test('another time unit, WebVTT blocks and old Windows text', async () => {
  const tracks = [{ number: 2, codec: 'D_WEBVTT/SUBTITLES' }, { number: 3, codec: 'S_TEXT/WEBVTT' }, { number: 4, codec: 'S_TEXT/ASCII' }];
  const clusters = [{ time: 100, items: [
    { track: 2, rel: 10, text: 'cue-7\nalign:start\n<v Anna>Hi there', duration: 20 },
    { track: 3, rel: 20, text: '<c.yellow>Plain cue</c>', duration: 20 },
    { track: 4, rel: 30, bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x85]), duration: 10 }, // "café …" in Windows-1252
  ] }];
  const file = mkv({ tracks, clusters, scale: 100_000_000 }); // one unit = 0.1 s
  const { cues } = await (await openFile(file)).m.words([2, 3, 4]);
  assert.deepEqual(cues.get(2), [{ start: 11, end: 13, text: 'Hi there' }]);
  assert.deepEqual(cues.get(3), [{ start: 12, end: 14, text: 'Plain cue' }]);
  assert.deepEqual(cues.get(4), [{ start: 13, end: 14, text: 'café …' }]);
});

test('stopped() ends the work early', async () => {
  const long = Array.from({ length: 90 }, (_, i) => ({ time: i * 10_000, items: [{ track: 2, rel: 0, text: `line ${i}`, duration: 1000 }] }));
  for (const index of ['none', 'exact']) {
    const file = mkv({ tracks: TWO_TRACKS, clusters: long, index });
    const { m, stats } = await openFile(file);
    const all = await m.words([2]);
    assert.equal(all.cues.get(2).length, 90, 'all of it, when nothing stops it');
    if (index === 'none') assert.equal(all.stats.end, 'done');
    const before = stats.bytes;
    let asked = 0;
    const { cues, stats: walk } = await m.words([2], { stopped: () => ++asked > 2 });
    assert.ok(cues.get(2).length < 30, `${index}: ${cues.get(2).length} lines before it stopped`);
    if (index === 'none') {
      assert.equal(walk.end, 'stopped');
      assert.ok(stats.bytes - before < file.length / 2, `it did not read the rest of the file: ${stats.bytes - before} of ${file.length}`);
    }
  }
});

test('a walk through the whole file starts where you watch, gives the lines as it goes, and says what it read', async () => {
  const long = Array.from({ length: 40 }, (_, i) => ({ time: i * 10_000, items: [{ track: 2, rel: 500, text: `line ${i}`, duration: 1000 }] }));
  for (const index of ['none', false]) { // the index places the clusters (video only), or there is no index
    const file = mkv({ tracks: TWO_TRACKS, clusters: long, index });
    const { m } = await openFile(file);
    const plain = await m.words([2], { scan: true });
    assert.deepEqual([plain.stats.end, plain.stats.clusters, plain.stats.blocks], ['done', 40, 40]);
    assert.ok(plain.stats.bytes >= file.length * 0.9, 'it read the file');
    const batches = [];
    const got = await m.words([2], { scan: true, from: 205, batchMs: 0, onLines: (cues) => batches.push(cues.get(2).map((c) => c.start)) });
    assert.deepEqual(got.cues.get(2), plain.cues.get(2), 'the same lines in the end');
    assert.ok(batches.length >= 10, `${batches.length} batches`);
    if (index === 'none') {
      assert.deepEqual(batches[0], [200.5], 'the first lines are where you watch (the cluster at 200 s)');
      assert.ok(batches.findIndex((b) => b.includes(0.5)) > batches.findIndex((b) => b.includes(390.5)), 'the start comes after the end');
    } else assert.deepEqual(batches[0], [0.5], 'with no index the walk starts at the start');
    for (let k = 1; k < batches.length; k++) assert.ok(batches[k].length >= batches[k - 1].length, 'a batch never loses a line');
    assert.ok(batches.every((b) => b.every((t, i) => !i || b[i - 1] <= t)), 'each batch in time order');
    const past = await m.words([2], { scan: true, from: 99_999 });
    assert.deepEqual(past.cues.get(2), plain.cues.get(2), 'a place after the end: all of it all the same');
  }
});

test('a walk stops at damage in the file, keeps the lines before it, and says so', async () => {
  const long = Array.from({ length: 10 }, (_, i) => ({ time: i * 10_000, items: [{ track: 2, rel: 500, text: `line ${i}`, duration: 1000 }] }));
  const file = Buffer.from(mkv({ tracks: TWO_TRACKS, clusters: long, index: false }));
  const clusterId = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
  let at = -1;
  for (let k = 0; k < 6; k++) at = file.indexOf(clusterId, at + 1); // the sixth cluster
  file.fill(0, at, at + 8); // its head is gone
  const { m } = await openFile(file);
  const got = await m.words([2], { scan: true });
  assert.equal(got.stats.end, 'damaged');
  assert.deepEqual(got.cues.get(2).map((c) => c.text), ['line 0', 'line 1', 'line 2', 'line 3', 'line 4']);
});

// ---- the audio tracks

const SOUND = [
  { number: 2, type: 2, codec: 'A_DTS', language: 'fre', channels: 6 },
  { number: 3, type: 2, codec: 'A_EAC3', language: 'tam', name: 'www.example.io - [DD+ 5.1]', channels: 6 },
  { number: 4, type: 2, codec: 'A_AAC', language: 'hin', channels: 2, wideType: true },
  { number: 5, type: 2, codec: 'A_EAC3', ietf: 'en', channels: 6 },
  { number: 6, codec: 'S_TEXT/UTF8', language: 'eng' },
];
const patched = (file, p) => Buffer.concat([file.subarray(0, p.at), Buffer.from(p.bytes), file.subarray(p.at + p.bytes.length)]);

test('the audio tracks: language, name, channels, which ones play, and which one the browser plays by itself', async () => {
  const { m } = await openFile(mkv({ tracks: SOUND, clusters: [] }));
  assert.deepEqual(m.audio.map(({ number, codec, language, title, channels, playable, native }) => [number, codec, language, title, channels, playable, native]), [
    [2, 'A_DTS', 'fre', '', 6, false, false],
    [3, 'A_EAC3', 'tam', 'www.example.io - [DD+ 5.1]', 6, true, true],
    [4, 'A_AAC', 'hin', '', 2, true, false],
    [5, 'A_EAC3', 'en', '', 6, true, false],
  ], 'the first track the browser can play is the one it plays');
  assert.deepEqual(m.subtitles.map((s) => s.number), [6]);
});

test('onlyAudio: a few bytes of the track list change, and then the chosen track is the only audio track', async () => {
  for (const crc of [false, true]) {
    const file = mkv({ tracks: SOUND, clusters: STORY.map((c) => ({ ...c, items: c.items.filter((it) => it.track === 2).map((it) => ({ ...it, track: 6 })) })), crc });
    const { m } = await openFile(file);
    for (const keep of [3, 4, 5, 2]) {
      const p = m.onlyAudio(keep);
      assert.ok(p.at > 0 && p.bytes.length < 1000, 'the track list only');
      const changed = [...p.bytes].map((x, i) => (x === file[p.at + i] ? -1 : i)).filter((i) => i >= 0);
      assert.ok(changed.length >= 3 && changed.length <= 3 + 4, `${changed.length} bytes: three types and the CRC`);
      const after = patched(file, p);
      assert.equal(after.length, file.length, 'nothing in the file moves');
      const again = (await openFile(after)).m;
      assert.deepEqual(again.audio.map((a) => a.number), [keep], `only ${keep} is left`);
      assert.deepEqual(again.subtitles.map((s) => s.number), [6], 'the other tracks stay');
      const lines = await again.words([6]);
      assert.deepEqual([lines.fromIndex, lines.cues.get(6)], [true, FRENCH], 'the index still fits the file');
      if (crc) {
        const list = after.subarray(p.at, p.at + p.bytes.length);
        assert.equal(list[0], 0xbf, 'the CRC-32 comes first');
        assert.equal(list.readUInt32LE(2), zlib.crc32(list.subarray(6)), 'the CRC-32 fits the changed list');
      }
    }
    assert.equal(m.onlyAudio(6), null, 'a subtitle track is not an audio track');
    assert.equal(m.onlyAudio(99), null);
  }
});

const ffmpeg = findFfmpeg();
test('a file that ffmpeg wrote: the same words as its subtitle files, found by the index', { skip: !ffmpeg && 'ffmpeg not found' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrp-mkv-'));
  try {
    const srt = ['1', '00:00:01,000 --> 00:00:02,500', 'Bonjour <i>à tous</i>.', '', '2', '00:00:04,000 --> 00:00:05,250', 'Deuxième ligne', 'sur deux lignes', '', '3', '00:00:08,100 --> 00:00:09,900', 'Fin.', ''].join('\n');
    const assFile = ['[Script Info]', 'ScriptType: v4.00+', '', '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1', '', '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:02.00,0:00:03.50,Default,,0,0,0,,{\\an8}Hello, with a comma\\Nand a second line',
      'Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,Bye', ''].join('\n');
    fs.writeFileSync(path.join(dir, 'a.srt'), srt);
    fs.writeFileSync(path.join(dir, 'b.ass'), assFile);
    const out = path.join(dir, 'film.mkv');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=10', '-i', path.join(dir, 'a.srt'), '-i', path.join(dir, 'b.ass'),
      '-map', '0:v', '-map', '1:0', '-map', '2:0', '-c:v', 'libx264', '-preset', 'veryfast', '-c:s:0', 'srt', '-c:s:1', 'ass',
      '-metadata:s:s:0', 'language=fre', '-metadata:s:s:0', 'title=Complet', '-metadata:s:s:1', 'language=eng', '-disposition:s:1', 'forced', out], { windowsHide: true });
    const file = fs.readFileSync(out);
    const { m } = await openFile(file);
    assert.deepEqual(m.subtitles.map((s) => [s.codec, s.language, s.title, s.forced, s.text]), [['S_TEXT/UTF8', 'fre', 'Complet', false, true], ['S_TEXT/ASS', 'eng', '', true, true]]);
    const [french, english] = m.subtitles.map((s) => s.number);
    const near = (got, want) => {
      assert.equal(got.length, want.length);
      got.forEach((c, i) => {
        assert.equal(c.text, want[i].text);
        assert.ok(Math.abs(c.start - want[i].start) < 0.002 && Math.abs(c.end - want[i].end) < 0.002, `${c.start}-${c.end} for ${want[i].start}-${want[i].end}`);
      });
    };
    for (const scan of [false, true]) {
      const { cues, fromIndex } = await m.words([french, english], { scan });
      assert.equal(fromIndex, !scan, 'ffmpeg lists every subtitle line in the index');
      near(cues.get(french), parseSubtitles(srt));
      near(cues.get(english), parseSubtitles(assFile));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that ffmpeg wrote, with three audio tracks: after onlyAudio, ffmpeg itself hears the chosen one', { skip: !ffmpeg && 'ffmpeg not found' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrp-mkv-'));
  const run = (args) => execFileSync(ffmpeg, ['-v', 'error', ...args], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const ffprobe = path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
  try {
    const out = path.join(dir, 'three.mkv');
    run(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=4', ...[300, 700, 1500].flatMap((f) => ['-f', 'lavfi', '-i', `sine=frequency=${f}:duration=4`]),
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac',
      '-metadata:s:a:0', 'language=tam', '-metadata:s:a:1', 'language=hin', '-metadata:s:a:2', 'language=eng', out]);
    const file = fs.readFileSync(out);
    const { m } = await openFile(file);
    assert.deepEqual(m.audio.map((a) => [a.language, a.native]), [['tam', true], ['hin', false], ['eng', false]]);
    const sound = (f, k) => run(['-i', f, '-map', `0:a:${k}`, '-f', 'md5', '-']).trim();
    for (const [k, a] of m.audio.entries()) {
      const p = m.onlyAudio(a.number);
      if (!k) assert.equal(p.bytes[0], 0xbf, 'ffmpeg writes a CRC-32 first in the track list: this file checks it');
      const changed = path.join(dir, `only-${k}.mkv`);
      fs.writeFileSync(changed, patched(file, p));
      const streams = execFileSync(ffprobe, ['-v', 'warning', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', changed],
        { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.deepEqual(streams.trim().split(/\r?\n/), ['video', 'audio'], 'one audio stream');
      const warnings = execFileSync(ffprobe, ['-v', 'warning', '-i', changed], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.ok(!/crc/i.test(warnings), `no CRC warning: ${warnings}`);
      assert.equal(sound(changed, 0), sound(out, k), `the audio of the copy is track ${k} of the file`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
