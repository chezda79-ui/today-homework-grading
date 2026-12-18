'use strict';
/**
 * 오늘숙제 공개 채점 서버
 * - 숙제 사진 여러 장(최대 10장)을 받아 Gemini 비전으로 채점합니다.
 *   여러 장이면 페이지별로 나눠 병렬로 채점해 전체 대기 시간을 줄입니다
 *   (다시 풀기 focusNumbers 채점은 번호 의미를 지키려고 한 번에 채점).
 *   사진 1장만 올려도 됩니다(기존 방식과 호환).
 * - 응답은 { total, wrongNumbers, recognized } 만 반환합니다.
 *   recognized는 틀린 번호에 대해 아이가 쓴 답을 그대로 옮긴 것입니다(오인식 확인용).
 *   힌트/정답/풀이는 절대 반환하지 않습니다.
 * - API 키는 환경변수 GEMINI_API_KEY 로만 읽습니다. 코드에 키를 넣지 마세요.
 * - 채점 기록은 웹앱이 /api/records 로 보내 서버에 저장합니다(엄마 확인용).
 *   요일별 알림 시간, 아이 기기 웹 푸시 구독, 기록 저장은 push.js 참고.
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const { registerPushRoutes } = require('./push');

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
// gemini-2.0-flash는 2026-06-01 종료됐습니다. 기본값은 공식 문서 기준 안정 모델 gemini-3.8-flash입니다.
// (2026-12-11 https://ai.google.dev/gemini-api/docs/models 확인)

const MAX_PHOTOS = 10;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: MAX_PHOTOS }, // 장당 5MB, 최대 10장
  fileFilter: (_req, file, cb) => {
    // 갤러리에서 고른 아이폰 사진(HEIC/HEIF)도 받을 수 있게 포함합니다.
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.mimetype);
    cb(ok ? null : new Error('UNSUPPORTED_TYPE'), ok);
  },
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '1mb' }));

function gradingReady() {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
}

// 서버 발송 푸시: 등록/시간 설정/스케줄러 (push.js 참고)
registerPushRoutes(app);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, gradingReady: gradingReady(), model: GEMINI_MODEL });
});

function buildPrompt({ subject, focusNumbers, pageCount, precise }) {
  const pages = Number.isInteger(pageCount) && pageCount > 0 ? pageCount : 1;
  const focus = Array.isArray(focusNumbers) && focusNumbers.length
    ? `다시 풀고 다시 올린 사진입니다. 이번에는 ${focusNumbers.join(', ')} 문제만 채점하세요. 다른 문제는 채점하지 마세요. total은 채점한 그 문제들의 수입니다.`
    : `첨부된 숙제 사진 ${pages}장에 있는 모든 번호 문제를 빠짐없이 채점하세요.`;
  return [
    '당신은 초등학교 숙제 채점기입니다. 사진을 보고 문제를 채점하세요.',
    `과목: ${subject || '기타'}. 사진은 총 ${pages}장입니다. ${focus}`,
    precise ? '정밀 재채점입니다. 처음 채점이 틀렸을 수 있으니 더 천천히, 더 꼼꼼히 확인하세요. 지워진 답과 계산 과정은 최종 답이 아닙니다. 네모로 표시했거나 마지막에 쓴 답을 최종 답으로 보세요. 작은 문제마다 따로 확인하고, 틀린 문제마다 인식한 답을 반드시 적으세요.' : '',
    '규칙:',
    '1. 모든 사진의 모든 페이지를 순서대로 확인하세요. 어느 페이지도 건너뛰지 마세요. 판단하기 전에, 보이는 번호 문제마다 아이가 쓴 답을 사진에서 읽은 그대로 먼저 옮겨 적어 확인한 뒤 그 옮긴 답으로 맞았는지 틀렸는지 판단하세요.',
    '2. total은 모든 사진에 있는 채점 대상 문제 수의 합계입니다. 한 문제 안에 (1), (2), (3) 같은 작은 문제가 있으면 작은 문제 하나하나를 따로 세고 따로 채점하세요. 예를 들어 28번, 29-(1), 29-(2), 29-(3), 30-(1), 30-(2)는 total이 6입니다. wrongNumbers는 틀린 문제의 이름 목록이며, 작은 문제는 "29-(1)"처럼 문자열로, 작은 문제가 없는 문제는 "28"처럼 문자열로 적으세요.',
    '3. 수학적으로 같은 값이면 표현의 순서나 형태가 달라도 맞은 것으로 처리하세요. 예를 들어 항의 순서가 바뀐 식, 약분하기 전과 후의 같은 값, π를 쓴 식과 같은 값의 다른 표기는 틀린 것이 아닙니다.',
    '4. 답이 비어 있거나 읽을 수 없는 문제는 틀린 것으로 처리하세요. 손글씨가 애매하면 문제 지문과 답이 적힌 위치를 다시 확인한 뒤 판단하세요.',
    '5. 틀린 문제마다 빠짐없이, 아이가 쓴 답을 사진에서 읽은 그대로 recognized에 옮겨 적으세요. wrongNumbers에 있는 이름은 recognized에도 반드시 똑같이 있어야 합니다. 하나라도 빠지면 안 됩니다. 고치거나 계산하거나 정답으로 바꾸지 마세요. 맞은 문제의 답은 적지 마세요.',
    '6. 틀린 문제의 답이 비어 있으면 recognized 값은 "빈칸", 글씨를 읽을 수 없으면 "읽을 수 없음"으로 하세요.',
    '7. 정답, 풀이, 힌트, 설명을 절대로 출력하지 마세요. recognized에는 아이가 쓴 답의 옮겨 적기만 넣으세요.',
    '8. 출력은 JSON만 하세요. 다른 글자는 한 글자도 쓰지 마세요.',
    '9. 사진이 숙제가 아니거나 너무 흐려서 읽을 수 없으면 {"unreadable": true} 만 출력하세요.',
    '출력 형식: {"total": 전체 문제 수, "wrongNumbers": ["틀린 문제 이름들"], "recognized": {"틀린 문제 이름": "아이가 쓴 답 그대로"}}',
    '예: {"total": 6, "wrongNumbers": ["29-(2)"], "recognized": {"29-(2)": "12π"}} — 전부 맞으면 wrongNumbers는 빈 배열이고 recognized는 빈 객체입니다.',
  ].join('\n');
}

function extractJson(text) {
  if (!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// recognized는 틀린 번호에 대한 아이 답의 옮겨 적기만 허용합니다.
// 문자열만, 길이 제한, 틀린 번호에 속한 것만 남깁니다.
function sanitizeRecognized(raw, wrongNumbers) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const n of wrongNumbers) {
    const value = raw[String(n)];
    if (typeof value !== 'string') continue;
    const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (cleaned) out[String(n)] = cleaned;
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Gemini가 503(과부하)/429(요청 제한)를 주거나 네트워크 타임아웃이 나면
// 잠시 쉬었다가 자동으로 다시 시도합니다. 총 3번까지 시도하고,
// 그래도 실패하면 마지막 응답/에러를 그대로 돌려줘 호출부가 502를 반환합니다.
async function callGeminiWithRetry(url, requestBody) {
  const delaysMs = [2000, 5000]; // 1차 실패 후 2초, 2차 실패 후 5초 대기
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const apiRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: requestBody,
      });

      const retryable = apiRes.status === 503 || apiRes.status === 429;
      if (!retryable || attempt === 3) {
        return apiRes;
      }

      const detail = await apiRes.text().catch(() => '');
      console.error('Gemini error', apiRes.status, detail.slice(0, 500), `(attempt ${attempt}/3, retrying)`);
    } catch (err) {
      // 네트워크 오류/타임아웃(abort)도 재시도 대상입니다.
      lastError = err;
      if (attempt === 3) throw err;
      console.error('Gemini request failed', err && err.message, `(attempt ${attempt}/3, retrying)`);
    } finally {
      clearTimeout(timer);
    }

    await sleep(delaysMs[attempt - 1]);
  }

  // 도달할 수 없는 경로지만, 안전하게 마지막 에러를 던집니다.
  throw lastError || new Error('Gemini request failed');
}

app.post('/api/grade', upload.array('photo', MAX_PHOTOS), async (req, res) => {
  if (!gradingReady()) {
    return res.status(503).json({
      error: 'API key not configured',
      message: '채점 서버에 Gemini API 키가 아직 설정되지 않았어요. 관리자에게 문의해 주세요.',
    });
  }
  const files = Array.isArray(req.files) ? req.files : [];
  if (!files.length) {
    return res.status(400).json({ error: 'no_photo', message: '숙제 사진이 없어요. 사진을 찍거나 갤러리에서 골라 올려주세요.' });
  }

  let focusNumbers = [];
  try {
    const raw = req.body.focusNumbers;
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) focusNumbers = parsed.map(String).filter((n) => /^\d+(-\(\d+\))?$/.test(n));
    }
  } catch { focusNumbers = []; }

  const subject = String(req.body.subject || '기타').slice(0, 20);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;

  // 사진 묶음 하나를 Gemini 한 번으로 채점합니다.
  async function gradeBatch(batchFiles) {
    const prompt = buildPrompt({ subject, focusNumbers, pageCount: batchFiles.length, precise: req.body.precise === '1' });
    const requestBody = JSON.stringify({
      contents: [{
        parts: [
          { text: prompt },
          ...batchFiles.map((file) => ({
            inline_data: { mime_type: file.mimetype, data: file.buffer.toString('base64') },
          })),
        ],
      }],
      // JSON만 받으면 파싱 실패 재시도가 줄고, 출력 토큰 상한을 낮추면 응답이 빨라집니다.
      generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: 'application/json' },
    });
    const apiRes = await callGeminiWithRetry(url, requestBody);
    if (!apiRes.ok) {
      const detail = await apiRes.text().catch(() => '');
      console.error('Gemini error', apiRes.status, detail.slice(0, 500));
      const err = new Error('grading_failed');
      err.status = 502;
      err.messageKo = '채점하는 중에 문제가 생겼어요. 잠시 뒤 다시 올려주세요.';
      throw err;
    }
    const data = await apiRes.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
    const parsed = extractJson(text);
    if (!parsed) {
      const err = new Error('grading_failed');
      err.status = 502;
      err.messageKo = '채점 결과를 읽지 못했어요. 다시 찍어 올려주세요.';
      throw err;
    }
    if (parsed.unreadable) {
      const err = new Error('unreadable');
      err.status = 422;
      err.messageKo = '사진을 읽지 못했어요. 다시 찍어 올려주세요.';
      throw err;
    }
    const total = Number(parsed.total);
    if (!Number.isInteger(total) || total <= 0) {
      const err = new Error('unreadable');
      err.status = 422;
      err.messageKo = '사진을 읽지 못했어요. 다시 찍어 올려주세요.';
      throw err;
    }
    // 문제 번호가 1부터 시작하지 않을 수 있습니다(예: 9~16번, 전체 8문제).
    // 그래서 total을 상한으로 쓰지 않습니다. 다시 푼 사진이면 focusNumbers에
    // 있는 번호만 남깁니다.
    const focusSet = focusNumbers.length ? new Set(focusNumbers) : null;
    const labelKey = (n) => { const m = String(n).match(/^(\d+)(?:\((\d+)\))?$/); return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0]; };
    const wrongNumbers = [...new Set((Array.isArray(parsed.wrongNumbers) ? parsed.wrongNumbers : []).map(String))]
      .filter((n) => /^\d+(-\(\d+\))?$/.test(n) && (!focusSet || focusSet.has(n)))
      .sort((a, b) => labelKey(a)[0] - labelKey(b)[0] || labelKey(a)[1] - labelKey(b)[1]);
    return { total, wrongNumbers, recognized: sanitizeRecognized(parsed.recognized, wrongNumbers) };
  }

  try {
    // 속도: 여러 장이면 페이지별로 병렬 채점합니다. 한 번에 다 넣으면
    // 모델이 모든 페이지를 순서대로 읽어 오래 걸리고, 한 장이 막히면
    // 전체가 늦어집니다. 다시 풀기(focusNumbers)는 같은 번호가 여러 장에
    // 나뉠 수 있어 기존처럼 한 번에 채점합니다.
    const batches = focusNumbers.length || files.length === 1
      ? [files]
      : files.map((file) => [file]);
    const parts = await Promise.all(batches.map((batch) => gradeBatch(batch)));
    const total = parts.reduce((sum, part) => sum + part.total, 0);
    const wrong = [...new Set(parts.flatMap((part) => part.wrongNumbers))];
    const recognized = {};
    for (const part of parts) {
      for (const n of wrong) {
        if (!recognized[String(n)] && part.recognized[String(n)]) {
          recognized[String(n)] = part.recognized[String(n)];
        }
      }
    }
    // 힌트/정답/풀이는 이 서버가 절대 만들지도, 돌려주지도 않습니다.
    // recognized는 틀린 번호에 대해 아이가 쓴 답을 옮긴 것만 담습니다.
    return res.json({ total, wrongNumbers: wrong, recognized });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message, message: err.messageKo });
    }
    console.error('Grade error', err && err.message);
    return res.status(502).json({ error: 'grading_failed', message: '채점하는 중에 문제가 생겼어요. 잠시 뒤 다시 올려주세요.' });
  }
});

// multer / 기타 에러 처리
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'file_too_large', message: '사진이 너무 커요. 한 장에 5MB 이하로 올려주세요.' });
  }
  if (err && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE')) {
    return res.status(400).json({ error: 'too_many_photos', message: `사진은 한 번에 ${MAX_PHOTOS}장까지 올릴 수 있어요.` });
  }
  if (err && err.message === 'UNSUPPORTED_TYPE') {
    return res.status(400).json({ error: 'unsupported_type', message: '사진 파일만 올릴 수 있어요.' });
  }
  console.error(err);
  return res.status(500).json({ error: 'server_error', message: '서버에 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.' });
});

app.listen(PORT, () => {
  console.log(`오늘숙제 채점 서버가 ${PORT}번 포트에서 실행 중입니다. gradingReady=${gradingReady()} model=${GEMINI_MODEL}`);
});
