import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, versionNotice } from '../public/version.js';

test('the page says nothing about its version when there is nothing to do', () => {
  assert.equal(versionNotice({ page: '0.1.6' }), '', 'a copy that knows of no release');
  assert.equal(versionNotice({ page: '0.1.6', laptop: '0.1.6' }), '');
  assert.equal(versionNotice({ page: '0.1.6', laptop: '0.1.6', newer: '0.1.6' }), '', 'the release is this version');
  assert.equal(versionNotice({ page: '0.1.6', laptop: '0.1.6', newer: '0.1.5' }), '', 'an older release');
  assert.equal(versionNotice({ page: '0.1.6', laptop: '0.1.5' }), '', 'the page is the newer one: nothing to reload');
  assert.equal(versionNotice({ page: '0.1.6', newer: 'latest' }), '', 'a tag that is not a version');
});

test('a page older than its laptop says reload, before anything about a release', () => {
  const notice = versionNotice({ page: '0.1.5', laptop: '0.1.6', newer: '0.1.7' });
  assert.match(notice, /laptop now has Wandless 0\.1\.6/);
  assert.match(notice, /This page is 0\.1\.5: reload it/);
  assert.ok(!notice.includes('0.1.7'), 'one thing to do at a time');
});

test('a release newer than the laptop says where to update', () => {
  const notice = versionNotice({ page: '0.1.6', laptop: '0.1.6', newer: '0.1.7' });
  assert.match(notice, /^Wandless 0\.1\.7 is out\. The laptop has 0\.1\.6\./);
  assert.match(notice, /control page and press Update now/);
});

test('a copy with no laptop compares the release with itself, and reads a GitHub tag', () => {
  assert.equal(versionNotice({ page: '0.1.6', newer: 'v0.2.0' }), 'Wandless 0.2.0 is out. This copy is 0.1.6.');
  assert.equal(versionNotice({ page: '0.2.0', newer: 'v0.2.0' }), '');
});

test('the laptop and the page share one rule for "newer"', async () => {
  const fromLaptop = (await import('../lib/update.js')).isNewer;
  assert.equal(fromLaptop, isNewer);
});
