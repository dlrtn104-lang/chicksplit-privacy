/* ============================================================
   병아리 핀볼 배틀 — app.js (v1.0.0)
   서버 없이 공개 MQTT-over-WSS 릴레이(mesh)로 방을 동기화한다.
   방장(방을 만든 사람)이 물리 시뮬레이션을 돌리고 16Hz 스냅샷을
   publish하면, 참가자들은 보간해서 그리고 자기 터치를 'hit'로 보낸다.
   ============================================================ */
(() => {
'use strict';

/* ---------- constants ---------- */
const VERSION = '1.0.0';
const W = 100, H = 176, R = 5.4, G = 78, MAXSP = 195;
const ROUND_MS = 90000, CD_GO = 3000, CD_TOTAL = 3600, SNAP_MS = 62;
const MAX_PLAYERS = 8;
const TOPIC_BASE = 'chickpin/v1/';

const BROKERS = [
  { name: 'shiftr',   url: 'wss://public.cloud.shiftr.io:443/mqtt', opts: { username: 'public', password: 'public' } },
  { name: 'tbmq',     url: 'wss://demo.tbmq.io:443/mqtt',          opts: { username: 'demo' } },
  { name: 'coreflux', url: 'wss://iot.coreflux.cloud:443/mqtt',    opts: {} },
  { name: 'emqx',     url: 'wss://broker.emqx.io:8084/mqtt',       opts: {} }
];

const COLORS = [
  { id: 0, name: '노랑', bg: '#FFD24C', dark: '#C9961A' },
  { id: 1, name: '코랄', bg: '#FF8A7A', dark: '#D95B4A' },
  { id: 2, name: '민트', bg: '#7AD7B8', dark: '#3E9E7F' },
  { id: 3, name: '하늘', bg: '#7CC6F5', dark: '#3E8FC7' },
  { id: 4, name: '핑크', bg: '#FFA3C7', dark: '#DD6A9A' },
  { id: 5, name: '보라', bg: '#B9A2F5', dark: '#8466D6' },
  { id: 6, name: '주황', bg: '#FFB067', dark: '#DE842E' },
  { id: 7, name: '연두', bg: '#AEDC7A', dark: '#78AB40' }
];

/* 핀(범퍼) 배치: 좌표계 100 x 176 */
const PINS = (() => {
  const p = [];
  const small = (x, y, r = 2.3) => p.push({ x, y, r, big: false });
  const big = (x, y, r = 6.6) => p.push({ x, y, r, big: true });
  [16, 33, 50, 67, 84].forEach(x => small(x, 34));
  [24.5, 41.5, 58.5, 75.5].forEach(x => small(x, 49));
  big(24, 69, 6.8); big(76, 69, 6.8);
  big(50, 84, 7.2);
  [16, 33, 50, 67, 84].forEach(x => small(x, 100));
  [24.5, 41.5, 58.5, 75.5].forEach(x => small(x, 115));
  big(24, 134, 6.4); big(76, 134, 6.4);
  small(36, 152); small(64, 152);
  return p;
})();

/* 게임 목록 구조 — 나중에 다른 복불복 게임을 여기에 추가 */
const GAMES = [
  {
    id: 'pinball',
    emoji: '🐥',
    title: '병아리 핀볼 배틀',
    desc: '손가락으로 공을 아래로 쳐내는 멀티 핀볼 배틀 · 2~8명',
    tag: '지금 플레이 가능',
    available: true
  }
];

/* ---------- tiny helpers ---------- */
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }
function normalizeName(v) { return Array.from(String(v || '').replace(/\s+/g, ' ').trim()).slice(0, 10).join(''); }
function normKey(v) { return normalizeName(v).toLowerCase(); }
function roundRectPath(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ---------- profile (localStorage) ---------- */
function loadProfile() {
  try {
    const raw = localStorage.getItem('chickpin.profile');
    if (raw) { const o = JSON.parse(raw); return { name: normalizeName(o.name), color: (o.color | 0) % COLORS.length }; }
  } catch (e) {}
  return { name: '', color: 0 };
}
function saveProfile(prof) {
  try { localStorage.setItem('chickpin.profile', JSON.stringify({ name: prof.name, color: prof.color })); } catch (e) {}
  S.profile = { name: prof.name, color: prof.color };
}

/* ---------- state ---------- */
const S = {
  ver: VERSION,
  screen: 'home', sub: 'pick', pickedGame: null,
  room: null, creator: false,
  myId: (() => {
    try { let v = sessionStorage.getItem('chickpin.id'); if (!v) { v = 'p' + Math.random().toString(36).slice(2, 8); sessionStorage.setItem('chickpin.id', v); } return v; }
    catch (e) { return 'p' + Math.random().toString(36).slice(2, 8); }
  })(),
  profile: loadProfile(),
  myName: '', myColor: 0, colorSel: 0,
  joined: false, joinPending: false, joinT0: 0, joinAttempt: 0,
  isHost: false, hostId: null, term: 0,
  phase: 'lobby', round: 0,
  players: [], rank: [],
  timeLeft: ROUND_MS,
  calledAt: Date.now(),
  lastSeen: {},
  // net
  seen: new Set(), seenQ: [], midN: 0,
  // game view
  fx: [], snaps: [], dispBalls: new Map(),
  lay: null, dpr: 1,
  cdActive: false, cdStart: 0, cdShown: -1,
  shake: null, resultKey: '',
  mc: null
};
S.colorSel = S.profile.color || 0;

const HOST = { sim: null, startedAt: 0, lastSimTick: 0, finishAt: 0, outN: 0, snapSeq: 0, cdTimer: null, takeoverTimer: null, lastStateBeat: 0 };
const NET = { room: null, topic: null, clients: new Map(), token: 0 };
const JOIN = { helloTimer: null, rehello: null };
const DBG = { logs: [] };
function dlog() { try { DBG.logs.push(Math.round(performance.now()) + ' ' + Array.prototype.slice.call(arguments).join(' ')); if (DBG.logs.length > 300) DBG.logs.shift(); } catch (e) {} }

/* ---------- DOM refs ---------- */
const scrHome = $('scr-home'), scrJoin = $('scr-join'), scrLobby = $('scr-lobby'), scrGame = $('scr-game');
const homePick = $('homePick'), homeRoom = $('homeRoom');
const gameList = $('gameList'), pickedCard = $('pickedCard');
const nameInput = $('nameInput'), colorRow = $('colorRow'), loginForm = $('loginForm');
const joinErr = $('joinErr'), joinBtn = $('joinBtn'), joinStatus = $('joinStatus'), joinStatusText = $('joinStatusText'), joinCancelBtn = $('joinCancelBtn');
const joinCodeTiles = $('joinCodeTiles'), joinLinkText = $('joinLinkText'), joinKicker = $('joinKicker'), joinCodeHint = $('joinCodeHint'), loginTitle = $('loginTitle');
const lobbyCodeTiles = $('lobbyCodeTiles'), lobbyLink = $('lobbyLink'), rosterCount = $('rosterCount'), rosterList = $('rosterList'), lobbyActions = $('lobbyActions'), lobbyGameBanner = $('lobbyGameBanner');
const cv = $('board'), cctx = cv.getContext('2d'), boardWrap = $('boardWrap');
const hudTimer = $('hudTimer'), hudAlive = $('hudAlive'), countdown = $('countdown'), cdNum = $('cdNum'), spectateTag = $('spectateTag');
const scoreStrip = $('scoreStrip'), resultOverlay = $('resultOverlay'), resultWinner = $('resultWinner'), resultSub = $('resultSub'), rankList = $('rankList');
const rematchBtn = $('rematchBtn'), resultHint = $('resultHint');
const netPill = $('netPill'), netPillTxt = $('netPillTxt'), roomPill = $('roomPill');
const toastEl = $('toast'), copyModal = $('copyModal'), copyModalText = $('copyModalText');

/* ---------- small utilities ---------- */
let toastTimer = null;
function toast(msg, ms) {
  toastEl.textContent = msg; toastEl.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms || 2400);
}
function vibrate(ms) { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} }
function shakeEl(el) { if (!el) return; el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake'); }
function findP(id) { for (const p of S.players) if (p.id === id) return p; return null; }
function meP() { return findP(S.myId); }
function colorOf(p) { return COLORS[((p && p.color) | 0) % COLORS.length]; }
function codeTilesHTML(code) { return Array.from(code || '').map(ch => `<span class="code-tile">${esc(ch)}</span>`).join(''); }
function shareLink() { return location.origin + location.pathname + '?room=' + (S.room || ''); }
function shareText() {
  return `🐥 병아리 핀볼 배틀 같이 하자!\n손가락으로 공을 아래로 쳐내는 핀볼 배틀\n방 코드: ${S.room}`;
}

/* ---------- sound (WebAudio, first gesture unlock) ---------- */
const Sound = (() => {
  let ctx = null;
  function ensure() {
    try {
      if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null; ctx = new AC(); }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    } catch (e) { return null; }
  }
  function tone(f0, f1, dur, type, gain, delay) {
    const c = ensure(); if (!c) return;
    try {
      const t0 = c.currentTime + (delay || 0);
      const o = c.createOscillator(), g = c.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(f0, t0);
      if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain || 0.08), t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(c.destination);
      o.start(t0); o.stop(t0 + dur + 0.04);
    } catch (e) {}
  }
  return {
    ensure,
    pop(p) { p = p || 1; tone(500 + Math.random() * 180, 230, 0.09, 'sine', 0.11 * p); tone(880, 480, 0.04, 'triangle', 0.05 * p); },
    tick() { tone(660, 660, 0.09, 'triangle', 0.1); },
    go() { tone(880, 1320, 0.24, 'triangle', 0.12); },
    join() { tone(520, 780, 0.12, 'sine', 0.09); },
    ready(on) { if (on) { tone(700, 940, 0.1, 'sine', 0.09); tone(940, 1180, 0.1, 'sine', 0.08, 0.08); } else tone(520, 390, 0.09, 'sine', 0.07); },
    out(v) { tone(440, 130, 0.32, 'triangle', 0.1 * (v || 1)); },
    selfOut() { tone(220, 70, 0.45, 'sawtooth', 0.07); tone(180, 60, 0.4, 'sine', 0.1); },
    ko() { tone(660, 990, 0.1, 'square', 0.05); tone(990, 1320, 0.12, 'square', 0.05, 0.09); },
    win() { [523, 659, 784, 1047].forEach((f, i) => tone(f, f, 0.18, 'triangle', 0.1, i * 0.12)); }
  };
})();
document.addEventListener('pointerdown', () => Sound.ensure(), { passive: true });

/* ============================================================
   SCREENS / UI
   ============================================================ */
function showScreen(name) {
  S.screen = name;
  scrHome.hidden = name !== 'home';
  scrJoin.hidden = name !== 'join';
  scrLobby.hidden = name !== 'lobby';
  scrGame.hidden = name !== 'game';
  if (name === 'game') requestAnimationFrame(() => resizeGame());
  try { window.scrollTo(0, 0); } catch (e) {}
}
function updateNetPill() {
  let ok = 0, total = NET.clients.size;
  for (const rec of NET.clients.values()) if (rec.ok) ok++;
  netPill.classList.remove('on', 'mid', 'off');
  if (!NET.room) { netPill.hidden = true; }
  else {
    netPill.hidden = false;
    if (ok > 0) { netPill.classList.add('on'); netPillTxt.textContent = '연결됨'; }
    else if (total === 0 || ok === 0) { netPill.classList.add('mid'); netPillTxt.textContent = '연결 중…'; }
  }
  roomPill.hidden = !S.room;
  roomPill.textContent = S.room ? '방 ' + S.room : '';
}

/* ---------- HOME ---------- */
function renderGameList() {
  gameList.innerHTML = GAMES.map(g => `
    <button class="game-card card ${g.available ? '' : 'soon'}" data-gid="${esc(g.id)}" type="button" ${g.available ? '' : 'disabled'}>
      <div class="game-emoji">${g.emoji}</div>
      <div class="game-info">
        <div class="game-title">${esc(g.title)}</div>
        <div class="game-desc">${esc(g.desc)}</div>
        <div class="game-tag">${esc(g.tag)}</div>
      </div>
      <div class="game-arrow">›</div>
    </button>`).join('');
  gameList.onclick = (e) => {
    const btn = e.target.closest('.game-card'); if (!btn || btn.disabled) return;
    Sound.ensure(); Sound.pop(); pickGame(btn.dataset.gid);
  };
}
function pickGame(gid) {
  S.pickedGame = gid;
  const g = GAMES.find(x => x.id === gid); if (!g) return;
  pickedCard.innerHTML = `
    <div class="game-emoji">${g.emoji}</div>
    <div class="game-info">
      <div class="game-title">${esc(g.title)}</div>
      <div class="game-desc">${esc(g.desc)}</div>
    </div>`;
  homePick.hidden = true; homeRoom.hidden = false; S.sub = 'room';
}
function goHomePick() {
  homePick.hidden = false; homeRoom.hidden = true; S.sub = 'pick';
}
function genCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)];
  return c;
}
function readCodeInput(input, errEl) {
  const val = String(input.value || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  input.value = val;
  if (!/^[A-Z]{4}$/.test(val)) {
    errEl.textContent = '방 코드는 영문 4글자예요 (예: ABCD)';
    errEl.hidden = false; shakeEl(input); return null;
  }
  errEl.hidden = true; return val;
}
function makeRoom() {
  Sound.ensure(); Sound.ready(true); vibrate(15);
  enterRoom(genCode(), { asCreator: true });
}

/* ---------- JOIN ---------- */
function renderColorRow() {
  colorRow.innerHTML = COLORS.map(c =>
    `<button type="button" class="color-dot ${c.id === S.colorSel ? 'sel' : ''}" data-c="${c.id}" style="background:${c.bg}" aria-label="${c.name}" title="${c.name}"></button>`
  ).join('');
  colorRow.onclick = (e) => {
    const b = e.target.closest('.color-dot'); if (!b) return;
    S.colorSel = (+b.dataset.c) | 0; renderColorRow(); Sound.pop(0.7); vibrate(8);
  };
}
function showJoinErr(msg) {
  if (msg) { joinErr.textContent = msg; joinErr.hidden = false; shakeEl(nameInput); } else { joinErr.hidden = true; }
}
function showJoinStatus(on, txt) {
  joinStatus.hidden = !on;
  if (txt) joinStatusText.textContent = txt;
}
function setJoinStatusText(txt) { joinStatusText.textContent = txt; }
function renderJoin() {
  if (!S.room) return;
  joinCodeTiles.innerHTML = codeTilesHTML(S.room);
  joinLinkText.textContent = shareLink().replace(/^https?:\/\//, '');
  if (S.creator) {
    joinKicker.textContent = '방이 만들어졌어요! 🎉';
    joinCodeHint.textContent = '위 링크를 카톡으로 뿌리고, 아래에 방장 이름을 넣어 주세요';
    loginTitle.textContent = '방장 이름 정하기';
    joinBtn.textContent = '방장으로 입장 👑';
  } else {
    joinKicker.textContent = '초대받은 방';
    joinCodeHint.textContent = '방 코드가 맞는지 확인해 주세요';
    loginTitle.textContent = '내 이름으로 입장하기';
    joinBtn.textContent = '입장하기';
  }
  nameInput.value = S.myName || '';
  S.colorSel = S.myColor || 0;
  renderColorRow();
  joinErr.hidden = true; showJoinStatus(false);
  joinBtn.disabled = false; joinCancelBtn.hidden = true;
}
function startJoin() {
  S.joinPending = true; joinBtn.disabled = true; joinErr.hidden = true;
  showJoinStatus(true, '입장하는 중…'); joinCancelBtn.hidden = false;
  if (NET.room !== S.room) netConnect(S.room);
  if (S.creator) { creatorJoin(); return; }
  S.joinT0 = performance.now();
  S.joinAttempt = (S.joinAttempt || 0) + 1;
  const attempt = S.joinAttempt;
  clearInterval(JOIN.helloTimer);
  const sendHello = () => netSend({ t: 'hello', id: S.myId, name: S.myName, color: S.myColor, joinedAt: S.joinedAt, a: attempt });
  sendHello();
  JOIN.helloTimer = setInterval(() => {
    if (!S.joinPending) return;
    sendHello();
    const el = performance.now() - S.joinT0;
    if (el < 2500) setJoinStatusText('입장하는 중…');
    else if (el < 8000) setJoinStatusText('방장이 들어오기를 기다리는 중…');
    else setJoinStatusText('방장이 아직 없어요. 방장이 들어오면 자동 입장돼요!');
  }, 600);
}
function cancelJoin() {
  clearInterval(JOIN.helloTimer); JOIN.helloTimer = null;
  S.joinPending = false; joinBtn.disabled = false; showJoinStatus(false); joinCancelBtn.hidden = true;
}
function joinSuccess() {
  clearInterval(JOIN.helloTimer); JOIN.helloTimer = null;
  S.joinPending = false; S.joined = true;
  const me = meP(); if (me) { S.myName = me.name; S.myColor = me.color; }
  saveProfile({ name: S.myName, color: S.myColor });
  showJoinStatus(false); joinCancelBtn.hidden = true; joinBtn.disabled = false;
  Sound.join(); vibrate(15);
  netSend({ t: 'beat', id: S.myId, n: S.myName, c: S.myColor });
}
function creatorJoin() {
  clearInterval(JOIN.helloTimer); JOIN.helloTimer = null;
  S.isHost = true; S.hostId = S.myId; S.term = 1; S.phase = 'lobby'; S.round = 0; S.rank = [];
  S.players = [{ id: S.myId, name: S.myName, color: S.myColor, score: 0, ready: false, alive: false, outOrder: 0, seat: 0, inRound: false, left: false, joinedAt: Date.now() }];
  S.joined = true; S.joinPending = false; S.joinT0 = 0;
  S.lastSeen[S.myId] = performance.now();
  saveProfile({ name: S.myName, color: S.myColor });
  showJoinStatus(false); joinCancelBtn.hidden = true; joinBtn.disabled = false;
  bcastState();
  netSend({ t: 'beat', id: S.myId, n: S.myName, c: S.myColor });
  Sound.join(); vibrate(15);
  syncScreenFromPhase();
}
function enterRoom(room, opts) {
  opts = opts || {};
  resetRoomState();
  room = String(room || '').toUpperCase();
  S.room = room;
  let creator = !!opts.asCreator;
  if (opts.asCreator) { try { sessionStorage.setItem('chickpin.host.' + room, '1'); } catch (e) {} }
  else { try { creator = sessionStorage.getItem('chickpin.host.' + room) === '1'; } catch (e) {} }
  S.creator = creator;
  S.myName = normalizeName((S.profile && S.profile.name) || '');
  S.myColor = ((S.profile && S.profile.color) | 0) % COLORS.length;
  S.colorSel = S.myColor;
  if (!opts.fromLoad) { try { history.replaceState(null, '', location.pathname + '?room=' + room); } catch (e) {} }
  showScreen('join');
  renderJoin();
  netConnect(room);
  updateNetPill();
}
function leaveRoom() {
  const token = NET.token;
  try {
    if (S.joined || S.joinPending) {
      netSend({ t: 'bye', id: S.myId });
      if (S.isHost && S.joined) {
        const succ = pickSuccessor();
        if (succ) { const st = buildState(); st.host = succ.id; st.term = S.term + 1; st.players.forEach(q => { if (q.id === S.myId) q.l = 1; }); netSend(st); }
      }
    }
  } catch (e) {}
  resetRoomState();
  try { history.replaceState(null, '', location.pathname); } catch (e) {}
  showScreen('home'); goHomePick(); updateNetPill();
  setTimeout(() => { if (NET.token === token) netDisconnect(); }, 220);
}
function pickSuccessor() {
  const now = performance.now();
  return S.players.filter(p => p.id !== S.myId && !p.left && (now - (S.lastSeen[p.id] || 0)) < 6000).sort((a, b) => a.seat - b.seat)[0] || null;
}

/* ---------- LOBBY ---------- */
function renderLobby() {
  if (!S.room) return;
  lobbyCodeTiles.innerHTML = codeTilesHTML(S.room);
  lobbyLink.textContent = shareLink().replace(/^https?:\/\//, '');
  rosterCount.textContent = `${S.players.length}/${MAX_PLAYERS}`;
  const inGame = S.phase !== 'lobby';
  rosterList.innerHTML = S.players.map(p => {
    const c = colorOf(p);
    const isHostP = p.id === S.hostId, isMe = p.id === S.myId;
    let badge;
    if (inGame && !p.inRound) badge = '<span class="badge wait">다음 판</span>';
    else badge = p.ready ? '<span class="badge ready">레디 ✓</span>' : '<span class="badge wait">대기 중</span>';
    return `<div class="p-row ${isMe ? 'me' : ''}">
      <span class="p-dot" style="background:${c.bg}"></span>
      <span class="p-name">${esc(p.name)}${isMe ? '<em>나</em>' : ''}</span>
      ${isHostP ? '<span class="badge host">👑 방장</span>' : ''}
      ${badge}
      ${p.score ? `<span class="p-score">${p.score > 0 ? '+' : ''}${p.score}점</span>` : ''}
    </div>`;
  }).join('') || '<div class="lobby-hint">참가자를 기다리는 중…</div>';
  lobbyGameBanner.hidden = S.phase === 'lobby';
  renderLobbyActions();
}
function renderLobbyActions() {
  const me = meP();
  if (!me && S.phase === 'lobby') {
    lobbyActions.innerHTML = `<div class="lobby-hint">🔄 다시 입장하는 중…</div>`;
    return;
  }
  if (S.phase !== 'lobby' || !me) {
    lobbyActions.innerHTML = `<div class="lobby-hint">🎮 지금 게임이 진행 중이에요. 끝나면 참여할 수 있어요!</div>`;
    return;
  }
  if (S.isHost) {
    const n = S.players.length;
    const notReady = S.players.filter(p => !p.ready).length;
    const canStart = n >= 2 && notReady === 0;
    const startLabel = n < 2 ? '친구를 기다리는 중…' : (notReady > 0 ? `${notReady}명 더 레디하면 시작` : '시작 ▶');
    const hint = n < 2 ? '링크를 카톡으로 뿌려 친구를 부르세요!' : (notReady > 0 ? '전원이 레디하면 시작 버튼이 켜져요' : '전원 레디 완료! 시작을 눌러요');
    lobbyActions.innerHTML = `
      <button id="readyBtn" class="btn ${me.ready ? 'btn-ready-on' : 'btn-ghost'}" type="button">${me.ready ? '레디 완료 ✓ (누르면 취소)' : '레디하기 🙋'}</button>
      <button id="startBtn" class="btn btn-primary btn-xl" type="button" ${canStart ? '' : 'disabled'}>${esc(startLabel)}</button>
      <div class="lobby-hint" id="startHint">${esc(hint)}</div>`;
    $('readyBtn').onclick = toggleReady;
    $('startBtn').onclick = hostStartGame;
  } else {
    const hostP = findP(S.hostId);
    const allReady = S.players.length >= 2 && S.players.every(p => p.ready);
    const hint = allReady ? '전원 레디 완료! 방장이 시작하길 기다리는 중…' : (hostP ? `${hostP.name} 방장이 시작하면 출발!` : '방장을 기다리는 중…');
    lobbyActions.innerHTML = `
      <button id="readyBtn" class="btn btn-xl ${me.ready ? 'btn-ready-on' : 'btn-ghost'}" type="button">${me.ready ? '레디 완료 ✓ (누르면 취소)' : '레디! 🙋'}</button>
      <div class="lobby-hint">${esc(hint)}</div>`;
    $('readyBtn').onclick = toggleReady;
  }
}
function toggleReady() {
  if (!S.joined || S.phase !== 'lobby') return;
  const me = meP(); if (!me) return;
  const want = !me.ready;
  Sound.ensure(); Sound.ready(want); vibrate(12);
  if (S.isHost) { me.ready = want; bcastState(); renderLobby(); }
  else { me.ready = want; renderLobby(); netSend({ t: 'ready', id: S.myId, r: want }); }
}
function onRosterChanged() {
  if (S.screen === 'lobby') renderLobby();
  else if (S.screen === 'game') { renderGameHud(); if (S.phase === 'result') renderResultOverlay(); }
}

/* ---------- GAME HUD / RESULT ---------- */
function renderGameHud() {
  const roster = S.players.filter(p => p.inRound || p.left);
  const alive = S.players.filter(p => p.inRound && p.alive && !p.left).length;
  const total = S.players.filter(p => p.inRound).length;
  hudAlive.textContent = `🐥 ${alive}/${total} 생존`;
  scoreStrip.innerHTML = (roster.length ? roster : S.players).map(p => {
    const c = colorOf(p);
    const isMe = p.id === S.myId;
    const out = !p.alive;
    return `<span class="chip ${isMe ? 'me' : ''} ${out ? 'out' : ''}"><i style="background:${c.bg}"></i>${esc(p.name)} <b>${p.score}</b>${out ? ' <em>아웃</em>' : ''}</span>`;
  }).join('');
  const me = meP();
  spectateTag.hidden = !(S.phase === 'playing' && me && me.inRound && !me.alive && !me.left);
  hudTimer.classList.toggle('warn', timeLeftNow() <= 10000 && S.phase === 'playing');
}
function timeLeftNow() {
  if (S.isHost && HOST.startedAt) return Math.max(0, ROUND_MS - (performance.now() - HOST.startedAt));
  const last = S.snaps[S.snaps.length - 1];
  if (last) return Math.max(0, last.tl - (performance.now() - last.at));
  return S.timeLeft;
}
function fmtTime(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function renderResultOverlay() {
  if (S.phase !== 'result') { resultOverlay.hidden = true; return; }
  resultOverlay.hidden = false;
  const rankP = S.rank.map(id => findP(id)).filter(Boolean);
  const winner = rankP[0];
  if (winner) {
    resultWinner.textContent = `🏆 ${winner.name} 우승!`;
    resultSub.textContent = `${S.round}번째 판 · ${winner.score}점`;
  } else {
    resultWinner.textContent = '결과 없음';
    resultSub.textContent = '';
  }
  rankList.innerHTML = rankP.map((p, i) => {
    const c = colorOf(p);
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : String(i + 1);
    return `<div class="rank-row ${i === 0 ? 'first' : ''} ${p.alive ? '' : 'out'}">
      <span class="rk">${medal}</span>
      <span class="p-dot" style="background:${c.bg}"></span>
      <span class="rn">${esc(p.name)}${p.id === S.myId ? ' (나)' : ''}</span>
      <span class="rs">${p.score > 0 ? '+' : ''}${p.score}점</span>
      <span class="rt">${p.left ? '나감' : (p.alive ? '생존 🏆' : (i === 0 ? '최후의 1인 🏆' : '아웃'))}</span>
    </div>`;
  }).join('');
  if (S.isHost) { rematchBtn.textContent = '한 판 더 🔁'; resultHint.textContent = '누르면 모두 다시 레디부터!'; }
  else { rematchBtn.textContent = '한 판 더 요청 🔁'; resultHint.textContent = '누르면 방장에게 한 판 더 요청을 보내요'; }
  const key = `${S.round}|${S.rank.join(',')}|${rankP.map(p => p.score).join(',')}`;
  if (S.resultKey !== key) {
    S.resultKey = key;
    if (winner) {
      if (winner.id === S.myId) { Sound.win(); vibrate([20, 40, 20, 40, 70]); }
      else { Sound.out(0.8); vibrate(40); }
    }
  }
}

/* ============================================================
   NET (MQTT over WSS mesh — 공개 브로커 여러 곳에 동시 접속)
   ============================================================ */
function nextMid() { S.midN++; return S.myId + '-' + S.midN; }
function netConnect(room) {
  if (NET.room === room && NET.clients.size) return;
  netDisconnect();
  NET.room = room; NET.topic = TOPIC_BASE + room + '/m'; NET.token++;
  if (typeof mqtt === 'undefined') { toast('연결 모듈을 불러오지 못했어요'); return; }
  BROKERS.forEach((b, i) => {
    let client;
    try {
      client = mqtt.connect(b.url, Object.assign({
        clientId: ('cp' + S.myId.slice(1, 7) + 'x' + i + Math.floor(Math.random() * 90 + 10)).slice(0, 22),
        clean: true, keepalive: 30, reconnectPeriod: 2500, connectTimeout: 6500,
        protocolVersion: 4, queueQoSZero: true
      }, b.opts));
    } catch (e) { return; }
    const rec = { name: b.name, client, ok: false, everOk: false, errs: 0 };
    NET.clients.set(b.name, rec);
    client.on('connect', () => {
      rec.ok = true; rec.everOk = true;
      try { client.subscribe(NET.topic, { qos: 0 }); } catch (e) {}
      updateNetPill();
      onBrokerUp();
    });
    client.on('close', () => { rec.ok = false; updateNetPill(); });
    client.on('offline', () => { rec.ok = false; updateNetPill(); });
    client.on('error', () => {
      rec.errs++;
      if (!rec.everOk && rec.errs >= 3) { try { client.end(true); } catch (e) {} }
    });
    client.on('message', (t, payload) => {
      if (t !== NET.topic) return;
      let msg; try { msg = JSON.parse(payload.toString()); } catch (e) { return; }
      onNetMessage(msg);
    });
  });
  updateNetPill();
}
let brokerUpTimer = null;
function onBrokerUp() {
  clearTimeout(brokerUpTimer);
  brokerUpTimer = setTimeout(() => {
    if (!S.room) return;
    if (S.isHost && S.joined) bcastState();
    if (S.joined) netSend({ t: 'beat', id: S.myId, n: S.myName, c: S.myColor });
    if (S.joinPending && !S.creator) netSend({ t: 'hello', id: S.myId, name: S.myName, color: S.myColor, joinedAt: S.joinedAt, a: S.joinAttempt });
  }, 260);
}
function netDisconnect() {
  NET.token++;
  for (const rec of NET.clients.values()) { try { rec.client.end(true); } catch (e) {} }
  NET.clients.clear(); NET.room = null; NET.topic = null;
  updateNetPill();
}
function netSend(obj) {
  if (!NET.room || !NET.topic) return;
  try { if (!obj.m) obj.m = nextMid(); } catch (e) {}
  const s = JSON.stringify(obj);
  for (const rec of NET.clients.values()) {
    if (!rec.ok) continue;
    try { rec.client.publish(NET.topic, s, { qos: 0 }); } catch (e) {}
  }
}

/* ---------- message dispatcher ---------- */
function onNetMessage(msg) {
  if (!msg || typeof msg !== 'object' || !msg.t) return;
  if (msg.id === S.myId) return; // own echo
  if (msg.m) {
    if (S.seen.has(msg.m)) return;
    S.seen.add(msg.m); S.seenQ.push(msg.m);
    if (S.seenQ.length > 3000) { const old = S.seenQ.shift(); S.seen.delete(old); }
  }
  const now = performance.now();
  if (msg.id) S.lastSeen[msg.id] = now;
  if (msg.t === 'state' && msg.host) S.lastSeen[msg.host] = now;
  switch (msg.t) {
    case 'hello': hostOnHello(msg, true); break;
    case 'beat': {
      if (S.isHost && S.joined) {
        const p = findP(msg.id);
        if (!p) hostOnHello({ id: msg.id, name: msg.n, color: msg.c, joinedAt: now }, false);
      }
      break;
    }
    case 'state': onStateMessage(msg); break;
    case 'snap':
      if (!S.isHost) {
        S.snaps.push({ at: now, tl: msg.tl, b: msg.b || [] });
        if (S.snaps.length > 12) S.snaps.shift();
        S.timeLeft = msg.tl;
      }
      break;
    case 'ready': if (S.isHost && S.joined) { const p = findP(msg.id); if (p) { p.ready = !!msg.r; bcastState(); onRosterChanged(); } } break;
    case 'hit': hostOnHit(msg); break;
    case 'fx': if (!S.isHost) applyFx(msg, msg.k === 'hit' && msg.by === S.myId); break;
    case 'reject': if (msg.to === S.myId && S.joinPending && (!msg.a || msg.a === S.joinAttempt)) onJoinReject(msg.reason); break;
    case 'rematch': if (S.isHost && S.phase === 'result') { hostRematch(); toast('한 판 더! 다시 레디해 주세요 🔁'); } else if (!S.isHost && S.phase === 'result') { const p = findP(msg.id); if (p) toast(`${p.name}님이 한 판 더를 원해요!`); } break;
    case 'bye': onBye(msg.id); break;
  }
}
function onJoinReject(reason) {
  clearInterval(JOIN.helloTimer); JOIN.helloTimer = null;
  S.joinPending = false; joinBtn.disabled = false; showJoinStatus(false); joinCancelBtn.hidden = true;
  if (reason === 'name') showJoinErr('이미 있는 이름이에요');
  else if (reason === 'full') { joinErr.textContent = '방이 가득 찼어요 (최대 8명)'; joinErr.hidden = false; }
  else showJoinErr('입장할 수 없어요');
  try { nameInput.focus(); nameInput.select(); } catch (e) {}
}

/* ---------- HOST: roster ---------- */
function bcastState() {
  if (!S.isHost || !S.joined) return;
  HOST.lastStateBeat = performance.now();
  netSend(buildState());
}
function buildState() {
  return {
    t: 'state', id: S.myId, host: S.hostId, term: S.term, phase: S.phase, round: S.round,
    rank: S.rank.slice(),
    players: S.players.map(p => ({ id: p.id, n: p.name, c: p.color, s: p.score, r: p.ready ? 1 : 0, a: p.alive ? 1 : 0, o: p.outOrder || 0, i: p.inRound ? 1 : 0, st: p.seat, l: p.left ? 1 : 0 }))
  };
}
function hostOnHello(msg, explicit) {
  if (!S.isHost || !S.joined) return;
  if (!msg.id || msg.id === S.myId) return;
  const name = normalizeName(msg.name);
  if (!name) return;
  const color = ((msg.color | 0) + COLORS.length) % COLORS.length;
  const existing = findP(msg.id);
  if (existing) {
    dlog('hello-existing', msg.id, name);
    existing.name = name; existing.color = color; existing.left = false;
    S.lastSeen[msg.id] = performance.now();
    if (S.phase === 'lobby') { bcastState(); onRosterChanged(); }
    return;
  }
  if (S.players.length >= MAX_PLAYERS) { if (explicit) netSend({ t: 'reject', id: S.myId, to: msg.id, reason: 'full', a: msg.a }); return; }
  const dup = S.players.some(p => p.id !== msg.id && normKey(p.name) === normKey(name));
  if (dup) { dlog('hello-dup', msg.id, name); if (explicit) netSend({ t: 'reject', id: S.myId, to: msg.id, reason: 'name', a: msg.a }); return; }
  const seat = S.players.reduce((m, p) => Math.max(m, p.seat), -1) + 1;
  const inGame = S.phase === 'playing' || S.phase === 'countdown';
  S.players.push({ id: msg.id, name, color, score: 0, ready: false, alive: false, outOrder: 0, seat, inRound: false, left: false, joinedAt: Date.now() });
  S.lastSeen[msg.id] = performance.now();
  dlog('hello-added', msg.id, name, 'total', S.players.length);
  bcastState(); onRosterChanged();
  if (!inGame) Sound.pop(0.6);
}
function hostRemovePlayer(id) {
  const i = S.players.findIndex(p => p.id === id); if (i < 0) return;
  const p = S.players[i];
  dlog('remove', id, p.name, 'phase', S.phase, 'left', p.left, 'age', Math.round(performance.now() - (S.lastSeen[id] || 0)));
  if (S.phase === 'playing' || S.phase === 'countdown') {
    if (!p.left) {
      p.left = true; p.ready = false;
      if (p.inRound && p.alive) {
        p.alive = false; p.outOrder = 0;
        if (HOST.sim) { const bi = HOST.sim.balls.findIndex(b => b.pid === id); if (bi >= 0) HOST.sim.balls.splice(bi, 1); }
        fxBroadcast({ k: 'left', pid: id }, false);
        const alive = S.players.filter(q => q.inRound && q.alive && !q.left).length;
        if (S.phase === 'playing' && HOST.sim && alive <= 1 && !HOST.finishAt) HOST.finishAt = performance.now() + 900;
      }
    }
  } else {
    S.players.splice(i, 1);
    if (S.phase === 'result') S.rank = S.rank.filter(x => x !== id);
  }
  bcastState();
  onRosterChanged();
}

/* ---------- HOST: state transitions ---------- */
function hostStartGame() {
  if (!S.isHost || S.phase !== 'lobby') return;
  const n = S.players.filter(p => !p.left).length;
  const notReady = S.players.filter(p => !p.ready).length;
  if (n < 2 || notReady > 0) { toast(n < 2 ? '친구가 들어오면 시작할 수 있어요!' : `${notReady}명 더 레디하면 시작!`); return; }
  Sound.ensure(); vibrate(20);
  S.round++; S.phase = 'countdown'; S.rank = []; S.resultKey = '';
  HOST.outN = 0; HOST.finishAt = 0; HOST.sim = null;
  for (const p of S.players) {
    if (p.left) p.inRound = false;
    p.score = 0; p.alive = true; p.inRound = !p.left; p.outOrder = 0; p.ready = false;
  }
  S.fx = []; S.snaps = []; S.dispBalls = new Map(); S.cdActive = false;
  bcastState();
  syncScreenFromPhase();
  startCountdownUI();
  clearTimeout(HOST.cdTimer);
  HOST.cdTimer = setTimeout(() => hostBeginPlay(), CD_GO);
}
function hostBeginPlay() {
  if (!S.isHost || S.phase !== 'countdown') return;
  S.phase = 'playing';
  const now = performance.now();
  HOST.startedAt = now; HOST.lastSimTick = now; HOST.finishAt = 0; HOST.outN = 0; HOST.snapSeq = 0;
  const roster = S.players.filter(p => p.inRound && !p.left);
  const n = roster.length;
  const balls = roster.map((p, i) => ({
    pid: p.id, x: W * (i + 1) / (n + 1), y: -R - i * 10, vx: (Math.random() * 2 - 1) * 10, vy: 8, lastTouchBy: null
  }));
  HOST.sim = { balls };
  S.snaps = [];
  bcastState();
  onRosterChanged();
}
function hostRematch() {
  if (!S.isHost || S.phase !== 'result') return;
  clearTimeout(HOST.cdTimer);
  S.phase = 'lobby'; S.rank = []; S.resultKey = '';
  HOST.sim = null; HOST.finishAt = 0; HOST.outN = 0;
  S.fx = []; S.snaps = []; S.dispBalls = new Map(); S.cdActive = false; countdown.hidden = true;
  S.players = S.players.filter(p => !p.left);
  for (const p of S.players) { p.score = 0; p.ready = false; p.alive = false; p.outOrder = 0; p.inRound = false; }
  bcastState();
  syncScreenFromPhase();
  Sound.ready(true);
}
function hostFinish() {
  if (S.phase !== 'playing') return;
  S.phase = 'result';
  const inRound = S.players.filter(p => p.inRound);
  const alive = inRound.filter(p => p.alive && !p.left).sort((a, b) => b.score - a.score || a.seat - b.seat);
  const dead = inRound.filter(p => !(p.alive && !p.left)).sort((a, b) => (b.outOrder || 0) - (a.outOrder || 0) || b.score - a.score);
  S.rank = [...alive, ...dead].map(p => p.id);
  HOST.sim = null; HOST.finishAt = 0;
  bcastState();
  if (!S.isHost) return;
  syncScreenFromPhase();
  onRosterChanged();
}

/* ---------- HOST: physics ---------- */
function outBall(ball, now) {
  const balls = HOST.sim && HOST.sim.balls; if (!balls) return;
  const idx = balls.indexOf(ball); if (idx < 0) return;
  balls.splice(idx, 1);
  const p = findP(ball.pid);
  if (p) { p.alive = false; p.outOrder = ++HOST.outN; }
  let by = null, self = false;
  if (ball.lastTouchBy) {
    if (ball.lastTouchBy === ball.pid) { self = true; by = ball.pid; if (p) p.score -= 1; }
    else { const a = findP(ball.lastTouchBy); if (a && a.inRound && !a.left) { by = a.id; a.score += 1; } }
  }
  fxBroadcast({ k: 'out', pid: ball.pid, by, self, x: r1(clamp(ball.x, 8, W - 8)), y: H - 6 }, false);
  bcastState();
  const alive = S.players.filter(q => q.inRound && q.alive && !q.left).length;
  if (alive <= 1 && !HOST.finishAt) HOST.finishAt = now + 900;
  onRosterChanged();
}
function applyHitToBall(byId, ball, ix, iy) {
  ix = clamp(+ix || 0, -95, 95);
  iy = clamp(+iy || 0, 14, 165);
  ball.vx += ix; ball.vy += iy;
  const sp = Math.hypot(ball.vx, ball.vy);
  if (sp > MAXSP) { ball.vx *= MAXSP / sp; ball.vy *= MAXSP / sp; }
  ball.lastTouchBy = byId;
  const power = Math.min(1, Math.hypot(ix, iy) / 145);
  fxBroadcast({ k: 'hit', x: r1(ball.x), y: r1(ball.y), by: byId, target: ball.pid, p: r1(power) }, false);
  if (power > 0.85) shakeScreen(performance.now(), 1.3, 130);
}
function hostOnHit(msg) {
  if (!S.isHost || S.phase !== 'playing' || !HOST.sim) return;
  const p = findP(msg.id); if (!p || !p.alive || !p.inRound || p.left) return;
  const ball = HOST.sim.balls.find(b => b.pid === msg.ball); if (!ball) return;
  applyHitToBall(msg.id, ball, msg.ix, msg.iy);
}
function stepPhysics(dt, now) {
  const sub = Math.max(1, Math.ceil(dt / 0.008));
  const h = dt / sub;
  for (let s = 0; s < sub; s++) {
    const balls = HOST.sim.balls;
    for (const b of balls) {
      b.vy += G * h;
      b.vx *= (1 - 0.05 * h);
      b.x += b.vx * h; b.y += b.vy * h;
      if (b.x < R) { b.x = R; b.vx = Math.abs(b.vx) * 0.78; }
      else if (b.x > W - R) { b.x = W - R; b.vx = -Math.abs(b.vx) * 0.78; }
      if (b.y < R && b.vy < 0) { b.y = R; b.vy = -b.vy * 0.5; }
      for (const p of PINS) {
        const dx = b.x - p.x, dy = b.y - p.y, min = R + p.r;
        const d2 = dx * dx + dy * dy;
        if (d2 < min * min) {
          const d = Math.sqrt(d2) || 0.0001, nx = dx / d, ny = dy / d;
          b.x = p.x + nx * min; b.y = p.y + ny * min;
          const vn = b.vx * nx + b.vy * ny;
          if (vn < 0) {
            const e = p.big ? 1.16 : 0.82;
            b.vx -= (1 + e) * vn * nx; b.vy -= (1 + e) * vn * ny;
            if (p.big) { b.vx += (Math.random() - 0.5) * 16; b.vy += (Math.random() - 0.5) * 10; b.vx *= 1.03; }
            else { b.vx += (Math.random() - 0.5) * 2.5; }
          }
        }
      }
    }
    for (let i = 0; i < balls.length; i++) for (let j = i + 1; j < balls.length; j++) {
      const a = balls[i], b = balls[j];
      const dx = b.x - a.x, dy = b.y - a.y, min = R * 2;
      const d2 = dx * dx + dy * dy;
      if (d2 < min * min && d2 > 1e-6) {
        const d = Math.sqrt(d2), nx = dx / d, ny = dy / d, push = (min - d) / 2;
        a.x -= nx * push; a.y -= ny * push; b.x += nx * push; b.y += ny * push;
        const rv = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
        if (rv < 0) {
          const jm = -(1 + 0.9) * rv / 2;
          a.vx -= jm * nx; a.vy -= jm * ny; b.vx += jm * nx; b.vy += jm * ny;
        }
      }
    }
    for (let i = balls.length - 1; i >= 0; i--) {
      const b = balls[i];
      const sp = Math.hypot(b.vx, b.vy);
      if (sp > MAXSP) { b.vx *= MAXSP / sp; b.vy *= MAXSP / sp; }
      if (b.y > H + 1) outBall(b, now);
    }
  }
}
function simTick(now) {
  if (!S.isHost || S.phase !== 'playing' || !HOST.sim) return;
  let dt = (now - HOST.lastSimTick) / 1000;
  if (!(dt > 0)) { HOST.lastSimTick = now; return; }
  dt = Math.min(0.05, dt);
  if (now - HOST.lastSimTick > 200) dt = Math.min(0.2, (now - HOST.lastSimTick) / 1000);
  HOST.lastSimTick = now;
  stepPhysics(dt, now);
  if (S.phase !== 'playing') return;
  if (now - HOST.startedAt >= ROUND_MS) hostFinish();
  else if (HOST.finishAt && now >= HOST.finishAt) hostFinish();
}

/* ---------- GUEST: state apply / takeover ---------- */
function onStateMessage(msg) {
  if (S.isHost) {
    if (msg.host === S.myId) return;
    if (msg.term > S.term || (msg.term === S.term && msg.host < S.myId)) {
      // 다른 방장이 더 최신 → 물러남
      S.isHost = false; HOST.sim = null; HOST.finishAt = 0; clearTimeout(HOST.cdTimer); clearTimeout(HOST.takeoverTimer); HOST.takeoverTimer = null;
    } else return;
  } else {
    if (msg.term < S.term) return;
    if (msg.term === S.term && S.hostId && msg.host !== S.hostId) return;
  }
  S.hostId = msg.host; S.term = msg.term;
  S.phase = msg.phase || 'lobby'; S.round = msg.round || 0; S.rank = Array.isArray(msg.rank) ? msg.rank.slice() : [];
  const olds = new Map(S.players.map(p => [p.id, p]));
  S.players = (msg.players || []).map(q => {
    const o = olds.get(q.id);
    return {
      id: q.id, name: q.n, color: q.c, score: q.s || 0, ready: !!q.r, alive: !!q.a, outOrder: q.o || 0,
      inRound: !!q.i, seat: q.st, left: !!q.l, joinedAt: o ? o.joinedAt : Date.now()
    };
  }).sort((a, b) => a.seat - b.seat);
  if (S.phase === 'lobby') S.players = S.players.filter(p => !p.left);
  for (const p of S.players) if (!S.lastSeen[p.id]) S.lastSeen[p.id] = performance.now();

  if (S.joinPending && !S.joined) {
    if (findP(S.myId)) joinSuccess(); else return;
  }
  if (!S.joined && S.screen === 'join' && findP(S.myId)) joinSuccess();
  if (!S.joined) return;
  if (msg.host === S.myId && !S.isHost) { becomeHost(); return; }
  if (S.joined && !meP()) {
    if (!JOIN.rehello) {
      JOIN.rehello = setInterval(() => netSend({ t: 'hello', id: S.myId, name: S.myName, color: S.myColor, joinedAt: S.joinedAt }), 800);
    }
  } else if (JOIN.rehello) { clearInterval(JOIN.rehello); JOIN.rehello = null; }

  if (S.isHost) { onRosterChanged(); return; } // we stepped down and adopted
  if (S.phase === 'lobby') {
    if (S.fx.length) S.fx = [];
    S.snaps = []; S.dispBalls = new Map();
  }
  syncScreenFromPhase();
  onRosterChanged();
}
function scheduleTakeover(delay) {
  if (S.isHost || !S.joined || !S.hostId || HOST.takeoverTimer) return;
  HOST.takeoverTimer = setTimeout(() => { HOST.takeoverTimer = null; tryTakeover(); }, delay == null ? 250 : delay);
}
function tryTakeover() {
  if (S.isHost || !S.joined || !S.hostId) return;
  const now = performance.now();
  if (now - (S.lastSeen[S.hostId] || 0) < 5000) return;
  const cands = S.players.filter(p => p.id !== S.hostId && !p.left && (p.id === S.myId || (now - (S.lastSeen[p.id] || 0)) < 5500));
  cands.sort((a, b) => a.seat - b.seat);
  if (cands.length && cands[0].id === S.myId) becomeHost();
}
function becomeHost() {
  if (S.isHost) return;
  clearTimeout(HOST.takeoverTimer); HOST.takeoverTimer = null;
  dlog('becomeHost', 'term', (S.term || 0) + 1, 'phase', S.phase);
  S.isHost = true; S.hostId = S.myId; S.term = (S.term || 0) + 1;
  S.players = S.players.filter(p => !p.left);
  S.lastSeen[S.myId] = performance.now();
  const now = performance.now();
  if (S.phase === 'playing') {
    const src = S.dispBalls && S.dispBalls.size ? S.dispBalls : new Map();
    const balls = [];
    for (const p of S.players) {
      if (p.inRound && p.alive && p.left === false) {
        const d = src.get(p.id);
        balls.push({ pid: p.id, x: d ? d.x : W / 2, y: d ? d.y : 20, vx: 0, vy: 10, lastTouchBy: null });
      }
    }
    HOST.startedAt = now - (ROUND_MS - Math.max(0, timeLeftNow()));
    HOST.lastSimTick = now;
    HOST.outN = S.players.reduce((m, p) => Math.max(m, p.outOrder || 0), 0);
    HOST.sim = { balls };
    HOST.finishAt = balls.length <= 1 ? now + 600 : 0;
    S.snaps = [];
  } else if (S.phase === 'countdown') {
    S.phase = 'lobby'; S.cdActive = false; countdown.hidden = true;
    for (const p of S.players) { p.ready = false; p.inRound = false; p.alive = false; }
    HOST.sim = null; HOST.finishAt = 0;
  } else {
    HOST.sim = null; HOST.finishAt = 0;
  }
  HOST.lastStateBeat = 0;
  toast('방장이 나가서 내가 방장이 됐어요! 👑');
  Sound.ready(true);
  bcastState();
  syncScreenFromPhase();
  onRosterChanged();
}
function onBye(id) {
  dlog('bye', id, 'isHost', S.isHost);
  if (S.isHost) { if (id !== S.myId) hostRemovePlayer(id); return; }
  if (id === S.hostId) {
    S.lastSeen[id] = performance.now() - 100000;
    scheduleTakeover(120);
  }
}

/* ---------- countdown UI ---------- */
function startCountdownUI() {
  if (S.cdActive) return;
  S.cdActive = true; S.cdStart = performance.now(); S.cdShown = -1;
  countdown.hidden = false; cdNum.className = 'cd-num'; cdNum.textContent = '3';
  Sound.ensure();
}
function updateCountdownUI(now) {
  if (!S.cdActive) return;
  const el = now - S.cdStart;
  let step, txt;
  if (el < 3000) { step = Math.floor(el / 1000); txt = String(3 - step); }
  else if (el < CD_TOTAL) { step = 3; txt = '출발!'; }
  else { S.cdActive = false; countdown.hidden = true; return; }
  if (step !== S.cdShown) {
    S.cdShown = step;
    cdNum.textContent = txt;
    cdNum.className = 'cd-num' + (step === 3 ? ' go' : '');
    cdNum.style.animation = 'none'; void cdNum.offsetWidth; cdNum.style.animation = '';
    if (step < 3) Sound.tick(); else { Sound.go(); vibrate(25); }
  }
}
function syncScreenFromPhase() {
  if (!S.joined) return;
  const me = meP();
  if (S.phase === 'lobby') {
    S.cdActive = false; countdown.hidden = true; resultOverlay.hidden = true;
    if (S.screen !== 'lobby') showScreen('lobby');
    renderLobby();
  } else if (S.phase === 'result') {
    S.cdActive = false; countdown.hidden = true;
    if (S.screen !== 'game') showScreen('game');
    renderGameHud(); renderResultOverlay();
  } else {
    if (me && me.inRound) {
      if (S.screen !== 'game') showScreen('game');
      resultOverlay.hidden = true;
      if (S.phase === 'countdown' && !S.cdActive) startCountdownUI();
      renderGameHud();
    } else {
      if (S.screen !== 'lobby') showScreen('lobby');
      renderLobby();
    }
  }
}

/* ---------- FX (visual + sound + haptics) ---------- */
function shakeScreen(now, amp, dur) { S.shake = { until: now + dur, amp }; }
function fxBroadcast(fxo, localSkipVisual) {
  applyFx(fxo, !!localSkipVisual);
  netSend(Object.assign({ t: 'fx' }, fxo));
}
function spawnParts(x, y, col, n, p) {
  const now = performance.now();
  const arr = [];
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.6;
    arr.push({ a, sp: 22 + Math.random() * 46 * (0.7 + (p || 0.3)), r: 0.55 + Math.random() * 0.95 });
  }
  S.fx.push({ k: 'parts', x, y, t0: now, dur: 540, col, arr });
  if (S.fx.length > 60) S.fx.splice(0, S.fx.length - 60);
}
function pushBanner(t1, t2, self) {
  S.fx = S.fx.filter(f => f.k !== 'banner');
  S.fx.push({ k: 'banner', t1, t2: t2 || '', t0: performance.now(), dur: 1500, self: !!self });
}
function applyFx(fx, skipVisual) {
  const now = performance.now();
  if (!fx || !fx.k) return;
  if (fx.k === 'hit') {
    const target = findP(fx.target);
    const p = fx.p || 0.3;
    if (!skipVisual) {
      S.fx.push({ k: 'ring', x: fx.x, y: fx.y, t0: now, dur: 420, col: '#FFFFFF' });
      S.fx.push({ k: 'text', text: '툭!', x: fx.x, y: fx.y - 6, t0: now, dur: 560, size: 5.4 + 2.4 * p, col: '#FF6B5E' });
      spawnParts(fx.x, fx.y, target ? colorOf(target).bg : '#FFD24C', Math.round(6 + 8 * p), p);
      Sound.pop(0.75 + p * 0.5);
      if (p > 0.8) shakeScreen(now, 1.0, 110);
    }
    if (fx.by === S.myId && fx.target !== S.myId) vibrate(18);
    else if (fx.target === S.myId && fx.by !== S.myId) vibrate(55);
    else if (fx.by === S.myId && fx.target === S.myId) vibrate(14);
  } else if (fx.k === 'out') {
    const p = findP(fx.pid), a = fx.by && fx.by !== fx.pid ? findP(fx.by) : null;
    S.fx.push({ k: 'ring', x: fx.x, y: fx.y, t0: now, dur: 520, col: fx.self ? '#23305A' : '#FF6B5E' });
    spawnParts(fx.x, fx.y, p ? colorOf(p).bg : '#FFD24C', 12, 0.8);
    pushBanner((p ? p.name : '?') + ' 아웃!', fx.self ? '자책골 −1' : (a ? '→ ' + a.name + ' +1' : ''), fx.self);
    if (fx.self && fx.pid === S.myId) { Sound.selfOut(); vibrate([70, 50, 100]); }
    else if (fx.pid === S.myId) { Sound.out(); vibrate([40, 40, 90]); }
    else if (fx.by === S.myId) { Sound.ko(); vibrate([20, 30, 20]); }
    else Sound.out(0.7);
  } else if (fx.k === 'left') {
    const p = findP(fx.pid);
    pushBanner((p ? p.name : '?') + ' 나감', '', false);
    Sound.out(0.55);
  }
}

/* ============================================================
   BOARD RENDER + INPUT
   ============================================================ */
function resizeGame() {
  const rect = boardWrap.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.round(rect.width * dpr), ch = Math.round(rect.height * dpr);
  if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
  const scale = Math.min(rect.width / W, rect.height / H);
  S.lay = { scale, ox: (rect.width - W * scale) / 2, oy: (rect.height - H * scale) / 2, cssW: rect.width, cssH: rect.height };
  S.dpr = dpr;
}
if (typeof ResizeObserver !== 'undefined') {
  try { new ResizeObserver(() => { if (S.screen === 'game') resizeGame(); }).observe(boardWrap); } catch (e) {}
}
window.addEventListener('resize', () => { if (S.screen === 'game') resizeGame(); });
window.addEventListener('orientationchange', () => { setTimeout(() => { if (S.screen === 'game') resizeGame(); }, 220); });

function evBoardPos(e) {
  const rect = cv.getBoundingClientRect();
  const lay = S.lay || { scale: 1, ox: 0, oy: 0 };
  return { x: (e.clientX - rect.left - lay.ox) / lay.scale, y: (e.clientY - rect.top - lay.oy) / lay.scale };
}
function canIHit() {
  if (S.phase !== 'playing' || !S.joined) return false;
  const me = meP();
  return !!(me && me.inRound && me.alive && !me.left);
}
function nearestBallAt(x, y, maxD) {
  let best = null, bd = maxD * maxD;
  for (const [pid, p] of S.dispBalls) {
    const dx = p.x - x, dy = p.y - y, d2 = dx * dx + dy * dy;
    if (d2 <= bd) { bd = d2; best = pid; }
  }
  return best;
}
function computeImpulse(dx, dy, dtMs) {
  const len = Math.hypot(dx, dy);
  if (len < 3) return { ix: 0, iy: 36, power: 0.26 }; // 짧게 톡
  const dt = Math.max(0.03, dtMs / 1000);
  const speed = len / dt;
  const factor = clamp(0.75 + speed / 700, 0.8, 1.35);
  let ix = dx * 0.78 * factor;
  let iy = 24 + Math.max(0, dy) * 1.12 * factor + Math.min(0, dy) * 0.15;
  ix = clamp(ix, -85, 85); iy = clamp(iy, 18, 150);
  return { ix, iy, power: Math.min(1, Math.hypot(ix, iy) / 140) };
}
function fireHit(targetPid, tx, ty, imp) {
  if (!canIHit() || !targetPid) return;
  if (S.isHost) {
    if (!HOST.sim) return;
    const ball = HOST.sim.balls.find(b => b.pid === targetPid);
    if (ball) applyHitToBall(S.myId, ball, imp.ix, imp.iy);
  } else {
    const now = performance.now();
    S.fx.push({ k: 'ring', x: tx, y: ty, t0: now, dur: 360, col: '#FFFFFF' });
    S.fx.push({ k: 'text', text: '툭!', x: tx, y: ty - 6, t0: now, dur: 500, size: 5.3, col: '#FF6B5E' });
    spawnParts(tx, ty, COLORS[S.myColor % COLORS.length].bg, 6, 0.3);
    Sound.pop(0.9);
    netSend({ t: 'hit', id: S.myId, ball: targetPid, x: r1(tx), y: r1(ty), ix: r1(imp.ix), iy: r1(imp.iy) });
  }
}

let gest = null;
cv.addEventListener('pointerdown', e => {
  Sound.ensure();
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  if (gest) return;
  const p = evBoardPos(e);
  gest = { id: e.pointerId, x0: p.x, y0: p.y, t0: performance.now(), ball: null };
  try { cv.setPointerCapture(e.pointerId); } catch (err) {}
  S.fx.push({ k: 'ring', x: p.x, y: p.y, t0: performance.now(), dur: 320, col: '#FFFFFF' });
  if (canIHit()) gest.ball = nearestBallAt(p.x, p.y, R + 9.5);
}, { passive: false });
cv.addEventListener('pointermove', e => {
  if (!gest || e.pointerId !== gest.id) return;
  e.preventDefault();
}, { passive: false });
function endGesture(e, cancelled) {
  if (!gest || e.pointerId !== gest.id) return;
  const g = gest; gest = null;
  if (cancelled) return;
  const p = evBoardPos(e);
  if (!canIHit()) return;
  let target = g.ball || nearestBallAt(g.x0, g.y0, R + 9.5);
  if (!target) return;
  const imp = computeImpulse(p.x - g.x0, p.y - g.y0, performance.now() - g.t0);
  fireHit(target, g.x0, g.y0, imp);
}
cv.addEventListener('pointerup', e => { e.preventDefault(); endGesture(e, false); }, { passive: false });
cv.addEventListener('pointercancel', e => endGesture(e, true));

/* ---------- per-frame view of balls ---------- */
function updateDisplayBalls(now) {
  if (S.isHost && HOST.sim && S.phase === 'playing') {
    const m = new Map();
    for (const b of HOST.sim.balls) m.set(b.pid, { x: b.x, y: b.y });
    S.dispBalls = m;
    return;
  }
  if (S.phase !== 'playing') { if (!S.isHost) S.dispBalls = new Map(); return; }
  const snaps = S.snaps;
  if (!snaps.length) { if (!S.isHost) S.dispBalls = new Map(); return; }
  const b = snaps[snaps.length - 1];
  const m = new Map();
  if (snaps.length === 1) {
    for (const e of b.b) m.set(e[0], { x: e[1], y: e[2] });
  } else {
    const a = snaps[snaps.length - 2];
    const target = now - 70;
    let t = 0;
    if (target >= a.at && target <= b.at) t = (target - a.at) / Math.max(1, (b.at - a.at));
    else if (target > b.at) t = 1;
    const am = new Map();
    for (const e of a.b) am.set(e[0], e);
    for (const e of b.b) {
      const pa = am.get(e[0]);
      if (!pa) { m.set(e[0], { x: e[1], y: e[2] }); continue; }
      m.set(e[0], { x: pa[1] + (e[1] - pa[1]) * t, y: pa[2] + (e[2] - pa[2]) * t });
    }
  }
  S.dispBalls = m;
}

/* ---------- drawing ---------- */
function drawPin(ctx, p) {
  if (p.big) {
    ctx.beginPath(); ctx.arc(p.x, p.y + 1.2, p.r + 0.5, 0, 7); ctx.fillStyle = 'rgba(35,48,90,.13)'; ctx.fill();
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fillStyle = '#FF7B6C'; ctx.fill();
    ctx.lineWidth = 1.3; ctx.strokeStyle = '#FFFFFF'; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r - 2.1, 0, 7); ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 0.7; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x - p.r * 0.3, p.y - p.r * 0.3, p.r * 0.26, 0, 7); ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fill();
  } else {
    ctx.beginPath(); ctx.arc(p.x, p.y + 0.7, p.r + 0.3, 0, 7); ctx.fillStyle = 'rgba(35,48,90,.14)'; ctx.fill();
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fillStyle = '#FFFFFF'; ctx.fill();
    ctx.lineWidth = 0.85; ctx.strokeStyle = '#23305A'; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.42, 0, 7); ctx.fillStyle = '#FFD24C'; ctx.fill();
  }
}
function drawChickBall(ctx, x, y, pl, isMe, now) {
  const c = colorOf(pl);
  ctx.beginPath(); ctx.ellipse(x, y + R + 1.4, R * 0.85, R * 0.32, 0, 0, 7); ctx.fillStyle = 'rgba(35,48,90,.16)'; ctx.fill();
  ctx.beginPath(); ctx.arc(x, y, R, 0, 7); ctx.fillStyle = c.bg; ctx.fill();
  ctx.lineWidth = 1.0; ctx.strokeStyle = '#23305A'; ctx.stroke();
  ctx.beginPath(); ctx.ellipse(x - R * 0.3, y - R * 0.42, R * 0.34, R * 0.19, -0.6, 0, 7); ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.fill();
  ctx.fillStyle = 'rgba(255,110,110,.32)';
  ctx.beginPath(); ctx.arc(x - 3.1, y + 1.5, 1.15, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.arc(x + 3.1, y + 1.5, 1.15, 0, 7); ctx.fill();
  ctx.fillStyle = '#23305A';
  ctx.beginPath(); ctx.arc(x - 1.85, y - 0.9, 0.8, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.arc(x + 1.85, y - 0.9, 0.8, 0, 7); ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath(); ctx.arc(x - 1.58, y - 1.2, 0.27, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.arc(x + 2.12, y - 1.2, 0.27, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.moveTo(x - 1.35, y + 0.55); ctx.lineTo(x + 1.35, y + 0.55); ctx.lineTo(x, y + 2.25); ctx.closePath();
  ctx.fillStyle = '#FF9A3C'; ctx.fill(); ctx.lineWidth = 0.4; ctx.strokeStyle = '#23305A'; ctx.stroke();
  if (isMe) {
    ctx.save(); ctx.beginPath(); ctx.arc(x, y, R + 1.7, 0, 7); ctx.setLineDash([2.2, 1.7]); ctx.lineDashOffset = -(now / 120) % 4;
    ctx.lineWidth = 1.15; ctx.strokeStyle = '#23305A'; ctx.stroke(); ctx.restore();
  }
  // name label
  const name = pl.name || '?';
  const fs = 3.5;
  ctx.font = `800 ${fs}px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  let tw = 0; try { tw = ctx.measureText(name).width; } catch (e) { tw = name.length * fs; }
  const pw = tw + 3.6, ph = 5.7;
  let py = y - R - ph - 1.1; if (py < 0.6) py = 0.6;
  const px = clamp(x - pw / 2, 0.8, W - pw - 0.8);
  ctx.beginPath(); roundRectPath(ctx, px, py, pw, ph, 2.8);
  ctx.fillStyle = isMe ? '#FFF1BF' : 'rgba(255,255,255,.96)'; ctx.fill();
  ctx.lineWidth = 0.75; ctx.strokeStyle = isMe ? '#23305A' : (c.dark || '#23305A'); ctx.stroke();
  ctx.fillStyle = '#23305A';
  ctx.fillText(name, px + pw / 2, py + ph / 2 + 0.2);
}
function drawFxList(ctx, now) {
  if (!S.fx.length) return;
  const keep = [];
  for (const f of S.fx) {
    const t = (now - f.t0) / f.dur;
    if (t >= 1 || t < 0) continue;
    keep.push(f);
    ctx.save();
    if (f.k === 'ring') {
      const rr = 2 + 15 * t;
      ctx.beginPath(); ctx.arc(f.x, f.y, rr, 0, 7);
      ctx.globalAlpha = Math.max(0, 1 - t); ctx.lineWidth = 1.5 * (1 - t) + 0.4; ctx.strokeStyle = f.col || '#fff'; ctx.stroke();
    } else if (f.k === 'text') {
      const rise = 10 * t;
      ctx.globalAlpha = Math.max(0, 1 - t * t);
      const sc = t < 0.22 ? 0.55 + (t / 0.22) * 0.6 : 1.15 - Math.min(0.15, (t - 0.22) * 0.25);
      ctx.translate(f.x, f.y - rise); ctx.scale(sc, sc); ctx.rotate(-0.08);
      ctx.font = `900 ${f.size || 5.5}px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#FFFFFF'; ctx.lineJoin = 'round'; ctx.strokeText(f.text, 0, 0);
      ctx.fillStyle = f.col || '#FF6B5E'; ctx.fillText(f.text, 0, 0);
    } else if (f.k === 'parts') {
      ctx.fillStyle = f.col || '#FFD24C';
      for (const q of f.arr) {
        const dist = q.sp * (t - 0.35 * t * t) * 1.05;
        const px = f.x + Math.cos(q.a) * dist;
        const py = f.y + Math.sin(q.a) * dist + 26 * t * t;
        ctx.globalAlpha = Math.max(0, 1 - t);
        ctx.beginPath(); ctx.arc(px, py, q.r * (1 - t * 0.45), 0, 7); ctx.fill();
      }
    } else if (f.k === 'banner') {
      const e = t < 0.12 ? t / 0.12 : 1;
      const a = t < 0.82 ? 1 : Math.max(0, 1 - (t - 0.82) / 0.18);
      ctx.globalAlpha = a;
      ctx.translate(W / 2, H * 0.36); ctx.scale(0.78 + 0.22 * e, 0.78 + 0.22 * e);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 7px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif';
      const tw1 = Math.min(W - 8, ctx.measureText(f.t1).width);
      ctx.font = '800 4.3px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif';
      const tw2 = f.t2 ? Math.min(W - 8, ctx.measureText(f.t2).width) : 0;
      const bw = Math.max(tw1, tw2) + 12, bh = f.t2 ? 19 : 13;
      ctx.beginPath(); roundRectPath(ctx, -bw / 2, -bh / 2, bw, bh, 5);
      ctx.fillStyle = 'rgba(255,255,255,.95)'; ctx.fill();
      ctx.lineWidth = 1.4; ctx.strokeStyle = f.self ? '#23305A' : '#FF6B5E'; ctx.stroke();
      ctx.font = '900 7px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif';
      ctx.fillStyle = '#23305A'; ctx.fillText(f.t1, 0, f.t2 ? -3.4 : 0.3);
      if (f.t2) { ctx.font = '800 4.3px "Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR",sans-serif'; ctx.fillStyle = f.self ? '#23305A' : '#FF6B5E'; ctx.fillText(f.t2, 0, 4.6); }
    }
    ctx.restore();
  }
  S.fx = keep;
}
function draw(now) {
  const ctx = cctx, lay = S.lay, dpr = S.dpr;
  if (!lay) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cv.width / dpr, cv.height / dpr);
  let shx = 0, shy = 0;
  if (S.shake && now < S.shake.until) { shx = (Math.random() - 0.5) * S.shake.amp * lay.scale; shy = (Math.random() - 0.5) * S.shake.amp * lay.scale; }
  ctx.setTransform(dpr * lay.scale, 0, 0, dpr * lay.scale, dpr * (lay.ox + shx), dpr * (lay.oy + shy));
  ctx.save();
  ctx.beginPath(); roundRectPath(ctx, 0, 0, W, H, 7); ctx.clip();
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#FFFCEC'); g.addColorStop(0.6, '#FFF6D8'); g.addColorStop(1, '#FFEFC2');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(35,48,90,.055)';
  for (let yy = 10; yy < H; yy += 12) for (let xx = (Math.floor(yy / 12) % 2 ? 6 : 12); xx < W; xx += 12) { ctx.beginPath(); ctx.arc(xx, yy, 0.55, 0, 7); ctx.fill(); }
  // gutter (OUT 구멍)
  const gutY = H - 14;
  ctx.fillStyle = '#FFE1DC'; ctx.fillRect(0, gutY, W, 14);
  ctx.fillStyle = '#FF6B5E';
  for (let i = 0; i < 4; i++) { ctx.beginPath(); roundRectPath(ctx, 8 + i * 22.5, gutY + 3.5, 17, 7, 3.5); ctx.fill(); }
  ctx.fillStyle = '#FFD3C8'; ctx.fillRect(0, gutY, W, 1.2);
  // pins
  for (const p of PINS) drawPin(ctx, p);
  // balls
  for (const [pid, pos] of S.dispBalls) {
    const pl = findP(pid); if (!pl) continue;
    drawChickBall(ctx, pos.x, pos.y, pl, pid === S.myId, now);
  }
  drawFxList(ctx, now);
  ctx.restore();
  ctx.beginPath(); roundRectPath(ctx, 0, 0, W, H, 7); ctx.lineWidth = 1.7; ctx.strokeStyle = '#23305A'; ctx.stroke();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/* ---------- rAF loop ---------- */
let lastHudText = '';
function frame(now) {
  requestAnimationFrame(frame);
  if (S.screen !== 'game') return;
  if (S.isHost && S.phase === 'playing' && HOST.sim) simTick(now);
  updateDisplayBalls(now);
  draw(now);
  updateCountdownUI(now);
  const tl = timeLeftNow();
  const t = `⏱ ${fmtTime(tl)}`;
  if (t !== lastHudText) {
    lastHudText = t; hudTimer.textContent = t;
    hudTimer.classList.toggle('warn', tl <= 10000 && S.phase === 'playing');
  }
}
requestAnimationFrame(frame);

/* ---------- periodic timers ---------- */
setInterval(() => { // beat
  if (NET.room && S.joined) netSend({ t: 'beat', id: S.myId, n: S.myName, c: S.myColor });
}, 1500);
setInterval(() => { // snapshots (host, 16Hz)
  if (S.isHost && S.phase === 'playing' && HOST.sim) {
    const now = performance.now();
    const b = HOST.sim.balls.map(bb => [bb.pid, Math.round(bb.x * 10) / 10, Math.round(bb.y * 10) / 10]);
    netSend({ t: 'snap', seq: ++HOST.snapSeq, tl: Math.max(0, ROUND_MS - (now - HOST.startedAt)), b });
  }
}, SNAP_MS);
setInterval(() => { // housekeeping 400ms
  const now = performance.now();
  if (!NET.room || !S.joined) return;
  if (S.isHost) {
    for (const p of S.players.slice()) {
      if (p.id === S.myId) continue;
      if (p.left) { if (S.phase === 'lobby') hostRemovePlayer(p.id); continue; }
      if (now - (S.lastSeen[p.id] || 0) > 6000) hostRemovePlayer(p.id);
    }
    if (now - HOST.lastStateBeat > 1000) bcastState();
  } else if (S.hostId) {
    if (now - (S.lastSeen[S.hostId] || 0) > 5500) scheduleTakeover(250);
  }
}, 400);
setInterval(() => { // host watchdog when rAF throttled in background
  if (S.isHost && S.phase === 'playing' && HOST.sim) {
    const now = performance.now();
    if (now - HOST.lastSimTick > 140) simTick(now);
  }
}, 200);

/* ---------- reset ---------- */
function resetRoomState() {
  clearInterval(JOIN.helloTimer); JOIN.helloTimer = null;
  clearInterval(JOIN.rehello); JOIN.rehello = null;
  clearTimeout(HOST.cdTimer); HOST.cdTimer = null;
  clearTimeout(HOST.takeoverTimer); HOST.takeoverTimer = null;
  S.room = null; S.creator = false;
  S.joined = false; S.joinPending = false; S.joinT0 = 0;
  S.isHost = false; S.hostId = null; S.term = 0;
  S.phase = 'lobby'; S.round = 0;
  S.players = []; S.rank = [];
  S.fx = []; S.snaps = []; S.dispBalls = new Map();
  S.cdActive = false; countdown.hidden = true; resultOverlay.hidden = true;
  S.resultKey = ''; S.lastSeen = {}; S.timeLeft = ROUND_MS;
  HOST.sim = null; HOST.startedAt = 0; HOST.lastSimTick = 0; HOST.finishAt = 0; HOST.outN = 0; HOST.snapSeq = 0; HOST.lastStateBeat = 0;
  gest = null;
}

/* ============================================================
   SHARE / COPY
   ============================================================ */
async function doShare() {
  if (!S.room) return;
  Sound.ensure();
  const link = shareLink(), text = shareText();
  if (navigator.share) {
    try { await navigator.share({ title: '병아리 핀볼 배틀 🐥', text, url: link }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  await copyShare(link, text);
}
async function doCopy() {
  if (!S.room) return;
  Sound.ensure();
  await copyShare(shareLink(), shareText());
}
async function copyShare(link, text) {
  const payload = text + '\n' + link;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(payload);
      toast('링크가 복사됐어요! 카톡에 붙여넣기 하세요 💬'); Sound.pop(); vibrate(12); return;
    }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = payload; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
    document.body.appendChild(ta); ta.focus(); ta.select(); try { ta.setSelectionRange(0, payload.length); } catch (e) {}
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) { toast('링크가 복사됐어요! 카톡에 붙여넣기 하세요 💬'); Sound.pop(); vibrate(12); return; }
  } catch (e) {}
  copyModalText.value = payload; copyModal.hidden = false;
  try { copyModalText.focus(); copyModalText.select(); } catch (e) {}
}
$('copyModalClose').onclick = () => { copyModal.hidden = true; };

/* ============================================================
   EVENT WIRING
   ============================================================ */
$('brandBtn').onclick = () => {
  if (S.screen === 'home') { if (S.sub === 'room') goHomePick(); return; }
  if (S.room) { if (confirm('방에서 나갈까요?')) leaveRoom(); }
  else { showScreen('home'); }
};
$('homeCodeBtn').onclick = () => { const v = readCodeInput($('homeCodeInput'), $('homeCodeErr')); if (v) { Sound.ensure(); Sound.ready(true); enterRoom(v, { asCreator: false }); } };
$('homeCodeBtn2').onclick = () => { const v = readCodeInput($('homeCodeInput2'), $('homeCodeErr2')); if (v) { Sound.ensure(); Sound.ready(true); enterRoom(v, { asCreator: false }); } };
$('homeCodeInput').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); });
$('homeCodeInput2').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); });
$('homeCodeInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('homeCodeBtn').click(); });
$('homeCodeInput2').addEventListener('keydown', e => { if (e.key === 'Enter') $('homeCodeBtn2').click(); });
$('homeBack').onclick = () => { Sound.pop(); goHomePick(); };
$('makeRoomBtn').onclick = makeRoom;
$('joinShareBtn').onclick = doShare;
$('joinCopyBtn').onclick = doCopy;
$('lobbyShareBtn').onclick = doShare;
$('lobbyCopyBtn').onclick = doCopy;
$('resultShareBtn').onclick = doShare;
$('joinCancelBtn').onclick = () => { Sound.pop(); cancelJoin(); };
$('rematchBtn').onclick = () => {
  Sound.ensure();
  if (S.phase !== 'result') return;
  if (S.isHost) hostRematch();
  else { netSend({ t: 'rematch', id: S.myId }); toast('한 판 더 요청을 보냈어요!'); vibrate(12); }
};
loginForm.addEventListener('submit', e => {
  e.preventDefault();
  Sound.ensure();
  if (S.joinPending) return;
  const raw = normalizeName(nameInput.value);
  if (!raw) { joinErr.textContent = '이름을 입력해 주세요'; joinErr.hidden = false; shakeEl(nameInput); try { nameInput.focus(); } catch (err) {} return; }
  S.myName = raw; S.myColor = S.colorSel | 0;
  saveProfile({ name: S.myName, color: S.myColor });
  joinErr.hidden = true;
  startJoin();
});
nameInput.addEventListener('input', () => { if (!joinErr.hidden) joinErr.hidden = true; });
window.addEventListener('popstate', () => { routeFromURL(); });
window.addEventListener('pagehide', () => {
  if (NET.room && S.joined && !S.isHost) { try { netSend({ t: 'bye', id: S.myId }); } catch (e) {} }
});

/* ---------- routing ---------- */
function routeFromURL() {
  const params = new URLSearchParams(location.search);
  const raw = params.get('room');
  const r = String(raw || '').trim().toUpperCase();
  if (/^[A-Z]{4}$/.test(r)) { enterRoom(r, { asCreator: false, fromLoad: S.screen === 'home' && !S.room }); return; }
  if (raw) toast('방 코드가 올바르지 않아요 (영문 4글자)', 2800);
  if (S.room) { leaveRoom(); return; }
  showScreen('home'); updateNetPill();
}

/* ---------- init ---------- */
renderGameList();
updateNetPill();
routeFromURL();
if (S.screen === 'home' && !S.room) showScreen('home');

/* ---------- debug hooks (테스트용) ---------- */
window.__cp = {
  VERSION, S, NET, HOST, COLORS, PINS, W, H, R, ROUND_MS,
  debug: {
    state() {
      return {
        screen: S.screen, room: S.room, myId: S.myId, name: S.myName, color: S.myColor,
        isHost: S.isHost, hostId: S.hostId, term: S.term, phase: S.phase, round: S.round,
        joined: S.joined, joinPending: S.joinPending, cdActive: S.cdActive,
        players: S.players.map(p => ({ id: p.id, name: p.name, seat: p.seat, score: p.score, ready: !!p.ready, alive: !!p.alive, outOrder: p.outOrder || 0, inRound: !!p.inRound, left: !!p.left, host: p.id === S.hostId })),
        rank: S.rank.slice(), tl: Math.round(timeLeftNow()),
        balls: Array.from(S.dispBalls.entries()).map(([id, p]) => ({ id, x: +p.x.toFixed(1), y: +p.y.toFixed(1) })),
        brokers: Array.from(NET.clients.values()).filter(r => r.ok).map(r => r.name),
        snapN: S.snaps.length, fxN: S.fx.length
      };
    },
    simBalls() {
      if (!HOST.sim) return null;
      return HOST.sim.balls.map(b => ({ pid: b.pid, x: +b.x.toFixed(1), y: +b.y.toFixed(1), vx: +b.vx.toFixed(1), vy: +b.vy.toFixed(1), lastTouchBy: b.lastTouchBy }));
    },
    boardToClient(x, y) {
      const rect = cv.getBoundingClientRect(); const lay = S.lay || { scale: 1, ox: 0, oy: 0 };
      return { x: rect.left + lay.ox + x * lay.scale, y: rect.top + lay.oy + y * lay.scale };
    },
    forceOut(pid, byId) {
      if (!S.isHost || !HOST.sim) return false;
      const b = HOST.sim.balls.find(x => x.pid === pid); if (!b) return false;
      if (byId !== undefined) b.lastTouchBy = byId;
      b.y = H + 3; b.x = clamp(b.x, R, W - R); return true;
    },
    hit(pid, ix, iy) {
      if (!S.isHost || !HOST.sim) return false;
      const b = HOST.sim.balls.find(x => x.pid === pid); if (!b) return false;
      applyHitToBall(S.myId, b, ix, iy); return true;
    },
    computeImpulse, normalizeName,
    logs() { return DBG.logs.slice(-60); }
  }
};
})();
