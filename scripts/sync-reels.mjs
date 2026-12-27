#!/usr/bin/env node
/**
 * Syncs the latest Facebook Reels into data/reels.json + data/reels.js.
 *
 * No token required: reads the public page with full browser headers (works from GitHub
 * Actions). Two public sources are merged so reels posted as regular videos also show up:
 *   1. the Reels tab  (https://www.facebook.com/elamawypharmacies/reels/)
 *   2. the Videos tab (https://www.facebook.com/elamawypharmacies/videos/) — the Reels tab
 *      HTML only embeds 10 "shorts", newer reels/videos are listed here as structured JSON.
 * Optional FB_PAGE_ACCESS_TOKEN uses the official Graph API first; the public pages then fill
 * in any missing media URLs. If every source fails, existing data is kept untouched.
 *
 * Nothing is downloaded into the repo:
 *  - cover `thumb` = signed Facebook CDN image URL (browser loads it cross-origin — CORP: cross-origin)
 *  - `video_url` = signed Facebook CDN MP4 URL (used only for the smart inline attempt — e.g. file://)
 * Both URLs are kept until shortly before they expire, then refreshed automatically.
 * Videos are never hosted in this repo; the lightbox falls back to opening the reel on Facebook.
 *
 * No dependencies — Node 20+ built-in fetch.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, sign } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'reels.json');
const JS_FILE = path.join(ROOT, 'data', 'reels.js');
const PAGE_ID = process.env.FB_PAGE_ID || '100069626263534';
const TOKEN = process.env.FB_PAGE_ACCESS_TOKEN || '';
const PAGE_URL = 'https://www.facebook.com/elamawypharmacies/reels/';
const PAGE_CANDIDATES = [
  PAGE_URL,
  'https://www.facebook.com/elamawypharmacies/reels/?locale=ar_AR',
  'https://web.facebook.com/elamawypharmacies/reels/?_rdc=1&_rdr'
];
const VIDEOS_URL = 'https://www.facebook.com/elamawypharmacies/videos/';
const VIDEOS_CANDIDATES = [
  VIDEOS_URL,
  'https://www.facebook.com/elamawypharmacies/videos/?locale=ar_AR',
  'https://web.facebook.com/elamawypharmacies/videos/?_rdc=1&_rdr'
];
const REEL_URL_RE = /^https:\/\/www\.facebook\.com\/reel\/(\d+)\/?$/;
const MEDIA_HOST_RE = /^https:\/\/(?:[a-z0-9-]+\.)+(?:fbcdn\.net|facebook\.com)\//i;
const REMOTE_THUMB_RE = /^https:\/\/(?:[a-z0-9-]+\.)+(?:fbcdn\.net|facebook\.com)\/[^\s"'<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?$/i;
const VIDEO_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)+(?:fbcdn\.net|facebook\.com)\/[^\s"'<>]+\.mp4(?:\?[^\s"'<>]*)?$/i;
const SIGNED_URL_MARGIN_MS = 48 * 60 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};
/* Keep enough reels so every new post stays visible in the slider (site shows up to 20). */
const MAX_REELS = 20;
/* Longer videos (e.g. live replays) don't get a "50:23" duration badge on a reel card. */
const MAX_BADGE_DURATION_SEC = 600;

const log = (...args) => console.log('[reels-sync]', ...args);
const cleanCaption = (value) => String(value || '')
  .replace(/\uFFFD+/g, '')
  .replace(/[\uFE0F\u200D]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 700);

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { return fallback; }
}

function urlExpiryMs(url) {
  const m = typeof url === 'string' ? url.match(/[?&]oe=([0-9A-Fa-f]{8})/) : null;
  if (!m) return 0;
  const ms = parseInt(m[1], 16) * 1000;
  return Number.isFinite(ms) ? ms : 0;
}

function chooseSignedUrl(oldUrl, rawUrl, re) {
  const oldOk = typeof oldUrl === 'string' && re.test(oldUrl) && MEDIA_HOST_RE.test(oldUrl);
  const rawOk = typeof rawUrl === 'string' && re.test(rawUrl) && MEDIA_HOST_RE.test(rawUrl);
  if (oldOk) {
    const exp = urlExpiryMs(oldUrl);
    if (!exp || exp - Date.now() > SIGNED_URL_MARGIN_MS) return oldUrl;
  }
  if (rawOk) return rawUrl;
  if (oldOk && urlExpiryMs(oldUrl) > Date.now()) return oldUrl;
  return '';
}

const SENTENCE_RE = /^.{6,}?(?:[؟?!…]|\.\.|\.(?=\s|$))/u;

function deriveTitle(caption) {
  let t = cleanCaption(caption)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{FE0F}\u{200D}\u{2B00}-\u{2BFF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  const m = t.match(SENTENCE_RE);
  if (m) {
    let head = m[0].trim();
    const rest = t.slice(m[0].length).trim();
    /* Very short first sentence ("A little care.") → keep the next sentence too. */
    if (head.length < 22 && rest) {
      const m2 = rest.match(SENTENCE_RE);
      if (m2 && head.length + m2[0].length <= 70) {
        head = head + ' ' + m2[0];
      } else if (/[A-Za-z]/.test(head)) {
        /* Latin slogan like "A little care." without a closing period → keep its Latin tail (≤60 chars) */
        const extra = [];
        for (const word of rest.split(' ')) {
          if (!/^[A-Za-z0-9'&.,!?-]+$/.test(word)) break;
          extra.push(word);
          if ((head + ' ' + extra.join(' ')).length > 60) break;
        }
        if (extra.length) head = head + ' ' + extra.join(' ');
      }
    }
    t = head;
  }
  t = t.replace(/[\s.,،؛:\-–—]+$/u, '').trim();
  if (t.length > 90) {
    t = t.slice(0, 88).replace(/\s+\S*$/, '').trim().slice(0, 90);
    t += '…';
  }
  return t;
}

function normalizeItem(item, oldReel) {
  if (!item || !REEL_URL_RE.test(item.url || '')) return null;
  const id = item.url.match(REEL_URL_RE)[1];
  const created = item.created_at && !Number.isNaN(Date.parse(item.created_at)) ? new Date(item.created_at).toISOString() : (oldReel && oldReel.created_at) || '';
  const caption = cleanCaption(item.caption) || (oldReel && cleanCaption(oldReel.caption)) || '';
  const oldTitle = oldReel && typeof oldReel.title === 'string' ? oldReel.title.trim() : '';
  const title = (typeof item.title === 'string' && item.title.trim()) || oldTitle || deriveTitle(caption) || 'ريل من صيدليات العماوي';
  return {
    id,
    url: `https://www.facebook.com/reel/${id}`,
    title,
    caption,
    created_at: created,
    duration: Math.max(0, Number(item.duration) || 0),
    thumb: chooseSignedUrl(oldReel && oldReel.thumb, item.thumbSource, REMOTE_THUMB_RE),
    video_url: chooseSignedUrl(oldReel && oldReel.video_url, item.videoSource, VIDEO_URL_RE)
  };
}

/* ---------- Graph API (used only when FB_PAGE_ACCESS_TOKEN is configured) ---------- */

async function graphGet(pathname, fields) {
  const safePath = String(pathname).split('/').map(encodeURIComponent).join('/');
  const url = `https://graph.facebook.com/v21.0/${safePath}?fields=${encodeURIComponent(fields)}&limit=${MAX_REELS}&access_token=${encodeURIComponent(TOKEN)}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(`Graph ${res.status}: ${data.error ? data.error.message : 'unknown error'}`);
  return Array.isArray(data.data) ? data.data : [];
}

async function graphTry(pathname, fieldSets) {
  for (const fields of fieldSets) {
    try {
      const rows = await graphGet(pathname, fields);
      if (rows.length) return rows;
    } catch (error) {
      log(pathname, 'failed:', error.message);
    }
  }
  return [];
}

async function graphSource(videoId) {
  if (!TOKEN || !videoId) return '';
  try {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(videoId)}?fields=source&access_token=${encodeURIComponent(TOKEN)}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    const data = await res.json().catch(() => ({}));
    return res.ok && data && typeof data.source === 'string' && VIDEO_URL_RE.test(data.source) ? data.source : '';
  } catch (error) {
    return '';
  }
}

async function fromGraph() {
  if (!TOKEN) throw new Error('no token');
  let rows = await graphTry(`${PAGE_ID}/video_reels`, [
    'id,description,created_time,permalink_url,thumbnail_url,length',
    'id,description,created_time,permalink_url,thumbnail_url'
  ]);
  if (!rows.length) {
    rows = await graphTry(`${PAGE_ID}/videos`, [
      'id,description,created_time,permalink_url,thumbnail_url,length,format',
      'id,description,created_time,permalink_url,thumbnail_url,length',
      'id,description,created_time,permalink_url,thumbnail_url'
    ]);
  }
  const mapped = [];
  for (const row of rows) {
    const permalink = String(row.permalink_url || '');
    const urlMatch = permalink.match(/\/(?:reel|videos?)\/(\d+)/);
    const idMatch = urlMatch || String(row.id || '').match(/^(\d+)$/);
    const id = idMatch ? idMatch[1] : '';
    if (!id) continue;
    let duration = Number(row.length) || 0;
    let thumbSource = row.thumbnail_url || '';
    let videoSource = typeof row.source === 'string' && VIDEO_URL_RE.test(row.source) ? row.source : '';
    if (Array.isArray(row.format)) {
      if (!duration) {
        const f = row.format.find((x) => x && x.duration_ms);
        if (f) duration = Number(f.duration_ms) / 1000;
      }
      if (!thumbSource) {
        const p = row.format.find((x) => x && x.picture);
        if (p) thumbSource = p.picture;
      }
      if (!videoSource) {
        const v = row.format.find((x) => x && typeof x.src === 'string' && VIDEO_URL_RE.test(x.src));
        if (v) videoSource = v.src;
      }
    }
    if (!videoSource) videoSource = await graphSource(row.id || id);
    mapped.push({
      url: `https://www.facebook.com/reel/${id}`,
      caption: row.description || '',
      created_at: row.created_time || '',
      duration,
      thumbSource,
      videoSource
    });
    if (mapped.length >= MAX_REELS) break;
  }
  if (!mapped.length) throw new Error('graph returned no reel permalinks');
  return mapped;
}

/* ---------- Public page reader (no token) ---------- */

async function fetchHtml(urls, mustMatch, label) {
  let lastError = 'no candidate';
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: BROWSER_HEADERS, redirect: 'follow' });
      const text = res.ok ? await res.text() : '';
      if (res.ok && text.length > 50000 && mustMatch(text)) return text;
      lastError = `HTTP ${res.status} (${text.length} chars)`;
    } catch (error) {
      lastError = error.message;
    }
  }
  throw new Error(`${label} ${lastError}`);
}

async function fetchPublicPageHtml() {
  const file = process.env.REELS_HTML_FILE;
  if (file) return fs.readFile(file, 'utf8');
  return fetchHtml(PAGE_CANDIDATES, (text) => /facebook\.com\\?\/reel\\?\//.test(text) || /"creation_time":\d{10}/.test(text), 'public reels page');
}

async function fetchVideosPageHtml() {
  const file = process.env.REELS_VIDEOS_HTML_FILE;
  if (file) return fs.readFile(file, 'utf8');
  return fetchHtml(VIDEOS_CANDIDATES, (text) => /"publish_time":\d{10}/.test(text), 'public videos page');
}

function decodeJsonString(raw) {
  try { return JSON.parse('"' + raw + '"'); } catch (e) { return raw; }
}

/* Facebook embeds its data as <script type="application/json"> Relay payloads — parse them
   so captions / dates / covers / video URLs are paired by video id instead of by position. */
function jsonRootsFromHtml(html) {
  const roots = [];
  const re = /<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].trim();
    if (!raw || (raw[0] !== '{' && raw[0] !== '[')) continue;
    try { roots.push(JSON.parse(raw)); } catch (error) { /* not JSON — ignore */ }
  }
  return roots;
}

function walkJson(root, visit) {
  const stack = [root];
  let steps = 0;
  while (stack.length && steps < 800000) {
    const node = stack.pop();
    steps += 1;
    if (!node || typeof node !== 'object') continue;
    if (!Array.isArray(node)) visit(node);
    const values = Array.isArray(node) ? node : Object.values(node);
    for (let i = values.length - 1; i >= 0; i--) {
      const value = values[i];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

/* Reels tab payload: nodes with creation_time + video.id + message.text */
function reelsMapFromJson(html) {
  const map = new Map();
  for (const root of jsonRootsFromHtml(html)) {
    walkJson(root, (node) => {
      const created = Number(node.creation_time);
      const video = node.video && typeof node.video === 'object' ? node.video : null;
      const vid = video ? String(video.id || '') : '';
      if (!vid || !/^\d{6,}$/.test(vid) || !Number.isFinite(created) || created < 1000000000) return;
      const msg = node.message && typeof node.message.text === 'string' ? cleanCaption(node.message.text) : '';
      const prev = map.get(vid);
      if (!prev) map.set(vid, { id: vid, caption: msg, createdAtMs: created * 1000 });
      else if (!prev.caption && msg) prev.caption = msg;
    });
  }
  return map;
}

/* Videos tab payload: nodes with publish_time + image.uri + savable_title + creation_story */
function videosMapFromJson(html) {
  const map = new Map();
  for (const root of jsonRootsFromHtml(html)) {
    walkJson(root, (node) => {
      const published = Number(node.publish_time);
      if (!Number.isFinite(published) || published < 1000000000) return;
      const renderer = node.video_thumbnail_overlays_renderer && node.video_thumbnail_overlays_renderer.video;
      const vid = String((renderer && renderer.id) || node.id || '');
      if (!/^\d{6,}$/.test(vid)) return;
      const cs = node.creation_story && typeof node.creation_story === 'object' ? node.creation_story : null;
      const title = cleanCaption((node.savable_title && node.savable_title.text) || (cs && cs.message && cs.message.text) || '');
      const thumb = node.image && typeof node.image.uri === 'string' ? node.image.uri : '';
      let playable = '';
      const atts = cs && Array.isArray(cs.attachments) ? cs.attachments : [];
      for (const a of atts) {
        const t = a && a.target;
        if (t && t.__typename === 'Video' && typeof t.playable_url === 'string' && VIDEO_URL_RE.test(t.playable_url)) { playable = t.playable_url; break; }
      }
      const durationMs = Number(renderer && renderer.playable_duration_in_ms) || 0;
      const prev = map.get(vid);
      const merged = {
        id: vid,
        caption: title || (prev && prev.caption) || '',
        createdAtMs: Math.max(published * 1000, prev ? prev.createdAtMs : 0),
        durationMs: durationMs || (prev && prev.durationMs) || 0,
        thumb: thumb || (prev && prev.thumb) || '',
        playable: playable || (prev && prev.playable) || ''
      };
      map.set(vid, merged);
    });
  }
  return map;
}

function videoMapFromHtml(html) {
  const map = new Map();
  for (const key of ['browser_native_sd_url', 'browser_native_hd_url']) {
    const needle = '"' + key + '":"';
    let pos = 0;
    while ((pos = html.indexOf(needle, pos)) >= 0) {
      const start = pos + needle.length;
      const end = html.indexOf('"', start);
      if (end < 0) break;
      const url = html.slice(start, end).replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
      const tail = html.slice(end, end + 3000);
      const idm = tail.match(/"id":"(\d+)"/);
      if (idm && !map.has(idm[1]) && VIDEO_URL_RE.test(url)) map.set(idm[1], url);
      pos = end;
    }
  }
  return map;
}

async function fromPublicPage() {
  const html = await fetchPublicPageHtml();
  const reelMeta = reelsMapFromJson(html);
  const ids = [];
  for (const id of reelMeta.keys()) if (!ids.includes(id)) ids.push(id);
  for (const m of html.matchAll(/facebook\.com\\?\/reel\\?\/(\d+)/g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= MAX_REELS * 2) break;
  }
  if (!ids.length) throw new Error('no reel ids in public page');
  /* Positional fallbacks for older page payloads without JSON nodes. */
  const messages = [];
  for (const m of html.matchAll(/"message":\{"text":"((?:[^"\\]|\\.)*)"/g)) {
    const text = cleanCaption(decodeJsonString(m[1]));
    if (text && !messages.includes(text)) messages.push(text);
    if (messages.length >= ids.length) break;
  }
  const creationTimes = [...html.matchAll(/"creation_time":(\d{10})/g)].map((m) => Number(m[1]));
  const videoMap = videoMapFromHtml(html);
  const out = [];
  ids.forEach((id, i) => {
    let durationMs = 0;
    let durationDist = Infinity;
    let idx = 0;
    while ((idx = html.indexOf('"id":"' + id + '"', idx)) >= 0) {
      const before = html.slice(Math.max(0, idx - 2200), idx);
      const found = [...before.matchAll(/playable_duration_in_ms":(\d+)/g)];
      if (found.length) {
        const last = found[found.length - 1];
        const dist = before.length - last.index;
        if (dist < durationDist) { durationDist = dist; durationMs = Number(last[1]); }
      }
      idx += 8;
    }
    let thumbSource = '';
    const pos = html.indexOf('facebook.com\\/reel\\/' + id);
    if (pos >= 0) {
      const ctx = html.slice(Math.max(0, pos - 8000), pos + 4000).replace(/\\\//g, '/');
      const tm = ctx.match(/thumbnailImage":\{"uri":"([^"]+)"/);
      if (tm) thumbSource = tm[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
    }
    const meta = reelMeta.get(id) || null;
    const durationSec = durationMs > 0 ? durationMs / 1000 : 0;
    out.push({
      url: `https://www.facebook.com/reel/${id}`,
      caption: (meta && meta.caption) || messages[i] || '',
      created_at: meta ? new Date(meta.createdAtMs).toISOString() : (creationTimes[i] ? new Date(creationTimes[i] * 1000).toISOString() : ''),
      duration: durationSec > MAX_BADGE_DURATION_SEC ? 0 : Math.round(durationSec * 10) / 10,
      thumbSource,
      videoSource: videoMap.get(id) || ''
    });
  });
  out.sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
  return out;
}

/* The Videos tab lists newer reels/videos that the Reels tab HTML does not embed. */
async function fromVideosPage() {
  const html = await fetchVideosPageHtml();
  const map = videosMapFromJson(html);
  if (!map.size) throw new Error('no videos in videos page');
  const out = [...map.values()].map((v) => {
    const durationSec = v.durationMs > 0 ? v.durationMs / 1000 : 0;
    return {
      url: `https://www.facebook.com/reel/${v.id}`,
      caption: v.caption,
      created_at: new Date(v.createdAtMs).toISOString(),
      duration: durationSec > MAX_BADGE_DURATION_SEC ? 0 : Math.round(durationSec * 10) / 10,
      thumbSource: v.thumb,
      videoSource: v.playable
    };
  });
  out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return out;
}

function stableList(reels) {
  return reels.map((r) => [r.id, r.url, r.title || '', r.caption, r.created_at, r.duration, r.thumb || '', r.video_url || ''].join('|')).join('\n');
}


/* ---------- Cryptographic signing (Ed25519) ----------
   The private key lives only in the GitHub Actions secret REELS_SIGNING_KEY.
   The site embeds the matching public key and rejects any reels payload whose signature is invalid. */
function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function getSigningKey() {
  const raw = (process.env.REELS_SIGNING_KEY || '').trim();
  if (!raw) throw new Error('REELS_SIGNING_KEY secret is not set — refusing to publish unsigned reels.');
  try {
    return createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
  } catch (error) {
    throw new Error('REELS_SIGNING_KEY is invalid: ' + error.message);
  }
}
function signReels(data, key) {
  const payload = { ...data };
  delete payload.signature;
  const sig = sign(null, Buffer.from(canonicalize(payload), 'utf8'), key);
  return { ...payload, signature: { alg: 'Ed25519', value: sig.toString('base64') } };
}
function ensureSigned(data, key) {
  if (data && data.signature && typeof data.signature.value === 'string' && data.signature.value) return data;
  return signReels(data, key);
}

function fallbackJs(data) {
  const clean = {
    updated_at: data.updated_at || '',
    source: data.source || '',
    page_name: data.page_name || 'صيدليات العماوي',
    page_url: data.page_url || PAGE_URL,
    reels: Array.isArray(data.reels) ? data.reels.map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title || '',
      caption: r.caption || '',
      created_at: r.created_at || '',
      duration: r.duration || 0,
      thumb: r.thumb || '',
      video_url: r.video_url || ''
    })) : [],
    signature: (data.signature && data.signature.value) ? { alg: data.signature.alg || 'Ed25519', value: data.signature.value } : undefined
  };
  return '/* Auto-generated by scripts/sync-reels.mjs — do not edit by hand.\n   This file makes the Reels slider work everywhere: local file://, any host/subfolder, even when fetch() is blocked. */\nwindow.ELAMAWY_REELS = ' + JSON.stringify(clean, null, 2) + ';\n';
}

async function writeIfChanged(file, content) {
  try {
    const current = await fs.readFile(file, 'utf8');
    if (current === content) return false;
  } catch (error) { /* file does not exist yet */ }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
  return true;
}

async function collectPublicItems() {
  const collected = [];
  const sources = [
    ['reels tab', fromPublicPage],
    ['videos tab', fromVideosPage]
  ];
  for (const [label, loader] of sources) {
    try {
      const list = await loader();
      log(`Public ${label} returned ${list.length} videos`);
      for (const item of list) collected.push(item);
    } catch (error) {
      log(`Public ${label} failed:`, error.message);
    }
  }
  return collected;
}

async function main() {
  const signingKey = getSigningKey();
  const oldData = await readJson(DATA_FILE, { reels: [] });
  if (process.argv.includes('--sign-only')) {
    const signed = signReels(oldData, signingKey);
    await fs.writeFile(DATA_FILE, JSON.stringify(signed, null, 2) + '\n', 'utf8');
    await fs.writeFile(JS_FILE, fallbackJs(signed), 'utf8');
    log('Signed existing reels data (' + (signed.reels || []).length + ' reels).');
    return;
  }
  const oldReels = Array.isArray(oldData.reels) ? oldData.reels : [];
  const oldById = new Map(oldReels.map((r) => [r.id, r]));
  const oldByUrl = new Map(oldReels.map((r) => [r.url, r]));

  let items = [];
  let source = '';
  if (TOKEN) {
    try {
      items = await fromGraph();
      source = 'facebook-graph';
      log('Graph API returned', items.length, 'reels');
    } catch (error) {
      log('Graph API failed:', error.message);
    }
  } else {
    log('FB_PAGE_ACCESS_TOKEN is not set — using the public page reader (no token needed).');
  }
  if (!items.length) {
    items = await collectPublicItems();
    if (items.length) source = 'facebook-public';
  }
  if (!items.length) {
    log('No source available — keeping existing data/reels.json untouched.');
    if (Array.isArray(oldData.reels) && oldData.reels.length && await writeIfChanged(JS_FILE, fallbackJs(ensureSigned(oldData, signingKey)))) {
      log('Regenerated data/reels.js fallback from existing data.');
    }
    return;
  }

  // Token-based sync may lack signed video/cover URLs; enrich from the public pages when possible.
  if (items.some((it) => !it.videoSource || !it.thumbSource)) {
    try {
      const html = await fetchPublicPageHtml();
      const videoMap = videoMapFromHtml(html);
      for (const it of items) {
        const m = String(it.url || '').match(REEL_URL_RE);
        const id = m ? m[1] : '';
        if (!id) continue;
        if (!it.videoSource && videoMap.has(id)) it.videoSource = videoMap.get(id);
        if (!it.thumbSource) {
          const pos = html.indexOf('facebook.com\\/reel\\/' + id);
          if (pos >= 0) {
            const ctx = html.slice(Math.max(0, pos - 8000), pos + 4000).replace(/\\\//g, '/');
            const tm = ctx.match(/thumbnailImage":\{"uri":"([^"]+)"/);
            if (tm) it.thumbSource = tm[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
          }
        }
      }
    } catch (error) {
      log('Media URL enrichment skipped:', error.message);
    }
  }

  const seen = new Set();
  const reels = [];
  for (const raw of items) {
    const urlMatch = raw.url && raw.url.match(REEL_URL_RE);
    const old = (urlMatch && oldById.get(urlMatch[1])) || oldByUrl.get(raw.url) || null;
    const item = normalizeItem(raw, old);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (!REEL_URL_RE.test(item.url)) continue;
    reels.push(item);
    if (reels.length >= MAX_REELS) break;
  }
  if (!reels.length) {
    log('No valid reels after normalization — keeping existing data.');
    return;
  }
  const withDates = reels.every((r) => Date.parse(r.created_at));
  if (withDates) reels.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

  const oldStable = stableList(oldReels);
  const newStable = stableList(reels);
  if (oldStable === newStable && oldData.source === source) {
    const jsChanged = await writeIfChanged(JS_FILE, fallbackJs(ensureSigned(oldData, signingKey)));
    log(jsChanged ? 'No new reels — refreshed data/reels.js fallback.' : 'No changes — reels are already up to date (' + reels.length + ').');
    return;
  }
  const next = signReels({
    updated_at: new Date().toISOString(),
    source,
    page_name: oldData.page_name || 'صيدليات العماوي',
    page_url: PAGE_URL,
    reels
  }, signingKey);
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  await fs.writeFile(JS_FILE, fallbackJs(next), 'utf8');
  log('Updated data/reels.json + data/reels.js with', reels.length, 'reels from', source);
}

main().catch((error) => {
  console.error('[reels-sync] fatal:', error.message);
  // Keep existing data and don't fail the scheduled workflow for transient network errors.
  process.exit(0);
});
