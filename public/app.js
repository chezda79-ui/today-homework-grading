'use strict';
// 오늘숙제 공개 채점 — 프론트엔드 (아이 쪽 웹앱/PWA)
// 기록은 브라우저 localStorage와 서버(/api/records)에 함께 저장합니다.
// 서버 기록은 엄마가 밤/밖/일터에서 확인할 수 있게 하기 위해서입니다.
// 채점 결과는 틀린 번호와, 그 번호에 대해 아이가 쓴 답으로 인식한 것만 보여줍니다.
// 힌트/정답/풀이는 UI에도, API 응답에도 없습니다.
const $ = (id) => document.getElementById(id);
let selectedChild = localStorage.getItem('oh-child') || 'grade3';
let lastWrong = []; // 다시 풀기용: 마지막 틀린 번호들
const MAX_PHOTOS = 10;
let selectedFiles = []; // 갤러리/카메라에서 고른 사진들 (여러 번 나눠 골라도 쌓입니다)
let previewUrls = [];
let lastResult = null; // 토스 앱으로 보낼 마지막 채점 결과
const compressedCache = new Map(); // 고른 직후 미리 줄여 두는 사진 캐시

// 토스 미니앱 딥링크. Apps in Toss SDK 문서 기준 intoss:// 스킴을 씁니다.
// 결과는 r 파라미터에 base64url(JSON)으로 담아 보냅니다(힌트/정답 없음).
const TOSS_DEEP_LINK = 'intoss://today-homework';

function loadNames() {
  try {
    const names = JSON.parse(localStorage.getItem('oh-names') || '{}');
    if (names.grade3) $('name-grade3').textContent = names.grade3;
    if (names.grade6) $('name-grade6').textContent = names.grade6;
  } catch { /* ignore */ }
}
function selectChild(id) {
  selectedChild = id;
  localStorage.setItem('oh-child', id);
  document.querySelectorAll('.child-card').forEach((el) => el.classList.toggle('selected', el.dataset.child === id));
  renderHistory();
}
function historyKey() { return `oh-history-${selectedChild}`; }
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(historyKey()) || '[]'); } catch { return []; }
}
function saveHistory(list) { localStorage.setItem(historyKey(), JSON.stringify(list.slice(0, 30))); }
function renderHistory() {
  const list = loadHistory();
  const ul = $('historyList');
  ul.innerHTML = '';
  if (!list.length) { ul.innerHTML = '<li>아직 기록이 없어요.</li>'; return; }
  for (const item of list) {
    const li = document.createElement('li');
    const when = new Date(item.at).toLocaleString('ko-KR');
    li.textContent = `${when} · ${item.subject}${item.photoCount ? ` · 사진 ${item.photoCount}장` : ''} · ${item.total}문제 중 ${item.total - item.wrongNumbers.length}문제 맞았어요` +
      (item.wrongNumbers.length ? ` · 틀린 번호: ${item.wrongNumbers.join(', ')}번` : ' · 다 맞았어요!');
    if (item.recognized && typeof item.recognized === 'object') {
      for (const n of item.wrongNumbers) {
        const value = item.recognized[String(n)];
        if (typeof value !== 'string' || !value) continue;
        const line = document.createElement('div');
        line.className = 'recognized-line';
        line.textContent = `${n}번 인식한 답: ${value.slice(0, 60)} — 틀렸음`;
        li.appendChild(line);
      }
    }
    if (item.thumb) {
      const img = document.createElement('img');
      img.src = item.thumb; img.alt = '숙제 사진';
      li.appendChild(img);
    }
    ul.appendChild(li);
  }
  const last = list[0];
  if (last && last.wrongNumbers.length) {
    $('status-' + selectedChild).textContent = `${last.wrongNumbers.join(', ')}번 다시 풀기`;
    $('focusLine').hidden = false;
    $('focusLine').textContent = `지난번에 틀린 번호: ${last.wrongNumbers.join(', ')}번 — 다시 풀고 사진을 올리면 그 번호만 다시 채점해요.`;
    lastWrong = last.wrongNumbers;
  } else {
    $('status-' + selectedChild).textContent = last ? '오늘 완료!' : '숙제 시작';
    $('focusLine').hidden = true;
    lastWrong = [];
  }
}

async function checkHealth() {
  try {
    const r = await fetch('/api/health');
    const d = await r.json();
    $('setupNotice').hidden = Boolean(d.gradingReady);
  } catch { $('setupNotice').hidden = false; }
}

// 업로드 전에 사진을 줄입니다. 휴대폰 사진은 한 장에 몇 MB씩이라
// 그대로 올리면 오래 걸려요. 한 장만 올릴 때는 손글씨(특히 π 같은
// 작은 기호)를 또렷하게 읽도록 긴 쪽 2048px로, 여러 장일 때는
// 페이지마다 따로 채점하므로 1600px로 줄여 전체 용량과 시간을 줄입니다.
const JPEG_QUALITY = 0.82;

async function compressImage(file, maxSide) {
  try {
    let bitmap;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
    } else {
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
        img.src = url;
      });
    }
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    if (!srcW || !srcH) throw new Error('no size');
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(srcW * scale));
    canvas.height = Math.max(1, Math.round(srcH * scale));
    const ctx = canvas.getContext('2d');
    // JPEG는 투명도가 없어서 배경을 흰색으로 채웁니다.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (typeof bitmap.close === 'function') bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) throw new Error('encode failed');
    // 줄인 파일이 원본보다 크면(작은 사진 등) 원본을 그대로 씁니다.
    if (blob.size >= file.size && file.size <= 5 * 1024 * 1024) return file;
    const name = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() });
  } catch {
    // HEIC처럼 브라우저가 못 여는 사진은 원본 그대로 올립니다.
    return file;
  }
}

function makeThumb(file) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      const scale = Math.min(1, 320 / img.width);
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => resolve('');
    img.src = URL.createObjectURL(file);
  });
}

function renderPreviews() {
  previewUrls.forEach((url) => URL.revokeObjectURL(url));
  previewUrls = [];
  const list = $('previewList');
  list.innerHTML = '';
  selectedFiles.forEach((file, index) => {
    const url = URL.createObjectURL(file);
    previewUrls.push(url);
    const box = document.createElement('div');
    box.className = 'preview-item';
    const img = document.createElement('img');
    img.src = url;
    img.alt = `선택한 숙제 사진 ${index + 1}`;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'preview-remove';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', `${index + 1}번째 사진 지우기`);
    removeBtn.addEventListener('click', () => {
      selectedFiles.splice(index, 1);
      $('error').textContent = '';
      renderPreviews();
    });
    box.appendChild(img);
    box.appendChild(removeBtn);
    list.appendChild(box);
  });
  const count = $('photoCount');
  count.hidden = !selectedFiles.length;
  count.textContent = selectedFiles.length ? `사진 ${selectedFiles.length}장 선택했어요.` : '';
}

function clearSelectedPhotos() {
  selectedFiles = [];
  $('photo').value = '';
  renderPreviews();
}

$('photo').addEventListener('change', (e) => {
  const picked = [...e.target.files];
  // 같은 사진을 다시 골라도 중복으로 쌓이지 않게 합니다.
  for (const file of picked) {
    const dup = selectedFiles.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified);
    if (!dup) selectedFiles.push(file);
  }
  if (selectedFiles.length > MAX_PHOTOS) {
    selectedFiles = selectedFiles.slice(0, MAX_PHOTOS);
    $('error').textContent = `사진은 한 번에 ${MAX_PHOTOS}장까지 올릴 수 있어요.`;
  } else {
    $('error').textContent = '';
  }
  // 다음에 또 고를 수 있게 입력값을 비웁니다. 고른 사진은 selectedFiles에 남아 있어요.
  e.target.value = '';
  renderPreviews();
  // 채점 버튼을 누르기 전에 미리 줄여 두고, 서버도 깨워 둡니다.
  // (무료 서버는 쉬고 있으면 첫 응답이 오래 걸려요.)
  checkHealth();
  for (const file of selectedFiles) {
    if (!compressedCache.has(file)) {
      compressedCache.set(file, compressImage(file, selectedFiles.length > 1 ? 1600 : 2048));
    }
  }
});

$('gradeBtn').addEventListener('click', async () => {
  const files = selectedFiles.slice();
  if (!files.length) { $('error').textContent = '숙제 사진을 먼저 올려주세요.'; return; }
  $('error').textContent = '';
  $('loading').hidden = false;
  $('gradeBtn').disabled = true;
  try {
    // 먼저 사진을 줄여서 올립니다. 큰 사진도 줄이면 5MB 안에 들어와요.
    $('loading').textContent = '사진을 줄이는 중이에요…';
    const maxSide = files.length > 1 ? 1600 : 2048;
    const uploadFiles = await Promise.all(files.map((file) => compressedCache.get(file) || compressImage(file, maxSide)));
    if (uploadFiles.some((file) => file.size > 5 * 1024 * 1024)) {
      $('error').textContent = '사진이 너무 커요. 한 장에 5MB 이하로 올려주세요.';
      return;
    }
    $('loading').textContent = '채점 중이에요…';
    const fd = new FormData();
    uploadFiles.forEach((file) => fd.append('photo', file));
    fd.append('subject', $('subject').value);
    fd.append('focusNumbers', JSON.stringify(lastWrong));
    const r = await fetch('/api/grade', { method: 'POST', body: fd });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      $('error').textContent = d.message || '채점하는 중에 문제가 생겼어요. 다시 시도해 주세요.';
      return;
    }
    const total = d.total;
    const wrong = Array.isArray(d.wrongNumbers) ? d.wrongNumbers : [];
    // recognized: 틀린 번호에 대해 아이가 쓴 답으로 인식한 것만 (없어도 동작).
    const recognized = {};
    if (d.recognized && typeof d.recognized === 'object' && !Array.isArray(d.recognized)) {
      for (const n of wrong) {
        const value = d.recognized[String(n)];
        if (typeof value === 'string' && value.trim()) recognized[String(n)] = value.trim().slice(0, 60);
      }
    }
    // 결과 화면: 틀린 번호는 큰 빨간 동그라미로, 아래에 인식한 답만. 힌트/정답 없음.
    $('result').hidden = false;
    $('resultTitle').textContent = wrong.length
      ? `${total}문제 중 ${total - wrong.length}문제 맞았어요`
      : '다 맞았어요!';
    const circles = $('wrongCircles');
    circles.innerHTML = '';
    for (const n of wrong) {
      const s = document.createElement('span');
      s.className = 'circle';
      s.textContent = n;
      circles.appendChild(s);
    }
    const recognizedList = $('recognizedList');
    if (recognizedList) {
      recognizedList.innerHTML = '';
      for (const n of wrong) {
        if (!recognized[String(n)]) continue;
        const li = document.createElement('li');
        li.textContent = `${n}번 인식한 답: ${recognized[String(n)]} — 틀렸음`;
        recognizedList.appendChild(li);
      }
    }
    $('resultNote').textContent = wrong.length
      ? `${wrong.join(', ')}번만 다시 풀어보세요.`
      : '오늘 숙제 끝!';
    lastResult = {
      v: 1,
      date: new Date().toLocaleDateString('en-CA'),
      at: Date.now(),
      subject: $('subject').value,
      child: selectedChild,
      total,
      wrongNumbers: wrong,
      recognized,
    };
    // 엄마가 확인할 수 있게 채점 결과를 서버에도 기록합니다.
    // 틀린 번호와 인식한 답만 보내고, 힌트/정답은 없습니다. 실패해도 채점 결과 표시는 막지 않습니다.
    fetch('/api/records', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lastResult),
    }).catch(() => {});
    const thumb = await makeThumb(files[0]);
    const list = loadHistory();
    list.unshift({ at: Date.now(), subject: $('subject').value, total, wrongNumbers: wrong, recognized, thumb, photoCount: files.length });
    saveHistory(list);
    lastWrong = wrong;
    renderHistory();
    $('result').scrollIntoView({ behavior: 'smooth' });
  } catch {
    $('error').textContent = '채점하는 중에 문제가 생겼어요. 다시 시도해 주세요.';
  } finally {
    $('loading').hidden = true;
    $('gradeBtn').disabled = false;
  }
});

$('tossBtn').addEventListener('click', () => {
  if (!lastResult) return;
  const json = JSON.stringify(lastResult);
  const encoded = btoa(unescape(encodeURIComponent(json)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  window.location.href = `${TOSS_DEEP_LINK}?r=${encoded}`;
});

$('redoBtn').addEventListener('click', () => {
  clearSelectedPhotos();
  $('result').hidden = true;
  $('error').textContent = '';
  document.querySelector('.grade-box').scrollIntoView({ behavior: 'smooth' });
});

$('renameBtn').addEventListener('click', () => {
  const name = $('renameInput').value.trim();
  if (!name) return;
  const names = {};
  try { Object.assign(names, JSON.parse(localStorage.getItem('oh-names') || '{}')); } catch { /* ignore */ }
  names[selectedChild] = name;
  localStorage.setItem('oh-names', JSON.stringify(names));
  loadNames();
  $('renameInput').value = '';
});

$('clearHistory').addEventListener('click', () => {
  localStorage.removeItem(historyKey());
  lastWrong = [];
  renderHistory();
});

document.querySelectorAll('.child-card').forEach((el) => el.addEventListener('click', () => selectChild(el.dataset.child)));

loadNames();
selectChild(selectedChild);
checkHealth();


// 요일별 알림 시간 설정 (바꾸면 바로 적용돼요)
// 요일 번호는 JS getDay 기준: 0=일, 1=월, ..., 6=토. null이면 그 요일 알림 없음.
const DAY_LABELS = [
  { day: 1, label: '월요일' },
  { day: 2, label: '화요일' },
  { day: 3, label: '수요일' },
  { day: 4, label: '목요일' },
  { day: 5, label: '금요일' },
  { day: 6, label: '토요일' },
  { day: 0, label: '일요일' },
];

function renderScheduleRows(schedule) {
  const container = $('scheduleRows');
  container.innerHTML = '';
  for (const { day, label } of DAY_LABELS) {
    const time = schedule && schedule[day] ? schedule[day] : null;
    const row = document.createElement('div');
    row.className = 'schedule-row';

    const name = document.createElement('span');
    name.className = 'schedule-day';
    name.textContent = label;

    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'schedule-toggle';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = `schedule-on-${day}`;
    toggle.checked = Boolean(time);
    toggleLabel.appendChild(toggle);
    toggleLabel.appendChild(document.createTextNode(' 알림'));

    const input = document.createElement('input');
    input.type = 'time';
    input.id = `schedule-time-${day}`;
    input.value = time || '20:00';
    input.disabled = !time;
    toggle.addEventListener('change', () => { input.disabled = !toggle.checked; });

    row.appendChild(name);
    row.appendChild(toggleLabel);
    row.appendChild(input);
    container.appendChild(row);
  }
}

async function loadPushSettings() {
  // 기본값(평일 20:00)으로 먼저 그려 두고, 서버 값으로 바꿉니다.
  renderScheduleRows({ 1: '20:00', 2: '20:00', 3: '20:00', 4: '20:00', 5: '20:00', 6: null, 0: null });
  try {
    const res = await fetch('/api/push/settings');
    if (!res.ok) return;
    const data = await res.json();
    if (data.schedule) {
      renderScheduleRows(data.schedule);
    } else if (data.time) {
      // 옛 서버 형식 호환
      const schedule = { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null };
      for (const day of data.weekdays || [1, 2, 3, 4, 5]) schedule[day] = data.time;
      renderScheduleRows(schedule);
    }
  } catch { /* 설정 조회 실패 시 기본값 유지 */ }
}

$('pushTimeBtn').addEventListener('click', async () => {
  const schedule = {};
  for (const { day } of DAY_LABELS) {
    const on = $(`schedule-on-${day}`).checked;
    const time = $(`schedule-time-${day}`).value;
    schedule[day] = on && time ? time : null;
  }
  try {
    const res = await fetch('/api/push/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule }),
    });
    if (!res.ok) throw new Error('save failed');
    const parts = DAY_LABELS
      .filter(({ day }) => schedule[day])
      .map(({ day, label }) => `${label.slice(0, 1)} ${schedule[day]}`);
    $('pushTimeMsg').textContent = parts.length
      ? `저장했어요. ${parts.join(', ')}에 알림이 가요.`
      : '저장했어요. 모든 요일 알림을 껐어요.';
  } catch {
    $('pushTimeMsg').textContent = '저장하지 못했어요. 다시 시도해 주세요.';
  }
});

loadPushSettings();

// 아이 기기 웹 푸시 알림 (PWA)
// 홈 화면에 추가한 뒤 열어야 알림이 되는 기기(아이폰 등)가 있어 안내 문구를 함께 둡니다.
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    return await navigator.serviceWorker.register('/sw.js');
  } catch {
    return null;
  }
}

async function refreshPushEnableState() {
  const msg = $('pushEnableMsg');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    msg.textContent = '이 브라우저에서는 알림을 쓸 수 없어요. 홈 화면에 추가한 뒤 그 아이콘으로 열어보세요.';
    $('pushEnableBtn').disabled = true;
    return;
  }
  if (Notification.permission === 'denied') {
    msg.textContent = '알림이 차단돼 있어요. 기기 설정에서 이 앱의 알림을 허용해 주세요.';
    return;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = registration ? await registration.pushManager.getSubscription() : null;
    if (subscription) {
      msg.textContent = '이 기기는 알림이 켜져 있어요.';
      $('pushEnableBtn').textContent = '알림 다시 등록하기';
    }
  } catch { /* 상태 확인 실패 시 버튼은 그대로 둡니다 */ }
}

$('pushEnableBtn').addEventListener('click', async () => {
  const msg = $('pushEnableMsg');
  const btn = $('pushEnableBtn');
  btn.disabled = true;
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      msg.textContent = '이 브라우저에서는 알림을 쓸 수 없어요. 홈 화면에 추가한 뒤 그 아이콘으로 열어보세요.';
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      msg.textContent = '알림을 허용해야 정해진 시간에 알려줄 수 있어요.';
      return;
    }
    const registration = await registerServiceWorker();
    if (!registration) {
      msg.textContent = '알림 준비에 실패했어요. 다시 시도해 주세요.';
      return;
    }
    await navigator.serviceWorker.ready;
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) throw new Error('vapid fetch failed');
    const { publicKey } = await keyRes.json();
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: subscription.toJSON(), child: selectedChild }),
    });
    if (!res.ok) throw new Error('subscribe save failed');
    msg.textContent = '알림을 켰어요. 정해진 시간에 알려줄게요.';
    btn.textContent = '알림 다시 등록하기';
  } catch {
    msg.textContent = '알림을 켜지 못했어요. 홈 화면에 추가한 아이콘으로 열었는지 확인하고 다시 시도해 주세요.';
  } finally {
    btn.disabled = false;
  }
});

registerServiceWorker().then(refreshPushEnableState);
