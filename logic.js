// 数え方の決まり。画面にも通信にも関係しない計算だけを置く。
//
// 勉強の流れ。でる度ごと、またはまとめて、の枠（section）の中で進める
//   1周        枠の中の語をひと通り見て、言えた・言えないに分ける。途中でやめても続きから始まる
//   7語ずつ    できなかった単語を7語のかたまりにし、まずテストする。言えたら「1回できた」と数える。
//              そのあと「覚える（2分まで）→ テスト（数えない）」を、全部言えるまでくり返し、次のかたまりへ。
//              5回になったら、できなかった単語から外す
//
// 答えの記録（event）は、足していくだけで書きかえない。
//   i: 記録の名前（端末の名前で始まる）  w: 語のid  t: 時刻（ミリ秒）
//   k: 'know'    1周で言えた（できなかった単語に入れない）
//      'miss'    1周で言えない（できなかった単語に入れる）
//      'ok'      テストで言えた（1回に数える）
//      'ng'      テストで言えない（それまでの回数は残す）
//      'restore' できなかった単語に戻した
//      'undo'    前の記録 o を取り消した

export const GOAL = 5;
export const SET = 20;
export const CHUNK = 7; // 1つのかたまりの語数
// 最初のテストをした単語は、これだけ時間をあけてから次のかたまりに入れる。
// 覚えたばかりの記憶で言えて、すぐに数えてしまわないようにするため
export const REST_MS = 30 * 60000;
export const STUDY_MS = 120000;
export const TEST_MS = 60000;

export function sortEvents(events) {
  return [...events].sort((a, b) => a.t - b.t || (a.i < b.i ? -1 : a.i > b.i ? 1 : 0));
}

function undoneIds(events) {
  const ids = new Set();
  for (const e of events) if (e.k === 'undo') ids.add(e.o);
  return ids;
}

// 語ごとの今の様子。
//   status: 'new' まだ見ていない / 'know' 1周で言えた / 'miss' できなかった単語 / 'done' 5回できて外れた
//   count: テストで言えた回数   seen: 最後に答えた時刻
export function tally(words, events) {
  const state = new Map();
  // tested: 最後にテスト（数えるテスト）で答えた時刻
  for (const w of words) state.set(w.id, { status: 'new', count: 0, seen: 0, tested: 0 });
  const undone = undoneIds(events);
  for (const e of sortEvents(events)) {
    if (e.k === 'undo' || undone.has(e.i)) continue;
    const s = state.get(e.w);
    if (!s) continue;
    if (e.k !== 'restore') s.seen = e.t;
    if (e.k === 'know') {
      if (s.status === 'new') s.status = 'know';
    } else if (e.k === 'miss') {
      if (s.status !== 'miss') { s.status = 'miss'; s.count = 0; }
    } else if (e.k === 'ok') {
      s.tested = e.t;
      if (s.status === 'new') s.status = 'miss';
      if (s.status === 'miss') {
        s.count += 1;
        if (s.count >= GOAL) s.status = 'done';
      }
    } else if (e.k === 'ng') {
      s.tested = e.t;
      if (s.status === 'new' || s.status === 'know') { s.status = 'miss'; s.count = 0; }
    } else if (e.k === 'restore') {
      s.status = 'miss';
      s.count = 0;
    }
  }
  return state;
}

export function countToday(events, now = Date.now()) {
  const day = new Date(now).toDateString();
  const undone = undoneIds(events);
  return events.filter(e => e.k === 'ok' && !undone.has(e.i) && new Date(e.t).toDateString() === day).length;
}

export function having(words, state, status) {
  return words.filter(w => state.get(w.id)?.status === status);
}

// 学習する枠の一覧。本ごとに「まとめて」と、でる度ごとの枠を作る
export function sectionsOf({ words, books }) {
  const list = [];
  for (const b of books) {
    const mine = words.filter(w => w.book === b.id);
    if (!mine.length) continue;
    const parts = b.parts.filter(p => mine.some(w => w.part === p.id));
    // 「まとめて」は、本ごとに決めたいくつかの枠（でる度A・B・Cなど）を合わせたもの。決めていなければ全部
    const inAll = b.all.parts ? mine.filter(w => b.all.parts.includes(w.part)) : mine;
    if (!parts.length) list.push({ key: b.id, book: b.id, name: b.name, whole: false, words: mine });
    else if (inAll.length) list.push({ key: b.id, book: b.id, name: b.all.name, whole: true, words: inAll });
    for (const p of parts) {
      list.push({ key: `${b.id}/${p.id}`, book: b.id, name: p.name, whole: false, words: mine.filter(w => w.part === p.id) });
    }
  }
  return list;
}

export function progress(words, state) {
  const n = { total: words.length, new: 0, know: 0, miss: 0, done: 0 };
  for (const w of words) n[state.get(w.id).status] += 1;
  return n;
}

export function shuffle(list, random = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 覚える語。長くテストしていない語から選ぶ
// 30分たっていない単語は入れない。足りないときは、ある分だけにする
export function pickStudy(words, state, now = Date.now()) {
  return having(words, state, 'miss')
    .filter(w => now - state.get(w.id).tested >= REST_MS)
    .map((w, n) => ({ w, n, seen: state.get(w.id).seen }))
    .sort((a, b) => a.seen - b.seen || a.n - b.n)
    .slice(0, SET)
    .map(x => x.w);
}

// テストに出す順番。前のテストで時間が足りずに出なかった語が、先の方に来るようにしてまぜる
export function testOrder(items, random = Math.random) {
  const half = Math.ceil(items.length / 2);
  return [...shuffle(items.slice(0, half), random), ...shuffle(items.slice(half), random)];
}

// できなかった単語が全部休んでいるとき、次に出せるようになる時刻。休んでいなければ 0
export function restUntil(words, state, now = Date.now()) {
  const miss = having(words, state, 'miss');
  if (!miss.length || pickStudy(words, state, now).length) return 0;
  return Math.min(...miss.map(w => state.get(w.id).tested)) + REST_MS;
}

export function clock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function monthKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function answerPath(device, t) {
  return `answers/${device}-${monthKey(t)}.json`;
}

// ほかから受け取った中身は、形を確かめてから使う
export function cleanWords(data) {
  if (!data || !Array.isArray(data.words)) return null;
  const seen = new Set();
  const words = [];
  for (const w of data.words) {
    if (!w || typeof w.id !== 'string' || typeof w.en !== 'string' || (typeof w.ja !== 'string' && !w.pic)) continue;
    if (seen.has(w.id)) continue;
    seen.add(w.id);
    // pic は、意味を紙面の画像で持っている語
    words.push({ id: w.id, en: w.en, ja: String(w.ja ?? ''), book: String(w.book ?? ''), part: String(w.part ?? ''), no: String(w.no ?? ''), pic: Boolean(w.pic), head: Boolean(w.head), ipa: Boolean(w.ipa), say: String(w.say ?? ''),
      // 発音記号の暗記帳。記号のカード：sym は記号（_ で囲んだ所は斜体）、ex は例の語の id、tab は表の例の画像があるか。
      // 読む練習のカード：of は発音記号を見せる語の id、for はその語が例になっている記号
      sym: String(w.sym ?? w.en), hint: String(w.hint ?? ''), near: String(w.near ?? ''), ex: Array.isArray(w.ex) ? w.ex.map(String) : [],
      tab: Boolean(w.tab), of: String(w.of ?? ''), for: Array.isArray(w.for) ? w.for.map(String) : [] });
  }
  const named = list => (Array.isArray(list) ? list : []).filter(x => x && typeof x.id === 'string' && typeof x.name === 'string');
  const books = named(data.books).map(b => ({
    id: b.id,
    name: b.name,
    all: typeof b.all === 'string' ? { name: b.all, parts: null }
      : b.all && typeof b.all.name === 'string' ? { name: b.all.name, parts: Array.isArray(b.all.parts) ? b.all.parts.map(String) : null }
        : { name: 'まとめて', parts: null },
    parts: named(b.parts).map(p => ({ id: p.id, name: p.name })),
  }));
  return { words, books };
}

const KINDS = new Set(['know', 'miss', 'ok', 'ng', 'restore', 'undo']);

export function cleanEvents(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(e => e && typeof e.i === 'string' && Number.isFinite(e.t) && KINDS.has(e.k)
      && (e.k === 'undo' ? typeof e.o === 'string' : typeof e.w === 'string'))
    .map(e => (e.k === 'undo' ? { i: e.i, t: e.t, k: e.k, o: e.o } : { i: e.i, t: e.t, k: e.k, w: e.w }));
}
