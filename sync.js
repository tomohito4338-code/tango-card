// 置き場所（GitHub の非公開リポジトリ）と、記録と語をそろえる。
//
//   words.json                  語。パソコンの Claude だけが書く
//   pics/<本>-<番号>.json        意味の紙面。パソコンの Claude だけが書く。大きいので最後に受け取る
//   answers/<端末>-<年-月>.json  答えの記録。それぞれの端末が、自分の分だけを書く
//
// 書く人がファイルごとに1人なので、上書きし合わない。

import { answerPath, cleanEvents, cleanWords } from './logic.js';

const API = location.hostname === 'localhost' ? '/mock' : 'https://api.github.com';
const BRANCH = 'main';

export class SyncError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind; // offline / key / denied / missing / busy / error
  }
}

async function call(cfg, path, { method = 'GET', body, raw = false } = {}) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), raw ? 90000 : 20000);
  let res;
  try {
    res = await fetch(`${API}/repos/${cfg.owner}/${cfg.repo}${path}`, {
      method,
      cache: 'no-store',
      signal: stop.signal,
      headers: {
        Authorization: `Bearer ${cfg.key}`,
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return { status: res.status, data: raw ? JSON.parse(await res.text()) : await res.json() };
  } catch (e) {
    throw new SyncError(e instanceof SyntaxError ? 'error' : 'offline');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401) throw new SyncError('key');
  if (res.status === 429 || (res.status === 403 && (res.headers.get('retry-after') || res.headers.get('x-ratelimit-remaining') === '0'))) {
    throw new SyncError('busy');
  }
  if (res.status === 403) throw new SyncError('denied');
  if (res.status >= 500) throw new SyncError('busy');
  return { status: res.status, data: null };
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(s, c => c.charCodeAt(0)));
}

function bare({ s, ...e }) {
  return e;
}

// progress(受け取った数, 全部の数) は、意味の紙面を受け取っている間に呼ばれる
// 語のファイルは、受け取ったままの形でしまう（形をそろえるのは、使うとき）。
// 前の版は形をそろえてからしまっていたので、あとで足した項目（発音など）が落ちていた。その端末では受け取り直す
const WORDS_FORM = 2;

// changed('words') は語のファイルを、changed('pics') は紙面を1つしまったときに呼ぶ。届いたものを、待たずにすぐ使えるように
export async function runSync(store, cfg, progress = () => {}, changed = () => {}) {
  const device = store.get('device');

  // 1. 置き場所に何があるかを見る
  const tree = await call(cfg, `/git/trees/${BRANCH}?recursive=1`);
  if (!tree.data) throw new SyncError('missing');
  const known = { ...(store.get('known') ?? {}) };
  if (store.get('wordsForm') !== WORDS_FORM) delete known['words.json'];

  // 2. 変わったものだけを受け取る
  for (const f of tree.data.tree) {
    if (f.type !== 'blob' || known[f.path] === f.sha) continue;
    const isWords = f.path === 'words.json';
    if (!isWords && !/^answers\/[\w-]+\.json$/.test(f.path)) continue;
    const got = await call(cfg, `/contents/${f.path}?ref=${BRANCH}`, { raw: true });
    if (!got.data) continue;
    if (isWords) {
      if (!cleanWords(got.data)) throw new SyncError('error');
      await store.set('words', got.data);
      await store.set('wordsForm', WORDS_FORM);
      changed('words');
    } else {
      await store.merge(cleanEvents(got.data));
    }
    known[f.path] = f.sha;
    await store.set('known', { ...known });
  }

  // 3. まだ送っていない答えを送る
  const paths = new Set(store.pending().map(e => answerPath(device, e.t)));
  for (const path of paths) {
    for (let attempt = 0; ; attempt++) {
      const mine = store.events().filter(e => e.i.startsWith(`${device}-`) && answerPath(device, e.t) === path);
      const put = await call(cfg, `/contents/${path}`, {
        method: 'PUT',
        body: {
          message: 'sync',
          branch: BRANCH,
          content: toBase64(JSON.stringify(mine.map(bare))),
          ...(known[path] ? { sha: known[path] } : {}),
        },
      });
      if (put.data) {
        known[path] = put.data.content.sha;
        await store.set('known', { ...known });
        await store.markSent(mine.map(e => e.i));
        break;
      }
      // 置き場所の方が新しかったときは、受け取って合わせてから送り直す
      if (attempt >= 2 || (put.status !== 409 && put.status !== 422)) throw new SyncError(put.status === 404 ? 'denied' : 'error');
      const now = await call(cfg, `/contents/${path}?ref=${BRANCH}`);
      if (now.data) {
        await store.merge(cleanEvents(JSON.parse(fromBase64(now.data.content))));
        known[path] = now.data.sha;
      } else {
        delete known[path];
      }
    }
  }

  // 4. 意味の紙面を受け取る。途中で切れても、次は残りから続く
  const pics = tree.data.tree.filter(f => f.type === 'blob' && /^pics\/[\w-]+\.json$/.test(f.path) && known[f.path] !== f.sha);
  for (const [n, f] of pics.entries()) {
    progress(n, pics.length);
    const got = await call(cfg, `/contents/${f.path}?ref=${BRANCH}`, { raw: true });
    if (!got.data) continue;
    const rows = Object.entries(got.data)
      .filter(([, b64]) => typeof b64 === 'string')
      .map(([id, b64]) => ({ id, blob: new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }) }));
    await store.addPics(rows);
    known[f.path] = f.sha;
    await store.set('known', { ...known });
    changed('pics');
  }
}