'use strict';
// 오늘숙제 공개 채점 — 프론트엔드
// 기록은 브라우저 localStorage에만 저장합니다. 서버는 무상태입니다.
// 채점 결과는 틀린 번호만 보여줍니다. 힌트/정답은 UI에도, API 응답에도 없습니다.
const $ = (id) => document.getElementById(id);
let selectedChild = localStorage.getItem('oh-child') || 'grade3';
let lastWrong = []; // 다시 풀기용: 마지막 틀린 번호들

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
    li.textContent = `${when} · ${item.subject} · ${item.total}문제 중 ${item.total - item.wrongNumbers.length}문제 맞았어요` +
      (item.wrongNumbers.length ? ` · 틀린 번호: ${item.wrongNumbers.join(', ')}번` : ' · 다 맞았어요!');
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

$('photo').addEventListener('change', (e) => {
  const file = e.target.files[0];
  const prev = $('preview');
  if (!file) { prev.hidden = true; return; }
  prev.src = URL.createObjectURL(file);
  prev.hidden = false;
  $('error').textContent = '';
});

$('gradeBtn').addEventListener('click', async () => {
  const file = $('photo').files[0];
  if (!file) { $('error').textContent = '숙제 사진을 먼저 올려주세요.'; return; }
  if (file.size > 5 * 1024 * 1024) { $('error').textContent = '사진이 너무 커요. 5MB 이하로 올려주세요.'; return; }
  $('error').textContent = '';
  $('loading').hidden = false;
  $('gradeBtn').disabled = true;
  try {
    const fd = new FormData();
    fd.append('photo', file);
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
    // 결과 화면: 틀린 번호만 큰 빨간 동그라미로. 힌트/정답 없음.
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
    $('resultNote').textContent = wrong.length
      ? `${wrong.join(', ')}번만 다시 풀어보세요.`
      : '오늘 숙제 끝!';
    const thumb = await makeThumb(file);
    const list = loadHistory();
    list.unshift({ at: Date.now(), subject: $('subject').value, total, wrongNumbers: wrong, thumb });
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

$('redoBtn').addEventListener('click', () => {
  $('photo').value = '';
  $('preview').hidden = true;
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
