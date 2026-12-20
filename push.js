'use strict';
/**
 * 오늘숙제 알림 + 채점 기록 저장
 *
 * 제품 구조: 바쁜 엄마를 위한 앱.
 * - 아이 쪽(웹앱/PWA): 요일마다 정해진 시각에 Web Push 알림을 받고,
 *   스스로 공부 → 사진 업로드 채점 → 오답 다시 풀기.
 * - 엄마 쪽(토스 미니앱): 밤/밖/일터에서 아이 채점 기록 확인, 결제/광고.
 *   토스는 아이 계정에서 열리지 않으므로 아이 알림은 웹 푸시로 보냅니다.
 *   기존 토스 서버 발송(anonKey) 코드는 엄마 쪽 알림용으로 그대로 둡니다.
 *
 * API:
 *   GET/POST /api/push/settings   요일별 알림 시간 { schedule: {0..6: "HH:MM"|null} }
 *                                 (기존 { time, weekdays } 형식도 받아서 변환합니다)
 *   GET  /api/push/vapid-public-key  웹 푸시 공개키
 *   POST /api/push/subscribe      아이 기기 웹 푸시 구독 저장 { subscription, child? }
 *   POST /api/push/register       토스 anonKey 등록 (엄마 쪽)
 *   POST /api/records             채점 기록 저장 (힌트/정답 없음)
 *   GET  /api/records             최근 채점 기록 최대 100개
 *   GET/PUT /api/allowance/items  용돈 항목 조회/저장 (엄마가 추가/수정/삭제)
 *   POST /api/allowance/check     할 일/보너스/벌금 체크 { child, itemId }
 *   POST /api/allowance/uncheck   오늘 체크한 것 취소 { child, itemId }
 *   GET  /api/allowance/summary?child=grade3|grade6
 *                                 오늘/이번 주(월~일) 합계와 항목별 횟수
 *
 * 저장소: PUSH_STORE_URL/PUSH_STORE_TOKEN이 둘 다 있으면 구글 드라이브
 * (Apps Script 웹앱)에, 없으면 파일(PUSH_STORE_PATH, 기본 ./push-store.json)에
 * 저장합니다. Render 무료 플랜은 재배포/재시작 시 파일이 초기화되므로
 * 원격 저장소를 권장합니다.
 *   읽기: GET {PUSH_STORE_URL}?token=... → 저장 데이터 JSON
 *   쓰기: POST {PUSH_STORE_URL} 본문 { token, data }
 *
 * 환경변수:
 *   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY  있으면 웹 푸시 키로 사용.
 *     없으면 서버가 생성해 저장소에 보관하므로 재시작 후에도 유지됩니다.
 *   VAPID_SUBJECT            기본값 https://today-homework-grading.onrender.com
 *   TOSS_MTLS_CERT / TOSS_MTLS_KEY  토스 발송용 PEM (\n 이스케이프 허용)
 *   TOSS_PUSH_TEMPLATE_CODE          기본값 today-homework-homework_reminder
 *
 * 비밀값(VAPID 개인키, anonKey, 구독 endpoint, 토큰)은 로그에 남기지 않습니다.
 */
const fs = require('fs');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');

const STORE_PATH = process.env.PUSH_STORE_PATH || path.join(__dirname, 'push-store.json');
const TEMPLATE_CODE = process.env.TOSS_PUSH_TEMPLATE_CODE || 'today-homework-homework_reminder';
const REMOTE_URL = (process.env.PUSH_STORE_URL || '').trim();
const REMOTE_TOKEN = (process.env.PUSH_STORE_TOKEN || '').trim();
const REMOTE_ENABLED = Boolean(REMOTE_URL && REMOTE_TOKEN);
const MAX_KEYS = 20; // 가족용이라 넉넉히 제한
const MAX_SUBSCRIPTIONS = 20;
const MAX_RECORDS = 100;
const MAX_ALLOWANCE_ITEMS = 100;
const MAX_ALLOWANCE_CHECKS = 2000;
const REMOTE_TIMEOUT_MS = 8000;
const REMOTE_REFRESH_INTERVAL_MS = 60 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// 요일 번호는 JS getDay 기준(0=일 ... 6=토). null이면 그 요일 알림 없음.
function defaultSchedule() {
  return { 0: null, 1: '20:00', 2: '20:00', 3: '20:00', 4: '20:00', 5: '20:00', 6: null };
}

/**
 * 용돈 체크리스트 기본 항목. 엄마가 앱에서 추가/수정/삭제할 수 있습니다.
 * dailyMax/weeklyMax가 null이면 횟수 제한이 없습니다.
 * 샤워는 이틀에 한 번이 원칙이지만 하루 최대 1번 + 일주일 최대 4번으로 단순화했습니다.
 */
function defaultAllowanceItems() {
  return [
    { id: 'homework', name: '오늘 숙제 완료', amount: 200, type: 'task', dailyMax: 1, weeklyMax: 7 },
    { id: 'shower', name: '샤워하기 (벗은 옷 정리 포함)', amount: 200, type: 'task', dailyMax: 1, weeklyMax: 4 },
    { id: 'meal-cleanup', name: '밥 먹고 뒷정리 (물티슈로 상 닦고 그릇에 물 부어놓기)', amount: 50, type: 'task', dailyMax: 3, weeklyMax: 21 },
    { id: 'recycling', name: '재활용 분리수거', amount: 150, type: 'task', dailyMax: 1, weeklyMax: 2 },
    { id: 'laundry', name: '빨래 개어서 제자리 넣기', amount: 200, type: 'task', dailyMax: 1, weeklyMax: 2 },
    { id: 'room', name: '방 정리 (이불·옷·책상)', amount: 50, type: 'task', dailyMax: 1, weeklyMax: 7 },
    { id: 'living-desk', name: '거실 책상 정리', amount: 50, type: 'task', dailyMax: 1, weeklyMax: 7 },
    { id: 'gratitude', name: '고마운 마음 표현하기 (포스트잇 메모보드)', amount: 50, type: 'task', dailyMax: 1, weeklyMax: 7 },
    { id: 'bonus-unit-test', name: '단원평가 백점', amount: 1000, type: 'bonus', dailyMax: null, weeklyMax: null },
    { id: 'fine-lying', name: '거짓말하기', amount: -500, type: 'fine', dailyMax: null, weeklyMax: null },
    { id: 'fine-hitting', name: '친구나 형제 때리기', amount: -500, type: 'fine', dailyMax: null, weeklyMax: null },
  ];
}

let store = {
  keys: [], // 토스 anonKey (엄마 쪽)
  schedule: defaultSchedule(),
  subscriptions: [], // 아이 기기 웹 푸시 구독
  records: [], // 채점 기록 (최신순)
  allowanceItems: defaultAllowanceItems(), // 용돈 항목 (엄마가 수정 가능)
  allowanceChecks: [], // 용돈 체크 기록 (최신순, 금액은 체크 당시 값으로 보관)
  vapid: null, // { publicKey, privateKey } — 환경변수가 없을 때 생성해 보관
  lastSentDate: '', // 토스 발송 기록 (하루 한 번)
  lastWebSentDate: '', // 웹 푸시 발송 기록 (하루 한 번)
};

// 원격 저장소 상태
let remoteLoaded = false; // 원격 읽기가 한 번이라도 성공했는지 (성공 전에는 원격에 덮어쓰지 않음)
let dirty = false; // 아직 원격에 쓰지 못한 로컬 변경이 있는지
let localSettingsDirty = false; // 로컬에서 시간 설정을 바꾼 적이 있는지 (첫 병합 시 로컬 우선)
let localAllowanceDirty = false; // 로컬에서 용돈 항목을 바꾼 적이 있는지 (첫 병합 시 로컬 우선)
let changeSeq = 0; // 로컬 변경 횟수 (읽는 동안 바뀐 값을 옛 원격 값으로 되돌리지 않기 위함)
let writePromise = null;
let lastFetchAttemptAt = 0;

/** "HH:MM" 문자열이면 그대로, 아니면 null */
function sanitizeTime(value) {
  const m = TIME_RE.exec(String(value || ''));
  return m ? `${m[1]}:${m[2]}` : null;
}

/**
 * 요일별 일정을 검증합니다.
 * - { schedule: {1:"20:00", 6:null, ...} } 새 형식
 * - { time:"20:00", weekdays:[1,2,3,4,5] } 기존 형식 → 요일별 일정으로 변환
 * 형식이 아니면 null. 모든 요일이 null(알림 전부 끔)도 유효합니다.
 */
function sanitizeSchedule(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.schedule && typeof input.schedule === 'object' && !Array.isArray(input.schedule)) {
    const schedule = {};
    for (let day = 0; day <= 6; day += 1) {
      const value = input.schedule[day] ?? input.schedule[String(day)];
      if (value === null || value === undefined || value === '') {
        schedule[day] = null;
      } else {
        const time = sanitizeTime(value);
        if (!time) return null;
        schedule[day] = time;
      }
    }
    return schedule;
  }
  const time = sanitizeTime(input.time);
  if (!time) return null;
  let weekdays = Array.isArray(input.weekdays)
    ? [...new Set(input.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))]
    : [1, 2, 3, 4, 5];
  if (!weekdays.length) weekdays = [1, 2, 3, 4, 5];
  const schedule = { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null };
  for (const day of weekdays) schedule[day] = time;
  return schedule;
}

/** 기존 클라이언트 호환용: 대표 시간과 알림 있는 요일 목록 */
function legacySettings(schedule) {
  const weekdays = [0, 1, 2, 3, 4, 5, 6].filter((day) => schedule[day]);
  const time = weekdays.length ? schedule[weekdays[0]] : '20:00';
  return { time, weekdays };
}

function sanitizeSubscription(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  const keys = raw.keys && typeof raw.keys === 'object' ? raw.keys : {};
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
  if (!endpoint.startsWith('https://') || endpoint.length > 2048) return null;
  if (!p256dh || p256dh.length > 512 || !auth || auth.length > 512) return null;
  const child = raw.child === 'grade3' || raw.child === 'grade6' ? raw.child : '';
  return {
    endpoint,
    keys: { p256dh, auth },
    expirationTime: Number.isFinite(raw.expirationTime) ? raw.expirationTime : null,
    child,
    at: Number.isFinite(raw.at) ? raw.at : Date.now(),
  };
}

function sanitizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const total = Number(raw.total);
  if (!Number.isInteger(total) || total <= 0 || total > 1000) return null;
  const wrongNumbers = [...new Set((Array.isArray(raw.wrongNumbers) ? raw.wrongNumbers : []).map(String))]
    .filter((n) => /^\d+(-\(\d+\))?$/.test(n))
    .slice(0, 200);
  // recognized는 틀린 번호에 대해 아이가 쓴 답으로 인식한 것만. 힌트/정답은 받지 않습니다.
  const recognized = {};
  if (raw.recognized && typeof raw.recognized === 'object' && !Array.isArray(raw.recognized)) {
    for (const n of wrongNumbers) {
      const value = raw.recognized[String(n)];
      if (typeof value !== 'string') continue;
      const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (cleaned) recognized[String(n)] = cleaned;
    }
  }
  const childMap = { grade3: 'grade3', grade6: 'grade6', '초3': 'grade3', '초6': 'grade6' };
  const at = Number.isFinite(raw.at) ? raw.at : Date.now();
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : crypto.randomUUID(),
    at,
    date: typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)
      ? raw.date
      : new Date(at).toISOString().slice(0, 10),
    child: childMap[raw.child] || '',
    subject: String(raw.subject || '기타').slice(0, 20),
    total,
    wrongNumbers,
    recognized,
  };
}

function sanitizeVapid(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const publicKey = typeof raw.publicKey === 'string' ? raw.publicKey.trim() : '';
  const privateKey = typeof raw.privateKey === 'string' ? raw.privateKey.trim() : '';
  if (!publicKey || !privateKey || publicKey.length > 512 || privateKey.length > 512) return null;
  return { publicKey, privateKey };
}

const ALLOWANCE_TYPES = ['task', 'bonus', 'fine'];

/** 횟수 제한: null/빈 값이면 제한 없음, 아니면 1~100 정수. 형식이 틀리면 undefined. */
function sanitizeMaxCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) return undefined;
  return n;
}

/**
 * 용돈 항목 하나를 검증합니다. 형식이 아니면 null.
 * 금액 부호는 종류에 맞춥니다(벌금은 음수, 할 일/보너스는 양수).
 * 엄마가 벌금 금액을 500으로 넣어도 -500으로 저장됩니다.
 */
function sanitizeAllowanceItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  if (!name) return null;
  const type = ALLOWANCE_TYPES.includes(raw.type) ? raw.type : null;
  if (!type) return null;
  const rawAmount = Number(raw.amount);
  if (!Number.isInteger(rawAmount) || rawAmount === 0 || Math.abs(rawAmount) > 100000) return null;
  const amount = type === 'fine' ? -Math.abs(rawAmount) : Math.abs(rawAmount);
  const dailyMax = sanitizeMaxCount(raw.dailyMax);
  const weeklyMax = sanitizeMaxCount(raw.weeklyMax);
  if (dailyMax === undefined || weeklyMax === undefined) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id)
    ? raw.id
    : crypto.randomUUID();
  return { id, name, amount, type, dailyMax, weeklyMax };
}

/** 용돈 항목 목록 전체를 검증합니다. 하나라도 형식이 틀리면 null. */
function sanitizeAllowanceItems(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_ALLOWANCE_ITEMS) return null;
  const items = [];
  for (const entry of raw) {
    const item = sanitizeAllowanceItem(entry);
    if (!item) return null;
    if (items.some((i) => i.id === item.id)) item.id = crypto.randomUUID();
    items.push(item);
  }
  return items;
}

/**
 * 용돈 체크 기록 하나를 검증합니다.
 * 이름/금액/종류는 체크 당시 값으로 보관해, 나중에 항목을 고치거나 지워도
 * 이미 쌓인 합계가 바뀌지 않게 합니다.
 */
function sanitizeAllowanceCheck(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const childMap = { grade3: 'grade3', grade6: 'grade6', '초3': 'grade3', '초6': 'grade6' };
  const child = childMap[raw.child];
  if (!child) return null;
  const itemId = typeof raw.itemId === 'string' ? raw.itemId.slice(0, 64) : '';
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const amount = Number(raw.amount);
  if (!itemId || !name || !Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000) return null;
  if (!ALLOWANCE_TYPES.includes(raw.type)) return null;
  const at = Number.isFinite(raw.at) ? raw.at : Date.now();
  const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)
    ? raw.date
    : seoulDateOf(at);
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : crypto.randomUUID(),
    child,
    itemId,
    name,
    amount,
    type: raw.type,
    date,
    at,
  };
}

/** Asia/Seoul 기준 'YYYY-MM-DD' (주어진 시각, 기본 지금) */
function seoulDateOf(at = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(at));
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 'YYYY-MM-DD'가 속한 주의 월요일~일요일 범위 */
function weekRange(dateStr) {
  const base = new Date(`${dateStr}T12:00:00Z`);
  const day = base.getUTCDay(); // 0=일 ... 6=토
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const fmt = (d) => d.toISOString().slice(0, 10);
  const start = new Date(base.getTime() + mondayOffset * 86400000);
  const end = new Date(start.getTime() + 6 * 86400000);
  return { weekStart: fmt(start), weekEnd: fmt(end) };
}

/**
 * 아이 한 명의 용돈 합계를 계산합니다.
 * 합계(todayTotal/weekTotal)는 0원 아래로 내려가지 않게 표시용으로 막고,
 * 벌금이 더 많을 때의 실제 값은 todayRaw/weekRaw와 체크 내역으로 보여줍니다.
 */
function allowanceSummary(child) {
  const today = seoulDateOf();
  const { weekStart, weekEnd } = weekRange(today);
  const mine = store.allowanceChecks.filter((c) => c.child === child);
  const todayChecks = mine.filter((c) => c.date === today);
  const weekChecks = mine.filter((c) => c.date >= weekStart && c.date <= weekEnd);
  const sum = (list) => list.reduce((total, c) => total + c.amount, 0);
  const todayRaw = sum(todayChecks);
  const weekRaw = sum(weekChecks);
  const items = store.allowanceItems.map((item) => {
    const itemToday = todayChecks.filter((c) => c.itemId === item.id);
    const itemWeek = weekChecks.filter((c) => c.itemId === item.id);
    return {
      ...item,
      todayCount: itemToday.length,
      weekCount: itemWeek.length,
      todayAmount: sum(itemToday),
      weekAmount: sum(itemWeek),
    };
  });
  return {
    child,
    date: today,
    weekStart,
    weekEnd,
    todayRaw,
    weekRaw,
    todayTotal: Math.max(0, todayRaw),
    weekTotal: Math.max(0, weekRaw),
    items,
    // 이번 주 체크 내역(벌금 포함)을 그대로 보여줍니다.
    checks: weekChecks.map((c) => ({ ...c })),
    // 지난주 기록: 체크 내역을 주 단위로 묶어 최신 주부터 보여줍니다.
    history: (() => {
      const byWeek = new Map();
      for (const c of mine) {
        const range = weekRange(c.date);
        if (range.weekStart === weekStart) continue;
        const entry = byWeek.get(range.weekStart) || { ...range, raw: 0, count: 0 };
        entry.raw += c.amount;
        entry.count += 1;
        byWeek.set(range.weekStart, entry);
      }
      return [...byWeek.values()]
        .sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1))
        .map((e) => ({ weekStart: e.weekStart, weekEnd: e.weekEnd, total: Math.max(0, e.raw), raw: e.raw, count: e.count }));
    })(),
  };
}

/** 저장 데이터(원격/파일 공통 형식)를 검증해 store 형태로 바꿉니다. 형식이 아니면 null. */
function parseStoredData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.error) return null;
  const keysRaw = Array.isArray(raw.anonKeys) ? raw.anonKeys : raw.keys;
  const subscriptions = [];
  if (Array.isArray(raw.subscriptions)) {
    for (const item of raw.subscriptions) {
      const sub = sanitizeSubscription(item);
      if (sub && !subscriptions.some((s) => s.endpoint === sub.endpoint)) subscriptions.push(sub);
    }
  }
  const records = [];
  if (Array.isArray(raw.records)) {
    for (const item of raw.records) {
      const record = sanitizeRecord(item);
      if (record && !records.some((r) => r.id === record.id)) records.push(record);
    }
    records.sort((a, b) => b.at - a.at);
  }
  const allowanceChecks = [];
  if (Array.isArray(raw.allowanceChecks)) {
    for (const entry of raw.allowanceChecks) {
      const check = sanitizeAllowanceCheck(entry);
      if (check && !allowanceChecks.some((c) => c.id === check.id)) allowanceChecks.push(check);
    }
    allowanceChecks.sort((a, b) => b.at - a.at);
  }
  return {
    keys: Array.isArray(keysRaw)
      ? [...new Set(keysRaw.filter((k) => typeof k === 'string' && k))].slice(-MAX_KEYS)
      : [],
    schedule: sanitizeSchedule(raw) || sanitizeSchedule(raw.settings) || defaultSchedule(),
    subscriptions: subscriptions.slice(-MAX_SUBSCRIPTIONS),
    records: records.slice(0, MAX_RECORDS),
    // 항목이 아예 없는 옛 저장 데이터면 기본 항목으로 시작하고,
    // 엄마가 전부 지운 경우(빈 배열)는 그대로 비워 둡니다.
    allowanceItems: Array.isArray(raw.allowanceItems)
      ? (sanitizeAllowanceItems(raw.allowanceItems) || defaultAllowanceItems())
      : defaultAllowanceItems(),
    allowanceChecks: allowanceChecks.slice(0, MAX_ALLOWANCE_CHECKS),
    vapid: sanitizeVapid(raw.vapid),
    lastSentDate: typeof raw.lastSentDate === 'string' ? raw.lastSentDate : '',
    lastWebSentDate: typeof raw.lastWebSentDate === 'string' ? raw.lastWebSentDate : '',
  };
}

/** 저장 형식으로 변환합니다. 기존 time/weekdays도 함께 넣어 옛 클라이언트와 호환합니다. */
function serializeStore() {
  const legacy = legacySettings(store.schedule);
  return {
    schedule: { ...store.schedule },
    time: legacy.time,
    weekdays: legacy.weekdays,
    anonKeys: [...store.keys],
    subscriptions: store.subscriptions.map((s) => ({ ...s, keys: { ...s.keys } })),
    records: store.records.map((r) => ({ ...r, wrongNumbers: [...r.wrongNumbers], recognized: { ...r.recognized } })),
    allowanceItems: store.allowanceItems.map((i) => ({ ...i })),
    allowanceChecks: store.allowanceChecks.map((c) => ({ ...c })),
    vapid: store.vapid ? { ...store.vapid } : null,
    lastSentDate: store.lastSentDate,
    lastWebSentDate: store.lastWebSentDate,
  };
}

function loadFromFile() {
  try {
    const parsed = parseStoredData(JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')));
    if (parsed) store = parsed;
  } catch { /* 파일이 없거나 깨졌으면 기본값으로 시작 */ }
}

function saveToFile() {
  try {
    fs.writeFileSync(STORE_PATH, JSON.stringify(serializeStore(), null, 2));
  } catch (err) {
    console.error('push store save failed', err && err.message);
  }
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 원격에서 읽어옵니다. 비밀값은 로그에 남기지 않습니다.
 * - 로컬에 아직 쓰지 못한 변경(dirty)이 있으면 원격 값으로 덮지 않고 병합합니다.
 *   (키/구독/기록은 합집합, 시간 설정은 로컬에서 바꾼 경우 로컬 우선,
 *    VAPID 키는 원격 우선 — 바뀌면 기존 구독이 무효가 되기 때문)
 * - 읽는 동안 로컬 변경이 생겼고 이미 한 번 불러온 상태면, 옛 값일 수 있어 버립니다.
 */
async function refreshRemote(force = false) {
  if (!REMOTE_ENABLED || writePromise) return;
  const now = Date.now();
  if (!force && now - lastFetchAttemptAt < REMOTE_REFRESH_INTERVAL_MS) return;
  lastFetchAttemptAt = now;
  const seqAtStart = changeSeq;
  try {
    const sep = REMOTE_URL.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${REMOTE_URL}${sep}token=${encodeURIComponent(REMOTE_TOKEN)}`, {
      method: 'GET',
    });
    if (!res.ok) throw new Error(`remote store read status ${res.status}`);
    const text = await res.text();
    if (!text.trim()) throw new Error('remote store read empty');
    const remote = parseStoredData(JSON.parse(text));
    if (!remote) throw new Error('remote store read invalid');

    if (dirty) {
      store.keys = [...new Set([...remote.keys, ...store.keys])].slice(-MAX_KEYS);
      const subs = [...remote.subscriptions];
      for (const sub of store.subscriptions) {
        if (!subs.some((s) => s.endpoint === sub.endpoint)) subs.push(sub);
      }
      store.subscriptions = subs.slice(-MAX_SUBSCRIPTIONS);
      const records = [...remote.records];
      for (const record of store.records) {
        if (!records.some((r) => r.id === record.id)) records.push(record);
      }
      records.sort((a, b) => b.at - a.at);
      store.records = records.slice(0, MAX_RECORDS);
      const checks = [...remote.allowanceChecks];
      for (const check of store.allowanceChecks) {
        if (!checks.some((c) => c.id === check.id)) checks.push(check);
      }
      checks.sort((a, b) => b.at - a.at);
      store.allowanceChecks = checks.slice(0, MAX_ALLOWANCE_CHECKS);
      if (!localAllowanceDirty) store.allowanceItems = remote.allowanceItems;
      if (!localSettingsDirty) store.schedule = remote.schedule;
      if (remote.vapid) store.vapid = remote.vapid;
      if (remote.lastSentDate > store.lastSentDate) store.lastSentDate = remote.lastSentDate;
      if (remote.lastWebSentDate > store.lastWebSentDate) store.lastWebSentDate = remote.lastWebSentDate;
    } else if (changeSeq !== seqAtStart && remoteLoaded) {
      return; // 읽는 동안 로컬 변경이 저장됐을 수 있어 옛 원격 값을 적용하지 않음
    } else {
      store = remote;
    }
    remoteLoaded = true;
    if (dirty) void flushRemote();
  } catch (err) {
    // 실패하면 지금 값(기본값 또는 로컬 값)으로 계속 동작하고, 원격에는 쓰지 않습니다.
    console.error('push remote store read failed', err && err.message);
  }
}

/** 로컬 변경을 원격에 비동기로 저장합니다. 실패해도 API 응답을 막지 않습니다. */
function flushRemote() {
  if (!REMOTE_ENABLED || !remoteLoaded || writePromise) return writePromise;
  const seqAtWrite = changeSeq;
  writePromise = (async () => {
    try {
      const res = await fetchWithTimeout(REMOTE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: REMOTE_TOKEN, data: serializeStore() }),
      });
      if (!res.ok) throw new Error(`remote store write status ${res.status}`);
      await res.text().catch(() => ''); // 본문은 로그에 남기지 않음
      if (changeSeq === seqAtWrite) {
        dirty = false;
        localSettingsDirty = false;
        localAllowanceDirty = false;
      }
    } catch (err) {
      console.error('push remote store write failed', err && err.message);
      // dirty를 유지해 다음 스케줄러 확인 때 다시 시도합니다.
    } finally {
      writePromise = null;
      if (dirty && changeSeq !== seqAtWrite) void flushRemote();
    }
  })();
  return writePromise;
}

function save() {
  changeSeq += 1;
  if (!REMOTE_ENABLED) {
    saveToFile();
    return;
  }
  dirty = true;
  // 첫 원격 읽기가 성공하기 전에는 기존 데이터를 지울 수 있어 쓰지 않습니다.
  // 읽기가 성공하면 refreshRemote가 병합 후 자동으로 저장합니다.
  void flushRemote();
}

/**
 * 웹 푸시 VAPID 키를 준비합니다.
 * 환경변수가 있으면 그걸 쓰고, 없으면 저장소에 보관된 키를 쓰고,
 * 그것도 없으면 새로 생성해 저장합니다(재시작 후에도 같은 키 유지).
 * 원격 저장소를 쓰는데 아직 원격을 못 읽었으면, 원격에 있는 키를
 * 덮어써 기존 구독을 무효로 만들 수 있어 생성을 미룹니다.
 */
function ensureVapid() {
  const envPublic = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();
  if (envPublic && envPrivate) return { publicKey: envPublic, privateKey: envPrivate };
  if (store.vapid) return store.vapid;
  if (REMOTE_ENABLED && !remoteLoaded) return null;
  const generated = webpush.generateVAPIDKeys();
  store.vapid = { publicKey: generated.publicKey, privateKey: generated.privateKey };
  save();
  console.log('push: 웹 푸시 VAPID 키를 생성해 저장소에 보관했어요.');
  return store.vapid;
}

let vapidConfiguredFor = '';
function configureWebPush() {
  const vapid = ensureVapid();
  if (!vapid) return null;
  if (vapidConfiguredFor !== vapid.publicKey) {
    const subject = (process.env.VAPID_SUBJECT || '').trim() || 'https://today-homework-grading.onrender.com';
    webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);
    vapidConfiguredFor = vapid.publicKey;
  }
  return vapid;
}

/** 구독한 아이 기기 전체에 웹 푸시를 보냅니다. 만료된 구독은 제거합니다. */
async function sendWebPushToAll() {
  if (!store.subscriptions.length) return;
  if (!configureWebPush()) {
    console.log('push: VAPID 키가 아직 준비되지 않아 웹 푸시를 건너뜁니다.');
    return;
  }
  const payload = JSON.stringify({
    title: '오늘숙제',
    body: '숙제할 시간이에요. 사진 올려서 채점해요.',
    url: '/',
  });
  const expired = new Set();
  for (const sub of store.subscriptions) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        payload,
        { TTL: 60 * 60 },
      );
    } catch (err) {
      const status = err && err.statusCode;
      if (status === 404 || status === 410) {
        expired.add(sub.endpoint); // 구독 만료/해지
      } else {
        console.error('web push send failed', status || (err && err.message));
      }
    }
  }
  if (expired.size) {
    store.subscriptions = store.subscriptions.filter((s) => !expired.has(s.endpoint));
    save();
    console.log(`push: 만료된 웹 푸시 구독 ${expired.size}개를 지웠어요.`);
  }
}

function pemFromEnv(value) {
  if (!value) return null;
  const pem = value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
  return pem.includes('-----BEGIN') ? pem : null;
}

let warnedNoCert = false;

/** 등록된 anonKey 하나에 토스 푸시를 보냅니다. 키/인증서 값은 로그에 남기지 않습니다. */
function sendPushTo(anonKey) {
  const cert = pemFromEnv(process.env.TOSS_MTLS_CERT);
  const key = pemFromEnv(process.env.TOSS_MTLS_KEY);
  if (!cert || !key) {
    if (!warnedNoCert) {
      warnedNoCert = true;
      console.log('push: TOSS_MTLS_CERT/TOSS_MTLS_KEY가 없어 토스 발송을 건너뜁니다.');
    }
    return Promise.resolve(false);
  }
  const body = JSON.stringify({ templateSetCode: TEMPLATE_CODE, context: {} });
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: 'apps-in-toss-api.toss.im',
        path: '/api-partner/v1/apps-in-toss/messenger/send-message',
        method: 'POST',
        cert,
        key,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-anon-key': anonKey,
        },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          // 응답 본문에는 키가 없지만, 혹시 몰라 앞부분만 남깁니다.
          console.log('push send status', res.statusCode, data.slice(0, 200));
          resolve(res.statusCode >= 200 && res.statusCode < 300);
        });
      },
    );
    req.on('error', (err) => {
      console.error('push send failed', err && err.message);
      resolve(false);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end(body);
  });
}

async function sendToAll() {
  for (const anonKey of store.keys) {
    // 사용자당 분당 10회 제한이 있어 순차 발송합니다(가족 규모라 충분).
    await sendPushTo(anonKey); // eslint-disable-line no-await-in-loop
  }
}

/** Asia/Seoul 현재 { date: 'YYYY-MM-DD', time: 'HH:MM', weekday: 0~6 } */
function seoulNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
    weekday: weekdayMap[get('weekday')],
  };
}

let tickRunning = false;

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    // 발송 판단 전에 원격 최신 설정을 반영합니다(최대 1분에 한 번, 쓰기 중에는 건너뜀).
    await refreshRemote();
    if (dirty) void flushRemote(); // 이전 원격 저장 실패분 재시도
    tickSend();
  } finally {
    tickRunning = false;
  }
}

function tickSend() {
  const now = seoulNow();
  const scheduledTime = store.schedule[now.weekday];
  if (!scheduledTime || now.time !== scheduledTime) return;
  let changed = false;
  // 아이 기기 웹 푸시와 엄마 토스 푸시는 각각 하루 한 번씩 보냅니다.
  if (store.lastWebSentDate !== now.date) {
    store.lastWebSentDate = now.date;
    changed = true;
    console.log(`push: ${now.date} ${now.time} 웹 푸시 발송 시작, 대상 ${store.subscriptions.length}대`);
    void sendWebPushToAll();
  }
  if (store.lastSentDate !== now.date) {
    store.lastSentDate = now.date;
    changed = true;
    console.log(`push: ${now.date} ${now.time} 토스 알림 발송 시작, 대상 ${store.keys.length}명`);
    void sendToAll();
  }
  if (changed) save();
}

function settingsResponse() {
  const legacy = legacySettings(store.schedule);
  return {
    schedule: { ...store.schedule },
    time: legacy.time,
    weekdays: legacy.weekdays,
    registered: store.keys.length,
    webRegistered: store.subscriptions.length,
  };
}

function registerPushRoutes(app) {
  if (REMOTE_ENABLED) {
    // 시작 시 원격에서 한 번 불러옵니다. 실패하면 기본값으로 시작하고
    // 스케줄러가 1분마다 다시 시도합니다(성공 전에는 원격에 쓰지 않음).
    void refreshRemote(true);
  } else {
    loadFromFile();
  }

  // 미니앱(토스 웹뷰)과 웹앱에서 요청이 오므로 CORS를 허용합니다.
  app.use(['/api/push', '/api/records', '/api/allowance'], (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  app.post('/api/push/register', (req, res) => {
    const anonKey = req.body && typeof req.body.anonKey === 'string' ? req.body.anonKey.trim() : '';
    if (!anonKey || anonKey.length > 512) {
      return res.status(400).json({ error: 'invalid_anon_key' });
    }
    if (!store.keys.includes(anonKey)) {
      store.keys.push(anonKey);
      store.keys = store.keys.slice(-MAX_KEYS);
      save();
    }
    return res.json({ ok: true, registered: store.keys.length });
  });

  app.get('/api/push/settings', (_req, res) => {
    res.json(settingsResponse());
  });

  app.post('/api/push/settings', (req, res) => {
    const schedule = sanitizeSchedule(req.body);
    if (!schedule) {
      return res.status(400).json({ error: 'invalid_settings', message: '요일별 시간은 HH:MM 형식으로 입력해 주세요.' });
    }
    store.schedule = schedule;
    localSettingsDirty = true;
    save();
    return res.json({ ok: true, ...settingsResponse() });
  });

  app.get('/api/push/vapid-public-key', async (_req, res) => {
    if (REMOTE_ENABLED && !remoteLoaded) await refreshRemote(true);
    const vapid = ensureVapid();
    if (!vapid) {
      return res.status(503).json({ error: 'vapid_not_ready', message: '알림 준비 중이에요. 잠시 뒤 다시 시도해 주세요.' });
    }
    return res.json({ publicKey: vapid.publicKey });
  });

  app.post('/api/push/subscribe', (req, res) => {
    const sub = sanitizeSubscription({
      ...(req.body && req.body.subscription ? req.body.subscription : {}),
      child: req.body && req.body.child,
    });
    if (!sub) {
      return res.status(400).json({ error: 'invalid_subscription' });
    }
    const existing = store.subscriptions.findIndex((s) => s.endpoint === sub.endpoint);
    if (existing >= 0) {
      store.subscriptions[existing] = { ...store.subscriptions[existing], ...sub };
    } else {
      store.subscriptions.push(sub);
      store.subscriptions = store.subscriptions.slice(-MAX_SUBSCRIPTIONS);
    }
    save();
    return res.json({ ok: true, webRegistered: store.subscriptions.length });
  });

  app.post('/api/records', (req, res) => {
    const record = sanitizeRecord(req.body);
    if (!record) {
      return res.status(400).json({ error: 'invalid_record' });
    }
    if (!store.records.some((r) => r.id === record.id)) {
      store.records.unshift(record);
      store.records.sort((a, b) => b.at - a.at);
      store.records = store.records.slice(0, MAX_RECORDS);
      save();
    }
    return res.json({ ok: true, id: record.id, count: store.records.length });
  });

  app.get('/api/records', (_req, res) => {
    res.json({ records: store.records.slice(0, MAX_RECORDS) });
  });

  // ---- 용돈 체크리스트 ----
  const childMap = { grade3: 'grade3', grade6: 'grade6', '초3': 'grade3', '초6': 'grade6' };

  app.get('/api/allowance/items', (_req, res) => {
    res.json({ items: store.allowanceItems.map((i) => ({ ...i })) });
  });

  // 엄마가 항목을 추가/수정/삭제한 전체 목록을 저장합니다.
  app.put('/api/allowance/items', (req, res) => {
    const rawItems = Array.isArray(req.body) ? req.body : req.body && req.body.items;
    const items = sanitizeAllowanceItems(rawItems);
    if (!items) {
      return res.status(400).json({
        error: 'invalid_items',
        message: '항목 이름, 금액, 종류(task/bonus/fine), 횟수를 확인해 주세요.',
      });
    }
    store.allowanceItems = items;
    localAllowanceDirty = true;
    save();
    return res.json({ ok: true, items: store.allowanceItems.map((i) => ({ ...i })) });
  });

  app.post('/api/allowance/check', (req, res) => {
    const child = childMap[req.body && req.body.child];
    const itemId = req.body && typeof req.body.itemId === 'string' ? req.body.itemId : '';
    if (!child) return res.status(400).json({ error: 'invalid_child' });
    const item = store.allowanceItems.find((i) => i.id === itemId);
    if (!item) return res.status(400).json({ error: 'item_not_found', message: '없는 항목이에요.' });
    const summary = allowanceSummary(child);
    const counts = summary.items.find((i) => i.id === item.id);
    if ((item.dailyMax !== null && counts.todayCount >= item.dailyMax)
      || (item.weeklyMax !== null && counts.weekCount >= item.weeklyMax)) {
      return res.status(400).json({
        error: 'limit_exceeded',
        message: '이 항목은 정해진 횟수를 다 채웠어요.',
        summary,
      });
    }
    const check = {
      id: crypto.randomUUID(),
      child,
      itemId: item.id,
      name: item.name,
      amount: item.amount,
      type: item.type,
      date: seoulDateOf(),
      at: Date.now(),
    };
    store.allowanceChecks.unshift(check);
    store.allowanceChecks = store.allowanceChecks.slice(0, MAX_ALLOWANCE_CHECKS);
    save();
    return res.json({ ok: true, check, summary: allowanceSummary(child) });
  });

  // 오늘 체크한 것 중 가장 최근 것을 취소합니다. checkId를 주면 그 기록을 취소합니다.
  app.post('/api/allowance/uncheck', (req, res) => {
    const child = childMap[req.body && req.body.child];
    const itemId = req.body && typeof req.body.itemId === 'string' ? req.body.itemId : '';
    const checkId = req.body && typeof req.body.checkId === 'string' ? req.body.checkId : '';
    if (!child) return res.status(400).json({ error: 'invalid_child' });
    const today = seoulDateOf();
    const index = store.allowanceChecks.findIndex((c) => c.child === child
      && c.date === today
      && (checkId ? c.id === checkId : c.itemId === itemId));
    if (index < 0) {
      return res.status(400).json({ error: 'nothing_to_uncheck', message: '오늘 체크한 기록이 없어요.' });
    }
    const [removed] = store.allowanceChecks.splice(index, 1);
    save();
    return res.json({ ok: true, removed, summary: allowanceSummary(child) });
  });

  app.get('/api/allowance/summary', (req, res) => {
    const child = childMap[req.query && req.query.child];
    if (!child) return res.status(400).json({ error: 'invalid_child' });
    return res.json(allowanceSummary(child));
  });

  // 매분 확인 (서버가 잠들어 있으면 그 시간에 못 보낼 수 있습니다 — Render 무료 플랜 한계).
  setInterval(tick, 30 * 1000);
  const legacy = legacySettings(store.schedule);
  console.log(`push: 알림 요일 ${legacy.weekdays.join(',') || '없음'} 대표 시간 ${legacy.time}, 토스 등록 ${store.keys.length}명, 웹 구독 ${store.subscriptions.length}대, 기록 ${store.records.length}개, 저장소 ${REMOTE_ENABLED ? '원격(구글 드라이브)' : '파일'}`);
}

module.exports = { registerPushRoutes };
