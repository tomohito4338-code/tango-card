import { CHUNK, GOAL, restUntil, STUDY_MS, cleanWords, clock, having, pickStudy, progress, sectionsOf, shuffle, tally } from './logic.js';
import { openStore } from './store.js';
import { runSync } from './sync.js';

const $ = id => document.getElementById(id);
const LOCAL = location.hostname === 'localhost';
const DEMO = document.getElementById('demo-data'); // デモ版のページにだけある
const REPO = 'tango-data';
const APP_VERSION = 24; // sw.js の VERSION と同じ数にする（確かめの中で調べている）
const calm = matchMedia('(prefers-reduced-motion: reduce)');

let store;
let words = [];
let byId = new Map(); // 語のid → 語
let books = []; // 単語帳
let sections = []; // 学習する枠（まとめて、でる度A、でる度B……）
let sec = null; // 今いる枠
let state = new Map();
let round = null; // { mode: 'first' | 'test', items, answers: [{ w, k, i }], cleared, late, before }
let open = false; // 意味が出ているか
let busy = false; // カードが動いている間
let tab = 'miss';
let lastTime = 0;

/* ---------- 記録 ---------- */

function newId() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

function record(k, fields) {
  // 同じ端末の記録は、必ず押した順に並ぶようにする
  lastTime = Math.max(Date.now(), lastTime + 1);
  const e = { i: `${store.get('device')}-${lastTime.toString(36)}${newId()}`, t: lastTime, k, ...fields };
  store.add(e).catch(() => toast('この端末に記録できませんでした'));
  recount();
  return e.i;
}

function recount() {
  state = tally(words, store.events());
}

function loadWords() {
  const data = cleanWords(store.get('words')) ?? { words: [], books: [] };
  words = data.words;
  books = data.books;
  sections = sectionsOf(data);
  sec = sections.find(s => s.key === sec?.key) ?? null;
  // 学習の途中で新しい語のファイルが届いたときは、今のかたまりの語も、届いた形に入れかえる
  byId = new Map(words.map(w => [w.id, w]));
  const fresh = list => list.map(w => byId.get(w.id) ?? w);
  if (round) round.items = fresh(round.items);
  if (drill) { drill.items = fresh(drill.items); drill.pile = fresh(drill.pile); }
  recount();
}

// 同期で語や紙面が届いたら、すぐに使う。学習の途中なら、今のカードの発音も出し直す
function syncChanged(kind) {
  if (kind === 'words') {
    loadWords();
    if (view === 'shelf') drawShelf();
    if (view === 'home') drawHome();
    if (view === 'section') drawSection();
  }
  if (view === 'card' && round && current()) { putFront(current()); if (open) putAnswer($('mean'), current()); }
}

// 新しい版が届いたら、単語帳を選ぶ画面にいるときに読み直して、すぐに新しい版にする（学習の途中では読み直さない）
let newer = false;
function useNewer() {
  if (newer && view === 'shelf' && !syncing) location.reload();
}

/* ---------- カードの種類と、ことば ---------- */

const isSymbol = w => w.ex.length > 0; // 記号を見て、出し方を思い出すカード
const isReading = w => Boolean(w.of); // 発音記号だけを見て、読むカード

// 枠によって変わることば。記号は「1つ、2つ」、単語は「1語、2語」と数える
function talk(s) {
  const w = s.words[0];
  return {
    noun: w && isSymbol(w) ? '記号' : '単語',
    unit: w && isSymbol(w) ? 'つ' : '語',
    can: w && isReading(w) ? '読め' : '言え', // 〜た、〜ない、〜ました
  };
}

// _ で囲んだ所を斜体にして入れる
function putRich(box, text) {
  box.replaceChildren(...text.split('_').map((part, i) => {
    if (i % 2 === 0) return document.createTextNode(part);
    const it = document.createElement('i');
    it.textContent = part;
    return it;
  }));
}

/* ---------- 意味（文字か、単語帳の紙面） ---------- */

const PAGE = 960; // 切り出した紙面の、いちばん広いときの幅。字の大きさをそろえるのに使う
const urls = new Map(); // 語のid → 画像の場所。たまりすぎないように、古いものから捨てる

async function picUrl(id) {
  if (urls.has(id)) return urls.get(id);
  const blob = await store.pic(id);
  if (!blob) return '';
  if (urls.has(id)) return urls.get(id);
  const url = URL.createObjectURL(blob);
  urls.set(id, url);
  if (urls.size > 80) {
    const [old, first] = urls.entries().next().value;
    URL.revokeObjectURL(first);
    urls.delete(old);
  }
  return url;
}

// 意味を box に入れる。zoom は、短い意味を大きく見せるときの上限
function putMeaning(box, w, zoom = 0) {
  if (isReading(w)) { putRich(box, `${w.for.join('、')} の例`); return; }
  putRich(box, w.ja);
  if (w.pic) putPic(box, w, w.id, `${w.no} ${w.en} の意味（単語帳の紙面）`, zoom);
}

// 見出しを box に入れる。紙面の見出しがある語（熟語など）は、「〜」や斜体もそのまま見せる
function putHead(box, w, zoom = 0.45) {
  if (isSymbol(w)) { box.classList.add('symhead'); putRich(box, w.sym); return; }
  box.textContent = w.en;
  if (w.head) putPic(box, w, `${w.id}#h`, w.en, zoom);
}

// 発音記号（紙面から切り出したもの）の画像の名前。読む練習のカードは、もとの語のものを見せる
const pronKey = w => (w.ipa ? `${w.id}#p` : w.of ? `${w.of}#p` : '');

// 小さな紙面（発音記号など）を1つ入れる。まだ届いていないときは missing を出す
function putBit(box, key, missing = '') {
  box.dataset.id = key;
  const img = new Image();
  img.alt = '';
  img.draggable = false;
  box.replaceChildren(img);
  picUrl(key).then(url => {
    if (box.dataset.id !== key) return;
    if (url) img.src = url; else box.textContent = missing;
  });
}

function putPron(box, w, withPicture = true) {
  box.replaceChildren();
  delete box.dataset.id;
  if (pronKey(w) && withPicture) putBit(box, pronKey(w));
}

// カードの表。記号のカードは記号だけ、読む練習のカードは発音記号だけを見せる
function putFront(w) {
  const word = $('word');
  delete word.dataset.id;
  word.classList.remove('symhead');
  word.classList.toggle('sym', isSymbol(w));
  word.classList.toggle('reading', isReading(w));
  word.classList.toggle('long', !isSymbol(w) && !isReading(w) && w.en.length > 13);
  $('no-of').textContent = isReading(w) ? '' : w.no;
  if (isReading(w)) {
    putBit(word, pronKey(w), '発音記号をまだ受け取っていません。電波のある所で、はじめの画面を開いておいてください');
    delete $('pron').dataset.id;
    $('pron').textContent = '記号を見て、声に出して読む';
  } else {
    putHead(word, w, 0.75);
    putPron($('pron'), w);
    if (w.hint) $('pron').textContent = w.hint;
  }
}

// カードの裏
function putAnswer(box, w) {
  delete box.dataset.id;
  box.classList.toggle('sheet', isSymbol(w));
  const make = (tag, cls, text = '') => { const x = document.createElement(tag); x.className = cls; putRich(x, text); return x; };
  if (isReading(w)) {
    const en = make('p', 'answer');
    en.lang = 'en';
    en.textContent = w.en;
    box.replaceChildren(en, make('p', 'cap', `${w.no}　${w.for.join('、')} の例`));
  } else if (isSymbol(w)) {
    const list = make('ul', 'bits');
    if (w.tab) { const li = make('li', 'easy'); putBit(li, `${w.id}#t`); list.append(li); }
    for (const x of w.ex.map(id => byId.get(id)).filter(Boolean)) {
      const li = make('li', '');
      const en = make('span', 'bit-en');
      en.lang = 'en';
      en.textContent = x.en;
      const pron = make('span', 'pron');
      putPron(pron, x);
      li.append(make('span', 'no', x.no), en, pron);
      list.append(li);
    }
    box.replaceChildren(
      make('h3', '', w.tab ? '出し方' : 'きまり'), make('p', '', w.ja),
      make('h3', '', '単語帳の例'), list,
      make('h3', '', 'まぎらわしい記号'), make('p', '', w.near),
    );
  } else {
    putMeaning(box, w, 0.5);
  }
}
function putPic(box, w, key, alt, zoom) {
  box.dataset.id = key;
  picUrl(key).then(url => {
    if (box.dataset.id !== key) return;
    if (!url) {
      if (key === w.id) box.textContent = '意味をまだ受け取っていません。電波のある所で、はじめの画面を開いておいてください';
      return;
    }
    const img = new Image();
    img.alt = alt;
    img.draggable = false;
    img.onload = () => {
      const wide = box.clientWidth || 320;
      const scale = Math.min(Math.max(wide / PAGE, zoom), wide / img.naturalWidth);
      img.style.width = `${Math.round(img.naturalWidth * scale)}px`;
    };
    img.src = url;
    box.replaceChildren(img);
  });
}

/* ---------- 画面の切りかえ ---------- */

// 単語帳を選ぶ（0）→ 単語帳の中の枠の一覧（1）→ 枠（2）→ 学習や一覧（3）の4段。スマホの「戻る」で1段ずつ戻る
const LEVEL = { shelf: 0, home: 1, section: 2, ready: 3, card: 3, end: 3, list: 3 };
const PARENT = ['shelf', 'shelf', 'home', 'section'];
let view = '';
let shelfBook = ''; // 開いている単語帳

function show(id) {
  view = id;
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== id;
  hideToast();
  if (!['ready', 'card'].includes(id)) { stopClock(); keepAwake(false); }
  ({ shelf: drawShelf, home: drawHome, section: drawSection, card: drawCard, end: drawEnd, list: drawList })[id]?.();
  if (id === 'shelf') useNewer();
}

function enter(id) {
  try {
    for (let n = (history.state?.level ?? 0) + 1; n <= LEVEL[id]; n++) history.pushState({ level: n }, '');
  } catch { /* 戻るボタンが使えないだけなので、そのまま進む */ }
  show(id);
}

function leave() {
  if (history.state?.level) history.back();
  else show(PARENT[LEVEL[view]] ?? 'shelf');
}

addEventListener('popstate', () => {
  if (!store || view === 'setup') return;
  const level = history.state?.level ?? 0;
  show(level >= 2 && sec ? 'section' : level >= 1 && shelfBook ? 'home' : 'shelf');
  syncSoon();
});

for (const b of document.querySelectorAll('.up')) b.onclick = leave;
/* ---------- 時間 ---------- */

let running = null; // { total, left, until, end, tick }

function startClock(total, end) {
  stopClock();
  running = { total, left: total, until: Date.now() + total, end };
  running.tick = setInterval(tickClock, 200);
  tickClock();
}

function tickClock() {
  if (!running || !running.until) return;
  running.left = Math.max(0, running.until - Date.now());
  drawClock(running.left, running.total);
  if (running.left === 0) {
    const { end } = running;
    stopClock();
    end();
  }
}

function drawClock(left, total) {
  for (const box of document.querySelectorAll('.timer')) {
    box.querySelector('.time').textContent = clock(left);
    box.querySelector('.track i').style.transform = `scaleX(${left / total})`;
    box.classList.toggle('late', left <= 10000);
  }
}

function stopClock() {
  if (running) clearInterval(running.tick);
  running = null;
}

// 画面をはなれている間は、時間を止めておく
function pauseClock(stop) {
  if (!running) return;
  if (stop) { tickClock(); if (running) running.until = 0; }
  else if (!running.until) { running.until = Date.now() + running.left; }
}

let lock = null;

// 覚えている間に、画面が暗くならないようにする（使えない端末では何もしない）
async function keepAwake(on) {
  try {
    if (on && !lock) {
      lock = await navigator.wakeLock?.request('screen') ?? null;
      lock?.addEventListener('release', () => { lock = null; });
    } else if (!on && lock) {
      await lock.release();
    }
  } catch { lock = null; }
}

/* ---------- はじめ（学習する枠を選ぶ） ---------- */

// その枠で、次にすること
const drillName = s => `${CHUNK}${talk(s).unit}ずつ覚える`;
function nextOf(s) {
  const n = progress(s.words, state);
  if (n.new) return n.new === n.total ? '1周を始める' : '1周の続き';
  if (savedDrill(s)) return `${drillName(s)}（続きから）`;
  return n.miss && !restUntil(s.words, state) ? drillName(s) : '';
}

// 覚えたばかりの単語しか残っていないときの案内
function restNote(s) {
  const until = restUntil(s.words, state);
  if (!until) return '';
  const at = new Date(until);
  const wait = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return `残っているのは、覚えたばかりの${talk(s).noun}だけです。${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}から（あと${wait}分）続けられます`;
}

// 時間がたつと続けられるようになるので、はじめと枠の画面は、ときどき描き直す
setInterval(() => {
  if (!store || document.hidden) return;
  if (view === 'shelf') drawShelf();
  if (view === 'home') drawHome();
  if (view === 'section') drawSection();
}, 30000);

/* ---------- いちばんはじめ（単語帳を選ぶ） ---------- */

function drawShelf() {
  $('shelfBooks').replaceChildren(...books.map(b => {
    const mine = words.filter(w => w.book === b.id);
    const el = document.createElement(mine.length ? 'button' : 'div');
    el.className = mine.length ? 'sec whole book' : 'sec book nobook';
    const add = (cls, text) => {
      const x = document.createElement('span');
      x.className = cls;
      x.textContent = text;
      el.append(x);
      return x;
    };
    add('name', b.name);
    if (!mine.length) {
      add('lap', 'PDF を入れると使えます');
      return el;
    }
    el.type = 'button';
    const n = progress(mine, state);
    const seen = n.total - n.new;
    add(n.miss ? 'miss' : 'miss good', n.miss ? `できなかった ${n.miss}` : n.new ? '' : '全部できた');
    add('lap', `1周 ${seen} / ${n.total}`);
    const bar = document.createElement('i');
    bar.style.transform = `scaleX(${seen / n.total})`;
    add('track', '').append(bar);
    el.onclick = () => openBook(b.id);
    return el;
  }));
  if (!books.length) {
    const p = document.createElement('p');
    p.className = 'cap empty';
    p.textContent = 'まだ単語が入っていません';
    $('shelfBooks').append(p);
  }
  drawSync();
}

function openBook(id) {
  shelfBook = id;
  store.set('book', id);
  enter('home');
}

/* ---------- 単語帳の中（枠を選ぶ） ---------- */

function drawHome() {
  const box = $('sections');
  const mine = sections.filter(s => s.book === shelfBook);
  $('bookName').textContent = books.find(b => b.id === shelfBook)?.name ?? '';
  box.replaceChildren(...mine.map(sectionButton));
  if (!mine.length) {
    const p = document.createElement('p');
    p.className = 'cap empty';
    p.textContent = 'まだ単語が入っていません';
    box.append(p);
  }

  // 前の続き。終わっていたら、次のでる度へ進む
  const todo = s => nextOf(s);
  const parts = mine.filter(s => !s.whole);
  const before = mine.find(s => s.key === (store.get(`last:${shelfBook}`) ?? store.get('last')));
  const go = before && todo(before) ? before : parts.find(todo);
  $('resume').hidden = !go;
  if (go) {
    $('resumeName').textContent = go.name;
    $('resumeWhat').textContent = todo(go);
    $('resume').onclick = () => { choose(go); start(); };
  }
}

function sectionButton(s) {
  const n = progress(s.words, state);
  const seen = n.total - n.new;
  const el = document.createElement('button');
  el.type = 'button';
  el.className = s.whole ? 'sec whole' : 'sec';
  const add = (cls, text) => {
    const x = document.createElement('span');
    x.className = cls;
    x.textContent = text;
    el.append(x);
    return x;
  };
  add('name', s.name);
  add(n.miss ? 'miss' : 'miss good', n.miss ? `できなかった ${n.miss}` : n.new ? '' : '全部できた');
  add('lap', n.new ? `1周 ${seen} / ${n.total}` : `1周ずみ（${n.total}）`);
  const bar = document.createElement('i');
  bar.style.transform = `scaleX(${seen / n.total})`;
  add('track', '').append(bar);
  el.onclick = () => { choose(s); enter('section'); };
  return el;
}

function choose(s) {
  sec = s;
  store.set(`last:${s.book}`, s.key); // 暗記帳ごとに覚えておく
}

/* ---------- 枠の中（でる度A など） ---------- */

function drawSection() {
  const n = progress(sec.words, state);
  const seen = n.total - n.new;
  $('secName').textContent = sec.name;
  const { noun } = talk(sec);
  $('secCap').textContent = n.new ? `1周で見た${noun}` : `できなかった${noun}`;
  $('secNum').textContent = n.new ? seen : n.miss;
  $('secOf').textContent = n.new ? ` / ${n.total}` : '';
  $('secNote').textContent = n.new
    ? (n.miss ? `できなかった${noun} ${n.miss}` : '')
    : n.miss ? (n.done ? `5回できて外れた${noun} ${n.done}` : '') : '全部できました';
  $('goFirst').hidden = !n.new;
  $('goFirst').textContent = seen ? '1周の続き' : '1周を始める';
  $('goFirst').className = 'btn main';
  const rest = restNote(sec);
  const saved = savedDrill(sec);
  if (rest && !saved) $('secNote').textContent = rest;
  $('goStudy').hidden = !saved && (!n.miss || Boolean(rest));
  $('goStudy').textContent = saved ? `${drillName(sec)}（続きから）` : drillName(sec);
  $('goStudy').className = n.new ? 'btn' : 'btn main';
}

function start() {
  if (progress(sec.words, state).new) startFirst();
  else startChunk(true);
}

$('goFirst').onclick = () => startFirst();
$('goStudy').onclick = () => startChunk(true);
$('listBtn').onclick = () => { tab = having(sec.words, state, 'miss').length ? 'miss' : 'new'; enter('list'); };

/* ---------- 1周 ---------- */

function startFirst() {
  const items = having(sec.words, state, 'new');
  if (!items.length) return show('section');
  round = { mode: 'first', items, answers: [], cleared: new Set(), late: false, before: sec.words.length - items.length };
  open = false;
  keepAwake(true);
  enter('card');
}
/* ---------- 7語ずつ覚える ----------
   1つのかたまり（7語）を、次の順に進める。
     最初のテスト  言えた単語だけを「1回できた」と数える。全部言えたら、次のかたまりへ
     覚える        7語全部のカード（最初のテストで言えた単語も入れる）。覚えたら右、まだなら左へ払う（左は、あとでもう一度出る）。2分まで
     テスト        7語を全部テストする。数えない。全部言えたら次のかたまりへ。言えない単語があれば、また覚える */

// drill = { items, n: 何番目のかたまりか, asked: 最初のテストで答えた単語, firstOk: そのうち言えた単語,
//           quizDone: 最初のテストが終わったか, cleared, pile: 覚える単語, tries }
let drill = null;

// 途中でやめたかたまりは、暗記帳ごとに1つ、この端末に覚えておき、次はそこから始める。
// （ほかの暗記帳を始めても、消えない）最初のテストで答えた単語は、もう一度数えない
function saveDrill() {
  store.set('drills', { ...store.get('drills'), [sec.book]: {
    key: sec.key, ids: drill.items.map(w => w.id), n: drill.n, asked: [...drill.asked],
    firstOk: [...drill.firstOk], quizDone: drill.quizDone, tries: drill.tries,
  } });
}

function forgetDrill() {
  const { [sec.book]: gone, ...rest } = store.get('drills') ?? {};
  store.set('drills', rest);
}

function savedDrill(s) {
  const d = store.get('drills')?.[s.book];
  return d && d.key === s.key && d.ids.some(id => s.words.some(w => w.id === id)) ? d : null;
}

function startChunk(fresh) {
  const saved = savedDrill(sec);
  keepAwake(true);
  if (saved) {
    const items = saved.ids.map(id => sec.words.find(w => w.id === id)).filter(Boolean);
    drill = { items, n: saved.n, asked: new Set(saved.asked), firstOk: new Set(saved.firstOk), quizDone: saved.quizDone, cleared: new Set(), pile: [], tries: saved.tries, resumed: true };
    // 最初のテストを全部答えたところで閉じたときは、テストは終わったものとする
    if (!drill.quizDone && drill.asked.size < drill.items.length) return ready('quiz');
    drill.quizDone = true;
    if (drill.items.every(w => drill.firstOk.has(w.id))) { forgetDrill(); return startChunk(false); }
    drill.pile = drill.items;
    saveDrill();
    return ready('learn');
  }
  // 最初のテストの順番は、ここで1度だけまぜて決める。途中でやめて続けたときも、同じ順番で出る
  const items = shuffle(pickStudy(sec.words, state).slice(0, CHUNK));
  if (!items.length) { keepAwake(false); return leave(); } // 枠の画面に、いつから続けられるかが出る
  drill = { items, n: fresh || !drill ? 1 : drill.n + 1, asked: new Set(), firstOk: new Set(), quizDone: false, cleared: new Set(), pile: [], tries: 0, resumed: false };
  saveDrill();
  ready('quiz');
}

// 途中でやめたかたまりを続けるときは、「続き」とわかるように出す
const READY = {
  quiz: () => drill.asked.size || drill.resumed
    ? `${drill.n}つ目のかたまりの続き\n最初のテスト（あと${drill.items.length - drill.asked.size}${talk(sec).unit}）`
    : `${drill.n}つ目のかたまり（${drill.items.length}${talk(sec).unit}）\n最初のテスト`,
  learn: () => drill.resumed
    ? `${drill.n}つ目のかたまりの続き\n覚える（${drill.pile.length}${talk(sec).unit}、2分まで）`
    : `覚える（${drill.pile.length}${talk(sec).unit}、2分まで）`,
  practice: () => `テスト（${drill.items.length}${talk(sec).unit}、数えない）`,
};

let readyTimer;

// 次に何をするかを、3秒だけ大きく見せる。押すとすぐ始まる
function ready(kind) {
  stopClock();
  clearInterval(readyTimer);
  $('readyCap').textContent = READY[kind]();
  $('readyGo').onclick = () => begin(kind);
  enter('ready');
  let n = 3;
  $('readyNum').textContent = n;
  $('readyGo').focus({ preventScroll: true });
  readyTimer = setInterval(() => {
    if ($('ready').hidden) return clearInterval(readyTimer);
    if (document.hidden) return undefined;
    n -= 1;
    if (n > 0) $('readyNum').textContent = n;
    else begin(kind);
    return undefined;
  }, 800);
}

function begin(kind) {
  clearInterval(readyTimer);
  if (kind === 'practice') drill.tries += 1;
  drill.resumed = false;
  // 最初のテストは、かたまりを作ったときの順番のまま（続きのときも同じ単語から）。ほかは毎回まぜる
  const items = kind === 'quiz' ? drill.items.filter(w => !drill.asked.has(w.id)) : shuffle(kind === 'learn' ? drill.pile : drill.items);
  round = { mode: kind, items, answers: [], cleared: drill.cleared, late: false, before: 0 };
  open = false;
  enter('card');
  if (kind === 'learn') startClock(STUDY_MS, () => { round.late = true; if (!open && !busy) ready('practice'); });
}

// テストが終わったとき。全部言えたら次へ。言えない単語があれば、7語全部を覚え直す
function afterTest() {
  // 最初のテストは、途中でやめて続けたときも、かたまり全体で見る
  const missed = round.mode === 'quiz'
    ? drill.items.filter(w => !drill.firstOk.has(w.id))
    : round.items.filter(w => round.answers.find(a => a.w === w.id)?.k === 'ng');
  if (round.mode === 'quiz') drill.quizDone = true;
  if (!missed.length) {
    forgetDrill(); // かたまりが終わったので、続きは残さない
    return enter('end');
  }
  drill.pile = drill.items;
  saveDrill();
  ready('learn');
}

/* ---------- カード ---------- */

// 今のカード。覚えるときは、残っている単語の先頭
function current() {
  return round.mode === 'learn' ? round.items[0] : round.items[round.answers.length];
}

function drawCard() {
  const at = round.answers.length;
  const word = current();
  const mode = round.mode;
  const learn = mode === 'learn';
  const { unit, can } = talk(sec);
  $('count').textContent = learn ? `あと ${round.items.length}${unit}`
    : mode === 'first' ? `${round.before + at + 1} / ${round.before + round.items.length}` : `${at + 1} / ${round.items.length}`;
  $('testTimer').hidden = mode === 'first';
  $('testTimer').classList.toggle('label', !learn);
  if (mode === 'quiz') $('phase').textContent = `最初のテスト（${can}たら1回に数える）`;
  if (mode === 'practice') $('phase').textContent = `テスト ${drill.tries}回目（数えない）`;
  $('dots').hidden = mode === 'first';
  const [no, yes] = learn ? ['まだ', '覚えた'] : [`${can}ない`, `${can}た`];
  $('no').lastChild.textContent = no;
  $('yes').firstChild.textContent = yes;
  document.querySelector('.stamp.no').textContent = no;
  document.querySelector('.stamp.yes').textContent = yes;
  $('reveal').textContent = isSymbol(word) || isReading(word) ? 'タップで答え' : 'タップで意味';
  $('speak').lastChild.textContent = isSymbol(word) ? '例を聞く' : isReading(word) ? '聞く' : '発音';
  $('undo').style.visibility = at && !learn ? 'visible' : 'hidden';
  putFront(word);
  drawDots(state.get(word.id)?.count ?? 0);
  const next = round.items[learn ? 1 : at + 1];
  if (next?.pic) picUrl(next.id); // 次の意味と見出しを先に読んでおく
  if (next?.head) picUrl(`${next.id}#h`);
  if (next && pronKey(next)) picUrl(pronKey(next));
  setOpen(open);
}

function setOpen(on) {
  open = on;
  $('card').classList.toggle('open', on);
  const mean = $('mean');
  delete mean.dataset.id;
  mean.replaceChildren();
  if (on) putAnswer(mean, current());
  $('reveal').hidden = on;
  $('judge').hidden = !on;
}

function dots(n, box = document.createElement('div')) {
  box.className = 'dots';
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', `${GOAL}回のうち${n}回できた`);
  box.replaceChildren(...Array.from({ length: GOAL }, (_, i) => {
    const d = document.createElement('i');
    if (i < n) d.className = 'on';
    return d;
  }));
  return box;
}

function drawDots(n) {
  dots(n, $('dots'));
}

async function answer(ok) {
  if (busy || !open) return;
  busy = true;
  const { mode } = round;
  const word = current();
  let cleared = false;
  if (mode === 'learn') {
    // 覚えた単語は抜け、まだの単語は後ろに回る
    round.items.shift();
    if (!ok) round.items.push(word);
  } else {
    // 記録に残すのは、1周と最初のテストだけ。くり返しのテストは数えない
    const k = mode === 'first' ? (ok ? 'know' : 'miss') : ok ? 'ok' : 'ng';
    const i = mode === 'practice' ? '' : record(k, { w: word.id });
    round.answers.push({ w: word.id, k, i });
    if (mode === 'quiz') {
      drill.asked.add(word.id);
      if (ok) drill.firstOk.add(word.id);
      saveDrill();
      drawDots(state.get(word.id)?.count ?? 0);
      cleared = ok && state.get(word.id)?.status === 'done';
      if (cleared) round.cleared.add(word.id);
    }
  }
  await flyOut(ok, mode === 'quiz' && ok ? 130 : 0);
  open = false;
  busy = false;
  if ($('card').hidden) return; // 動いている間に「やめる」を押したとき
  syncSoon(15000); // 終わったときは、drawEnd がすぐに送る
  if (mode === 'first') {
    if (round.answers.length >= round.items.length) enter('end'); else drawCard();
  } else if (mode === 'learn') {
    if (!round.items.length || round.late) ready('practice'); else drawCard();
  } else if (round.answers.length >= round.items.length) {
    afterTest();
  } else {
    drawCard();
  }
  if (cleared) toast(`${word.en} は5回できました`);
}

function undo() {
  if (busy || !round?.answers.length || round.mode === 'learn') return;
  const last = round.answers.pop();
  if (last.i) record('undo', { o: last.i });
  round.cleared.delete(last.w);
  if (round.mode === 'quiz') { drill.firstOk.delete(last.w); drill.asked.delete(last.w); saveDrill(); }
  open = true;
  enter('card');
}

// 「タップで意味」を2度押ししたとき、同じ場所に出る「言えた」「言えない」まで押さないようにする
let openedAt = 0;
$('reveal').onclick = e => { openedAt = e.timeStamp; setOpen(true); };
$('yes').onclick = e => { if (e.timeStamp - openedAt > 300) answer(true); };
$('no').onclick = e => { if (e.timeStamp - openedAt > 300) answer(false); };
$('undo').onclick = undo;
$('endUndo').onclick = undo;

/* 払う動き */

const stage = $('stage');
const face = $('face');
let drag = null;

function place(x) {
  face.style.transform = x ? `translateX(${x}px) rotate(${x / 28}deg)` : '';
  const pull = Math.min(Math.abs(x) / 80, 1);
  document.querySelector('.stamp.yes').style.opacity = x > 0 ? pull : 0;
  document.querySelector('.stamp.no').style.opacity = x < 0 ? pull : 0;
}

async function flyOut(ok, wait) {
  const x = parseFloat(face.style.transform.slice(11)) || 0;
  const to = (ok ? 1 : -1) * (stage.clientWidth + 80);
  if (!calm.matches) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    const anim = face.animate(
      [{ transform: `translateX(${x}px) rotate(${x / 28}deg)`, opacity: 1 }, { transform: `translateX(${to}px) rotate(${to / 28}deg)`, opacity: 0 }],
      { duration: 170, easing: 'ease-in' },
    );
    // 画面が裏に回ると動きが止まることがあるので、待ちすぎない
    await Promise.race([anim.finished.catch(() => {}), new Promise(r => setTimeout(r, 400))]);
    anim.cancel();
  }
  place(0);
}

stage.addEventListener('pointerdown', e => {
  if (busy || !e.isPrimary || e.button || e.target.closest('button')) return;
  drag = { x: e.clientX, y: e.clientY, t: e.timeStamp, moved: false };
  stage.setPointerCapture(e.pointerId);
});

stage.addEventListener('pointermove', e => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.hypot(dx, e.clientY - drag.y) > 10) drag.moved = true;
  if (open && drag.moved) place(dx);
});

stage.addEventListener('pointerup', e => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  const speed = Math.abs(dx) / Math.max(e.timeStamp - drag.t, 1);
  const { moved } = drag;
  drag = null;
  if (!open) return setOpen(true);
  if (moved && (Math.abs(dx) > 80 || (Math.abs(dx) > 30 && speed > 0.5))) return answer(dx > 0);
  place(0);
});

stage.addEventListener('pointercancel', () => { drag = null; place(0); });

addEventListener('keydown', e => {
  if ($('card').hidden || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!open && (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight' || e.key === 'ArrowDown')) {
    e.preventDefault();
    setOpen(true);
  } else if (open && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    answer(e.key === 'ArrowRight');
  } else if (e.key === 'Backspace') {
    e.preventDefault();
    undo();
  }
});

/* 発音。スマホやパソコンに入っている声を使うので、電波がなくても鳴ることが多い */

const canSpeak = 'speechSynthesis' in window;
$('speak').hidden = !canSpeak;
if (canSpeak) speechSynthesis.getVoices();

let saying = null; // 話している途中で消えてしまわないように、持っておく
let sayTimer;

function utterance(text, voice) {
  const say = new SpeechSynthesisUtterance(text);
  say.lang = 'en-US';
  if (voice) say.voice = voice;
  say.rate = 0.9;
  saying = say;
  return say;
}

// 遊びの声（効果音のような声）は使わない
const ODD_VOICE = /Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Junior|Ralph|Kathy|Fred/;

// 試す英語の声の順番。前に話せた声、聞きやすいアメリカ英語の声、ほかのアメリカ英語、イギリスなどの英語の順
function voiceList() {
  const rank = v => {
    if (v.name === store.get('voice')) return 0;
    if (/^en[-_]US/i.test(v.lang) && /Samantha|Ava|Allison|Aria|Jenny|Zira/.test(v.name)) return 1;
    if (/^en[-_]US/i.test(v.lang)) return 2;
    if (/^en[-_](GB|AU|IE|CA|NZ)/i.test(v.lang)) return 3;
    return 4;
  };
  return speechSynthesis.getVoices()
    .filter(v => /^en[-_]/i.test(v.lang) && !ODD_VOICE.test(v.name))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 5);
}

// 端末の読み上げは、声によって失敗することがある（synthesis-failed など）。
// 話し始めない声は次の声に替えて試し、話せた声を覚えて次から先に使う。全部だめなら、理由を出す
function speak(en) {
  const synth = speechSynthesis;
  const text = en.replace(/[~〜～…()（）[\]]/g, ' ');
  clearTimeout(sayTimer);
  if (synth.speaking || synth.pending) synth.cancel();
  if (synth.paused) synth.resume();
  const tries = [...voiceList(), null]; // 最後は、声を選ばずに英語で
  let n = 0;
  let why = '';
  const next = () => {
    clearTimeout(sayTimer);
    if (n >= tries.length) {
      toast(`英語の声で読み上げられませんでした（${why || 'no-start'}）。スマホを再起動するか、設定で英語の声を確かめてください`, '閉じる');
      return;
    }
    const voice = tries[n++];
    const say = utterance(text, voice);
    let over = false;
    const giveUp = reason => {
      if (over) return;
      over = true;
      why = reason;
      synth.cancel();
      next();
    };
    say.onstart = () => {
      over = true;
      clearTimeout(sayTimer);
      if (voice) store.set('voice', voice.name);
    };
    say.onerror = e => { if (!['interrupted', 'canceled'].includes(e.error)) giveUp(e.error || 'error'); };
    synth.speak(say);
    sayTimer = setTimeout(() => giveUp(why || 'no-start'), 1500);
  };
  next();
}
// 読みが2つある語は、単語帳の読みになるつづり（say）を声に渡す
$('speak').onclick = () => speak(current().say || current().en);

/* ---------- おわり ---------- */

// 一覧は長くなるので、意味は見える所に来てから読む
const waiting = new WeakMap();
const eye = new IntersectionObserver(list => {
  for (const e of list) {
    if (!e.isIntersecting) continue;
    eye.unobserve(e.target);
    const [w, put] = waiting.get(e.target);
    put(e.target, w);
  }
}, { rootMargin: '400px' });

function watch(box, w, put) {
  if (put === putMeaning ? !w.pic : !w.head) { put(box, w); return; }
  box.textContent = put === putHead ? w.en : '';
  waiting.set(box, [w, put]);
  eye.observe(box);
}

function wordRow(w, right) {
  const li = document.createElement('li');
  const box = document.createElement('div');
  const en = document.createElement('p');
  en.className = 'en';
  en.lang = 'en';
  const head = document.createElement('span');
  head.className = 'head';
  en.append(head);
  watch(head, w, putHead);
  if (w.no) {
    const no = document.createElement('span');
    no.className = 'no';
    no.textContent = w.no;
    en.append(no);
  }
  const ja = document.createElement('div');
  ja.className = 'ja';
  box.append(en);
  if (pronKey(w)) {
    const pron = document.createElement('p');
    pron.className = 'pron';
    putPron(pron, w, false);
    waiting.set(pron, [w, putPron]);
    eye.observe(pron);
    box.append(pron);
  }
  li.append(box);
  if (right) li.append(right);
  // 紙面は横いっぱいに使うので、単語の下の段に置く
  if (w.pic) { li.className = 'pic'; li.append(ja); } else { box.append(ja); }
  watch(ja, w, putMeaning);
  return li;
}

function drawEnd() {
  const chunk = round.mode !== 'first';
  const n = progress(sec.words, state);
  const missLeft = n.miss;
  const { noun, can } = talk(sec);
  const part = (id, title, list, right) => {
    $(id).hidden = !list.length;
    if (title) $(id).querySelector('h2').textContent = title;
    $(id).querySelector('ul').replaceChildren(...list.map(w => wordRow(w, right && right(w))));
  };
  const count = w => dots(state.get(w.id).count);
  $('endUndo').style.visibility = chunk ? 'hidden' : 'visible';

  if (chunk) {
    // かたまりが終わったとき。数えたのは、最初のテストで言えた単語だけ
    const { items, firstOk, cleared } = drill;
    $('endCap').textContent = `${drill.n}つ目のかたまりを、全部${can}ました。1回に数えた${noun}`;
    $('endOk').textContent = firstOk.size;
    $('endOf').textContent = ` / ${items.length}`;
    $('endNote').textContent = restNote(sec) || `できなかった${noun}は、あと ${missLeft}`;
    part('endDone', '', items.filter(w => cleared.has(w.id)));
    part('endGood', `最初のテストで${can}た${noun}（1回に数えた）`, items.filter(w => firstOk.has(w.id) && !cleared.has(w.id)), count);
    part('endMiss', `最初のテストで${can}なかった${noun}（数えない）`, items.filter(w => !firstOk.has(w.id)), count);
  } else {
    // 1周は何日かに分けて進めるので、終わったときは枠の全体を出す
    $('endCap').textContent = `${sec.name}の1周が終わりました。${can}た${noun}`;
    $('endOk').textContent = n.know;
    $('endOf').textContent = ` / ${n.total}`;
    $('endNote').textContent = missLeft ? '' : `できなかった${noun}はありません`;
    part('endDone', '', []);
    part('endGood', '', []);
    part('endMiss', `できなかった${noun}`, having(sec.words, state, 'miss'), count);
  }
  $('more').hidden = !missLeft || Boolean(restUntil(sec.words, state));
  $('more').textContent = chunk ? `次の${CHUNK}${talk(sec).unit}` : drillName(sec);
  $('end').querySelector('.scroll').scrollTop = 0;
  syncSoon();
}

$('finish').onclick = leave;
$('more').onclick = () => startChunk(round.mode === 'first');

/* ---------- 一覧 ---------- */

function drawList() {
  const groups = {
    miss: having(sec.words, state, 'miss'),
    done: sec.words.filter(w => ['done', 'know'].includes(state.get(w.id).status)),
    new: having(sec.words, state, 'new'),
  };
  $('listName').textContent = sec.name;
  if (tab === 'new' && !groups.new.length) tab = 'miss';
  const names = { miss: 'できなかった', done: 'できた', new: 'まだ' };
  for (const [id, key] of [['tabMiss', 'miss'], ['tabDone', 'done'], ['tabNew', 'new']]) {
    $(id).textContent = `${names[key]} ${groups[key].length}`;
    $(id).setAttribute('aria-pressed', String(tab === key));
  }
  $('tabNew').hidden = !groups.new.length;
  $('rows').replaceChildren(...groups[tab].map(w => {
    if (tab === 'miss') return wordRow(w, dots(state.get(w.id).count));
    if (tab === 'new') return wordRow(w);
    const back = document.createElement('button');
    back.type = 'button';
    back.textContent = '戻す';
    back.setAttribute('aria-label', `${w.en} を、できなかった${talk(sec).noun}に戻す`);
    back.onclick = () => {
      const i = record('restore', { w: w.id });
      drawList();
      toast(`${w.en} を、できなかった${talk(sec).noun}に戻しました`, '取り消す', () => { record('undo', { o: i }); drawList(); });
      syncSoon(5000);
    };
    return wordRow(w, back);
  }));
  $('rowsEmpty').hidden = groups[tab].length > 0;
  $('rowsEmpty').textContent = tab === 'miss' ? `できなかった${talk(sec).noun}はありません` : 'まだありません';
}

$('tabMiss').onclick = () => { tab = 'miss'; drawList(); };
$('tabDone').onclick = () => { tab = 'done'; drawList(); };
$('tabNew').onclick = () => { tab = 'new'; drawList(); };

/* ---------- お知らせ ---------- */

let toastTimer;

function toast(text, label, act) {
  const box = $('toast');
  const btn = box.querySelector('button');
  box.querySelector('span').textContent = text;
  btn.hidden = !label;
  btn.textContent = label ?? '';
  btn.onclick = () => { hideToast(); act?.(); };
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, label ? 5000 : 1800);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
}

/* ---------- 同期 ---------- */

const TROUBLE = {
  key: '同期の鍵が使えません。鍵を入れ直す',
  denied: '同期の鍵が使えません。鍵を入れ直す',
  missing: '同期の鍵が使えません。鍵を入れ直す',
  busy: '同期できませんでした。もう一度',
  error: '同期できませんでした。もう一度',
};

let syncing = null;
let syncAgain = false;
let syncTimer;
let trouble = '';
let loading = ''; // 意味の紙面を受け取っている間の進みぐあい

function drawSync() {
  const btn = $('syncBtn');
  const wait = store.pending().length;
  btn.hidden = Boolean(DEMO);
  if (syncing) btn.textContent = loading || '同期しています';
  else if (TROUBLE[trouble]) btn.textContent = TROUBLE[trouble];
  else if (trouble === 'offline' && wait) btn.textContent = `電波があるときに送ります（${wait}件）`;
  else if (trouble === 'offline') btn.textContent = '電波がないので、この端末だけで動いています';
  else btn.textContent = wait ? `まだ送っていない記録 ${wait}件` : '同期ずみ';
}

function syncSoon(ms = 0) {
  if (DEMO || !store?.get('cfg')) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, ms);
}

function showLoading(n, all) {
  loading = `単語帳の意味を受け取っています ${n} / ${all}`;
  if (view === 'shelf') drawSync();
  if (view === 'setup') $('connect').textContent = `受け取っています ${n} / ${all}`;
}

async function syncNow() {
  clearTimeout(syncTimer);
  if (syncing) { syncAgain = true; return syncing; }
  syncing = (async () => {
    try {
      await runSync(store, store.get('cfg'), showLoading, syncChanged);
      trouble = '';
    } catch (e) {
      trouble = e.kind ?? 'error';
    }
  })();
  if (view === 'shelf') drawSync();
  await syncing;
  syncing = null;
  loading = '';
  loadWords();
  if (view === 'shelf') drawShelf();
  if (view === 'home') drawHome();
  if (syncAgain) { syncAgain = false; syncSoon(); }
  useNewer();
}

$('syncBtn').onclick = () => {
  if (['key', 'denied', 'missing'].includes(trouble)) askKey(true);
  else syncNow();
};

addEventListener('online', () => syncSoon());
addEventListener('offline', () => { trouble = 'offline'; if (store && view === 'shelf') drawSync(); });
document.addEventListener('visibilitychange', () => {
  pauseClock(document.hidden);
  if (!store) return;
  if (!document.hidden && running) keepAwake(true);
  if (!document.hidden) navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {}); // 新しい版があるかを見る
  if (document.hidden ? store.pending().length : true) syncSoon();
});

/* ---------- 鍵 ---------- */

function askKey(canGoBack) {
  $('setupBack').hidden = !canGoBack;
  $('setupError').textContent = '';
  $('key').value = '';
  show('setup');
}

$('setupBack').onclick = () => show('shelf');

$('setupForm').onsubmit = async e => {
  e.preventDefault();
  const key = $('key').value.trim();
  const error = $('setupError');
  if (!key) { error.textContent = '鍵をはりつけてください'; return; }
  error.textContent = '';
  $('connect').textContent = 'つないでいます';
  $('connect').disabled = true;
  const cfg = { owner: LOCAL ? 'local' : location.hostname.split('.')[0], repo: REPO, key };
  let failed = '';
  try {
    await runSync(store, cfg, showLoading);
  } catch (err) {
    failed = err.kind ?? 'error';
  }
  $('connect').textContent = 'つなぐ';
  $('connect').disabled = false;
  if (failed) {
    error.textContent = {
      offline: 'つながりません。電波のある所で、もう一度ためしてください',
      key: 'この鍵は使えません。はりつけた鍵を確かめてください',
      missing: 'この鍵では、置き場所を開けません。鍵の設定を確かめてください',
      denied: 'この鍵では、記録を書きこめません。鍵の設定を確かめてください',
    }[failed] ?? 'うまくつながりませんでした。少し待って、もう一度ためしてください';
    return;
  }
  trouble = '';
  await store.set('cfg', cfg);
  loadWords();
  show('shelf');
};

/* ---------- はじまり ---------- */

async function startDemo() {
  store.set('words', cleanWords(JSON.parse(DEMO.textContent))).catch(() => {});
  $('demoNote').textContent = store.persistent
    ? 'デモ版（単語は仮のもの）'
    : 'デモ版（閉じると記録は消えます）';
  $('demoReset').onclick = async () => {
    const device = store.get('device');
    await store.clear().catch(() => {});
    store.set('device', device);
    store.set('words', cleanWords(JSON.parse(DEMO.textContent)));
    loadWords();
    while (history.state?.level) { history.back(); await new Promise(r => setTimeout(r, 60)); }
    show('shelf');
  };
}

async function main() {
  try { history.replaceState(null, ''); } catch { /* なくても動く */ }
  store = await openStore({ name: DEMO ? 'tango-card-demo' : 'tango-card' });
  if (!store.get('device')) await store.set('device', `d${newId()}`).catch(() => {});
  if (DEMO) await startDemo();

  // 前の版は、途中のかたまりを1つだけ覚えていた。暗記帳ごとの覚え方に移す
  const old = store.get('drill');
  if (old) {
    if (!store.get('drills')) store.set('drills', { [old.key.split('/')[0]]: old });
    store.set('drill', null);
  }

  loadWords();
  shelfBook = store.get('book') ?? '';
  $('ver').textContent = `版 ${APP_VERSION}`;
  if (DEMO || store.get('cfg')) show('shelf');
  else askKey(false);

  if (DEMO) return;
  if (!store.persistent) toast('この端末に記録を残せません。ふつうのモードで開いてください');
  navigator.storage?.persist?.().catch(() => {});
  navigator.serviceWorker?.register('sw.js').catch(() => {});
  if (navigator.serviceWorker) {
    const had = Boolean(navigator.serviceWorker.controller); // はじめて入れたときは、読み直さなくてよい
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) { newer = true; useNewer(); } });
  }
  syncSoon();
}

main();
