import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isVideoName, isSubtitleName, subtitleFilesFor, listPickedFolder, rankSubtitleFiles } from '../public/core.js';
import { VIDEO_TYPES, scanLibrary } from '../lib/library.js';
import { SUBTITLE_FILES, findSubtitleFiles } from '../lib/tracks.js';

test('the headset list takes the same kinds of file as the laptop', () => {
  for (const ext of Object.keys(VIDEO_TYPES)) {
    assert.ok(isVideoName(`a${ext}`) && isVideoName(`A${ext.toUpperCase()}`), ext);
    assert.ok(!isSubtitleName(`a${ext}`), ext);
  }
  for (const ext of SUBTITLE_FILES) {
    assert.ok(isSubtitleName(`a${ext}`) && isSubtitleName(`A${ext.toUpperCase()}`), ext);
    assert.ok(!isVideoName(`a${ext}`), ext);
  }
  for (const name of ['a.txt', 'mp4', 'a.mp4.part', 'a.jpg', 'srt', 'a.avi']) assert.ok(!isVideoName(name) && !isSubtitleName(name), name);
});

// A folder as people have them: a film with its files beside it and in Subs, a season in one folder, a download
// with a Subs/<name>/ folder, and files that belong to nothing.
const TREE = [
  'Film.mkv', 'Film.srt', 'Film.en.srt', 'Film.fr.forced.srt', 'FILM.DE.SRT', 'Filmography.srt', 'Other.srt', 'notes.txt',
  'Subs/Film.it.srt', 'Subs/2_English.srt', 'Subs/Film/3_French.srt', 'Subs/Film/English.forced.srt', 'Subs/Other/4_German.srt',
  'Second.mp4',
  'Alone/One Film (2020).mp4', 'Alone/One Film (2020).en.srt', 'Alone/Subs/2_English.srt', 'Alone/Subs/3_French.vtt', 'Alone/subtitles/pt.ass',
  'Alone/Subs/deep/too/far.srt', 'Alone/Extras/x.srt', 'Alone/Extras/One Film (2020).es.srt',
  'AloneSubs/y.srt', 'AlonexSubs/z.srt',
  'Season 1/Show S01E01.mkv', 'Season 1/Show S01E02.mkv', 'Season 1/Show S01E01.en.srt', 'Season 1/Show S01E02.en.srt', 'Season 1/Show S01E02.fr.srt',
  'Season 1/Subs/Show S01E01/5_Spanish.srt', 'Season 1/Subs/Show S01E02/5_Spanish.srt', 'Season 1/Subs/loose.srt',
  'Season 10/Show S01E01.mkv', 'Season 10/Show S01E01.nl.srt',
];
const videos = TREE.filter(isVideoName);
const subtitles = TREE.filter(isSubtitleName);

test('subtitle files go to their video by name and place', () => {
  const of = (video) => subtitleFilesFor(video, subtitles, videos).map((s) => `${s.path} [${s.tag}]`);
  assert.deepEqual(of('Film.mkv'), ['Film.srt []', 'Film.en.srt [en]', 'Film.fr.forced.srt [fr.forced]', 'FILM.DE.SRT [DE]',
    'Subs/Film.it.srt [it]', 'Subs/Film/3_French.srt [3_French]', 'Subs/Film/English.forced.srt [English.forced]'],
  'not Filmography.srt, not the loose file in Subs (two videos share the folder), not another video\'s folder');
  assert.deepEqual(of('Second.mp4'), []);
  assert.deepEqual(of('Alone/One Film (2020).mp4'), ['Alone/One Film (2020).en.srt [en]', 'Alone/Subs/2_English.srt [2_English]',
    'Alone/Subs/3_French.vtt [3_French]', 'Alone/subtitles/pt.ass [pt]'], 'alone in its folder: every file of its Subs folder');
  assert.deepEqual(of('Season 1/Show S01E02.mkv'), ['Season 1/Show S01E02.en.srt [en]', 'Season 1/Show S01E02.fr.srt [fr]', 'Season 1/Subs/Show S01E02/5_Spanish.srt [5_Spanish]']);
  assert.deepEqual(of('Season 10/Show S01E01.mkv'), ['Season 10/Show S01E01.nl.srt [nl]'], 'not the files of "Season 1"');
});

test('one video chosen with files of any name: they are its own, and only the language words count', () => {
  const picked = ['My.Bad.Film.2016.en.forced.srt', 'whatever.srt', '2_French.srt', 'Subs/x.srt'];
  assert.deepEqual(subtitleFilesFor('Film.mkv', picked, ['Film.mkv'], { loose: true }), [
    { path: 'My.Bad.Film.2016.en.forced.srt', tag: 'en.forced' }, { path: 'whatever.srt', tag: 'whatever' }, { path: '2_French.srt', tag: '2_French' },
    { path: 'Subs/x.srt', tag: 'x' }]);
  assert.deepEqual(subtitleFilesFor('Film.mkv', picked, ['Film.mkv', 'Second.mkv'], { loose: false }), [], 'two videos: a name must match');
});

test('the same subtitle files as the laptop finds for the same folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrp-headset-'));
  try {
    for (const rel of TREE) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'x');
    }
    for (const video of videos) {
      const laptop = (await findSubtitleFiles(root, video)).map((s) => `${s.rel} [${s.tag}]`).sort();
      const headset = subtitleFilesFor(video, subtitles, videos).map((s) => `${s.path} [${s.tag}]`).sort();
      assert.deepEqual(headset, laptop, video);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A folder handle as the browser gives it: entries() yields [name, handle]; a file handle has getFile().
const folder = (name, children) => ({ kind: 'directory', name, async* entries() { for (const c of children) yield [c.name, c]; } });
const file = (name, size = 1, lastModified = 0) => ({ kind: 'file', name, getFile: async () => ({ size, lastModified }) });

test('a chosen folder is listed like a laptop folder: videos and subtitle files, hidden folders left out', async () => {
  const gone = { kind: 'file', name: 'gone.mp4', getFile: async () => { throw new Error('removed'); } };
  const locked = { kind: 'directory', name: 'locked', entries() { throw new Error('not allowed'); } };
  const seen = [];
  const got = await listPickedFolder(folder('Videos', [
    file('b.mp4', 20, 2000), file('a 10.MKV', 10, 1000), file('a 2.mkv', 30, 3000), file('b.en.srt'), file('notes.txt'), gone, locked,
    folder('.thumbnails', [file('x.mp4')]),
    folder('Season 1', [file('e1.webm', 5, 500), folder('Subs', [file('e1.fr.vtt')])]),
  ]), { onProgress: (n) => seen.push(n) });
  assert.deepEqual(got.videos.map((v) => [v.path, v.name, v.size, v.date]), [
    ['a 2.mkv', 'a 2.mkv', 30, 3000], ['a 10.MKV', 'a 10.MKV', 10, 1000], ['b.mp4', 'b.mp4', 20, 2000], ['Season 1/e1.webm', 'e1.webm', 5, 500]],
  'by path, numbers in order');
  assert.deepEqual(got.subtitles.map((s) => s.path), ['b.en.srt', 'Season 1/Subs/e1.fr.vtt']);
  assert.ok(got.videos.every((v) => typeof v.handle.getFile === 'function') && got.subtitles.every((s) => typeof s.handle.getFile === 'function'));
  assert.deepEqual(seen, [1, 2, 3, 4], 'the count goes up while it reads');
});

test('a chosen folder stops at the same limits as the laptop\'s scan', async () => {
  const deep = (n) => (n === 0 ? file('bottom.mp4') : folder(`level${n}`, [file(`at${n}.mp4`), deep(n - 1)]));
  const got = await listPickedFolder(folder('top', [deep(9)]));
  const depths = got.videos.map((v) => v.path.split('/').length - 1);
  assert.equal(Math.max(...depths), 6, 'six folders down, as lib/library.js');
  const many = folder('top', Array.from({ length: 50 }, (_, i) => file(`v${i}.mp4`)));
  assert.equal((await listPickedFolder(many, { maxFiles: 12 })).videos.length, 12);

  // The real scan of a real folder with the same shape gives the same paths.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrp-headset-'));
  try {
    let dir = root;
    const handles = [];
    let level = handles;
    for (let n = 9; n > 0; n--) {
      dir = path.join(dir, `level${n}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, `at${n}.mp4`), 'x');
      const inner = [file(`at${n}.mp4`)];
      level.push(folder(`level${n}`, inner));
      level = inner;
    }
    const laptop = (await scanLibrary(root)).map((f) => f.path);
    const headset = (await listPickedFolder(folder('root', handles))).videos.map((v) => v.path);
    assert.deepEqual(headset, laptop);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the list of subtitle files to choose from: the files of the video first, then its folder, then the closest name', () => {
  const paths = [
    'Other Show/x.srt', 'Season 1/Show.S01E01.1080p.en.srt', 'Season 1/Show.S01E02.1080p.fr.srt', 'Season 1/notes.srt',
    'Season 1/Subs/Show.S01E02.1080p/2_English.srt', 'Show.S01E02.1080p.WEB.srt', 'a.srt',
  ];
  const videos = ['Season 1/Show.S01E01.1080p.mkv', 'Season 1/Show.S01E02.1080p.mkv'];
  assert.deepEqual(rankSubtitleFiles('Season 1/Show.S01E02.1080p.mkv', paths, videos), [
    'Season 1/Show.S01E02.1080p.fr.srt', 'Season 1/Subs/Show.S01E02.1080p/2_English.srt', // its own
    'Season 1/Show.S01E01.1080p.en.srt', 'Season 1/notes.srt', // its folder: the closer name first
    'Show.S01E02.1080p.WEB.srt', 'a.srt', 'Other Show/x.srt', // elsewhere: the closer name first, then by path
  ]);
  assert.deepEqual(rankSubtitleFiles('Film.mkv', ['b.srt', 'Film.en.srt', 'a.srt']), ['Film.en.srt', 'a.srt', 'b.srt'], 'files chosen one by one');
  assert.deepEqual(rankSubtitleFiles('Film.mkv', []), []);
});
