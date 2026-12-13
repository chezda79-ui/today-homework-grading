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
const REMOTE_TIMEOUT_MS = 8000;
const REMOTE_REFRESH_INTERVAL_MS = 60 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// 요일 번호는 JS getDay 기준(0=일 ... 6=토). null이면 그 요일 알림 없음.
function defaultSchedule() {
  return { 0: null, 1: '20:00', 2: '20:00', 3: '20:00', 4: '20:00', 5: '20:00', 6: null };
}

let store = {
  keys: [], // 토스 anonKey (엄마 쪽)
  schedule: defaultSchedule(),
  subscriptions: [], // 아이 기기 웹 푸시 구독
  records: [], // 채점 기록 (최신순)
  vapid: null, // { publicKey, privateKey } — 환경변수가 없을 때 생성해 보관
  lastSentDate: '', // 토스 발송 기록 (하루 한 번)
  lastWebSentDate: '', // 웹 푸시 발송 기록 (하루 한 번)
};

// 원격 저장소 상태
let remoteLoaded = false; // 원격 읽기가 한 번이라도 성공했는지 (성공 전에는 원격에 덮어쓰지 않음)
let dirty = false; // 아직 원격에 쓰지 못한 로컬 변경이 있는지
let localSettingsDirty = false; // 로컬에서 시간 설정을 바꾼 적이 있는지 (첫 병합 시 로컬 우선)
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
  const wrongNumbers = [...new Set((Array.isArray(raw.wrongNumbers) ? raw.wrongNumbers : []).map(Number))]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 100000)
    .sort((a, b) => a - b)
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
  return {
    keys: Array.isArray(keysRaw)
      ? [...new Set(keysRaw.filter((k) => typeof k === 'string' && k))].slice(-MAX_KEYS)
      : [],
    schedule: sanitizeSchedule(raw) || sanitizeSchedule(raw.settings) || defaultSchedule(),
    subscriptions: subscriptions.slice(-MAX_SUBSCRIPTIONS),
    records: records.slice(0, MAX_RECORDS),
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
  app.use(['/api/push', '/api/records'], (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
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

  // 매분 확인 (서버가 잠들어 있으면 그 시간에 못 보낼 수 있습니다 — Render 무료 플랜 한계).
  setInterval(tick, 30 * 1000);
  const legacy = legacySettings(store.schedule);
  console.log(`push: 알림 요일 ${legacy.weekdays.join(',') || '없음'} 대표 시간 ${legacy.time}, 토스 등록 ${store.keys.length}명, 웹 구독 ${store.subscriptions.length}대, 기록 ${store.records.length}개, 저장소 ${REMOTE_ENABLED ? '원격(구글 드라이브)' : '파일'}`);
}

module.exports = { registerPushRoutes };
