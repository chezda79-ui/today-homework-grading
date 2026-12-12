'use strict';
/**
 * 오늘숙제 서버 발송 푸시 (토스 스마트메시지 직접 API 발송)
 *
 * - 미니앱이 동의 후 익명 사용자 키(anonKey)를 POST /api/push/register 로 등록합니다.
 * - 알림 시간/요일은 GET/POST /api/push/settings 로 언제든 바꿀 수 있습니다.
 *   (토스 정기 발송과 달리 시간 변경에 재검수가 필요 없습니다.)
 * - 스케줄러가 매분(Asia/Seoul) 확인해 설정 시간에 등록된 모든 키로 푸시를 보냅니다.
 *
 * 발송 API (앱인토스 개발자 커뮤니티에서 확인, 2026-11 기준 x-anon-key 발송 가능):
 *   POST https://apps-in-toss-api.toss.im/api-partner/v1/apps-in-toss/messenger/send-message
 *   Headers: x-anon-key: <getAnonymousKey().hash>, Content-Type: application/json
 *   Body: { "templateSetCode": "today-homework-homework_reminder", "context": {} }
 *   서버 간 통신에는 mTLS 인증서가 필요합니다.
 *
 * 환경변수:
 *   TOSS_MTLS_CERT / TOSS_MTLS_KEY  PEM 문자열 (Render 환경변수에 \n 이스케이프 형태로 넣어도 됩니다)
 *   TOSS_PUSH_TEMPLATE_CODE          기본값 today-homework-homework_reminder
 *   PUSH_STORE_PATH                  저장 파일 경로 (기본: ./push-store.json)
 *
 * 주의: Render 무료 플랜 파일시스템은 재배포/재시작 시 초기화됩니다.
 * 등록 키와 설정이 사라지면 미니앱을 다시 열 때 재등록되고, 시간은 기본값으로 돌아갑니다.
 * 영구 저장이 필요해지면 이 모듈의 load/save만 DB(예: Render Postgres/외부 KV)로 교체하세요.
 */
const fs = require('fs');
const https = require('https');
const path = require('path');

const STORE_PATH = process.env.PUSH_STORE_PATH || path.join(__dirname, 'push-store.json');
const TEMPLATE_CODE = process.env.TOSS_PUSH_TEMPLATE_CODE || 'today-homework-homework_reminder';
const MAX_KEYS = 20; // 가족용이라 넉넉히 제한
const DEFAULT_SETTINGS = { time: '20:00', weekdays: [1, 2, 3, 4, 5] }; // 월~금, JS getDay 기준

let store = { keys: [], settings: { ...DEFAULT_SETTINGS }, lastSentDate: '' };

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    if (Array.isArray(raw.keys)) store.keys = raw.keys.filter((k) => typeof k === 'string').slice(-MAX_KEYS);
    if (raw.settings) store.settings = sanitizeSettings(raw.settings) || { ...DEFAULT_SETTINGS };
    if (typeof raw.lastSentDate === 'string') store.lastSentDate = raw.lastSentDate;
  } catch { /* 파일이 없거나 깨졌으면 기본값으로 시작 */ }
}

function save() {
  try {
    fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
  } catch (err) {
    console.error('push store save failed', err && err.message);
  }
}

function sanitizeSettings(input) {
  if (!input || typeof input !== 'object') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(input.time || ''));
  if (!m) return null;
  let weekdays = Array.isArray(input.weekdays)
    ? [...new Set(input.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : [...DEFAULT_SETTINGS.weekdays];
  if (!weekdays.length) weekdays = [...DEFAULT_SETTINGS.weekdays];
  return { time: `${m[1]}:${m[2]}`, weekdays };
}

function pemFromEnv(value) {
  if (!value) return null;
  const pem = value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
  return pem.includes('-----BEGIN') ? pem : null;
}

let warnedNoCert = false;

/** 등록된 anonKey 하나에 푸시를 보냅니다. 키/인증서 값은 로그에 남기지 않습니다. */
function sendPushTo(anonKey) {
  const cert = pemFromEnv(process.env.TOSS_MTLS_CERT);
  const key = pemFromEnv(process.env.TOSS_MTLS_KEY);
  if (!cert || !key) {
    if (!warnedNoCert) {
      warnedNoCert = true;
      console.log('push: TOSS_MTLS_CERT/TOSS_MTLS_KEY가 없어 발송을 건너뜁니다.');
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

function tick() {
  const now = seoulNow();
  const { time, weekdays } = store.settings;
  if (now.time !== time || !weekdays.includes(now.weekday)) return;
  if (store.lastSentDate === now.date) return; // 하루 한 번만
  store.lastSentDate = now.date;
  save();
  console.log(`push: ${now.date} ${now.time} 알림 발송 시작, 대상 ${store.keys.length}명`);
  void sendToAll();
}

function registerPushRoutes(app) {
  load();

  // 미니앱(토스 웹뷰)에서 등록 요청이 오므로 CORS를 허용합니다.
  app.use('/api/push', (req, res, next) => {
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
    res.json({ ...store.settings, registered: store.keys.length });
  });

  app.post('/api/push/settings', (req, res) => {
    const settings = sanitizeSettings(req.body);
    if (!settings) {
      return res.status(400).json({ error: 'invalid_settings', message: '시간은 HH:MM 형식으로 입력해 주세요.' });
    }
    store.settings = settings;
    save();
    return res.json({ ok: true, ...store.settings });
  });

  // 매분 확인 (서버가 잠들어 있으면 그 시간에 못 보낼 수 있습니다 — Render 무료 플랜 한계).
  setInterval(tick, 30 * 1000);
  console.log(`push: 알림 설정 ${store.settings.time}, 요일 ${store.settings.weekdays.join(',')}, 등록 ${store.keys.length}명, 템플릿 ${TEMPLATE_CODE}`);
}

module.exports = { registerPushRoutes };
