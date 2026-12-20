# 시황 일지 (TradingBond)

개인 시황 기록용 단일 파일 웹앱. GitHub Pages로 배포: https://daniyalwon-pixel.github.io/TradingBond/

## 구조
- 설치형 앱(PWA): `manifest.webmanifest`, `sw.js`(index.html은 네트워크 우선·오프라인 시 저장본, 같은 출처 정적 파일만 캐시, Supabase·CDN은 통과), 아이콘 `icon-64/192/512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`. 설정 창에 '이 기기에 앱 설치' 버튼과 크롬 '바로가기 만들기(창으로 열기)' 안내. 회사 PC는 .bat 다운로드가 차단되므로 실행 파일 배포 방식은 쓰지 않는다(`MarketJournal_Desktop_Icon.bat`은 참고용으로만 남김). sw.js를 바꾸면 `CACHE` 이름의 버전을 올린다.
- `index.html` 하나에 HTML·CSS·JS가 모두 들어 있다. 빌드 도구 없음. 외부 라이브러리는 supabase-js(UMD, jsdelivr)와 Google Fonts만 사용.
- 저장소: Supabase(동기화, 기본값) 또는 브라우저 IndexedDB(이 기기에만). 설정 창에서 전환.
  - Supabase 프로젝트 `market-journal` (ap-northeast-2). 테이블 `journal`(user_id, date, data jsonb), `journal_img`(id, user_id, data=dataURL). RLS로 본인 행만 접근.
  - index.html 안의 URL과 publishable key는 공개 전제의 값이다. service_role 키 등 비밀 키는 절대 넣지 않는다.

## Edge Function `infomax` (기사 불러오기)
- 소스: `supabase/functions/infomax/index.ts`. Supabase 프로젝트에 배포되어 있음(verify_jwt=true, 함수 안에서 role=authenticated 확인).
- 입력 `{type:'close'|'pre'|'weekly', date:'YYYY-MM-DD'}` → 연합인포맥스 `[채권-마감]` / `[뉴욕 마켓 브리핑]` / `[채권-주간]` 해당일 기사의 `{title,url,date,text}`. weekly는 지정일→전날→다음날 순으로 찾는다(보통 일요일 13시 출고).
- 사이트 검색·페이지 파라미터가 서버에서 무시되므로, 날짜별 목록의 마지막 기사 번호로 범위를 잡고 출고시각 이분탐색 → AMP 페이지(articleViewAmp)를 주변부터 훑는 방식.
- 앱: Daily는 장 마감 시황·장전 시황 칸 아래, Weekly는 전주 주간시황 칸 아래 버튼(동기화 로그인 상태에서만). Weekly는 그 주 시작 전 일요일 날짜로 요청. 기존 내용이 있으면 덧붙일지 확인.
- 기사는 개인 기록용으로만 저장한다(재배포 금지).

## 구글 드라이브 저장 (사진·첨부파일)
- 글은 Supabase, 사진과 '1' 탭 첨부파일은 사용자 구글 드라이브 '시황 일지' 폴더(권한 drive.file = 앱이 만든 파일만).
- Edge Function `gdrive` (소스 `supabase/functions/gdrive/index.ts`, verify_jwt=false — 구글 콜백 때문. POST 요청은 함수 안에서 `/auth/v1/user`로 로그인 확인). 동작: `status`, `auth-url`(return_to는 github.io/localhost만), 구글 GET 콜백, `x-action: upload`(원본 바이트 + `x-name` 헤더, 20MB 제한), `upload-session`(큰 파일용 1회용 구글 업로드 주소, Origin 허용 목록), `get`, `trash`(휴지통), `disconnect`.
- 비밀값은 Supabase Edge Function Secrets의 `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`에만 둔다(index.html·저장소에 절대 넣지 않음). 구글 리디렉션 URI: `https://zfsrbgjfvclhwlgropnt.supabase.co/functions/v1/gdrive`.
- 테이블 `gdrive_tokens`(user_id, refresh_token, access_token, expires_at, folder_id, email), `gdrive_oauth_states`(state, user_id, return_to) — RLS 켜고 anon/authenticated 권한 전부 회수(서비스 키로만 접근).
- 앱: 사진 id가 `gd:<드라이브 파일 id>`이면 드라이브에서 읽음(Cache Storage `mj-gdrive`에 보관), 아니면 기존 `journal_img`. 드라이브 연결 시 새 사진은 드라이브로, 실패하면 기존 저장소로 대체 저장. `Remote.delImg`는 gd: id를 드라이브 휴지통으로 보냄.
- '1' 글 첨부: `body`/`bpN` 각각 `<k>Files` = [{id:'gd:…', name, size, mime}]. '+ 파일' 버튼·끌어다 놓기(20MB 한도, 4MB 초과는 `upload-session`으로 받은 구글 이어 올리기 주소에 브라우저가 직접 PUT), 칩 클릭 시 PDF(내장 뷰어 있을 때)·이미지·텍스트는 앱 안 보기, 그 외는 내려받기. 파일 이름도 검색됨. 문단·문서 삭제 시 드라이브 휴지통으로.
- 설정 창 '구글 드라이브' 칸: 연결 / 연결 해제 / 기존 사진 드라이브로 옮기기(사진 업로드 → 문서 id 교체 저장 → DB 행 삭제 순서, 중단돼도 다시 누르면 이어서).
- 백업 내보내기는 드라이브 사진도 dataURL로 포함, 첨부파일은 제외(드라이브에만). 가져오기 시 동기화 모드에서는 gd: id를 그대로 둔다.

## 코멘트 4: 국채선물 일별추이 그림 (Daily, PC 전용)
- Daily 코멘트에 4번째 칸 `c4`(+`c4Img`) 추가(Weekly에는 안 보임). 편집 화면에서 c4 아래 「국채선물 일별추이 그림 붙이기」 버튼(≤820px에서는 숨김).
- 버튼: 사용자 PC의 ktbf 앱(`C:\Users\infomax\Desktop\Daily\ktbf_recorder_v4\ktbf`, 로컬 서버 `127.0.0.1:18765~`)을 `/__whoami`로 5개 포트씩 찾고, 없으면 `ktbfdaily:journal` 주소로 실행 → 최대 150초 기다림 → `/journal?day=` 가 DB 업데이트 후 PNG 3장(① 현재가·누적 체결량·평균 매수−매도(3선, 3선+10선+국채 환산) ② 코스피200·미국채10년·유가·원달러 vs 10선 ③ z·e·S) 반환 → 일반 사진처럼 `upload()`로 c4Img에 저장. 기존 그림이 있으면 바꿀지 물음. c4가 비어 있으면 '국채선물 일별추이 · 날짜'.
- ktbf 쪽 코드(`ktbf_daily.py` /journal·CORS·헤드리스 캡처, `daily_tpl.html` ?shot=, `ktbf_app.py` ktbfdaily: 등록)는 이 저장소가 아니라 사용자 PC 폴더에 있음(인수인계 문서 v55 참고). 허용 출처 `JOURNAL_ORIGINS`.

## 데이터 모델 (journal.data)
- 문서 키(`date`): Daily `YYYY-MM-DD`, Weekly `YYYY-Www`(ISO 주차), FICC 노트 `N-<id>`, '1' 글 `P-<id>`(둘 다 날짜는 `day` 필드, `isNote`는 N-/P- 공통, `isBlog`는 P-만).
- '1' 글: `title`, `body`(+`bodyImg`), `ord`(직접 정렬 순서, 선택), 추가 문단은 `paras`(['bp2','bp3',…] 순서) + 각 `bpN`(+`bpNImg`). 글 아래 '+ 추가'로 문단 추가, 문단별 삭제. 검색·사진 붙여넣기·백업 모두 추가 문단 포함(`paraKeys`).
- 공통: `p1~p3`(핵심 요약), `pnl`, `c1~c4`(코멘트, c4는 Daily만), `shot1/shot2`(+`Cap`), `close`, `position`, `posNote`, `preOpen`, `plan`, `fav`.
- 매매 실행: 데이 트레이딩 `dt1~dt4`, 스윙 및 장기 트레이딩 `sw1~sw4` (각 1 매매 대상 및 사이즈 / 2 진입 및 청산 / 3 최종손익 / 4 복기). 예전 단일 칸 `exec`는 내용이 있을 때만 '매매 실행 (기존 기록)'으로 표시.
- 장전·매매 패널 순서: 장전 매매 계획 → [Weekly만: 전주 주간시황 `wkMkt` → 복기 `review`] → (기존 기록) → 데이 트레이딩 → 스윙 및 장기 트레이딩 → 장전 시황.
- 사진: `<field>Img` 배열(이미지 id) → `journal_img`. FICC 노트는 `title`, `body`, `bodyImg`.
- 데이터 구조를 바꿀 때는 `norm()`에서 기존 데이터를 변환해 하위 호환을 유지한다.

## 화면
- 사이드바: 검색 바(접이식) → 목록(섹션 이름·건수·새 문서 버튼) → 하단 섹션 버튼 ★ / W_T / Weekly / Daily / FICC / the1. 'the1' 탭('1'에서 이름 변경)은 블로그형 글 목록(월별 구분 없음, 날짜는 연하게, 제목은 강조색 `--blogTitle`, 띠는 `--band4`).
- 문서: PC는 본문 + 오른쪽 '장전 · 매매' 패널(preOpen·plan·exec), 본문과 같은 폭(1:1), 1180px 이하에서는 아래로 쌓임. 모바일(≤820px)은 두 화면을 좌우로 넘김.
- 단축키: Q/W = 하단 섹션 탭 왼쪽/오른쪽 이동(양끝에서 반대편으로 순환, 입력칸·설정 창·사진 확대 중에는 무시, `e.code` 기준이라 한글 입력 상태에서도 동작), Alt+↑/↓ = 이전·다음 기록.
- 목록 색: Weekly·W_T 탭 안의 항목 배경은 Daily와 같게(투명), 탭 이름 바·월 머리·항목 사이 구분선만 각각 초록(`--band2`)·연보라(`--band3`) 톤. ★·검색 목록에서는 Weekly 항목만 옅은 초록 배경 유지.
- 목록 합산 표시: W_T 주 항목 오른쪽 = 데이 승률 · 데이 합산(`dtVals`/`dtStat`, dt3 기준), W_T 월 머리 = 데이 횟수 · 승률 · 합산. Weekly 주 항목 오른쪽 = 그 주 Daily '손익'(pnl 첫 숫자, `dayPnl`) 합산(`weekPnlSum`, Daily 손익이 없으면 주간 문서의 손익 글), Weekly 월 머리 = 그 달 아래 주간 합산의 합. 단위는 백(백만원), 이익 빨강·손실 파랑.
- Weekly 표시: 'N주차' 없이 날짜 범위만 강조(목록 `12.14 ~ 12.20` + 연도 연하게, 문서 큰 글씨 동일). 상단 날짜 입력도 Weekly는 date 형식(그 주 월요일), 다른 날짜를 고르면 그 날짜의 ISO 주로 이동. 내부 키는 그대로 `YYYY-Www`. W_T 화면은 기존 표시 유지.
- the1 정렬·순서: 목록 머리 선택칸 `#blogSort`(localStorage `mj-blogSort`) = 직접 정렬(기본, `ord` 오름차순, ord 없는 새 글은 맨 위 최근 작성순) / 날짜순 / 최근 수정순(updatedAt) / 최근 작성순(createdAt). 직접 정렬이고 검색·기간 조건이 없을 때만 항목 왼쪽 ⠿ 손잡이로 끌어서 순서 변경(pointer 이벤트, 마우스·터치 공통, 목록 끝에서 자동 스크롤). 저장은 `reorderBlog`: 옮긴 글만 앞뒤 ord의 중간값, 앞뒤에 ord가 없거나 간격이 좁으면 the1 전체를 1024 간격으로 다시 번호. 순서 저장은 updatedAt을 바꾸지 않음.
- the1 Word 내보내기: 글 화면 상단 'Word' 버튼(현재 글), 목록 머리의 'Word' 버튼(the1 전체, 오래된 글부터 글마다 새 페이지). 라이브러리 없이 OOXML + 무압축 zip(`zipStore`, `buildDocx`)을 직접 만듦. 제목(강조색)·날짜·문단(구분선)·사진(JPEG로 변환, 6.5인치 폭 이내)·첨부파일 이름 목록. ≤430px에서는 아이콘만.
- 모바일 뒤로가기 = 목록 복귀(history API). 라이트/다크 모드 모두 지원.
- W_T 섹션(`section='trade'`, 목록 제목 'Weekly Trade'): 목록은 주차별이고, 주차를 누르면 그 주(월~일) Daily 문서의 데이·스윙 트레이딩(`dt*`/`sw*`, 기존 `exec` 포함)을 날짜순으로 모은 읽기 전용 화면(`renderTrade`). 데이 트레이딩 / 스윙 트레이딩 두 패널(PC는 위아래, 모바일은 좌우 넘김). 각 패널은 일자별 표: 날짜 | 최종손익(`*3`) | 매매 대상 및 사이즈(`*1`) | 진입 및 청산(`*2`, 사진 포함) | 복기(`*4`). 모바일에서는 표가 날짜별 카드로 바뀜. 기존 `exec`는 스윙 패널 뒤에 별도 묶음. 데이 패널 상단에 주간 합산 손익·승률·매매 건수(`pnlValue`: 매매별 손익을 백 단위로 환산, 억×100·천만×10·만÷100; 승률=이익/(이익+손실), 보합 제외). 복기 칸은 4줄 초과 글과 사진을 접고 '더보기'. 손익 색은 `colorPnl`: '1.-0.9백 2.+0.3백'처럼 매매 번호(N.)를 떼고 부호로 판단해 매매별로 색칠. Trade는 연보라(`--band3`) 톤. 날짜를 누르면 해당 Daily로 이동. 저장 데이터 없음(조회 전용).

## 작업 규칙
1. 수정 후 반드시 브라우저로 확인: PC(1440·1280px)와 모바일(390·360px), 라이트·다크. 콘솔 오류와 가로 넘침이 없어야 한다.
2. 설정 창 맨 아래 `앱 버전 YYYY.MM.DD-x` 문구를 매번 올린다(캐시 확인용).
3. 백업 JSON, 스크린샷, 개인 기록 파일은 절대 커밋하지 않는다(공개 저장소).
4. 확인이 끝나면 `main`에 커밋하고 push한다. 커밋 메시지는 한국어로 변경 내용을 요약한다.
5. 사용자와는 한국어로 대화한다.
