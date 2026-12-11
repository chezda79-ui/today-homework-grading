# 오늘숙제 공개 채점 서버

한 페이지 숙제 사진을 올리면 Gemini 비전으로 자동 채점해서 **틀린 문제 번호만** 빨간 동그라미로 보여주는 공개 서버입니다. **힌트와 정답은 어디에도 나오지 않습니다.**

- 아이 카드: 초3 / 초6 (이름 바꿀 수 있음)
- 과목 선택: 수학 / 국어 / 영어 / 과학 / 사회 / 기타
- 한 번에 사진 1장(한 페이지)만 올립니다. 다시 풀고 다시 올리면 지난번 틀린 번호만 다시 채점합니다.
- 기록은 브라우저 localStorage에만 저장됩니다. 서버는 사진을 저장하지 않고, 기록도 저장하지 않습니다.

## 구조

```
public-grading-server/
  server.js          Node.js + Express 서버 (정적 프론트 + /api/grade)
  public/
    index.html       채점 화면
    app.js           아이 선택, 업로드, 기록(localStorage)
    style.css        모바일 우선 스타일
  render.yaml        Render 무료 웹 서비스 설정
  package.json
  .env.example       환경변수 예시 (키 없음)
  README.md          이 파일
```

- `GET /api/health` → `{ ok, gradingReady, model }`
- `POST /api/grade` (multipart, `photo` 1장, 최대 5MB, `subject`, `focusNumbers`)
  - 키가 없으면 `503 { error: "API key not configured" }` — 가짜 채점을 하지 않습니다.
  - 사진이 읽히지 않으면 `422` + "사진을 읽지 못했어요. 다시 찍어 올려주세요."
  - 성공하면 `{ total, wrongNumbers }` 만 반환합니다.

## 모델

- 기본 모델: **`gemini-3.8-flash`** (환경변수 `GEMINI_MODEL` 로 변경 가능)
- `gemini-2.0-flash`는 **2026-06-01에 종료**됐습니다. 쓰지 마세요.
- 출처: Google 공식 모델 문서 https://ai.google.dev/gemini-api/docs/models (2026-12-11 확인, Gemini 3.8 Flash는 Stable)

## 배포 방법 (사용자가 직접 해야 하는 것)

### 1) Gemini API 키 받기 — Google 계정 필요

1. https://aistudio.google.com/ 에 Google 계정으로 로그인합니다.
2. 왼쪽 메뉴에서 **Get API Key** → **Create API key**를 누릅니다.
3. 나온 키를 복사해 두세요. 이 키는 누구에게도 보내지 마세요.

> 개인정보 주의: 아이 숙제 사진은 채점할 때 Google Gemini API로 보내집니다.
> 테스트용으로는 무료 등급(Free tier)으로 충분합니다.
> 실제 아이 사진을 계속 쓸 거면, Google AI Studio / Google Cloud의 **유료 등급과 데이터 처리 설정**을 확인하고 쓰는 것을 권장합니다. 무료 등급에서는 데이터가 서비스 개선에 쓰일 수 있다는 점을 알고 쓰세요.

### 2) 이 폴더를 GitHub에 올리기 — GitHub 계정 필요

1. GitHub에서 새 저장소(Repository)를 만듭니다. (예: `today-homework-grading`)
2. 이 폴더 내용을 올립니다.
   ```bash
   cd public-grading-server
   git init
   git add .
   git commit -m "오늘숙제 공개 채점 서버"
   git branch -M main
   git remote add origin https://github.com/<본인계정>/today-homework-grading.git
   git push -u origin main
   ```
3. `.env` 파일이나 API 키가 올라가지 않았는지 꼭 확인하세요. (`.gitignore`에 이미 제외돼 있습니다.)

### 3) Render에서 웹 서비스 만들기 — Render 계정 필요

1. https://render.com/ 에 가입/로그인합니다.
2. **New → Web Service**를 누르고, 2)에서 만든 GitHub 저장소를 선택합니다.
3. 설정은 `render.yaml`이 이미 정해두었습니다. 확인만 하세요.
   - Runtime: Node
   - Build Command: `npm install`
   - Start Command: `node server.js`
   - Plan: **Free**
4. **Environment**에서 환경변수를 넣습니다.
   - `GEMINI_API_KEY` = 1)에서 받은 키 (Secret으로 저장)
   - `GEMINI_MODEL` = `gemini-3.8-flash`
5. **Create Web Service**를 누르면 배포가 시작됩니다.

### 4) 공개 주소 확인하기

- 배포가 끝나면 Render가 공개 주소를 줍니다. 예: `https://today-homework-grading.onrender.com`
- 브라우저에서 그 주소를 열어서 화면이 뜨는지, `/api/health`가 `gradingReady: true`인지 확인하세요.
- **Render 무료 등급 주의:** 오랫동안 안 쓰면 서버가 잠들고, 처음 열 때 최대 1분 정도 걸릴 수 있습니다. 기다리면 열립니다.

### 5) 토스 미니앱에 연결하기

1. 위에서 받은 공개 주소를 복사합니다.
2. `~/workspace/today-homework/src/App.tsx`에서 `WEB_APP_URL` 상수를 그 주소로 바꿉니다.
3. `npm run build`로 번들을 다시 만들고, 콘솔에 다시 업로드한 뒤 QR 테스트 → 검수 요청합니다.

## 로컬 테스트

```bash
cd public-grading-server
npm install
node server.js
# http://localhost:3000 열기
curl http://localhost:3000/api/health
# 키가 없으면 gradingReady: false
curl -F "photo=@/path/to/homework.jpg" http://localhost:3000/api/grade
# 키가 없으면 503 'API key not configured'
```

## 비용 (대략)

- Render Free: 월 0원 (처음 로딩이 느릴 수 있음)
- Gemini: 하루 몇 장이면 무료 등급으로 충분하고, 유료로 써도 한 달에 대략 $0–$1 수준입니다. 정확한 요금은 Google AI Studio 요금표를 확인하세요.
