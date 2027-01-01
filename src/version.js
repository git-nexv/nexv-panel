'use strict';
// Serve cached version information immediately. Manual checks bypass HTTP
// caches and report failures separately from the last successful lookup.
const childProcess = require('child_process');

const REPO = process.env.NEXV_REPO_RAW
  || 'https://raw.githubusercontent.com/git-nexv/nexv-panel';
const BRANCH = process.env.NEXV_BRANCH || 'main';

const INTERVAL_MS = Math.max(1000, Number(process.env.NEXV_VERSION_INTERVAL_MS) || 2 * 60 * 1000);

const current = require('../package.json').version;
let cache = { at: 0, latest: null };
let inFlight = null;
let checkFailed = false;

/** Compare two dotted versions; returns true when `b` is newer than `a`. */
function isNewer(a, b) {
  const pa = String(a).split('.').map((n) => Number(n) || 0);
  const pb = String(b).split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pb[i] || 0) > (pa[i] || 0)) return true;
    if ((pb[i] || 0) < (pa[i] || 0)) return false;
  }
  return false;
}

function readVersion(url, headers = []) {
  return new Promise((resolve) => {
    childProcess.execFile('curl', [
      '-fsSL', '--max-time', '6', ...headers, url
    ], { encoding: 'utf8', timeout: 9000 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const version = JSON.parse(stdout).version;
        resolve(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null);
      } catch (_) { resolve(null); }
    });
  });
}

async function fetchLatest() {
  const stamp = Date.now();
  const version = await readVersion(`${REPO}/${BRANCH}/package.json?check=${stamp}`);
  // Custom repositories must never receive a version from a different source.
  if ((version && isNewer(current, version)) || process.env.NEXV_REPO_RAW) return version;
  const ref = encodeURIComponent(BRANCH);
  const alternate = await readVersion(
    `https://api.github.com/repos/git-nexv/nexv-panel/contents/package.json?ref=${ref}&check=${stamp}`,
    ['-H', 'Accept: application/vnd.github.raw+json']
  );
  return alternate || version;
}

/**
 * One fetch at a time. Several tabs asking at once - or the timer landing on
 * top of a click - must not turn into several curls.
 */
function refresh() {
  if (inFlight) return inFlight;
  triedAt = Date.now();
  inFlight = fetchLatest().then((latest) => {
    checkFailed = !latest;
    // a failed reach keeps the last known answer rather than forgetting it
    if (latest) cache = { at: Date.now(), latest };
    inFlight = null;
    return latest;
  });
  return inFlight;
}

/*
 * When we last went looking, whether or not it worked.
 *
 * `cache.at` only moves on success, so on a server that cannot reach GitHub it
 * stays at zero for ever - and anything keyed off "is the cache empty?" asks
 * again every single time. This is what stops that.
 */
let triedAt = 0;

async function check(force = false) {
  /*
   * Only a person clicking the key is allowed to wait for the network.
   *
   * This used to await whenever nothing was cached, which on a filtered
   * server is *always*: the fetch cannot succeed, a failure is never cached,
   * so every call paid the full curl timeout. Harmless while the only caller
   * was /api/version, fired after the page had already drawn - and then the
   * first paint's own call was folded into it, and every panel load behind a
   * filter began by waiting the better part of ten seconds for an answer that
   * was never going to come. The file says it at the top: a read never waits
   * on the network. It does not any more.
   */
  if (force) {
    await refresh();
  } else if (Date.now() - Math.max(cache.at, triedAt) > INTERVAL_MS) {
    // hand back what we have and freshen it behind the answer
    refresh();
  }
  return report(cache.latest);
}

/** The cached answer, now, with nothing attempted at all. */
function peek() {
  return report(cache.latest);
}

function report(latest) {
  return {
    current,
    latest: latest || current,
    updateAvailable: !!latest && isNewer(current, latest),
    checkFailed,
    checkedAt: cache.at
  };
}

/**
 * Keep the number warm for the life of the process. Unref'd, so it never holds
 * the panel open on shutdown.
 */
function watch() {
  refresh();
  const timer = setInterval(refresh, INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { check, peek, isNewer, current, watch, refresh };
