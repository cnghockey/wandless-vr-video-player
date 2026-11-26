// Version numbers, for the laptop (lib/update.js) and for the page. No imports: both sides load it as it is.

const numbers = (v) => (/^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim()) || []).slice(1).map(Number);

// Is version a newer than version b? A tag that is not x.y.z is never newer.
export function isNewer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  if (x.length !== 3 || y.length !== 3) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

// What the page tells you to do about its version, or '' (nothing to do).
//   page: this page's version. laptop: the version of the Wandless that serves it ('' = no laptop: a copy).
//   newer: a release that is out, as the laptop found it on GitHub (or as a copy found it when you asked).
// A page older than its laptop comes first: a reload is quicker than an update, and it is needed after one.
export function versionNotice({ page, laptop = '', newer = '' }) {
  if (laptop && isNewer(laptop, page)) return `The laptop now has Wandless ${laptop}. This page is ${page}: reload it.`;
  if (!newer || !isNewer(newer, laptop || page)) return '';
  const out = String(newer).trim().replace(/^v/, ''); // a GitHub tag is "v0.2.0"
  return laptop
    ? `Wandless ${out} is out. The laptop has ${laptop}. To update: on the laptop, open the Wandless control page and press Update now.`
    : `Wandless ${out} is out. This copy is ${page}.`;
}
