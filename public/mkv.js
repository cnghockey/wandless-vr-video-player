// The text subtitles inside a Matroska (.mkv) video, read by the page itself. A video picked on the headset has no
// laptop to take them out with ffmpeg, and the browser shows none of them.
// No DOM. The caller gives read(offset, length) -> Promise<Uint8Array> (a slice of the file) and the file's size.
//
// A Matroska file is a tree of elements: an ID, a size, then the data. The subtitle lines are small blocks spread
// through the whole file, among the pictures and the sound. Two ways to find them:
//   - the index (Cues): the usual tools (mkvmerge, ffmpeg) list every subtitle line there. Each line is a small
//     read at a known place. A film has a thousand of them: they are read POOL at a time, the ones near where you
//     watch first. (One Blob made of many slices was tried for this: on a Quest it did not finish a film's lines in a
//     minute, 2026-12-04.)
//   - no index for the subtitles: walk every block of the file. This reads the whole file once.
import { cleanCueText, assWords, decodeText } from './core.js';

const ID = {
  EBML: 0x1a45dfa3, SEGMENT: 0x18538067, SEEKHEAD: 0x114d9b74, SEEK: 0x4dbb, SEEKID: 0x53ab, SEEKPOS: 0x53ac,
  INFO: 0x1549a966, SCALE: 0x2ad7b1, TRACKS: 0x1654ae6b, ENTRY: 0xae, NUMBER: 0xd7, TYPE: 0x83, CODEC: 0x86,
  LANGUAGE: 0x22b59c, LANGUAGE_IETF: 0x22b59d, NAME: 0x536e, DEFAULT: 0x88, FORCED: 0x55aa, HEARING: 0x55ab,
  ENCODINGS: 0x6d80, ENCODING: 0x6240, ENC_SCOPE: 0x5032, ENC_TYPE: 0x5033, COMPRESSION: 0x5034, ALGO: 0x4254,
  SETTINGS: 0x4255, CLUSTER: 0x1f43b675, TIME: 0xe7, SIMPLE: 0xa3, GROUP: 0xa0, BLOCK: 0xa1, DURATION: 0x9b,
  CUES: 0x1c53bb6b, POINT: 0xbb, CUE_TIME: 0xb3, POSITIONS: 0xb7, CUE_TRACK: 0xf7, CUE_CLUSTER: 0xf1, CUE_REL: 0xf0,
  CUE_DURATION: 0xb2, TAGS: 0x1254c367, ATTACHMENTS: 0x1941a469, CHAPTERS: 0x1043a770, AUDIO: 0xe1, CHANNELS: 0x9f,
  CRC: 0xbf,
};
// What can follow a cluster. A cluster of unknown size (a recorded live stream) ends where one of these starts.
const TOP_LEVEL = new Set([ID.SEEKHEAD, ID.INFO, ID.TRACKS, ID.CLUSTER, ID.CUES, ID.TAGS, ID.ATTACHMENTS, ID.CHAPTERS]);
const AUDIO_TRACK = 0x02;
const SUBTITLE_TRACK = 0x11;
// A track type that players leave out ("logo" in the format; ffmpeg, and so the browser, skips the track).
const SKIPPED_TRACK = 0x10;
// Sound the headset browser cannot play (README: DTS does not play). Such a track is listed, not offered.
const NOT_PLAYABLE = /^A_(DTS|TRUEHD|MLP|REAL|QUICKTIME|MS\/ACM)/;
// Subtitles stored as words. Picture subtitles (S_HDMV/PGS, S_VOBSUB, S_DVBSUB) cannot show.
const ASS = new Set(['S_TEXT/ASS', 'S_TEXT/SSA', 'S_ASS', 'S_SSA']);
const VTT_WITH_HEADER = new Set(['D_WEBVTT/SUBTITLES', 'D_WEBVTT/CAPTIONS', 'D_WEBVTT/DESCRIPTIONS']);
const TEXT = new Set(['S_TEXT/UTF8', 'S_TEXT/ASCII', 'S_TEXT/WEBVTT', ...ASS, ...VTT_WITH_HEADER]);

const MAX_HEADER = 32 * 1024 * 1024; // the track list or the index, held in memory: far more than a real one
const MAX_BLOCK = 1024 * 1024; // one subtitle line is a few hundred bytes; a larger block is a picture
const SCAN_AHEAD = 8 * 1024 * 1024; // walking the whole file: read this much at a time
const BATCH_MS = 1000; // walking the whole file: give the lines found so far this often
const LINE_BYTES = 2048; // jumping to one line: its block is in these bytes, or a second read gets the rest
const POOL = 12; // small reads at the same time
const CHUNK = 48; // index entries read in one round (their clusters' heads, then their lines)
const LAST_LINE_SECONDS = 5; // a line with no length shows until the next one, at most this long

// An EBML number is 1 to 8 bytes. The count of zero bits before the first 1 bit of the first byte gives its length.
const numberLength = (first) => (first ? Math.clz32(first) - 23 : 0);

function readId(b, i) {
  const n = numberLength(b[i]);
  if (!n || n > 4 || i + n > b.length) return null;
  let value = 0;
  for (let k = 0; k < n; k++) value = value * 256 + b[i + k];
  return { value, length: n };
}

// A size, or a track number. value -1 = "unknown size" (every bit is 1).
function readSize(b, i) {
  const n = numberLength(b[i]);
  if (!n || i + n > b.length) return null;
  const mask = 0xff >> n;
  let value = b[i] & mask;
  let unknown = value === mask;
  for (let k = 1; k < n; k++) {
    value = value * 256 + b[i + k];
    if (b[i + k] !== 0xff) unknown = false;
  }
  return { value: unknown ? -1 : value, length: n };
}

const uint = (b) => {
  let v = 0;
  for (const x of b.subarray(0, 8)) v = v * 256 + x;
  return v;
};
const text = (b) => new TextDecoder().decode(b).replace(/\0+$/, '');

// The elements inside b[start..end), one level down: { id, data, end } (data and end are places in b).
function* children(b, start = 0, end = b.length) {
  let p = start;
  while (p < end) {
    const id = readId(b, p);
    const size = id && readSize(b, p + id.length);
    if (!size) return;
    const data = p + id.length + size.length;
    const stop = size.value < 0 ? end : Math.min(end, data + size.value);
    yield { id: id.value, start: p, data, end: stop };
    p = stop;
  }
}

// Reads the file through one buffer, so a walk over many small elements costs few reads.
class Reader {
  constructor(read, size) {
    Object.assign(this, { read, size, at: 0, buffer: new Uint8Array(0), ahead: 65536 });
  }

  async bytes(offset, length) {
    if (!(offset >= 0) || offset >= this.size) return new Uint8Array(0);
    const want = Math.min(length, this.size - offset);
    const from = offset - this.at;
    if (from >= 0 && from + want <= this.buffer.length) return this.buffer.subarray(from, from + want);
    const got = await this.read(offset, Math.min(Math.max(want, this.ahead), this.size - offset));
    this.buffer = got instanceof Uint8Array ? got : new Uint8Array(got);
    this.at = offset;
    return this.buffer.subarray(0, Math.min(want, this.buffer.length));
  }

  // The element that starts at `offset`: { id, size (-1 = unknown), data, end (-1 = unknown) }, or null.
  async head(offset) {
    const b = await this.bytes(offset, 12);
    const id = readId(b, 0);
    const size = id && readSize(b, id.length);
    if (!size) return null;
    const data = offset + id.length + size.length;
    return { id: id.value, size: size.value, data, end: size.value < 0 ? -1 : data + size.value };
  }
}

function readTracks(b) {
  const out = [];
  for (const entry of children(b)) {
    if (entry.id !== ID.ENTRY) continue;
    // The format's own defaults: a track with no language is English, and it is a default track.
    // typeAt: where the track's type is, in b (-1: not written), so the type can be changed in place.
    const t = { number: 0, type: 0, codec: '', language: 'eng', title: '', default: true, forced: false, hi: false, compression: null, readable: true,
      channels: 0, typeAt: -1, typeLength: 0 };
    let ietf = '';
    for (const c of children(b, entry.data, entry.end)) {
      const v = b.subarray(c.data, c.end);
      if (c.id === ID.NUMBER) t.number = uint(v);
      else if (c.id === ID.TYPE) Object.assign(t, { type: uint(v), typeAt: c.data, typeLength: c.end - c.data });
      else if (c.id === ID.AUDIO) {
        for (const a of children(b, c.data, c.end)) if (a.id === ID.CHANNELS) t.channels = uint(b.subarray(a.data, a.end));
      }
      else if (c.id === ID.CODEC) t.codec = text(v);
      else if (c.id === ID.LANGUAGE) t.language = text(v);
      else if (c.id === ID.LANGUAGE_IETF) ietf = text(v);
      else if (c.id === ID.NAME) t.title = text(v);
      else if (c.id === ID.DEFAULT) t.default = uint(v) !== 0;
      else if (c.id === ID.FORCED) t.forced = uint(v) !== 0;
      else if (c.id === ID.HEARING) t.hi = uint(v) !== 0;
      else if (c.id === ID.ENCODINGS) readEncodings(b, c, t);
    }
    if (ietf) t.language = ietf;
    out.push(t);
  }
  return out;
}

// How the track's blocks are packed: zlib, or "the first bytes of each block are left out" (they are in the header).
// Anything else (encryption, bzip2, LZO, two steps) cannot be read here.
function readEncodings(b, list, t) {
  let count = 0;
  for (const enc of children(b, list.data, list.end)) {
    if (enc.id !== ID.ENCODING) continue;
    count++;
    let type = 0;
    let scope = 1;
    let algo = 0;
    let settings = new Uint8Array(0);
    let compressed = false;
    for (const c of children(b, enc.data, enc.end)) {
      const v = b.subarray(c.data, c.end);
      if (c.id === ID.ENC_TYPE) type = uint(v);
      else if (c.id === ID.ENC_SCOPE) scope = uint(v);
      else if (c.id === ID.COMPRESSION) {
        compressed = true;
        for (const k of children(b, c.data, c.end)) {
          if (k.id === ID.ALGO) algo = uint(b.subarray(k.data, k.end));
          else if (k.id === ID.SETTINGS) settings = b.slice(k.data, k.end);
        }
      }
    }
    if (type !== 0 || !compressed) t.readable = false;
    else if (!(scope & 1)) continue; // only the codec's own header is packed, not the blocks
    else if (algo === 0) t.compression = { zlib: true };
    else if (algo === 3) t.compression = { prefix: settings };
    else t.readable = false;
  }
  if (count > 1) t.readable = false;
}

// One block: its track, its time inside the cluster, its bytes. null for a block that holds several frames
// (sound does that; a subtitle line never does).
function readBlock(b) {
  const track = readSize(b, 0);
  if (!track || track.value < 0 || b.length < track.length + 3) return null;
  const i = track.length;
  if (b[i + 2] & 0x06) return null;
  return { track: track.value, rel: ((b[i] << 8) | b[i + 1]) << 16 >> 16, bytes: b.slice(i + 3) };
}

// The block element at the start of b (a SimpleBlock, or a BlockGroup with its length):
// { track, rel, bytes, duration }, null (no block there), or { more: n } (b is too short: the element is n bytes).
// The entries of an index (the Cues element's data): [{ track, time, cluster, rel, duration }].
function readCuePoints(b) {
  const out = [];
  for (const point of children(b)) {
    if (point.id !== ID.POINT) continue;
    let time = 0;
    const places = [];
    for (const c of children(b, point.data, point.end)) {
      if (c.id === ID.CUE_TIME) time = uint(b.subarray(c.data, c.end));
      else if (c.id === ID.POSITIONS) {
        const place = { track: 0, cluster: -1, rel: -1, duration: null };
        for (const k of children(b, c.data, c.end)) {
          const v = uint(b.subarray(k.data, k.end));
          if (k.id === ID.CUE_TRACK) place.track = v;
          else if (k.id === ID.CUE_CLUSTER) place.cluster = v;
          else if (k.id === ID.CUE_REL) place.rel = v;
          else if (k.id === ID.CUE_DURATION) place.duration = v;
        }
        places.push(place);
      }
    }
    for (const place of places) out.push({ ...place, time });
  }
  return out;
}

// The lines of one track as found, put in time order, each with its end: its own length, else the next line's
// start, at most LAST_LINE_SECONDS. A new array: the found lines stay as they are (more may come).
function finishLines(list) {
  const sorted = list.slice().sort((x, y) => x.start - y.start);
  const out = [];
  let j = 0;
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    let end = c.end;
    if (end === null) {
      if (j <= i) j = i + 1;
      while (j < sorted.length && sorted[j].start <= c.start) j++;
      end = Math.min(j < sorted.length ? sorted[j].start : Infinity, c.start + LAST_LINE_SECONDS);
    }
    if (end > c.start) out.push({ start: c.start, end, text: c.text });
  }
  return out;
}

function blockElement(b) {
  const id = readId(b, 0);
  const size = id && readSize(b, id.length);
  if (!size || size.value < 0 || size.value > MAX_BLOCK || (id.value !== ID.SIMPLE && id.value !== ID.GROUP)) return null;
  const data = id.length + size.length;
  if (b.length < data + size.value) return { more: data + size.value };
  const body = b.subarray(data, data + size.value);
  if (id.value === ID.SIMPLE) {
    const block = readBlock(body);
    return block && { ...block, duration: null };
  }
  let block = null;
  let duration = null;
  for (const c of children(body)) {
    if (c.id === ID.BLOCK) block = readBlock(body.subarray(c.data, c.end));
    else if (c.id === ID.DURATION) duration = uint(body.subarray(c.data, c.end));
  }
  return block && { ...block, duration };
}

let crcTable = null;
function crc32(parts) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const part of parts) for (const x of part) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function unpack(bytes, compression) {
  if (!compression) return bytes;
  if (compression.prefix) {
    const out = new Uint8Array(compression.prefix.length + bytes.length);
    out.set(compression.prefix);
    out.set(bytes, compression.prefix.length);
    return out;
  }
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

// The words of one block, as the page shows them.
function wordsOf(codec, raw) {
  const src = raw.replace(/\r\n?/g, '\n');
  if (ASS.has(codec)) return assWords(src.split(',').slice(8).join(',')); // ReadOrder,Layer,Style,Name,3 margins,Effect,Text
  if (VTT_WITH_HEADER.has(codec)) return cleanCueText(src.split('\n').slice(2).join('\n')); // the cue's name, its settings, then its words
  return cleanCueText(src);
}

// Opens a Matroska file. Returns null when the bytes are not one, else:
//   audio: [{ number, codec, language, title, default, channels, playable, native }]. native: the track the
//     browser plays by itself. onlyAudio(number): the bytes to change so that the browser plays that track instead.
//   subtitles: [{ number, codec, language, title, default, forced, hi, text }]. text = false: picture subtitles,
//     or a packing this reader does not know. They are listed so the page can say why they do not show.
//   words(numbers, { onProgress, stopped, scan, indexOnly, from, onLines }): the lines of those tracks,
//     { cues: Map(number -> [{ start, end, text }]), fromIndex }. fromIndex = they came from the index: a track
//     with no line there may still have lines, and `scan: true` reads the whole file to find them.
//     indexOnly: when the index cannot give them, read nothing more (the caller then asks for every track at once
//     with `scan`, so the file is read one time only).
//     from (seconds): the lines near there come first (from the index, or a walk through the file that starts there).
//     onLines(cues): the lines found so far, every batchMs (1 s). stats: { reads, readMs (the mean time of one read),
//     bytes, clusters, blocks, end: 'done' | 'stopped' | 'damaged' }, for the log.
//     onProgress(0..1) is called as it goes. stopped() = true ends it early (you chose another video).
export async function openMkv(read, size) {
  // Every read is counted and timed, for the log: how fast a headset reads its own files.
  const meter = { reads: 0, ms: 0, bytes: 0 };
  const now = () => (typeof performance === 'object' ? performance.now() : Date.now());
  const timed = async (offset, length) => {
    const t = now();
    const got = await read(offset, length);
    const b = got instanceof Uint8Array ? got : new Uint8Array(got);
    meter.reads++;
    meter.ms += now() - t;
    meter.bytes += b.length;
    return b;
  };
  const r = new Reader(timed, size);
  // Small reads at many places, POOL at a time. A place past the end of the file gives no bytes. Once stopped(), no
  // new read starts (a place not read stays undefined).
  async function readAll(ranges, stopped) {
    const out = new Array(ranges.length);
    let next = 0;
    const worker = async () => {
      while (next < ranges.length && !stopped()) {
        const k = next++;
        const [offset, length] = ranges[k];
        out[k] = offset >= 0 && offset < size ? await timed(offset, Math.min(length, size - offset)) : new Uint8Array(0);
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, ranges.length) }, worker));
    return out;
  }
  const first = await r.head(0);
  if (!first || first.id !== ID.EBML || first.size < 0) return null;
  const segment = await r.head(first.end);
  if (!segment || segment.id !== ID.SEGMENT) return null;
  const seg = { start: segment.data, end: segment.size < 0 ? size : Math.min(size, segment.end) };

  const whole = async (h) => (h && h.size >= 0 && h.size <= MAX_HEADER ? r.bytes(h.data, h.size) : null);
  const seek = {}; // where the other parts are, from the file's own table
  let scale = 1_000_000; // nanoseconds per time unit
  let tracks = null;
  let trackList = null; // { at: where its data starts in the file, bytes }
  const keepTracks = (h, b) => {
    if (!b) return;
    tracks = readTracks(b);
    trackList = { at: h.data, bytes: b };
  };
  let cuesAt = 0;
  let firstCluster = 0;
  const readInfo = (b) => {
    for (const c of children(b)) if (c.id === ID.SCALE) scale = uint(b.subarray(c.data, c.end)) || scale;
  };
  let seenInfo = false;
  for (let p = seg.start, n = 0; p < seg.end && n < 200; n++) {
    const e = await r.head(p);
    if (!e) break;
    if (e.id === ID.CLUSTER) {
      firstCluster = p;
      break;
    }
    if (e.size < 0) break;
    if (e.id === ID.SEEKHEAD) {
      const b = await whole(e);
      for (const s of b ? children(b) : []) {
        if (s.id !== ID.SEEK) continue;
        let id = 0;
        let at = -1;
        for (const c of children(b, s.data, s.end)) {
          if (c.id === ID.SEEKID) id = uint(b.subarray(c.data, c.end));
          else if (c.id === ID.SEEKPOS) at = uint(b.subarray(c.data, c.end));
        }
        if (at >= 0 && seek[id] === undefined) seek[id] = seg.start + at;
      }
    } else if (e.id === ID.INFO) {
      const b = await whole(e);
      if (b) readInfo(b);
      seenInfo = true;
    } else if (e.id === ID.TRACKS) keepTracks(e, await whole(e)); else if (e.id === ID.CUES) cuesAt = p;
    p = e.end;
  }
  const part = async (id) => {
    const h = seek[id] ? await r.head(seek[id]) : null;
    return h && h.id === id ? h : null;
  };
  if (!tracks) {
    const h = await part(ID.TRACKS);
    keepTracks(h, await whole(h));
  }
  if (!tracks) return null;
  if (!seenInfo) {
    const b = await whole(await part(ID.INFO));
    if (b) readInfo(b);
  }
  if (!cuesAt && (await part(ID.CUES))) cuesAt = seek[ID.CUES];
  const seconds = (units) => (units * scale) / 1e9;

  const sounds = tracks.filter((t) => t.type === AUDIO_TRACK && t.number > 0);
  // The browser plays the first audio track it can play (lib/tracks.js says the same for the laptop's videos).
  const audio = sounds.map(({ number, codec, language, title, default: d, channels }) => (
    { number, codec, language, title, default: d, channels, playable: !NOT_PLAYABLE.test(codec) }));
  const played = audio.find((a) => a.playable);
  for (const a of audio) a.native = a === played;

  // The track list with `number` as its only audio track: every other audio track gets a type that players leave
  // out. The same length, so nothing else in the file moves; its CRC-32, when it has one, is made again.
  // Returns { at, bytes }: the file with these bytes at `at` plays that track. null: it cannot be done.
  function onlyAudio(number) {
    const keep = sounds.find((t) => t.number === number);
    if (!keep || !trackList) return null;
    const b = trackList.bytes.slice();
    for (const t of sounds) {
      if (t === keep) continue;
      if (t.typeAt < 0 || t.typeLength < 1 || t.typeLength > 8) return null;
      b.fill(0, t.typeAt, t.typeAt + t.typeLength);
      b[t.typeAt + t.typeLength - 1] = SKIPPED_TRACK;
    }
    const crc = [...children(b)].find((c) => c.id === ID.CRC && c.end - c.data === 4);
    if (crc) {
      const sum = crc32([b.subarray(0, crc.start), b.subarray(crc.end)]); // all of the list but the CRC element
      for (let k = 0; k < 4; k++) b[crc.data + k] = (sum >>> (8 * k)) & 0xff; // stored little-endian
    }
    return { at: trackList.at, bytes: b };
  }

  const listed = tracks.filter((t) => t.type === SUBTITLE_TRACK && t.number > 0);
  const subtitles = listed.map(({ number, codec, language, title, default: d, forced, hi, readable }) => (
    { number, codec, language, title, default: d, forced, hi, text: readable && TEXT.has(codec) }));

  // The block at `offset`: { track, rel, bytes, duration } or null. first: bytes already read from that place.
  async function blockAt(offset, first = null) {
    let got = blockElement(first || await r.bytes(offset, 16));
    if (got && got.more) got = blockElement(await r.bytes(offset, got.more));
    return got && !got.more ? got : null;
  }

  // Every block of the wanted tracks in the cluster `h`. Returns where the cluster ends, or -1 (the file is damaged
  // there: nothing after it can be read).
  async function walkCluster(h, wanted, found) {
    const end = h.size < 0 ? seg.end : Math.min(h.end, seg.end);
    let time = 0;
    let p = h.data;
    while (p < end) {
      const e = await r.head(p);
      if (!e) return -1;
      if (h.size < 0 && TOP_LEVEL.has(e.id)) return p;
      if (e.size < 0) return -1;
      if (e.id === ID.TIME) time = uint(await r.bytes(e.data, Math.min(e.size, 8)));
      else if ((e.id === ID.SIMPLE || e.id === ID.GROUP) && e.size <= MAX_BLOCK) {
        // The track number is in the first bytes: a picture or sound block is passed over without its data.
        let numberAt = e.data;
        if (e.id === ID.GROUP) {
          const c = await r.head(e.data);
          numberAt = c && c.id === ID.BLOCK ? c.data : -1; // -1: the block is not first, so read the group
        }
        const number = numberAt < 0 ? null : readSize(await r.bytes(numberAt, 8), 0);
        if (numberAt < 0 || (number && wanted.has(number.value))) {
          const got = await blockAt(p);
          if (got && wanted.has(got.track)) found.push({ track: got.track, start: time + got.rel, duration: got.duration, bytes: got.bytes });
        }
      }
      p = e.end;
    }
    return p;
  }

  // The lines the index names. false = the index has none of these tracks, or it does not fit the file.
  // Every entry of the file's index: [{ track, time, cluster, rel, duration }]. [] when it has none. Read once.
  let pointsRead = null;
  function cuePoints() {
    pointsRead = pointsRead || (async () => {
      const b = cuesAt ? await whole(await r.head(cuesAt)) : null;
      return b ? readCuePoints(b) : [];
    })();
    return pointsRead;
  }

  // Where to start a walk through the file to reach `seconds` first: the start of the last cluster the index places
  // at or before it. null: the index cannot tell.
  async function clusterBefore(seconds) {
    const units = (seconds * 1e9) / scale;
    let best = null;
    for (const e of await cuePoints()) if (e.time <= units && e.cluster >= 0 && (!best || e.time > best.time)) best = e;
    if (!best) return null;
    const h = await r.head(seg.start + best.cluster);
    return h && h.id === ID.CLUSTER ? seg.start + best.cluster : null;
  }

  // The lines the index names, the ones nearest to `from` (seconds) first: from there to the end, then back to the
  // start. Each round: the heads of the clusters (where their data starts), then the lines. false = the index has
  // none of these tracks, or it does not fit the file.
  async function fromIndex(wanted, found, { onProgress, stopped, from = 0, onBatch = null, batchMs = BATCH_MS }) {
    const entries = (await cuePoints()).filter((e) => wanted.has(e.track) && e.cluster >= 0);
    if (!entries.length) return false;
    const at = (from * 1e9) / scale;
    const later = (e) => (e.time >= at ? 0 : 1);
    entries.sort((x, y) => later(x) - later(y) || (later(x) ? y.time - x.time : x.time - y.time) || x.rel - y.rel);
    const heads = new Map(); // where a cluster starts -> { size, data, end }, or null: not a cluster
    const toWalk = new Set(); // clusters with a line the index does not place exactly
    let lastBatch = Date.now();
    for (let i = 0; i < entries.length; i += CHUNK) {
      const part = entries.slice(i, i + CHUNK);
      const starts = [...new Set(part.map((e) => seg.start + e.cluster))].filter((c) => !heads.has(c));
      const got = await readAll(starts.map((c) => [c, 12]), stopped);
      if (stopped()) return true;
      for (let k = 0; k < starts.length; k++) {
        const id = readId(got[k], 0);
        const length = id && readSize(got[k], id.length);
        if (!length || id.value !== ID.CLUSTER) return false;
        const data = starts[k] + id.length + length.length;
        heads.set(starts[k], { size: length.value, data, end: length.value < 0 ? -1 : data + length.value });
      }
      const placed = part.filter((e) => e.rel >= 0);
      for (const e of part) if (e.rel < 0) toWalk.add(seg.start + e.cluster);
      const places = placed.map((e) => heads.get(seg.start + e.cluster).data + e.rel);
      const firsts = await readAll(places.map((p) => [p, LINE_BYTES]), stopped);
      if (stopped()) return true;
      for (let k = 0; k < placed.length; k++) {
        const e = placed[k];
        const block = await blockAt(places[k], firsts[k]); // a line longer than the first read gets a second one
        if (block && block.track === e.track) found.push({ track: e.track, start: e.time, duration: block.duration ?? e.duration, bytes: block.bytes });
        else toWalk.add(seg.start + e.cluster);
      }
      onProgress(Math.min(1, (i + part.length) / entries.length));
      if (onBatch && Date.now() - lastBatch >= batchMs) {
        lastBatch = Date.now();
        await onBatch();
      }
    }
    r.ahead = SCAN_AHEAD;
    for (const c of toWalk) {
      if (stopped()) return true;
      await walkCluster(heads.get(c), wanted, found);
    }
    return true;
  }

  // Every block of the wanted tracks, cluster by cluster. It starts at the cluster of `from` (seconds), goes to the
  // end, then reads the part before: the lines near where you watch come first. onBatch() runs every BATCH_MS.
  // stats: clusters walked and how the walk ended ('done', 'stopped', 'damaged').
  async function fromWholeFile(wanted, found, { onProgress, stopped, from = 0, stats, onBatch = null, batchMs = BATCH_MS }) {
    r.ahead = SCAN_AHEAD;
    const first = firstCluster || seg.start;
    const begin = (from > 0 && (await clusterBefore(from))) || first;
    const total = Math.max(1, seg.end - first);
    let covered = 0;
    let lastBatch = Date.now();
    const walk = async (start, stop) => {
      for (let p = start; p < stop;) {
        if (stopped()) return (stats.end = 'stopped') && false;
        const e = await r.head(p);
        if (!e) return (stats.end = 'damaged') && false;
        const next = e.id === ID.CLUSTER ? await walkCluster(e, wanted, found) : e.end;
        if (e.id === ID.CLUSTER) stats.clusters++;
        if (!(next > p)) return (stats.end = 'damaged') && false;
        covered += next - p;
        p = next;
        onProgress(Math.min(1, covered / total));
        if (onBatch && Date.now() - lastBatch >= batchMs) {
          lastBatch = Date.now();
          await onBatch();
        }
      }
      return true;
    };
    if ((await walk(begin, seg.end)) && begin > first) await walk(first, begin);
  }

  async function words(numbers, { onProgress = () => {}, stopped = () => false, scan = false, indexOnly = false, from = 0, onLines = null,
    batchMs = BATCH_MS } = {}) {
    const wanted = new Map(listed.filter((t) => numbers.includes(t.number) && t.readable && TEXT.has(t.codec)).map((t) => [t.number, t]));
    const found = [];
    const before = { ...meter };
    const stats = { clusters: 0, end: 'done' };
    const lines = new Map([...wanted.keys()].map((n) => [n, []]));
    const seen = new Set();
    let decoded = 0;
    const decode = async () => {
      for (; decoded < found.length; decoded++) {
        const f = found[decoded];
        const t = wanted.get(f.track);
        const bytes = await unpack(f.bytes, t.compression);
        const line = bytes ? wordsOf(t.codec, decodeText(bytes)) : '';
        const key = `${f.track}|${f.start}|${line}`;
        if (!line || seen.has(key)) continue; // the same block, found by the index and by a walk
        seen.add(key);
        const start = seconds(f.start);
        lines.get(f.track).push({ start, end: f.duration ? start + seconds(f.duration) : null, text: line });
      }
    };
    const snapshot = () => new Map([...lines].map(([n, list]) => [n, finishLines(list)]));
    const onBatch = onLines && (async () => {
      await decode();
      onLines(snapshot());
    });
    const indexed = !scan && wanted.size > 0 && (await fromIndex(wanted, found, { onProgress, stopped, from, onBatch, batchMs }));
    if (!indexed && wanted.size && !indexOnly) {
      found.length = 0;
      decoded = 0;
      for (const list of lines.values()) list.length = 0;
      seen.clear();
      await fromWholeFile(wanted, found, { onProgress, stopped, from, stats, onBatch, batchMs });
    }
    if (stopped() && stats.end === 'done') stats.end = 'stopped';
    await decode();
    onProgress(1);
    const reads = meter.reads - before.reads;
    return { cues: snapshot(), fromIndex: indexed, stats: { ...stats, blocks: found.length, bytes: meter.bytes - before.bytes, reads,
      readMs: reads ? Math.round(((meter.ms - before.ms) / reads) * 10) / 10 : 0 } };
  }

  // The tracks that have entries in the file's index (for the log: subtitles with none must be read by a walk).
  const indexedTracks = async () => [...new Set((await cuePoints()).map((e) => e.track))];

  return { subtitles, words, audio, onlyAudio, indexedTracks };
}
