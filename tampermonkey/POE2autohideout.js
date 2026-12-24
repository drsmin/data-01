// ==UserScript==
// @name         POE1&2 Alert (WS → XHR → alert)
// @version      2026-12-24-001
// @description  POE1/POE2 live search alert & auto hideout (+ 일반 검색 화면 주기 검색)
// @match        https://poe.kakaogames.com/trade2/search/poe2/*/live
// @match        https://poe.kakaogames.com/trade/search/*/live
// @match        https://poe.kakaogames.com/trade2/search/poe2/*
// @match        https://poe.kakaogames.com/trade/search/*
// @match        https://www.pathofexile.com/trade2/search/poe2
// @match        https://www.pathofexile.com/trade2/search/poe2/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      127.0.0.1
// @updateURL    https://raw.githubusercontent.com/drsmin/data-01/refs/heads/master/tampermonkey/POE2autohideout.js
// @downloadURL  https://raw.githubusercontent.com/drsmin/data-01/refs/heads/master/tampermonkey/POE2autohideout.js
// ==/UserScript==

(function() {
    'use strict';

    /*********************************************************
     * 상태
     *********************************************************/
    // @version 헤더를 단일 출처로 삼는다. GM_info 가 없는 환경만 뒤의 값으로 폴백.
    const version =
        (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version)
        || 'unknown';

    let lastTeleport = null;   // 실제 hideout 클릭 시각
    let lastAlert = null;      // 마지막 알림 시각

    // 자동 이동 스위치는 둘이다. 실효 상태는 두 개가 모두 켜졌을 때뿐이다.
    //
    //   autoHideoutArmed — 모든 탭 스위치. 탭 간 공유되고 localStorage 에 남는다.
    //                      기본값 OFF.
    //   tabEnabled       — 이 탭만 임시로 빼두는 스위치. 공유하지 않고 저장도
    //                      하지 않는다. 기본값 사용(ON), 새로고침하면 되돌아온다.
    //
    // 왜 나누나: 여러 탭에 서로 다른 검색을 띄워두고 그중 한 탭만 잠깐
    // 재우고 싶은데, 전체를 끄면 다른 탭까지 같이 죽는다.
    let autoHideoutArmed = false;
    let tabEnabled = true;

    // 자동 재활성화 스위치. 이동 1회 후 자동으로 꺼진 "모든 탭" 을
    // 쿨다운(COOLDOWN_MS)이 끝나는 시점에 다시 켠다.
    //
    //   rearmEnabled — 탭 간 공유되고 localStorage 에 남는다. 기본값 OFF.
    //
    // 켜 두면 자리를 비워도 매물이 뜰 때마다 계속 이동한다 (DISARM_AFTER_TELEPORT 의
    // 정지점을 시간차로 되살리는 셈이다). 그래서 기본은 OFF 이고, 사람이 직접 켜야 한다.
    //
    // 예약은 이동한 탭 하나만 건다. 그 탭이 "모든 탭" 을 켜면 저장소를 타고 나머지가 따라온다.
    // 이동한 탭을 그 사이 닫으면 재활성화도 없다 (닫는 건 멈추라는 뜻으로 본다).
    let rearmEnabled = false;

    let rearmTimeoutId = null;   // 재활성화 예약
    let rearmTickId = null;      // 남은 초 표시 갱신
    let rearmAt = null;          // 재활성화 예정 시각(ms)
    let rearmSeq = null;         // 예약 시점의 armedChangeSeq

    // 홈(파인 면)의 색. 카드 바탕이 무엇이냐에 따라 같이 움직인다.
    function wellBg() {

        return hideoutActive() ? WELL_BG_ON : WELL_BG;

    }

    // "작동 중" = 지금 이 화면에서 실제로 은신처로 끌려갈 수 있는 상태.
    // 막는 건 자동 이동뿐이다. 알림은 어느 쪽을 꺼도 그대로 나간다.
    function hideoutActive() {

        return autoHideoutArmed && tabEnabled;

    }

    // 텔레포트가 진행 중(버튼 대기 또는 클릭 예약)인지. 트리거가 연달아 와도 클릭이 중첩되지 않게 막는다.
    let hideoutPending = false;

    const usedItemIds = new Set();

    let serverAlive = false;

    // 라이브 소켓 관찰 지표. updateStatus 가 초기화 중에 바로 읽으므로
    // (오버레이의 Live 줄) 여기서 선언해야 한다 — 아래에 두면 TDZ 로 터진다.
    let liveSocketCount = 0;   // 관찰한 소켓 수
    let livePushCount = 0;     // 소켓이 알려준 매물 수

    const COOLDOWN_MS = 30_000;
    const MAX_ITEM_AGE_MS = 60_000;

    // usedItemIds 무한 증가 방지: 상한 초과 시 가장 오래된 항목부터 버린다.
    const MAX_USED_IDS = 1000;

    // 클릭 후 이 시간 안에 오는 whisper 응답만 그 클릭의 결과로 본다.
    // 사용자가 직접 누른 귓속말까지 우리 클릭의 성패로 오해하면 안 된다.
    const TELEPORT_VERIFY_MS = 10_000;

    // hideout 버튼을 이 시간까지 못 찾으면 관찰을 포기한다.
    const HIDEOUT_WAIT_TIMEOUT_MS = 15_000;

    // 이동 1회 성공 후 모든 탭 스위치를 자동으로 끈다.
    // 쿨다운(COOLDOWN_MS)은 간격만 벌리므로, 켜 둔 채 자리를 비우면 매물이 뜰
    // 때마다 계속 이동한다. 자동으로 꺼지는 것이 그걸 끊는 유일한 정지점이다.
    // 연속 이동을 원하면 false 로 두고 쿨다운에만 의존한다.
    const DISARM_AFTER_TELEPORT = true;

    // 라이브 소켓이 밀어준 매물만 자동 이동시킨다 (아래 "라이브 소켓" 참고).
    // false 로 내리면 라이브 확인 없이 이동한다 — 수동 검색에도 이동하던 예전 동작.
    // 소켓을 못 잡는 상황에서 급히 되돌리기 위한 스위치다.
    //
    // 오버레이(updateStatus)가 초기화 중에 바로 읽으므로 여기 있어야 한다.
    // 라이브 소켓 절에 두면 TDZ 로 터진다.
    const REQUIRE_LIVE_PUSH = true;

    const SERVER_BASE = 'http://127.0.0.1:5001';

    // 헬스체크 응답이 이 시간 안에 안 오면 서버를 죽은 것으로 표시한다.
    const HEALTH_TIMEOUT_MS = 300;

    // 탭 간 공유 상태. localStorage 는 오리진마다 따로라서, 같은 사이트의 탭끼리만
    // 묶인다. 카카오(poe.kakaogames.com) 탭들은 POE1/POE2 까지 전부 하나로 묶이고,
    // 영문(www.pathofexile.com) 탭들은 저희끼리 따로 묶인다 — 두 사이트 사이에는
    // 모든 탭 스위치·쿨다운·주기 검색 간격이 공유되지 않는다.
    // storage 이벤트는 값을 바꾼 탭에서는 발화하지 않으므로 그대로 브로드캐스트로 쓴다.
    const LS_ARMED = 'poeAutoHideout.armed';            // '1' | '0'
    const LS_LAST_TELEPORT = 'poeAutoHideout.lastTeleport';  // epoch ms 문자열
    const LS_REARM = 'poeAutoHideout.rearm';            // '1' | '0'

    // 주기 검색 (라이브 검색 대용) — 아래 "주기 검색" 절 참고.
    // 오버레이가 초기화 중에 바로 읽으므로 상태는 여기서 선언한다 (TDZ 방지).
    //
    //   pollEnabled — 이 탭만. sessionStorage 에 남아 새로고침해도 이어진다.
    //   간격        — 모든 탭 공유(localStorage).
    const LS_POLL_SEC = 'poeAutoHideout.pollSec';       // 초 (문자열)
    const LS_POLL_LAST = 'poeAutoHideout.pollLast';     // 어느 탭이든 마지막 검색 시각(ms)
    const SS_POLL = 'poeAutoHideout.poll';              // '1' | '0' (탭 전용)

    // 거래소 검색 API 는 IP 당 제한이 빡빡하다 (대략 10초 몇 회, 1분 십수 회,
    // 5분 수십 회 수준이고 넘기면 수 분 단위로 막힌다). 탭 여러 개가 같은 IP 를
    // 나눠 쓰므로 기본값은 넉넉하게 30초, 최소 15초.
    const POLL_CHOICES_SEC = [15, 20, 30, 45, 60, 90, 120];
    const POLL_DEFAULT_SEC = 30;

    // 간격은 "평균" 이다. 실제 대기는 매번 0.6~1.5배 사이에서 뽑는다 (가운데로
    // 몰리는 삼각 분포). 정확히 같은 주기로 두드리는 건 봇처럼 보인다.
    // 여기에 가끔(10%) 간격의 1~3배를 더 쉬어 자리를 비운 사람처럼 끊는다.
    const POLL_RAND_MIN = 0.6;
    const POLL_RAND_MAX = 1.5;
    const POLL_BREAK_CHANCE = 0.10;
    const POLL_BREAK_MIN = 1.0;
    const POLL_BREAK_MAX = 3.0;

    // 뽑은 값이 아무리 짧아도 이보다 자주 검색하지 않는다.
    const POLL_FLOOR_MS = 10_000;

    // 탭이 여러 개여도 검색끼리 이만큼은 떨어뜨린다 (탭 간 공유 시각 기준).
    const POLL_MIN_GAP_MS = 5_000;

    // 429 를 받으면 1분부터 두 배씩 늘려 최대 10분까지 쉰다.
    const POLL_BACKOFF_START_MS = 60_000;
    const POLL_BACKOFF_MAX_MS = 10 * 60_000;

    // "새 매물" 판정 여유. 직전 검색 시각보다 이만큼 이전에 올라온 것까지 새로 본다
    // (거래소 인덱싱 지연 + 시계 오차).
    const POLL_GRACE_MS = 60_000;

    let pollEnabled = false;
    let pollIntervalSec = POLL_DEFAULT_SEC;
    let pollTimerId = null;      // 다음 검색 예약
    let pollTickId = null;       // 남은 초 표시 갱신
    let pollNextAt = null;       // 다음 검색 예정 시각(ms)
    let pollStartedAt = null;    // 켠 시각
    let pollLastClickAt = null;  // 이 탭이 마지막으로 검색을 누른 시각
    let pollWindowStart = null;  // 이 시각(- 여유) 이후에 올라온 매물만 새 매물
    let pollCount = 0;           // 켠 뒤 검색 횟수
    let pollBackoffMs = 0;       // 현재 429 백오프 폭
    let pollBackoffUntil = 0;    // 이 시각까지 검색하지 않는다
    let pollNote = '';           // 오버레이에 보일 한 줄 사유


    /*********************************************************
     * 로그
     *
     * 규칙
     *  1. 모든 줄은 `[POE][SCOPE]` 로 시작한다.
     *  2. 레벨을 의미로 구분한다.
     *       log  — 정상 흐름
     *       warn — 기능이 동작하지 않았지만 복구 가능 / 예상 범위
     *       fail — 예외 또는 고쳐야 하는 이상. 예외 객체를 반드시 함께 넘긴다.
     *  3. 한 사건은 한 줄로 찍는다 (여러 줄로 쪼개지 않는다).
     *  4. 아이템 id 는 앞 8자로 줄여 `id=xxxxxxxx` 형태로 넣는다.
     *     DOM 의 data-id 앞부분과 그대로 대조할 수 있다.
     *
     * SCOPE 목록
     *   INIT     스크립트 시작 / 후킹 설치
     *   UI       오버레이, 토글 버튼
     *   HOOK     fetch 응답 가로채기
     *   LIVE     라이브 소켓 관찰 / 푸시 수신
     *   POE1     POE1 매물 처리
     *   POE2     POE2 매물 처리
     *   HIDEOUT  은신처 버튼 대기 / 클릭
     *   ALERT    로컬 알림 서버 통신
     *   SYNC     탭 간 상태 공유
     *********************************************************/
    const LOG_TAG = 'POE';

    function log(scope, ...rest) {
        console.log(`[${LOG_TAG}][${scope}]`, ...rest);
    }

    function warn(scope, ...rest) {
        console.warn(`[${LOG_TAG}][${scope}]`, ...rest);
    }

    function fail(scope, ...rest) {
        console.error(`[${LOG_TAG}][${scope}]`, ...rest);
    }

    function shortId(id) {

        if (typeof id !== 'string' || !id) return '?';

        return id.length > 8 ? id.slice(0, 8) : id;

    }


    /*********************************************************
     * 탭 간 공유 저장소
     *
     * localStorage 는 시크릿 모드나 사이트 데이터 차단 설정에서 던질 수 있다.
     * 그 경우 공유를 포기하고 탭 단독으로 계속 동작한다. 조용히 반쪽만 도는 걸
     * 막기 위해 한 번은 반드시 경고를 남긴다.
     *********************************************************/
    let lsFailReported = false;

    function reportLsFailure(op, e) {

        if (lsFailReported) return;

        lsFailReported = true;

        warn('SYNC', `localStorage ${op} 실패 — 탭 간 공유를 끄고`
             + ' 이 탭 단독으로만 동작한다 (이후 동일 경고는 생략)', e);

    }

    function lsRead(key) {

        try {

            return localStorage.getItem(key);

        } catch (e) {

            reportLsFailure('읽기', e);
            return null;

        }

    }

    function lsWrite(key, value) {

        try {

            localStorage.setItem(key, value);
            return true;

        } catch (e) {

            reportLsFailure('쓰기', e);
            return false;

        }

    }

    function lsRemove(key) {

        try {

            localStorage.removeItem(key);
            return true;

        } catch (e) {

            reportLsFailure('삭제', e);
            return false;

        }

    }

    // 공유된 모든 탭 스위치 상태. 키가 없으면(첫 탭) null 을 준다.
    // false 와 null 을 구분해야 새 탭이 기존 상태를 덮어쓰지 않는다.
    function readSharedArmed() {

        const raw = lsRead(LS_ARMED);

        if (raw === null) return null;

        return raw === '1';

    }

    function readSharedTeleportMs() {

        const raw = lsRead(LS_LAST_TELEPORT);

        if (raw === null) return null;

        const ms = Number(raw);

        return Number.isFinite(ms) ? ms : null;

    }


    /*********************************************************
     * 랜덤 딜레이
     *********************************************************/
    function randomDelay(min = 234, max = 2345) {
        return Math.floor(Math.random() * (max - min + 1)) + min;
    }


    /*********************************************************
     * UI 오버레이
     *
     * 거래소 위에 얹히는 패널이라 네 가지를 지킨다.
     *   1. 손가락으로 눌린다      — 조작 3개를 전부 큰 버튼으로 세로로 쌓는다
     *   2. 비켜줄 수 있다        — 끌어서 원하는 자리로. 위치는 기억한다
     *   3. 곁눈질로 읽힌다        — 작동 중이면 카드가 호박빛으로 물든다
     *   4. 숫자가 안 흔들린다      — 시각은 tabular-nums 로 자리를 고정한다
     *
     * 1 은 실제 사용 환경에서 나왔다. 이 도구는 휴대폰으로 PC 를 원격하면서
     * 쓰인다. 화면이 축소돼 보이니 작은 표적은 조준 자체가 노동이다.
     * 그래서 접었다 펴는 알약 하나로 시작하던 방식을 버렸다 — 가장 자주 하는
     * 조작(끄고 켜기)이 가장 어려운 조작이 돼버렸다.
     *
     * 지금은 3단이다. 세 버튼은 언제나 같은 자리에 있다.
     *   모든 탭 사용 ON/OFF
     *   이 탭 사용 ON/OFF
     *   자세히 보기 / 접기      ← 아래 상세만 여닫는다. 버튼 자리는 안 움직인다
     *
     * 접기 버튼이 상세 위에 있는 게 핵심이다. 상세 안이나 아래에 두면 열 때마다
     * 버튼이 움직여서, 접으려고 누른 곳에 다른 게 와 있다.
     *
     * 2 도 실제 불편에서 나왔다. 기본 자리(우하단)가 하필 결과 행의 은신처
     * 버튼과 겹쳐서, 상태를 보여주는 물건이 정작 눌러야 할 버튼을 가렸다.
     *
     * 색은 어두운 유리판에 상태색 세 개(호박/초록/빨강)만 쓴다.
     * 클래스명은 테스트가 노드를 찾는 손잡이다 (생성 순서에 기대지 않게).
     *********************************************************/
    // 거래소 배경이 거의 검정이라, 어두운 유리판은 배경에 먹혀 보이지 않는다.
    // 그래서 패널을 배경보다 "밝게" 띄운다. 카드는 밝은 회청색, 그 안의 비활성
    // 버튼은 오히려 더 어둡게 파서 깊이를 만든다 — 명도 차가 곧 경계선이다.
    const C = {
        text: '#eef1f5',
        muted: '#a2abb9',
        faint: '#6f7887',
        amber: '#f0a020',
        green: '#4ac25e',
        red: '#ff6b60'
    };

    const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,'
        + ' "Helvetica Neue", Arial, sans-serif';

    const PANEL_W = 216;

    // 접혔을 때의 대략 높이. offsetHeight 를 못 읽는 경우의 보수적 하한이다.
    const PANEL_H = 160;

    const CARD_BG = 'rgba(38, 44, 56, 0.97)';          // 배경보다 밝다

    // 작동 중일 때의 카드 바탕. 같은 밝기에서 색만 호박 쪽으로 민다.
    // 테두리만 물들이면 화면 구석에서는 선 한 줄이라 놓친다. 면이 물들어야
    // 눈길이 안 가 있어도 "저거 켜져 있다" 가 읽힌다.
    const CARD_BG_ON = 'rgba(58, 47, 34, 0.97)';
    const CARD_BORDER = '1px solid rgba(255, 255, 255, 0.22)';
    const WELL_BG = '#13161d';                          // 카드보다 어두운 홈

    // 바탕이 호박빛으로 물들면 그 위의 홈도 같이 따뜻해져야 한다.
    // 차가운 회색 홈만 남으면 덧댄 것처럼 뜬다.
    const WELL_BG_ON = '#241c11';
    const WELL_BORDER = '1px solid rgba(255, 255, 255, 0.14)';

    // 검정 위에서는 그림자가 안 보인다. 바깥으로 밝은 테를 한 겹 둘러
    // 카드 경계를 만든다.
    const CARD_SHADOW = '0 10px 30px rgba(0, 0, 0, 0.7),'
        + ' 0 0 0 1px rgba(255, 255, 255, 0.06)';

    const GLOW_BORDER = '1px solid rgba(247, 187, 82, 0.75)';
    const GLOW_SHADOW = '0 10px 30px rgba(0, 0, 0, 0.7),'
        + ' 0 0 0 1px rgba(240, 160, 32, 0.35),'
        + ' 0 0 18px rgba(240, 160, 32, 0.20)';

    // 상세 접힘 여부와 위치. 탭을 새로 열어도 같은 자리에 있어야 하므로 저장한다.
    const LS_UI = 'poeAutoHideout.ui';   // {c:상세 접힘, m:작게 접힘, r:right px, b:bottom px}

    const UI_DEFAULT_POS = { right: 20, bottom: 80 };

    // 상세는 기본 접힘. 버튼 3개는 항상 보인다 — 접히는 건 아래 표뿐이다.
    let uiCollapsed = true;

    // 패널 전체를 작은 알약 하나로 줄인 상태. 화면을 너무 가린다는 불편에서 나왔다.
    // 상세 접기(uiCollapsed)와 별개다 — 펼치면 상세는 접어둔 그대로 돌아온다.
    let uiMini = false;

    // 펼친 패널의 마지막 높이. 작게 접으면 알약을 패널 "윗변" 에 붙이는 데 쓴다.
    // 우하단 기준 좌표라 그냥 숨기면 알약이 패널 아래 끝으로 내려가서, 방금 누른
    // 자리(위쪽 제목 줄)에서는 사라진 것처럼 보였다.
    let uiPanelH = 330;
    let uiPos = { right: UI_DEFAULT_POS.right, bottom: UI_DEFAULT_POS.bottom };

    function readUiPrefs() {

        const raw = lsRead(LS_UI);

        if (!raw) return;

        try {

            const o = JSON.parse(raw);

            if (typeof o.c === 'boolean') uiCollapsed = o.c;

            if (typeof o.m === 'boolean') uiMini = o.m;

            if (Number.isFinite(o.h) && o.h > 0) uiPanelH = o.h;

            if (Number.isFinite(o.r) && Number.isFinite(o.b)) {
                uiPos = { right: o.r, bottom: o.b };
            }

        } catch (e) {

            warn('UI', '저장된 오버레이 설정을 읽지 못했다 — 기본값으로 시작한다', e);

        }

    }

    function saveUiPrefs() {

        lsWrite(LS_UI, JSON.stringify({
            c: uiCollapsed,
            m: uiMini,
            h: Math.round(uiPanelH),
            r: Math.round(uiPos.right),
            b: Math.round(uiPos.bottom)
        }));

    }

    readUiPrefs();

    // overlay 는 위치만 잡는 투명한 껍데기다. 보이는 것은 panel 이 갖는다.
    const overlay = document.createElement('div');

    overlay.className = 'poe-overlay';

    overlay.style.cssText = `
position: fixed;
z-index: 999999;
color: ${C.text};
font-family: ${FONT};
font-size: 11px;
line-height: 1.5;
user-select: none;
`;

    const panel = document.createElement('div');

    panel.className = 'poe-panel';

    panel.style.cssText = `
box-sizing: border-box;
width: ${PANEL_W}px;
padding: 10px;
background: ${CARD_BG};
backdrop-filter: blur(10px);
-webkit-backdrop-filter: blur(10px);
border: ${CARD_BORDER};
border-radius: 12px;
box-shadow: ${CARD_SHADOW};
opacity: 1;
transition: box-shadow .25s ease, border-color .25s ease;
`;

    // 평소엔 한 발 물러나 있다가 볼 때만 또렷해진다.
    // 예전엔 평소 흐렸다가 마우스를 올리면 또렷해졌다. 검정 배경 위에서는
    // 그 흐림이 곧 "안 보임" 이라 없앤다 — 대신 자리를 옮길 수 있게 해뒀다.

    // 버튼 두 개가 무엇을 켜고 끄는지는 여기서 한 번만 말한다.
    // 버튼마다 "자동이동" 을 붙이면 두 번 읽히고 폭만 잡아먹는다.
    const caption = document.createElement('div');

    caption.className = 'poe-caption';

    caption.textContent = '자동 은신처 이동';

    caption.style.cssText = `
color: ${C.muted};
font-size: 9.5px;
font-weight: 600;
letter-spacing: 0.6px;
`;

    // 제목 줄 오른쪽의 "작게" 버튼. 원격 화면에서도 조준되도록 너무 작게 두지 않는다.
    const miniBtn = document.createElement('button');

    miniBtn.className = 'poe-mini-btn';

    miniBtn.textContent = '작게 ▾';

    miniBtn.title = '오버레이를 작게 접기';

    miniBtn.style.cssText = `
flex: none;
padding: 3px 9px;
font-family: inherit;
font-size: 10px;
font-weight: 700;
color: ${C.muted};
background: transparent;
border: ${'1px solid rgba(255, 255, 255, 0.14)'};
border-radius: 6px;
cursor: pointer;
`;

    const header = document.createElement('div');

    header.className = 'poe-header';

    header.style.cssText = `
display: flex;
align-items: center;
justify-content: space-between;
gap: 8px;
margin: 0 0 7px;
`;

    header.appendChild(caption);
    header.appendChild(miniBtn);

    // 작게 접혔을 때 보이는 알약. 상태만 한 줄로 보여주고, 누르면 다시 펼친다.
    // 색 점: 호박 = 지금 여기서 이동함, 초록 = 주기 검색만 도는 중, 회색 = 쉬는 중.
    const mini = document.createElement('div');

    mini.className = 'poe-mini';

    mini.title = '눌러서 펼치기';

    mini.style.cssText = `
display: none;
align-items: center;
gap: 7px;
box-sizing: border-box;
padding: 7px 12px;
background: ${CARD_BG};
border: ${CARD_BORDER};
border-radius: 999px;
box-shadow: ${CARD_SHADOW};
font-size: 11px;
font-weight: 700;
white-space: nowrap;
cursor: pointer;
`;

    const miniDot = document.createElement('div');

    miniDot.className = 'poe-mini-dot';

    miniDot.style.cssText = `
width: 9px;
height: 9px;
border-radius: 50%;
flex: none;
`;

    const miniText = document.createElement('div');

    miniText.className = 'poe-mini-text';

    miniText.style.cssText = 'font-variant-numeric: tabular-nums;';

    mini.appendChild(miniDot);
    mini.appendChild(miniText);

    /*****
     * 토글 스위치
     *
     * 예전에는 그냥 버튼에 "모든 탭 ON" 이라고 적었다. 그 글자가 지금 상태인지
     * 누르면 될 상태인지 알 수 없다는 게 문제였다. 버튼 라벨로는 이 모호함을
     * 못 없앤다 — "켜기" 라고 쓰면 지금 꺼진 건지 알 수 없고, "켜짐" 이라고
     * 쓰면 눌러도 되는 물건인지 알 수 없다.
     *
     * 스위치는 위치가 곧 상태다. 손잡이가 오른쪽에 있으면 켜진 것이고, 그걸
     * 미는 게 조작이다. 글자에 기대지 않으므로 헷갈릴 여지가 없다.
     * 그래도 ON/OFF 를 함께 적는다 — 색과 위치만으로 읽히지 않는 사람도 있고,
     * 원격 화면에서는 손잡이 위치가 뭉개져 보일 수 있다.
     *
     * 누르는 곳은 손잡이가 아니라 줄 전체다. 작은 손잡이를 조준하게 만들면
     * 스위치로 바꾼 보람이 없다.
     *****/
    function makeSwitch(key, labelText) {

        const row = document.createElement('div');

        row.className = `poe-switch-${key}`;

        row.style.cssText = `
display: flex;
align-items: center;
justify-content: space-between;
gap: 8px;
box-sizing: border-box;
width: 100%;
margin: 0 0 6px;
padding: 8px 10px;
border-radius: 8px;
cursor: pointer;
transition: background .15s ease, border-color .15s ease, opacity .15s ease;
`;

        const label = document.createElement('div');

        label.textContent = labelText;

        label.style.cssText = `
font-size: 11.5px;
font-weight: 700;
letter-spacing: 0.2px;
white-space: nowrap;
`;

        const right = document.createElement('div');

        right.style.cssText = 'display: flex; align-items: center; gap: 8px;';

        const state = document.createElement('div');

        state.className = `poe-state-${key}`;

        state.style.cssText = `
font-size: 10px;
font-weight: 700;
letter-spacing: 0.5px;
min-width: 26px;
text-align: right;
`;

        const track = document.createElement('div');

        track.className = `poe-track-${key}`;

        track.style.cssText = `
position: relative;
flex: none;
width: 38px;
height: 22px;
border-radius: 999px;
transition: background .15s ease, box-shadow .15s ease;
`;

        const knob = document.createElement('div');

        knob.className = `poe-knob-${key}`;

        knob.style.cssText = `
position: absolute;
top: 3px;
left: 3px;
width: 16px;
height: 16px;
border-radius: 50%;
background: #eef1f5;
box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
transition: left .15s ease;
`;

        track.appendChild(knob);

        right.appendChild(state);
        right.appendChild(track);

        row.appendChild(label);
        row.appendChild(right);

        return { row, label, state, track, knob };

    }

    // 손잡이 위치와 색을 한 번에 칠한다. on 이면 오른쪽 + 강조색.
    function paintSwitch(sw, on, onColor, onTrack) {

        sw.state.textContent = on ? 'ON' : 'OFF';
        sw.state.style.color = on ? onColor : C.muted;

        sw.knob.style.left = on ? '19px' : '3px';

        sw.track.style.background = on ? onTrack : '#0d0f14';
        sw.track.style.boxShadow = on
            ? 'none'
            : 'inset 0 0 0 1px rgba(255, 255, 255, 0.18)';

    }

    const allSw = makeSwitch('all', '모든 탭');
    const tabSw = makeSwitch('tab', '이 탭');
    const rearmSw = makeSwitch('rearm', '30초 후 다시 켜기');

    // 주기 검색 묶음. 위 세 스위치(이동 여부)와 성격이 달라 제목으로 한 번 끊는다.
    // 주기 검색은 "매물을 찾는 방법" 이고, 찾은 뒤 이동할지는 여전히 위 스위치가 정한다.
    const pollCaption = document.createElement('div');

    pollCaption.className = 'poe-caption-poll';

    pollCaption.textContent = '주기 검색 (라이브 대용)';

    pollCaption.style.cssText = `
margin: 8px 0 7px;
color: ${C.muted};
font-size: 9.5px;
font-weight: 600;
letter-spacing: 0.6px;
`;

    const pollSw = makeSwitch('poll', '이 탭 주기 검색');

    // 간격은 누를 때마다 다음 값으로 돈다. 입력칸은 원격 화면에서 조준하기 어렵다.
    const pollIntervalBtn = document.createElement('button');

    pollIntervalBtn.className = 'poe-poll-interval';

    pollIntervalBtn.style.cssText = `
display: block;
box-sizing: border-box;
width: 100%;
margin: 0 0 6px;
padding: 7px 10px;
font-family: inherit;
font-size: 10.5px;
font-weight: 600;
letter-spacing: 0.3px;
cursor: pointer;
border-radius: 8px;
color: ${C.text};
`;

    // 3단째. 아래 상세만 여닫는다. 이 버튼 자체는 상세 위에 고정이라
    // 열든 접든 자리가 안 움직인다 — 접으려고 누른 곳에 다른 게 오면 안 된다.
    const detailBtn = document.createElement('button');

    detailBtn.className = 'poe-detail-btn';

    detailBtn.style.cssText = `
display: block;
box-sizing: border-box;
width: 100%;
margin: 0;
padding: 8px 10px;
font-family: inherit;
font-size: 10.5px;
font-weight: 600;
letter-spacing: 0.4px;
cursor: pointer;
background: transparent;
border-radius: 8px;
transition: color .15s ease, border-color .15s ease;
`;

    // 상세는 이 안에 모아 한 번에 여닫는다.
    const details = document.createElement('div');

    details.className = 'poe-details';

    details.style.cssText = 'margin-top: 10px;';

    const grid = document.createElement('div');

    grid.style.cssText = `
display: grid;
grid-template-columns: auto 1fr;
gap: 3px 10px;
align-items: baseline;
`;

    // 라벨/값 한 줄을 만들고 값 노드를 돌려준다. updateStatus 는 값만 고쳐 쓴다.
    function addRow(label, key) {

        const l = document.createElement('div');

        l.textContent = label;

        l.style.cssText = `
color: ${C.muted};
font-size: 9.5px;
font-weight: 600;
letter-spacing: 0.6px;
text-transform: uppercase;
white-space: nowrap;
`;

        const v = document.createElement('div');

        v.className = `poe-v-${key}`;

        v.style.cssText = `
text-align: right;
font-variant-numeric: tabular-nums;
white-space: nowrap;
overflow: hidden;
text-overflow: ellipsis;
`;

        grid.appendChild(l);
        grid.appendChild(v);

        return v;

    }

    const vStatus = addRow('Status', 'status');
    const vServer = addRow('Server', 'server');
    const vLive = addRow('Live', 'live');
    const vAlert = addRow('Alert', 'alert');
    const vTeleport = addRow('Teleport', 'teleport');
    const vPoll = addRow('Poll', 'poll');

    const footer = document.createElement('div');

    footer.className = 'poe-version';

    footer.textContent = `v${version}`;

    footer.style.cssText = `
margin-top: 8px;
padding-top: 7px;
border-top: 1px solid rgba(255, 255, 255, 0.12);
color: ${C.faint};
font-size: 9px;
letter-spacing: 0.3px;
text-align: right;
`;

    details.appendChild(grid);
    details.appendChild(footer);

    panel.appendChild(header);
    panel.appendChild(allSw.row);
    panel.appendChild(tabSw.row);
    panel.appendChild(rearmSw.row);
    panel.appendChild(pollCaption);
    panel.appendChild(pollSw.row);
    panel.appendChild(pollIntervalBtn);
    panel.appendChild(detailBtn);
    panel.appendChild(details);

    overlay.appendChild(panel);
    overlay.appendChild(mini);

    // 오버레이가 못 붙어도 알림/텔레포트는 계속 동작해야 한다.
    // (status 는 분리된 노드로 남아 updateStatus 가 그대로 쓴다.)
    //
    // @run-at 이 document-start 라 이 시점에는 body 가 아직 없다.
    // 후킹을 사이트보다 먼저 걸려면 그 편이 맞고 — 특히 라이브 소켓은 우리보다
    // 먼저 열리면 영영 못 본다 — 오버레이만 body 가 생길 때까지 미룬다.
    function attachOverlay() {

        try {

            document.body.appendChild(overlay);

        } catch (e) {

            fail('UI', '오버레이를 body 에 붙이지 못했다'
                 + ' — 상태 표시 없이 계속 진행한다', e);

        }

    }

    if (document.body) {

        attachOverlay();

    } else {

        document.addEventListener('DOMContentLoaded', attachOverlay, { once: true });

    }


    /*********************************************************
     * 버튼 동작
     *********************************************************/
    allSw.row.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setAutoHideout(!autoHideoutArmed, '버튼 클릭');

    };

    tabSw.row.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setTabEnabled(!tabEnabled, '버튼 클릭');

    };

    rearmSw.row.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setRearm(!rearmEnabled, '버튼 클릭');

    };

    pollSw.row.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setPoll(!pollEnabled, '버튼 클릭');

    };

    pollIntervalBtn.onclick = () => {

        if (swallowClickAfterDrag()) return;

        cyclePollInterval();

    };

    miniBtn.onclick = (e) => {

        if (e && e.stopPropagation) e.stopPropagation();

        if (swallowClickAfterDrag()) return;

        setMini(true);

    };

    mini.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setMini(false);

    };

    detailBtn.onclick = () => {

        if (swallowClickAfterDrag()) return;

        setCollapsed(!uiCollapsed);

    };

    function setCollapsed(state) {

        uiCollapsed = state;

        renderCollapsed();
        saveUiPrefs();

    }

    function setMini(state) {

        // 숨기기 전에 지금 높이를 재 둔다 (숨기면 0 이 된다).
        if (state && panel.offsetHeight) uiPanelH = panel.offsetHeight;

        uiMini = state;

        renderMini();
        saveUiPrefs();

        // 크기가 바뀌었으니 창 안에 다시 가둔다 (우하단 기준이라 보통은 그대로다).
        applyUiPos();

    }

    function renderMini() {

        panel.style.display = uiMini ? 'none' : 'block';
        mini.style.display = uiMini ? 'flex' : 'none';

        if (!uiMini) return;

        const active = hideoutActive();

        let dot = C.faint;

        if (active) dot = C.amber;
        else if (pollEnabled) dot = C.green;

        miniDot.style.background = dot;

        const parts = [`이동 ${active ? 'ON' : 'OFF'}`];

        if (pollEnabled) parts.push(`검색 ${pollSw.state.textContent}`);

        miniText.textContent = parts.join(' · ');
        miniText.style.color = active ? C.amber : C.text;

        mini.style.border = active ? GLOW_BORDER : CARD_BORDER;
        mini.style.background = active ? CARD_BG_ON : CARD_BG;

    }

    function renderCollapsed() {

        details.style.display = uiCollapsed ? 'none' : 'block';

        renderDetailBtn();

    }

    // 상세를 접어두면 소켓 상태가 안 보인다. 그런데 "켜뒀는데 소켓이 없다" 는
    // 켜진 줄 알고 자리를 비우게 만드는 상태라 접힌 채로도 드러나야 한다.
    function renderDetailBtn() {

        // 주기 검색 중이면 소켓이 없어도 이동한다 — 경고할 일이 아니다.
        const blind = REQUIRE_LIVE_PUSH && hideoutActive() && liveSocketCount === 0
            && !pollDrivesThisPage();

        detailBtn.textContent = (uiCollapsed ? '자세히 보기  ▾' : '접기  ▴')
            + (blind ? '   · 소켓 없음' : '');

        detailBtn.style.color = blind ? C.red : C.muted;

        detailBtn.style.border = blind
            ? '1px solid rgba(255, 107, 96, 0.65)'
            : WELL_BORDER;

        detailBtn.style.background = blind
            ? 'rgba(255, 107, 96, 0.14)'
            : wellBg();

    }

    // 지금 창 안에 완전히 들어오도록 가둔 좌표.
    //
    // right/bottom 기준이라 왼쪽에 놓을수록 right 가 커진다. 창이 좁아지면
    // (개발자 도구를 열면) 그 큰 값이 그대로 남아 패널이 왼쪽 밖으로 밀려나
    // 사라졌다. 예전에 우하단 고정일 때 문제가 없었던 건 right 가 늘 20 이라
    // 어떤 창 크기에서도 화면 안이었기 때문이다.
    function clampPos(pos) {

        const { w, h } = viewport();

        // 위치는 언제나 "펼친 패널" 기준이다. 작게 접혀 있어도 펼쳤을 때 화면
        // 안에 들어와야 하고, 알약은 그 패널의 윗변 오른쪽에 붙는다 (applyUiPos).
        const pw = (panel && panel.offsetWidth) || PANEL_W;
        const ph = (panel && panel.offsetHeight) || (uiMini ? uiPanelH : PANEL_H);

        return {
            right: clamp(pos.right, 0, Math.max(0, w - pw)),
            bottom: clamp(pos.bottom, 0, Math.max(0, h - ph))
        };

    }

    // 저장된 uiPos 는 "사용자가 원한 자리" 이고, 여기서 가두는 건 그리기용이다.
    // uiPos 자체를 고치지 않는 게 중요하다 — 개발자 도구를 닫아 창이 돌아오면
    // 원래 자리로 복귀해야지, 좁았을 때 밀린 자리에 눌러앉으면 안 된다.
    function applyUiPos() {

        const at = clampPos(uiPos);

        let bottom = at.bottom;

        if (uiMini) {

            const mh = mini.offsetHeight || 30;

            bottom += Math.max(0, uiPanelH - mh);

        }

        overlay.style.right = `${Math.round(at.right)}px`;
        overlay.style.bottom = `${Math.round(bottom)}px`;

    }


    /*********************************************************
     * 끌어서 옮기기
     *
     * 기본 자리가 하필 은신처 버튼과 겹친다는 게 출발점이다. 어느 자리가
     * 안전한지는 사이트 레이아웃과 창 크기에 달렸으니, 고르는 건 사람에게 맡긴다.
     *
     * 버튼 위에서도 끌 수 있게 하되, 4px 을 넘게 움직였을 때만 이동으로 친다.
     * 그러지 않으면 손이 살짝 흔들린 토글이 전부 이동이 되거나 그 반대가 된다.
     * 이동으로 판정되면 뒤따르는 click 은 삼킨다 — 옮기려다 껐다 켜지면 곤란하다.
     *********************************************************/
    const DRAG_THRESHOLD_PX = 4;

    let dragState = null;
    let dragJustFinished = false;

    function swallowClickAfterDrag() {

        if (!dragJustFinished) return false;

        dragJustFinished = false;
        return true;

    }

    function clamp(v, lo, hi) {

        return v < lo ? lo : (v > hi ? hi : v);

    }

    function viewport() {

        const w = (typeof window !== 'undefined' && window.innerWidth) || 1920;
        const h = (typeof window !== 'undefined' && window.innerHeight) || 1080;

        return { w, h };

    }

    overlay.onmousedown = (e) => {

        if (!e || e.button !== 0) return;

        dragState = {
            x: e.clientX,
            y: e.clientY,
            right: uiPos.right,
            bottom: uiPos.bottom,
            moved: false
        };

    };

    function onDragMove(e) {

        if (!dragState) return;

        const dx = e.clientX - dragState.x;
        const dy = e.clientY - dragState.y;

        if (!dragState.moved
            && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD_PX) return;

        dragState.moved = true;

        // right/bottom 기준이라 마우스와 부호가 반대다.
        uiPos = clampPos({
            right: dragState.right - dx,
            bottom: dragState.bottom - dy
        });

        applyUiPos();

        if (e.preventDefault) e.preventDefault();

    }

    function onDragEnd() {

        if (!dragState) return;

        const moved = dragState.moved;

        dragState = null;

        if (!moved) return;

        dragJustFinished = true;
        saveUiPrefs();

        log('UI', `오버레이 위치 저장 (right ${Math.round(uiPos.right)},`
            + ` bottom ${Math.round(uiPos.bottom)})`);

    }

    document.addEventListener('mousemove', onDragMove);
    document.addEventListener('mouseup', onDragEnd);

    // 창 크기가 바뀌면 다시 가둔다. 개발자 도구를 열거나 창을 줄이면 저장된
    // 자리가 화면 밖이 될 수 있고, 그러면 다시 잡을 방법이 없다.
    if (window && window.addEventListener) {

        window.addEventListener('resize', applyUiPos);

    }

    // 두 스위치의 조합을 한 곳에서 그린다. 각자 자기 버튼만 고치게 두면
    // "모든 탭 ON + 이 탭 OFF" 같은 조합에서 화면이 거짓말을 하게 된다.
    //
    // 둘은 대등하지 않다. "모든 탭" 이 상위 조건이고 "이 탭" 은 그 아래서만
    // 의미를 갖는다 — 모든 탭이 OFF 면 이 탭을 뭘로 두든 이동은 없다.
    // 그러니 흐려지는 쪽은 항상 하위다. 상위를 흐리게 하면 종속 관계가 뒤집혀
    // 보이고, "모든 탭 OFF 인데 이 탭 ON 이니까 이 탭은 움직이나?" 로 읽힌다.
    function renderControls() {

        const active = hideoutActive();

        const well = wellBg();

        // 상위 스위치. 어떤 조합에서도 흐려지지 않는다 — 전역 상태를 있는 그대로.
        paintSwitch(allSw, autoHideoutArmed, C.amber,
                    'linear-gradient(180deg, #f7bb52 0%, #e8961a 100%)');

        allSw.row.style.background = well;
        allSw.row.style.border = WELL_BORDER;
        allSw.row.style.opacity = '1';

        // 하위 스위치. 꺼져 있으면 빨강 — 회색으로 두면 "그냥 기본값" 처럼
        // 보이는데, 이건 사용자가 일부러 이 탭만 빼둔 상태다.
        paintSwitch(tabSw, tabEnabled, C.amber,
                    'linear-gradient(180deg, #f7bb52 0%, #e8961a 100%)');

        if (tabEnabled) {

            tabSw.row.style.background = well;
            tabSw.row.style.border = WELL_BORDER;

        } else {

            tabSw.state.style.color = C.red;
            tabSw.track.style.background = 'rgba(255, 107, 96, 0.22)';
            tabSw.track.style.boxShadow =
                'inset 0 0 0 1px rgba(255, 107, 96, 0.65)';
            tabSw.row.style.background = 'rgba(255, 107, 96, 0.10)';
            tabSw.row.style.border = '1px solid rgba(255, 107, 96, 0.45)';

        }

        // 모든 탭이 OFF 면 이 탭 스위치는 아무 일도 하지 않는다. 눌러도 되지만
        // (미리 꺼둘 수 있다) 지금은 결정권이 없다는 걸 흐림으로 말한다.
        tabSw.row.style.opacity = autoHideoutArmed ? '1' : '0.4';

        // 재활성화 스위치. 예약이 걸려 있으면 ON 대신 남은 초를 보여준다 —
        // "모든 탭" 이 OFF 인데 왜 곧 켜지는지가 화면에서 바로 읽혀야 한다.
        paintSwitch(rearmSw, rearmEnabled, C.green,
                    'linear-gradient(180deg, #5fd472 0%, #3aa64d 100%)');

        rearmSw.row.style.background = well;
        rearmSw.row.style.border = WELL_BORDER;

        if (rearmEnabled && rearmAt !== null) {

            const left = Math.max(0, Math.ceil((rearmAt - Date.now()) / 1000));

            rearmSw.state.textContent = `${left}s`;

        }

        // 카드가 빛나는 건 "지금 여기서 실제로 이동한다" 는 뜻이어야 한다.
        // 모든 탭만 켜진 상태에서 빛나면 재워둔 탭이 작동 중인 것처럼 보인다.
        renderPollControls(well);

        panel.style.background = active ? CARD_BG_ON : CARD_BG;
        panel.style.border = active ? GLOW_BORDER : CARD_BORDER;
        panel.style.boxShadow = active ? GLOW_SHADOW : CARD_SHADOW;

        renderMini();

        renderDetailBtn();

    }

    // 이 탭만 재우거나 깨운다. 저장소에 쓰지 않으므로 다른 탭은 영향받지 않고,
    // 새로고침하면 기본값(사용)으로 돌아온다 — "임시" 스위치라 그게 맞다.
    function setTabEnabled(state, reason) {

        log('UI', `이 탭 자동이동 ${state ? 'ON' : 'OFF'}`
            + (reason ? ` — ${reason}` : ''));

        tabEnabled = state;

        // 재우는 순간 대기 중이거나 예약된 이동도 함께 취소한다.
        // 안 그러면 방금 정지시켰는데 몇 초 뒤에 끌려간다.
        if (!state) cancelHideout();

        renderControls();

    }

    // 이 탭에만 상태를 적용한다. 저장소에 쓰지 않으므로 다른 탭에서 온 변경을
    // 반영할 때 쓴다 (여기서 쓰면 탭끼리 서로 되쏘며 무한 반복한다).
    //
    // reason 은 왜 상태가 바뀌었는지 한 줄에 함께 남기기 위한 것이다.
    // 자동 해제 / 버튼 클릭 / 다른 탭을 콘솔에서 구분할 수 있어야 한다.
    // 모든 탭 스위치가 바뀐 횟수. 되돌리기가 "그 사이 아무도 손대지 않았는가" 를
    // 판별하는 데 쓴다. 상태값만 보면 우리가 끈 것과 사용자가 끈 것을 구분할 수
    // 없다 — 둘 다 그냥 OFF 다.
    let armedChangeSeq = 0;

    function applyAutoHideout(state, reason) {

        log('UI', `모든 탭 자동이동 ${state ? 'ON' : 'OFF'}`
            + (reason ? ` — ${reason}` : ''));

        autoHideoutArmed = state;
        armedChangeSeq++;

        // 스위치가 바뀌면 걸려 있던 재활성화는 의미를 잃는다.
        //   사람이 켰다 → 이미 켜져 있다
        //   사람이 껐다 → 그 뜻이 최신이다
        //   재활성화가 켰다 → 할 일을 마쳤다
        // 이동 직후의 자동 해제도 여기를 지나지만, 예약은 그 뒤에 걸리므로 영향이 없다.
        cancelRearm();

        // 끄면 대기 중이거나 예약된 텔레포트도 함께 취소한다.
        // 다른 탭이 껐을 때도 이 경로를 타므로 예약된 클릭이 확실히 취소된다.
        if (!state) cancelHideout();

        renderControls();

    }

    // 이 탭에 적용하고 다른 탭에도 전파한다. 사용자 조작과 자동 해제가 쓰는 쪽.
    function setAutoHideout(state, reason) {

        applyAutoHideout(state, reason);

        lsWrite(LS_ARMED, state ? '1' : '0');

    }


    /*********************************************************
     * 자동 재활성화
     *********************************************************/
    // 이 탭에만 적용한다 (다른 탭에서 온 변경을 반영할 때도 이쪽).
    function applyRearm(state, reason) {

        log('UI', `30초 후 다시 켜기 ${state ? 'ON' : 'OFF'}`
            + (reason ? ` — ${reason}` : ''));

        rearmEnabled = state;

        // 끄는 순간 걸려 있던 예약도 취소한다. 안 그러면 방금 껐는데 몇 초 뒤에 켜진다.
        if (!state) cancelRearm();

        renderControls();

    }

    function setRearm(state, reason) {

        applyRearm(state, reason);

        lsWrite(LS_REARM, state ? '1' : '0');

    }

    function readSharedRearm() {

        return lsRead(LS_REARM) === '1';

    }

    function cancelRearm() {

        if (rearmTimeoutId !== null) {

            clearTimeout(rearmTimeoutId);
            rearmTimeoutId = null;

        }

        if (rearmTickId !== null) {

            clearTimeout(rearmTickId);
            rearmTickId = null;

        }

        if (rearmAt === null) return;

        rearmAt = null;
        rearmSeq = null;

        renderControls();

    }

    // 남은 초를 1초마다 다시 그린다. setInterval 대신 setTimeout 을 잇는다 —
    // 취소 지점이 하나뿐이라 새는 타이머가 안 생긴다.
    function scheduleRearmTick() {

        rearmTickId = setTimeout(() => {

            rearmTickId = null;

            if (rearmAt === null) return;

            renderControls();
            scheduleRearmTick();

        }, 1000);

    }

    // 이동 후 자동으로 꺼진 직후에 부른다. 쿨다운이 끝나는 시점에 다시 켠다.
    // 쿨다운과 맞추는 이유: 그보다 일찍 켜도 쿨다운에 막혀 이동하지 않으니
    // "켜져 있는데 안 움직이는" 헷갈리는 구간만 생긴다.
    function scheduleRearm(itemId) {

        if (!rearmEnabled) return;

        cancelRearm();

        const last = getLastTeleportMs();
        const delay = last === null
            ? COOLDOWN_MS
            : Math.max(0, last + COOLDOWN_MS - Date.now());

        rearmAt = Date.now() + delay;
        rearmSeq = armedChangeSeq;

        log('UI', `${Math.ceil(delay / 1000)}s 후 모든 탭 자동이동을 다시 켠다`
            + ` id=${shortId(itemId)}`);

        rearmTimeoutId = setTimeout(() => {

            rearmTimeoutId = null;

            const seq = rearmSeq;

            // 표시용 상태를 먼저 비운다. 아래에서 켜든 안 켜든 예약은 끝났다.
            cancelRearm();

            if (!rearmEnabled) return;

            // 그 사이 누가(사람이든 다른 탭이든) 스위치를 건드렸으면 그쪽이 최신 의사다.
            // applyAutoHideout 이 예약을 취소하므로 보통 여기까지 오지 않지만,
            // 저장소를 못 쓰는 환경 등 예외 경로를 위해 한 번 더 본다.
            if (armedChangeSeq !== seq || autoHideoutArmed) {

                log('UI', '재활성화 생략: 그 사이 스위치가 바뀌었다');
                return;

            }

            setAutoHideout(true, `쿨다운 종료 — 자동으로 다시 켬 id=${shortId(itemId)}`);

        }, delay);

        scheduleRearmTick();

        renderControls();

    }


    /*********************************************************
     * 상태 표시
     *********************************************************/
    // 서버 헬스체크 콜백이 'Notified' 를 즉시 덮어쓰지 않도록 마지막 상태를 기억한다.
    let statusText = 'Running';

    // 값 + 색을 함께 쓴다. 색만으로 뜻을 전하지 않도록 글자도 항상 같이 바꾼다.
    function setValue(node, text, color) {

        node.textContent = text;
        node.style.color = color || C.text;

    }

    function updateStatus(text) {

        if (text !== undefined) statusText = text;

        const fmt = (d) => (d ? d.toLocaleTimeString() : '—');

        setValue(vStatus, statusText);

        setValue(vServer,
                 serverAlive ? '● ON' : '● OFF',
                 serverAlive ? C.green : C.faint);

        // Live 는 라이브 소켓이 실제로 관찰되고 있는지 눈으로 확인하는 줄이다.
        // 소켓이 0이면 자동 이동은 절대 발동하지 않으므로(REQUIRE_LIVE_PUSH)
        // 그건 "정보" 가 아니라 "고장" 이다. 빨간색으로 띄운다.
        if (liveSocketCount) {

            setValue(vLive, `● ${liveSocketCount} / 푸시 ${livePushCount}`, C.green);

        } else if (pollDrivesThisPage()) {

            setValue(vLive, '● 없음 (주기 검색 중)', C.faint);

        } else {

            setValue(vLive, '● 소켓 없음',
                     REQUIRE_LIVE_PUSH ? C.red : C.faint);

        }

        setValue(vPoll, pollStatusText(), pollStatusColor());

        setValue(vAlert, fmt(lastAlert), lastAlert ? C.text : C.faint);
        setValue(vTeleport, fmt(lastTeleport), lastTeleport ? C.text : C.faint);

        // 소켓이 죽고 사는 건 접기 버튼에도 나타나야 한다 (상세를 접어둘 수 있으므로).
        renderDetailBtn();

    }

    applyUiPos();
    renderCollapsed();

    updateStatus('Running');


    /*********************************************************
     * hideout 클릭
     *********************************************************/
    const HIDEOUT_BTN_SELECTOR = 'button.direct-btn';

    // 결과 행은 <div class="row" data-id="<fetch 응답의 r.id>"> 형태다.
    //
    // 검증 범위
    //   POE1(/trade)  — 실제 응답과 DOM 을 짝으로 대조해
    //     data-id === result[].id === result[].item.id 확인. 브라우저에서도 동작 확인.
    //   POE2(/trade2) — 실제 결과 행 outerHTML 로 확인. 마크업이 POE1 과 같다.
    //     <div class="row" data-id="898efb…(64자리 16진수)">
    //       … <button class="btn btn-xs btn-default direct-btn">은신처로 이동</button>
    //     클래스가 여럿 붙지만 direct-btn 이 있으므로 셀렉터가 그대로 물린다.
    //     행 안의 다른 버튼은 ignore-btn(플레이어 차단)이라 겹치지 않는다.
    //     라이브 푸시로 그려진 행에서도 브라우저 동작 확인 (버튼 대기 → 발견 → 클릭).
    //
    // 구조가 다르면 알림은 그대로 동작하고(JSON 기반) 자동 은신처만 실패하며,
    // 대기 타임아웃에서 "행이 렌더링되지 않음" 경고로 드러난다.
    //
    // 이 함수는 MutationObserver 가 렌더링 중 수십 번 호출한다. 그래서 탐색 실패는
    // 한 번만 찍는다 (매 호출마다 찍으면 콘솔이 잠겨 정작 원인을 못 본다).
    let rowLookupFailReported = false;

    function findRow(itemId) {

        if (!itemId) return null;

        try {

            return document.querySelector(
                `div.row[data-id="${CSS.escape(itemId)}"]`
            );

        } catch (e) {

            if (!rowLookupFailReported) {

                rowLookupFailReported = true;

                fail('HIDEOUT', `행 탐색 실패 id=${shortId(itemId)}`
                     + ' (이후 동일 오류는 생략한다)', e);

            }

            return null;

        }

    }

    // 트리거한 매물의 행만 노린다.
    // 화면 위치로 고르면 안 된다: JSON 후킹은 Vue 렌더링 전에 발화하므로,
    // 그 시점의 맨 위 행은 직전(오래된) 매물이다.
    //
    // 여기서는 못 찾아도 로그를 남기지 않는다. MutationObserver 가 렌더링 중에
    // 수십 번 호출하므로 콘솔이 잠긴다. 진단 로그는 대기 타임아웃에서 한 번만 찍는다.
    function findHideoutButton(itemId) {

        const row = findRow(itemId);

        if (!row) return null;

        // 행 안에서는 direct-btn 이 은신처 버튼 하나뿐이다 (차단은 ignore-btn).
        return row.querySelector(HIDEOUT_BTN_SELECTOR);

    }

    let hideoutObserver = null;
    let hideoutWaitTimeoutId = null;
    let hideoutClickTimeoutId = null;

    // 버튼 탐색만 중단한다 (관찰자 + 탐색 타임아웃).
    function stopWaitingForHideout() {

        if (hideoutObserver) {
            hideoutObserver.disconnect();
            hideoutObserver = null;
        }

        if (hideoutWaitTimeoutId !== null) {
            clearTimeout(hideoutWaitTimeoutId);
            hideoutWaitTimeoutId = null;
        }

    }

    // 진행 중인 텔레포트 자체를 취소한다 (예약된 클릭까지 포함).
    function cancelHideout() {

        stopWaitingForHideout();

        if (hideoutClickTimeoutId !== null) {
            clearTimeout(hideoutClickTimeoutId);
            hideoutClickTimeoutId = null;
        }

        hideoutPending = false;

    }

    // 쿨다운 기준 시각. 다른 탭의 이동까지 포함해야 하므로 저장소를 함께 본다.
    // 저장소를 못 읽는 환경에서도 이 탭의 쿨다운은 유지된다.
    function getLastTeleportMs() {

        const shared = readSharedTeleportMs();
        const local = lastTeleport ? lastTeleport.getTime() : null;

        if (shared === null) return local;
        if (local === null) return shared;

        return Math.max(shared, local);

    }

    // 남은 쿨다운(ms). 0 이면 발동 가능.
    function hideoutCooldownRemaining() {

        const last = getLastTeleportMs();

        if (last === null) return 0;

        const elapsed = Date.now() - last;

        return elapsed >= COOLDOWN_MS ? 0 : COOLDOWN_MS - elapsed;

    }

    // 쿨다운: 마지막 실제 텔레포트로부터 COOLDOWN_MS 가 지나야 다시 발동한다.
    // 어느 탭에서 이동했는지는 상관없다.
    function canTriggerHideout(itemId) {

        if (hideoutPending) {

            log('HIDEOUT', `skip: 이미 진행 중 id=${shortId(itemId)}`);
            return false;

        }

        const remaining = hideoutCooldownRemaining();

        if (remaining > 0) {

            log('HIDEOUT',
                `skip: 쿨다운 ${Math.ceil(remaining / 1000)}s 남음 (탭 공유)`
                + ` id=${shortId(itemId)}`);

            return false;

        }

        return true;

    }

    function clickHideoutButton(btn, itemId) {

        const delay = randomDelay();

        log('HIDEOUT', `click 예약 ${delay}ms 후 id=${shortId(itemId)}`);

        hideoutClickTimeoutId = setTimeout(() => {

            hideoutClickTimeoutId = null;

            // 클릭이 나가면 이후 억제는 lastTeleport 기반 쿨다운이 담당한다.
            hideoutPending = false;

            // 예약과 실행 사이(최대 randomDelay)에 다른 탭이 이동했을 수 있다.
            // canTriggerHideout 은 예약 시점에만 봤으므로 여기서 한 번 더 본다.
            const remaining = hideoutCooldownRemaining();

            if (remaining > 0) {

                log('HIDEOUT',
                    `click 취소: 그 사이 다른 탭이 이동함`
                    + ` (쿨다운 ${Math.ceil(remaining / 1000)}s 남음) id=${shortId(itemId)}`);

                return;

            }

            simulateHumanClick(btn, itemId);

        }, delay);

    }

    function waitForHideoutButton(itemId) {

        // 이전 대기가 남아 있으면 정리한다 (관찰자 중복 방지).
        stopWaitingForHideout();

        hideoutPending = true;

        // 해당 행이 이미 렌더링돼 있으면 MutationObserver 는 발화하지 않으므로 먼저 확인한다.
        const existing = findHideoutButton(itemId);

        if (existing) {

            log('HIDEOUT', `버튼 이미 존재 id=${shortId(itemId)}`);
            clickHideoutButton(existing, itemId);
            return;

        }

        log('HIDEOUT', `버튼 대기 시작 id=${shortId(itemId)}`);

        hideoutObserver = new MutationObserver(() => {

            const btn = findHideoutButton(itemId);

            if (!btn) return;

            log('HIDEOUT', `버튼 발견 id=${shortId(itemId)}`);

            stopWaitingForHideout();
            clickHideoutButton(btn, itemId);

        });

        // document-start 로 앞당겼으므로 body 가 없을 수도 있다 (실제로는 결과 행이
        // 렌더링된 뒤에나 여기 오지만, null 을 넘기면 관찰 자체가 터진다).
        hideoutObserver.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true
        });

        // 끝내 안 나타나면 포기한다. 없으면 페이지가 살아 있는 동안 body 전체를 계속 관찰한다.
        hideoutWaitTimeoutId = setTimeout(() => {

            // 왜 못 찾았는지를 구분해 찍는다. 두 원인의 대처가 완전히 다르다.
            //   행 자체가 없음      → 렌더링 지연 / 필터에 걸려 화면에 안 뜬 매물
            //   행은 있고 버튼 없음 → 마크업 변경. 셀렉터를 고쳐야 한다.
            if (!findRow(itemId)) {

                warn('HIDEOUT',
                     `포기: ${HIDEOUT_WAIT_TIMEOUT_MS}ms 안에 행이 렌더링되지 않음`
                     + ` id=${shortId(itemId)}`);

            } else {

                fail('HIDEOUT',
                     `포기: 행은 있으나 "${HIDEOUT_BTN_SELECTOR}" 가 없음`
                     + ` — 거래소 마크업 변경 의심 id=${shortId(itemId)}`);

            }

            // 다른 행의 버튼으로 폴백하지 않는다. 오래된 매물로 텔레포트하는 것보다
            // 아무 것도 안 하는 편이 낫다.
            cancelHideout();
            updateStatus('HO timeout');

        }, HIDEOUT_WAIT_TIMEOUT_MS);

    }

    function simulateHumanClick(element, itemId) {

        if (!element) {

            fail('HIDEOUT', `click 중단: 버튼 요소가 없다 id=${shortId(itemId)}`);
            updateStatus('HO click failed');
            return;

        }

        try {

            // 버튼의 화면상 실제 좌표 및 정중앙 위치 계산
            const rect = element.getBoundingClientRect();
            const x = rect.left + (rect.width / 2);
            const y = rect.top + (rect.height / 2);

            // 사람의 클릭을 모방하기 위한 공통 이벤트 옵션
            const eventOptions = {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                clientX: x,
                clientY: y
            };

            // 마우스 올리기 (Hover)
            element.dispatchEvent(new MouseEvent("mouseover", eventOptions));
            element.dispatchEvent(new MouseEvent("mouseenter", eventOptions));

            // 포커스 주기 (클릭 전 포커스가 가는 동작 모방)
            element.focus && element.focus();

            // 마우스 버튼 누르기
            element.dispatchEvent(new MouseEvent("mousedown", eventOptions));
            element.dispatchEvent(new MouseEvent("mouseup", eventOptions));
            element.dispatchEvent(new MouseEvent("click", eventOptions));

        } catch (e) {

            // 이벤트 디스패치가 던지면 텔레포트는 일어나지 않았다.
            // lastTeleport 를 갱신하지 않으므로 쿨다운도 걸리지 않는다.
            fail('HIDEOUT', `click 실패 id=${shortId(itemId)}`, e);
            updateStatus('HO click failed');
            return;

        }

        log('HIDEOUT', `click 완료 id=${shortId(itemId)}`);

        // 실제로 클릭이 나간 시점만 텔레포트로 기록한다.
        // 클릭이 나갔다는 것과 이동했다는 것은 다르다. 실제 이동은 그 뒤 거래소가
        // 보내는 POST /api/trade/whisper 가 결정한다. 그게 404 면 매물이 이미
        // 사라졌거나 토큰이 만료된 것이고, 우리는 제자리에 서 있다.
        //
        // 그래서 여기서는 "성공했다고 보고 되돌릴 준비를 해둔다". 낙관적으로
        // 처리하는 이유는, 응답을 못 보는 환경(구형 브라우저)에서도 자동 해제가
        // 동작해야 하기 때문이다 — 못 보면 계속 이동하는 쪽이 훨씬 위험하다.
        const prevTeleportMs = getLastTeleportMs();

        lastTeleport = new Date();
        updateStatus('Teleported');

        // 다른 탭도 같은 쿨다운을 적용해야 한다.
        lsWrite(LS_LAST_TELEPORT, String(lastTeleport.getTime()));

        pendingTeleport = {
            at: Date.now(),
            id: itemId,
            prevTeleportMs,
            turnedOff: false
        };

        // 이동에 성공했으면 여기서 멈춘다. 실패 경로에서는 끄지 않는다
        // (클릭이 안 나갔으므로 이동도 없었고, 다음 매물에서 다시 시도해야 한다).
        if (DISARM_AFTER_TELEPORT && autoHideoutArmed) {

            setAutoHideout(false, `이동 1회 완료 후 자동으로 끔 id=${shortId(itemId)}`);

            pendingTeleport.turnedOff = true;

        }

        // 이 시점 이후의 스위치 변경은 전부 사용자(또는 다른 탭)의 뜻이다.
        pendingTeleport.seq = armedChangeSeq;

        // 자동으로 끈 경우에만 재활성화를 건다. 원래 꺼져 있었으면 켤 이유가 없다.
        if (pendingTeleport.turnedOff) scheduleRearm(itemId);

    }


    /*********************************************************
     * 이동 성패 확인 (whisper 응답)
     *
     * 은신처 버튼을 누르면 거래소가 POST /api/trade/whisper 를 보낸다.
     * 그게 404 면 이동은 일어나지 않았다 (매물이 이미 팔렸거나 토큰 만료).
     * 그런데도 스위치가 꺼지고 쿨다운까지 걸리면, 자리를 비운 사이 다음 매물을
     * 통째로 놓친다 — 아무 일도 안 했는데 벌만 받는 셈이다.
     *
     * 응답을 보는 방법으로 PerformanceObserver 를 쓴다. fetch 나 XHR 를 또
     * 갈아끼우지 않고 읽기만 하면 되고, 사이트가 어느 쪽을 쓰든 잡힌다.
     * responseStatus 는 same-origin 에서만 노출되는데 여기가 그렇다.
     *
     * 못 쓰는 환경이면 예전 동작(낙관적 해제)으로 남는다. 경고는 한 번 남긴다.
     *********************************************************/
    const WHISPER_RE = /\/api\/trade2?\/whisper/;

    // 클릭은 나갔고 아직 성패를 모르는 이동. 되돌리는 데 필요한 것만 담는다.
    let pendingTeleport = null;

    function onTeleportRejected(status) {

        const p = pendingTeleport;

        pendingTeleport = null;

        // 이동하지 않았으니 재활성화 예약도 의미가 없다. 아래에서 바로 되켜거나,
        // 사용자가 그 사이 바꿨다면 그대로 둔다.
        cancelRearm();

        fail('HIDEOUT',
             `이동 실패: 거래소가 HTTP ${status} 로 거절했다 id=${shortId(p.id)}`
             + ' — 매물이 이미 사라졌거나 토큰이 만료됐다. 되돌린다.');

        // 쿨다운을 원래대로. 이동하지 않았으니 30초를 벌 이유가 없다.
        if (p.prevTeleportMs === null) {

            lastTeleport = null;
            lsRemove(LS_LAST_TELEPORT);

        } else {

            lastTeleport = new Date(p.prevTeleportMs);
            lsWrite(LS_LAST_TELEPORT, String(p.prevTeleportMs));

        }

        // 자동으로 껐던 것만, 그리고 그 뒤로 아무도 손대지 않았을 때만 되켠다.
        // 사용자가 그 사이 껐다 켰다 했다면 그쪽이 최신 의사다.
        if (p.turnedOff && armedChangeSeq === p.seq && !autoHideoutArmed) {

            setAutoHideout(true, `이동 실패(HTTP ${status}) — 자동으로 끈 것을 되돌림`);

        }

        updateStatus(`HO 실패 ${status}`);

    }

    let whisperStatusMissingReported = false;

    function onWhisperEntry(entry) {

        if (!pendingTeleport) return;

        // 우리 클릭과 무관한(사용자가 직접 보낸) 귓속말까지 성패로 삼으면 안 된다.
        if (Date.now() - pendingTeleport.at > TELEPORT_VERIFY_MS) {

            pendingTeleport = null;
            return;

        }

        const status = entry.responseStatus;

        if (typeof status !== 'number' || status === 0) {

            if (!whisperStatusMissingReported) {

                whisperStatusMissingReported = true;

                warn('HIDEOUT', 'whisper 응답 코드를 읽을 수 없다'
                     + ' — 이동 성패를 확인하지 못한다 (이후 동일 경고는 생략)');

            }

            pendingTeleport = null;
            return;

        }

        if (status >= 400) {

            onTeleportRejected(status);
            return;

        }

        log('HIDEOUT', `이동 확인: whisper HTTP ${status}`
            + ` id=${shortId(pendingTeleport.id)}`);

        pendingTeleport = null;

    }

    function installWhisperWatch() {

        if (typeof PerformanceObserver !== 'function') {

            warn('INIT', 'PerformanceObserver 가 없어 이동 성패를 확인할 수 없다'
                 + ' — 404 로 이동에 실패해도 자동으로 꺼진 채로 남는다.');

            return;

        }

        try {

            const observer = new PerformanceObserver((list) => {

                try {

                    for (const entry of list.getEntries()) {

                        if (WHISPER_RE.test(entry.name)) onWhisperEntry(entry);
                        else if (TRADE_API_RE.test(entry.name)) onTradeApiEntry(entry);

                    }

                } catch (e) {

                    fail('HIDEOUT', 'whisper 응답 처리 중 예외', e);

                }

            });

            observer.observe({ type: 'resource', buffered: true });

            log('INIT', 'whisper 응답 관찰 시작');

        } catch (e) {

            fail('INIT', 'whisper 응답 관찰을 걸지 못했다'
                 + ' — 이동 성패를 확인하지 못한다', e);

        }

    }


    /*********************************************************
     * 알림
     *********************************************************/
    let gmNotifyMissingReported = false;

    // desktop: true 면 하이라이트와 함께 데스크톱 알림(제목/본문)도 띄운다.
    function focusTab(itemName, desktop = false) {

        try {

            document.title = '🔔🔔' + itemName;

        } catch (e) {

            // 이전에는 통째로 삼켰다. 탭 제목이 안 바뀌는 이유를 알 수 없었다.
            warn('ALERT', '탭 제목 변경 실패', e);

        }

        // 제목만 바꾸면 다른 탭을 보고 있을 때 눈에 안 띈다. 그런데 페이지 스크립트는
        // 다른 탭을 앞으로 가져올 수 없다 (window.focus() 는 브라우저가 막는다).
        // Tampermonkey 의 highlight 는 확장 권한으로 이 탭을 활성화하고 창에 포커스를 준다.
        //
        // text 없이 highlight 만 준다 — 데스크톱 알림은 로컬 서버 몫이라 중복으로 띄우지 않는다.
        // 탭이 활성화되면 창 제목이 위의 🔔🔔 제목이 되므로, 로컬 서버는 그 제목으로
        // 창을 찾아 OS 전면으로 끌어온다.
        if (typeof GM_notification !== 'function') {

            if (!gmNotifyMissingReported) {

                gmNotifyMissingReported = true;

                warn('ALERT', 'GM_notification 을 쓸 수 없다'
                     + ' — @grant GM_notification 누락이거나 Tampermonkey 가 비활성 상태다.'
                     + ' 탭 활성화 없이 제목만 바꾼다 (이후 동일 경고는 생략)');

            }

            return;

        }

        try {

            if (desktop) {

                GM_notification({
                    title: 'POE 거래소 — 새 매물',
                    text: itemName,
                    highlight: true,
                    timeout: 15000
                });

                log('ALERT', '탭 활성화 + 데스크톱 알림 요청 (로컬 서버 꺼짐)');

            } else {

                GM_notification({ highlight: true });

                log('ALERT', '탭 활성화 요청');

            }

        } catch (e) {

            warn('ALERT', '탭 활성화 실패', e);

        }

    }


    /*********************************************************
     * 아이템 이름
     *********************************************************/
    function getItemName(r) {

        const item = r.item || {};

        if (item.name && item.name.trim()) {
            return `${item.name} ${item.typeLine||""}`.trim();
        }

        return item.typeLine || item.baseType || "Unknown Item";

    }


    /*********************************************************
     * 가격
     *********************************************************/
    function formatPrice(listing) {

        const price = listing?.price;

        if (!price) return "N/A";

        const amount = price.amount;
        const currency = price.currency;

        // amount 0 은 유효한 값이다 (가격을 잘못 매긴 헐값 매물).
        // falsy 검사로 걸러내면 정작 제일 중요한 매물의 가격이 N/A 가 된다.
        if (amount == null || !currency) return "N/A";

        return `${amount} ${currency}`;

    }


    /*********************************************************
     * 로컬 서버 alert
     *********************************************************/
    // @grant 누락이나 확장 비활성으로 GM API 가 없으면, 원인을 못 찾고
    // "알림이 안 온다" 로만 보인다. 한 번 명시적으로 찍는다.
    let gmMissingReported = false;

    function gmAvailable(scope) {

        if (typeof GM_xmlhttpRequest === 'function') return true;

        if (!gmMissingReported) {

            gmMissingReported = true;

            fail(scope, 'GM_xmlhttpRequest 를 쓸 수 없다'
                 + ' — @grant 누락이거나 Tampermonkey 가 비활성 상태다.'
                 + ' 로컬 서버 알림이 전부 동작하지 않는다.');

        }

        return false;

    }

    // GM_xmlhttpRequest 의 onload 는 404/500 에도 호출된다.
    // 상태 코드를 안 보면 죽은 서버를 살아 있다고 표시한다.
    function isOk(res) {

        return !!res && res.status >= 200 && res.status < 300;

    }

    // 서버 상태는 바뀔 때만 찍는다. 매 알림마다 찍으면 실제 오류가 묻힌다.
    function setServerAlive(alive, scope, reason) {

        if (serverAlive !== alive) {

            const line = `server ${alive ? 'UP' : 'DOWN'}`
                + (reason ? ` — ${reason}` : '');

            if (alive) log(scope, line);
            else warn(scope, line);

        }

        serverAlive = alive;
        updateStatus();   // 서버 표시만 갱신, Status 문구는 유지

    }

    function postAlert(payload) {

        let body;

        try {

            body = JSON.stringify(payload);

        } catch (e) {

            fail('ALERT', `payload 직렬화 실패 id=${shortId(payload?.id)}`, e);
            return;

        }

        GM_xmlhttpRequest({

            method: "POST",
            url: `${SERVER_BASE}/alert`,
            headers: {
                "Content-Type": "application/json"
            },
            data: body,

            // 이 요청에는 원래 콜백이 하나도 없었다. 서버가 500 을 주거나
            // 연결이 끊겨도 콘솔에 아무 흔적이 남지 않아 조용히 알림을 잃었다.
            onload: (res) => {

                if (isOk(res)) {

                    log('ALERT', `sent id=${shortId(payload?.id)} (HTTP ${res.status})`);
                    return;

                }

                fail('ALERT',
                     `서버가 알림을 거부: HTTP ${res.status} id=${shortId(payload?.id)}`,
                     res.responseText);

            },

            onerror: (res) => {

                fail('ALERT',
                     `알림 전송 실패 id=${shortId(payload?.id)}`,
                     res?.error ?? res);

            },

            ontimeout: () => {

                fail('ALERT', `알림 전송 타임아웃 id=${shortId(payload?.id)}`);

            }

        });

    }

    function sendAlertIfServerAlive(payload) {

        if (!gmAvailable('ALERT')) {

            setServerAlive(false, 'ALERT', 'GM_xmlhttpRequest 없음');
            return;

        }

        let finished = false;

        const timeout = setTimeout(() => {

            if (finished) return;

            // finished 를 세우지 않는다. 늦게 도착한 응답은 그대로 반영해야 한다.
            setServerAlive(false, 'ALERT',
                           `health 응답 없음 (>${HEALTH_TIMEOUT_MS}ms)`);

        }, HEALTH_TIMEOUT_MS);

        GM_xmlhttpRequest({

            method: "GET",
            url: `${SERVER_BASE}/health`,

            onload: (res) => {

                finished = true;
                clearTimeout(timeout);

                if (!isOk(res)) {

                    setServerAlive(false, 'ALERT', `health HTTP ${res.status}`);
                    return;

                }

                setServerAlive(true, 'ALERT');

                postAlert(payload);

            },

            onerror: () => {

                finished = true;
                clearTimeout(timeout);

                setServerAlive(false, 'ALERT',
                               `health 연결 실패 (${SERVER_BASE} 미기동?)`);

            },

            ontimeout: () => {

                finished = true;
                clearTimeout(timeout);

                setServerAlive(false, 'ALERT', 'health 요청 타임아웃');

            }

        });

    }


    /*********************************************************
     * 서버 체크
     *********************************************************/
    function checkServerAliveOnce() {

        if (!gmAvailable('INIT')) {

            setServerAlive(false, 'INIT', 'GM_xmlhttpRequest 없음');
            return;

        }

        GM_xmlhttpRequest({

            method: "GET",
            url: `${SERVER_BASE}/health`,

            onload: (res) => {

                if (isOk(res)) setServerAlive(true, 'INIT');
                else setServerAlive(false, 'INIT', `health HTTP ${res.status}`);

            },

            onerror: () => {

                setServerAlive(false, 'INIT',
                               `health 연결 실패 (${SERVER_BASE} 미기동?)`);

            },

            ontimeout: () => {

                setServerAlive(false, 'INIT', 'health 요청 타임아웃');

            }

        });

    }

    // Set/Map 모두 삽입 순서를 유지하므로, 상한을 넘으면 앞쪽(가장 오래된)부터 버린다.
    // 순회 중 현재 항목을 지우는 건 두 자료구조 모두 안전하다.
    function trimOldest(coll, max) {

        if (coll.size <= max) return;

        const overflow = coll.size - max;
        let removed = 0;

        for (const old of coll.keys()) {
            coll.delete(old);
            if (++removed >= overflow) break;
        }

    }

    function expireOlderThan(map, now, ttl) {

        for (const [k, at] of map) {

            if (now - at > ttl) map.delete(k);

        }

    }

    function rememberItemId(id) {

        usedItemIds.add(id);
        trimOldest(usedItemIds, MAX_USED_IDS);

    }


    /*********************************************************
     * 라이브 소켓 (자동 이동 허용 목록)
     *
     * /search 를 가로채 검색 결과를 빼는 방식은 실패했다. 거래소가 검색 응답을
     * Response.prototype.json 으로 읽지 않아 후킹에 아예 걸리지 않는다
     * (fetch 응답만 잡히고 진단 로그에도 다른 /api 응답이 안 남았다).
     *
     * 그래서 반대 방향으로 간다. "검색 결과를 뺀다" 가 아니라
     * "라이브 소켓이 밀어준 매물만 허용한다".
     *
     * 이쪽이 신호로서 더 정확하다. 사용자가 원하는 건 정확히 "라이브 검색에
     * 걸린 매물로만 이동" 이고, 그걸 아는 유일한 출처가 소켓이다.
     * 실패 방향도 낫다 — 신호를 놓치면 이동을 안 할 뿐, 엉뚱한 이동은 없다.
     *
     * 대신 신호를 놓치면 기능이 통째로 죽으므로 조용히 죽으면 안 된다.
     *   - 관찰한 소켓 URL 을 소켓당 한 번 남긴다
     *   - 형식을 못 알아본 메시지 원문을 한 번 남긴다
     *   - 오버레이에 Live 카운터를 띄운다 (소켓이 살아 있는지 눈으로 확인)
     *   - 막을 때마다 왜 막았는지 남긴다
     * 그래도 안 되면 REQUIRE_LIVE_PUSH 를 false 로 내려 예전 동작으로 되돌린다.
     *********************************************************/
    const MAX_LIVE_IDS = 500;

    // 소켓이 알려준 뒤 이 시간 안에 fetch 되지 않으면 잊는다.
    // 정상이면 수백 ms 안에 fetch 되므로 넉넉한 값이다.
    const LIVE_PUSH_TTL_MS = 5 * 60_000;

    // 소켓이 밀어준 매물 id → 수신 시각(ms).
    const livePushIds = new Map();

    // 소켓이 준 fetch 토큰 → 수신 시각(ms).
    //
    // 카카오 거래소의 라이브 프로토콜은 매물 id 를 보내지 않는다. 서명된 토큰
    // 하나를 보내고, 사이트는 그 토큰을 fetch 경로에 그대로 박아 요청한다.
    //   소켓  {"result":"eyJ0eXAi...<JWT>"}
    //   요청  /api/trade/fetch/eyJ0eXAi...<JWT>?query=<검색id>
    // 매물 id 는 응답 본문에만 나온다 (목록이 토큰 서명 안에 봉인돼 있다).
    //
    // 그래서 id 대신 토큰을 대조한다. 토큰은 푸시마다 유일하므로 추측이 아니라
    // 증명이다 — 그 URL 로 온 응답은 그 푸시가 맞다.
    const livePushTokens = new Map();

    const hookedSockets = new WeakSet();

    // 소켓 원문을 앞쪽 몇 건만 그대로 남긴다.
    //
    // 앞 버전은 "{"new":[...]} 가 아닌 메시지" 만 1회 남겼는데, 그 조건 자체가
    // 형식을 안다고 전제한 것이었다. 실제로는 매물이 떴는데도 아무 로그가 없었다.
    // 무엇이 오는지 모를 때는 판단하지 말고 원문을 남겨야 한다.
    const MAX_RAW_LIVE_LOGS = 8;

    let rawLiveLogged = 0;

    function logRawLive(kind, preview) {

        if (rawLiveLogged >= MAX_RAW_LIVE_LOGS) return;

        rawLiveLogged++;

        log('LIVE', `원문 #${rawLiveLogged} [${kind}] ${preview}`
            + (rawLiveLogged === MAX_RAW_LIVE_LOGS
               ? ' — 원문 로그는 여기까지만 남긴다' : ''));

    }

    // 매물 id 는 64자리 16진수다. 키 이름이 new 든 뭐든 상관없이 그 모양만 줍는다.
    //
    // 키 이름을 맞히려 들면 틀렸을 때 또 조용히 실패한다. 값의 모양은 응답
    // 본문(result[].id)에서 이미 확인된 사실이라 훨씬 단단한 근거다.
    const ITEM_ID_RE = /^[0-9a-f]{64}$/i;

    // fetch 토큰: base64url 세 토막을 점으로 이은 JWT 모양.
    const LIVE_TOKEN_RE =
        /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;

    // 매물 id 와 fetch 토큰을 함께 줍는다. 어느 쪽이 올지는 프로토콜에 달렸고,
    // 둘 다 받아두면 카카오가 형식을 되돌려도 그대로 동작한다.
    function collectLiveRefs(value, out, depth) {

        out = out || { ids: [], tokens: [] };
        depth = depth || 0;

        if (depth > 6 || out.ids.length + out.tokens.length >= 200) return out;

        if (typeof value === 'string') {

            if (ITEM_ID_RE.test(value)) out.ids.push(value);
            else if (LIVE_TOKEN_RE.test(value)) out.tokens.push(value);

            return out;

        }

        if (Array.isArray(value)) {

            for (const v of value) collectLiveRefs(v, out, depth + 1);

            return out;

        }

        if (value && typeof value === 'object') {

            for (const k of Object.keys(value)) {
                collectLiveRefs(value[k], out, depth + 1);
            }

        }

        return out;

    }

    function processLiveText(text) {

        try {

            logRawLive('text', String(text).slice(0, 300));

            let msg;

            try {

                msg = JSON.parse(text);

            } catch (e) {

                // 하트비트 등 JSON 이 아닌 메시지는 정상이다. 원문은 이미 남겼다.
                return;

            }

            const { ids, tokens } = collectLiveRefs(msg);

            if (!ids.length && !tokens.length) return;

            const now = Date.now();

            expireOlderThan(livePushIds, now, LIVE_PUSH_TTL_MS);
            expireOlderThan(livePushTokens, now, LIVE_PUSH_TTL_MS);

            for (const id of ids) livePushIds.set(id, now);
            for (const t of tokens) livePushTokens.set(t, now);

            trimOldest(livePushIds, MAX_LIVE_IDS);
            trimOldest(livePushTokens, MAX_LIVE_IDS);

            livePushCount += ids.length + tokens.length;
            updateStatus();

            // 무엇으로 왔는지 남긴다. 프로토콜이 또 바뀌면 이 줄이 먼저 달라진다.
            const what = [
                ids.length ? `id ${ids.map(shortId).join(',')}` : '',
                tokens.length ? `토큰 ${tokens.map(shortId).join(',')}` : ''
            ].filter(Boolean).join(' + ');

            log('LIVE', `푸시 ${ids.length + tokens.length}건`
                + ` — 자동 이동 허용 (${what})`);

        } catch (e) {

            fail('LIVE', '소켓 메시지 해석 중 예외', e);

        }

    }

    function handleLiveMessage(ev) {

        try {

            const data = ev?.data;

            if (typeof data === 'string') {

                processLiveText(data);
                return;

            }

            // 바이너리 프레임. 앞 버전은 여기서 로그 한 줄 없이 빠져나갔다.
            if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) {

                if (typeof TextDecoder === 'undefined') {

                    logRawLive('ArrayBuffer', `${data.byteLength}바이트 (디코더 없음)`);
                    return;

                }

                processLiveText(new TextDecoder().decode(data));
                return;

            }

            if (typeof Blob !== 'undefined' && data instanceof Blob) {

                data.text()
                    .then(processLiveText)
                    .catch((e) => fail('LIVE', 'Blob 메시지를 읽지 못했다', e));

                return;

            }

            logRawLive(typeof data, String(data).slice(0, 200));

        } catch (e) {

            fail('LIVE', '소켓 메시지 처리 중 예외', e);

        }

    }

    // 사이트의 리스너는 건드리지 않는다. 우리 리스너를 따로 붙일 뿐이라
    // 사이트가 removeEventListener 로 자기 리스너를 떼는 데 지장이 없다.
    function attachLiveListener(sock) {

        try {

            if (!sock || hookedSockets.has(sock)) return;

            hookedSockets.add(sock);

            EventTarget.prototype.addEventListener.call(
                sock, 'message', handleLiveMessage);

            liveSocketCount++;
            updateStatus();

            log('LIVE', `소켓 관찰 시작: ${sock.url || '(url 없음)'}`);

        } catch (e) {

            fail('LIVE', '소켓에 리스너를 붙이지 못했다', e);

        }

    }

    // 소켓 인스턴스를 붙잡는 방법.
    //
    // 생성자(window.WebSocket) 교체는 Tampermonkey 샌드박스에서 페이지 쪽에
    // 반영되지 않을 수 있다(unsafeWindow 가 필요하다). 반면 프로토타입 변경은
    // 이 스크립트의 Response.prototype.json 후킹처럼 확실히 먹는다.
    //
    // 그래서 "사이트가 메시지를 받으려면 반드시 거쳐야 하는 지점" 두 곳을 잡는다.
    // 둘 중 어느 쪽을 쓰든 그 순간 소켓 인스턴스(this)를 얻는다.
    function installWebSocketHook() {

        if (typeof WebSocket !== 'function'
            || typeof EventTarget !== 'function') {

            fail('INIT', 'WebSocket / EventTarget 을 쓸 수 없어 라이브 소켓을'
                 + ' 관찰할 수 없다 — 자동 이동이 전부 막힌다.'
                 + ' REQUIRE_LIVE_PUSH 를 false 로 내리면 예전 동작으로 돌아간다.');

            return;

        }

        const proto = WebSocket.prototype;

        // (1) addEventListener('message', ...) 경로
        const originalAdd = proto.addEventListener
            || EventTarget.prototype.addEventListener;

        Object.defineProperty(proto, 'addEventListener', {
            configurable: true,
            writable: true,
            value: function (...args) {
                if (args[0] === 'message') attachLiveListener(this);
                return originalAdd.apply(this, args);
            }
        });

        // (2) sock.onmessage = ... 경로
        const desc = Object.getOwnPropertyDescriptor(proto, 'onmessage');

        if (desc && typeof desc.set === 'function') {

            Object.defineProperty(proto, 'onmessage', {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set: function (fn) {
                    attachLiveListener(this);
                    return desc.set.call(this, fn);
                }
            });

        } else {

            warn('INIT', 'WebSocket.prototype.onmessage 접근자를 못 찾았다'
                 + ' — addEventListener 경로만 관찰한다');

        }

        log('INIT', 'WebSocket 후킹 설치 완료');

    }

    // fetch URL 의 경로 부분 (/api/trade/fetch/<여기>?query=...).
    // 라이브면 소켓이 준 토큰 하나, 수동 검색이면 id 콤마 목록이 들어 있다.
    function fetchPathSegment(url) {

        const m = String(url || '').match(/\/fetch\/([^?#]+)/);

        if (!m) return null;

        try {

            return decodeURIComponent(m[1]);

        } catch (e) {

            // 잘못된 % 시퀀스. 원문 그대로 대조하면 된다.
            return m[1];

        }

    }

    let unknownTokenReported = false;

    // 루프 밖에서 한 번에 소비한다 (아래 processTradeResults 주석 참고).
    function consumeLivePush(results, url) {

        const fromLive = new Set();

        // 1) 토큰 경로. URL 자체가 소켓이 준 토큰이면 이 응답 전체가 그 푸시다.
        //
        // 토큰은 소비하지 않는다. 사이트가 같은 토큰으로 재시도해도 서버가 돌려주는
        // 매물은 같다(목록이 서명 안에 봉인돼 있다). 소비해버리면 재시도 한 번에
        // 이동을 놓친다. 중복 발동은 usedItemIds 와 TTL 이 이미 막는다.
        const seg = fetchPathSegment(url);

        if (seg && livePushTokens.has(seg)) {

            for (const r of results) {

                if (r?.id) fromLive.add(r.id);

            }

            return fromLive;

        }

        // 토큰 모양인데 기록에 없다 = 소켓 메시지를 놓쳤다는 뜻이다.
        // 조용히 막으면 또 원인을 못 찾으므로 한 번은 남긴다.
        if (seg && LIVE_TOKEN_RE.test(seg) && !unknownTokenReported) {

            unknownTokenReported = true;

            warn('LIVE', '토큰 경로로 온 fetch 인데 소켓 기록에 없다'
                 + ' — 소켓 메시지를 놓쳤거나 다른 탭의 토큰이다'
                 + ` (기록 ${livePushTokens.size}건, 이후 동일 경고는 생략)`);

        }

        // 2) id 목록 방식. 이쪽은 한 번 쓰면 지운다.
        for (const r of results) {

            const id = r?.id;

            if (!id || !livePushIds.has(id)) continue;

            fromLive.add(id);
            livePushIds.delete(id);

        }

        return fromLive;

    }

    // 막았을 때 왜 막았는지. 원인마다 대처가 다르므로 뭉뚱그리지 않는다.
    function liveBlockReason() {

        if (liveSocketCount === 0) {

            return '라이브 소켓을 하나도 못 봤다'
                + ' (이 탭은 라이브 검색이 아니거나 후킹이 늦었다)';

        }

        return '라이브 푸시로 확인되지 않았다'
            + ` (소켓 ${liveSocketCount}개 관찰, 토큰 ${livePushTokens.size}건 대기)`;

    }

    function processTradeResults(json, source = 'UNKNOWN', url = '') {

        // 예외가 터졌을 때 어느 매물에서였는지 알 수 있어야 한다.
        let currentId = null;

        try {

            const results = json?.result;

            if (!Array.isArray(results)) {

                fail(source, 'result 가 배열이 아니다 — 응답 형식 변경 의심', json);
                return;

            }

            // 루프에 들어가기 전에 출처를 확정한다. 루프 안에서 하면 continue/break
            // 때문에 일부 id 가 소비되지 않은 채 남는다.
            const fromLive = consumeLivePush(results, url);

            // 주기 검색 중이면 이 응답은 (우리 또는 사람이 누른) 일반 검색 결과다.
            // 이때는 라이브 확인 대신 "직전 검색 이후에 올라왔는가" 로 새 매물을 가린다.
            const pollFrom = pollNewSince();

            for (const r of results) {

                const id = r?.id;

                currentId = id;

                if (!id) {

                    warn(source, 'skip: 매물에 id 가 없다', r);
                    continue;

                }

                if (usedItemIds.has(id)) continue;

                const indexed = r.listing?.indexed;

                if (!indexed) {

                    warn(source, `skip: listing.indexed 가 없다 id=${shortId(id)}`);
                    continue;

                }

                const indexedMs = new Date(indexed).getTime();

                // NaN 이면 age 비교가 항상 false 라 오래된 매물이 신규로 통과한다.
                // 조용히 지나가면 안 되는 지점이다.
                if (Number.isNaN(indexedMs)) {

                    fail(source,
                         `skip: indexed 파싱 실패 "${indexed}" id=${shortId(id)}`);

                    continue;

                }

                const age = Date.now() - indexedMs;

                // 주기 검색: 일반 검색 결과는 가격순이라 대부분 오래된 매물이다.
                // 직전 검색 이후에 올라온 것만 새 매물로 본다. 한 줄씩 찍으면
                // 검색 한 번에 열 줄이라 콘솔이 잠기므로 여기서는 조용히 넘긴다.
                if (pollFrom !== null) {

                    if (indexedMs < pollFrom - POLL_GRACE_MS) continue;

                } else if (age > MAX_ITEM_AGE_MS) {

                    // 놓친 매물을 진단하려면 왜 건너뛰었는지 남아야 한다.
                    // 페이지 최초 로드 시 과거 매물 한 묶음이 들어오므로 여기서 여러 줄 찍히는 건 정상이다.

                    log(source, `skip: ${Math.round(age / 1000)}s 전 매물`
                        + ` (기준 ${MAX_ITEM_AGE_MS / 1000}s) id=${shortId(id)}`);

                    continue;

                }

                rememberItemId(id);

                const itemName = getItemName(r);
                const priceText = formatPrice(r.listing);

                log(source, `trigger id=${shortId(id)} ${itemName} / ${priceText}`
                    + ` (${Math.round(age / 1000)}s 전)`);

                /**********************
                 * AUTO HIDEOUT
                 **********************/
                // 억제는 4단계다:
                //   작동 중(모든 탭 ∧ 이 탭) → 라이브 푸시 확인 → hideoutPending → 쿨다운
                // 이동에 성공하면 simulateHumanClick 이 스위치를 꺼서 여기서 끊긴다.
                if (hideoutActive()) {

                    if (REQUIRE_LIVE_PUSH && !fromLive.has(id) && pollFrom === null) {

                        log('HIDEOUT', `skip: ${liveBlockReason()}`
                            + ` id=${shortId(id)}`);

                    } else if (canTriggerHideout(id)) {

                        waitForHideoutButton(id);

                    }

                }

                /**********************
                 * 알림
                 **********************/
                // 주기 검색은 로컬 알림 서버가 꺼져 있으면 데스크톱 알림을 대신 띄운다.
                // 라이브 경로는 예전 그대로 둔다 (알림은 서버 몫).
                focusTab(itemName + ' ' + priceText,
                         pollFrom !== null && !serverAlive);

                // item/price 는 기존 그대로 둔다. 아래 필드는 추가분이고,
                // 로컬 서버가 모르는 키는 무시하므로 기존 서버와 호환된다.
                sendAlertIfServerAlive({
                    item: itemName,
                    price: priceText,
                    priceType: r.listing?.price?.type ?? null,  // "~b/o" 협상 가능 / "b/o" 즉시 구매
                    fee: r.listing?.fee ?? null,                // POE2 골드 수수료
                    seller: r.listing?.account?.name ?? null,
                    indexed: r.listing?.indexed ?? null,
                    id
                });

                lastAlert = new Date();

                updateStatus('Notified');

                break;
            }

        } catch (e) {

            fail(source, `매물 처리 중 예외 id=${shortId(currentId)}`, e);

        }
    }

    /*********************************************************
     * 주기 검색 (라이브 검색 대용)
     *
     * 라이브 검색이 막혔을 때 쓰는 우회로다. 일반 검색 화면(URL 끝이 /live 가
     * 아닌 곳)에서 지금 폼에 걸린 조건 그대로 "검색" 버튼을 일정 간격으로 누른다.
     *
     * 검색 API 를 직접 부르지 않고 버튼을 누르는 이유: 은신처 버튼은 사이트가
     * 그린 결과 행 안에만 있다. 사이트가 직접 검색해야 행이 그려지고, 그래야
     * 기존 경로(fetch 응답 후킹 → 행 대기 → 클릭)를 그대로 탈 수 있다.
     *
     * 새 매물 판정: 일반 검색 결과는 가격순이라 대부분 이미 본 매물이다.
     * "직전 검색 이후(- 여유)에 올라온 매물" 만 새 것으로 친다. 라이브 검색이
     * 새 매물만 밀어주던 것과 같은 뜻이 되도록.
     *
     * 이동 여부는 여전히 위의 모든 탭 / 이 탭 스위치가 정한다. 주기 검색만 켜고
     * 모든 탭을 꺼 두면 알림만 온다.
     *
     * 속도 제한: 검색 응답 코드를 PerformanceObserver 로 읽어 429 면 쉰다
     * (1분부터 두 배씩, 최대 10분). 탭 여러 개가 같은 IP 를 쓰므로 검색끼리는
     * 탭을 가리지 않고 최소 POLL_MIN_GAP_MS 떨어뜨린다.
     *
     * 브라우저는 가려진 탭의 타이머를 늦춘다 (Chrome 은 5분 넘게 가려진 탭을
     * 1분에 한 번으로 묶는다). 주기 검색 탭은 보이는 창에 두는 게 좋다.
     *********************************************************/
    const TRADE_API_RE = /\/api\/trade2?\/(search|fetch)\//;

    function currentPath() {

        try {

            return (window.location && window.location.pathname) || '';

        } catch (e) {

            return '';

        }

    }

    // SPA 라 주소가 바뀌어도 스크립트는 다시 돌지 않는다. 매번 지금 주소를 본다.
    function isLivePage() {

        return /\/live\/?$/.test(currentPath());

    }

    // 주기 검색이 이 화면의 매물 판정을 맡고 있는가.
    function pollDrivesThisPage() {

        return pollEnabled && !isLivePage();

    }

    // 이 시각 이후에 올라온 매물만 새 매물. 주기 검색이 아니면 null.
    function pollNewSince() {

        if (!pollDrivesThisPage()) return null;

        return pollWindowStart ?? pollStartedAt ?? Date.now();

    }

    function ssRead(key) {

        try {

            return window.sessionStorage ? window.sessionStorage.getItem(key) : null;

        } catch (e) {

            return null;

        }

    }

    function ssWrite(key, value) {

        try {

            if (window.sessionStorage) window.sessionStorage.setItem(key, value);

        } catch (e) {

            // 새로고침 후 이어가기만 못 할 뿐이다.

        }

    }

    function normalizePollSec(v) {

        const n = Number(v);

        return POLL_CHOICES_SEC.includes(n) ? n : POLL_DEFAULT_SEC;

    }

    function readSharedPollSec() {

        const raw = lsRead(LS_POLL_SEC);

        return raw === null ? POLL_DEFAULT_SEC : normalizePollSec(raw);

    }

    function cyclePollInterval() {

        const i = POLL_CHOICES_SEC.indexOf(pollIntervalSec);
        const next = POLL_CHOICES_SEC[(i + 1) % POLL_CHOICES_SEC.length];

        applyPollInterval(next, '버튼 클릭');

        lsWrite(LS_POLL_SEC, String(next));

    }

    function applyPollInterval(sec, reason) {

        pollIntervalSec = normalizePollSec(sec);

        log('POLL', `간격 ${pollIntervalSec}s` + (reason ? ` — ${reason}` : ''));

        // 걸려 있던 예약은 새 간격으로 다시 건다 (줄였는데 옛 간격을 다 기다리면 답답하다).
        if (pollEnabled && pollTimerId !== null && Date.now() >= pollBackoffUntil) {

            schedulePoll();

        }

        renderControls();

    }

    function clearPollTimers() {

        if (pollTimerId !== null) {

            clearTimeout(pollTimerId);
            pollTimerId = null;

        }

        if (pollTickId !== null) {

            clearTimeout(pollTickId);
            pollTickId = null;

        }

        pollNextAt = null;

    }

    // 평균 base(ms) 로 다음 대기 시간을 뽑는다. 위 POLL_RAND_* / POLL_BREAK_* 참고.
    function randomPollDelay(base) {

        const tri = (Math.random() + Math.random()) / 2;   // 0~1, 가운데로 몰림

        let delay = base * (POLL_RAND_MIN + (POLL_RAND_MAX - POLL_RAND_MIN) * tri);

        if (Math.random() < POLL_BREAK_CHANCE) {

            const extra = base * (POLL_BREAK_MIN
                + (POLL_BREAK_MAX - POLL_BREAK_MIN) * Math.random());

            delay += extra;

            log('POLL', `잠깐 쉬어 간다 (+${Math.round(extra / 1000)}s)`);

        }

        return Math.max(POLL_FLOOR_MS, Math.round(delay));

    }

    // ms 를 주면 그만큼 뒤, 안 주면 평균 간격 주변의 무작위 시간 뒤에 검색한다.
    function schedulePoll(ms) {

        clearPollTimers();

        if (!pollEnabled) return;

        let delay = ms;

        if (delay === undefined) {

            delay = randomPollDelay(pollIntervalSec * 1000);

        }

        delay = Math.max(500, delay);

        pollNextAt = Date.now() + delay;
        pollTimerId = setTimeout(pollTick, delay);

        schedulePollDisplayTick();

    }

    // 남은 초를 1초마다 다시 그린다 (재활성화 표시와 같은 방식).
    function schedulePollDisplayTick() {

        if (pollTickId !== null) clearTimeout(pollTickId);

        pollTickId = setTimeout(() => {

            pollTickId = null;

            if (!pollEnabled || pollNextAt === null) return;

            renderControls();
            setValue(vPoll, pollStatusText(), pollStatusColor());
            schedulePollDisplayTick();

        }, 1000);

    }

    let searchBtnMissingReported = false;

    // 거래소 검색 버튼: <button class="btn search-btn"><span>검색</span></button>
    // 클래스가 바뀌어도 버티도록 글자로 한 번 더 찾는다.
    function findSearchButton() {

        try {

            const direct = document.querySelector('button.search-btn');

            if (direct) return direct;

            if (typeof document.querySelectorAll !== 'function') return null;

            for (const b of document.querySelectorAll('button')) {

                const t = (b.textContent || '').trim();

                if (t === '검색' || t === 'Search') return b;

            }

        } catch (e) {

            fail('POLL', '검색 버튼 탐색 실패', e);

        }

        return null;

    }

    function setPollNote(text) {

        if (pollNote === text) return;

        pollNote = text;
        renderControls();
        setValue(vPoll, pollStatusText(), pollStatusColor());

    }

    function pollTick() {

        pollTimerId = null;

        if (!pollEnabled) return;

        const now = Date.now();

        if (now < pollBackoffUntil) {

            schedulePoll(pollBackoffUntil - now);
            return;

        }

        if (isLivePage()) {

            setPollNote('라이브 화면 — 쉼');
            schedulePoll();
            return;

        }

        // 이동이 진행 중이면 화면을 갈아엎지 않는다 (버튼이 있던 행이 사라진다).
        if (hideoutPending) {

            log('POLL', 'skip: 은신처 이동 진행 중');
            schedulePoll(3000);
            return;

        }

        // 다른 탭이 방금 검색했으면 조금 미룬다. 같은 IP 의 제한을 나눠 쓴다.
        const sharedLast = Number(lsRead(LS_POLL_LAST));

        if (Number.isFinite(sharedLast) && sharedLast > 0
            && now - sharedLast < POLL_MIN_GAP_MS) {

            schedulePoll(POLL_MIN_GAP_MS - (now - sharedLast) + randomDelay(200, 1200));
            return;

        }

        const btn = findSearchButton();

        if (!btn) {

            if (!searchBtnMissingReported) {

                searchBtnMissingReported = true;

                warn('POLL', '검색 버튼을 찾지 못했다 — 화면이 아직 안 그려졌거나'
                     + ' 마크업이 바뀌었다 (이후 동일 경고는 생략)');

            }

            setPollNote('검색 버튼 없음');
            schedulePoll();
            return;

        }

        // 사이트가 아직 직전 검색을 처리 중이다.
        if (btn.disabled) {

            schedulePoll(3000);
            return;

        }

        // 새 매물 기준을 "직전 검색 시각" 으로 옮긴다. 응답은 클릭 뒤에 오므로 지금 옮긴다.
        pollWindowStart = pollLastClickAt ?? pollStartedAt;
        pollLastClickAt = now;
        pollCount++;

        lsWrite(LS_POLL_LAST, String(now));

        try {

            btn.click();

            log('POLL', `검색 #${pollCount}`);
            setPollNote('');

        } catch (e) {

            fail('POLL', '검색 버튼 클릭 실패', e);
            setPollNote('클릭 실패');

        }

        schedulePoll();
        renderControls();   // 새로 뽑은 남은 초를 바로 보여준다

    }

    // 거래소 search/fetch 응답 코드. 429 면 쉬고, 정상이면 백오프를 줄인다.
    function onTradeApiEntry(entry) {

        if (!pollEnabled) return;

        // 켜기 전에 쌓인 기록(buffered)은 보지 않는다.
        const at = typeof entry.startTime === 'number'
            && typeof performance !== 'undefined' && performance.timeOrigin
            ? performance.timeOrigin + entry.startTime
            : Date.now();

        if (pollStartedAt !== null && at < pollStartedAt) return;

        const status = entry.responseStatus;

        if (typeof status !== 'number' || status === 0) return;

        if (status === 429) {

            onPollRateLimited(entry.name);
            return;

        }

        if (status < 400 && pollBackoffMs > 0 && /\/search\//.test(entry.name)) {

            pollBackoffMs = Math.floor(pollBackoffMs / 2);

            if (pollBackoffMs < POLL_BACKOFF_START_MS) pollBackoffMs = 0;

        }

    }

    function onPollRateLimited(url) {

        const now = Date.now();

        // 한 번의 검색이 search + fetch 두 요청을 내므로 429 도 연달아 올 수 있다.
        // 이미 쉬는 중이면 폭을 또 늘리지 않는다.
        if (now < pollBackoffUntil) return;

        pollBackoffMs = pollBackoffMs
            ? Math.min(pollBackoffMs * 2, POLL_BACKOFF_MAX_MS)
            : POLL_BACKOFF_START_MS;

        pollBackoffUntil = now + pollBackoffMs;

        warn('POLL', `HTTP 429 (속도 제한) — ${pollBackoffMs / 1000}s 쉰다`, url);

        pollNote = '';
        schedulePoll(pollBackoffMs);
        renderControls();
        setValue(vPoll, pollStatusText(), pollStatusColor());

    }

    function applyPoll(state, reason) {

        log('POLL', `이 탭 주기 검색 ${state ? 'ON' : 'OFF'}`
            + (reason ? ` — ${reason}` : ''));

        pollEnabled = state;

        if (state) {

            pollStartedAt = Date.now();
            pollLastClickAt = null;
            pollWindowStart = null;
            pollCount = 0;
            pollNote = '';

        } else {

            clearPollTimers();

        }

        renderControls();
        updateStatus();

    }

    // firstDelayMs: 첫 검색까지. 버튼으로 켤 때는 곧바로 한 번 돌려 동작을 보여준다.
    function setPoll(state, reason, firstDelayMs = 2000) {

        applyPoll(state, reason);

        ssWrite(SS_POLL, state ? '1' : '0');

        if (state) {

            schedulePoll(firstDelayMs);
            renderControls();

        }

    }

    function pollStatusText() {

        if (!pollEnabled) return '—';

        const now = Date.now();

        if (now < pollBackoffUntil) {

            return `429 대기 ${Math.ceil((pollBackoffUntil - now) / 1000)}s`;

        }

        if (pollNote) return pollNote;

        const last = pollLastClickAt
            ? new Date(pollLastClickAt).toLocaleTimeString()
            : '—';

        return `#${pollCount} ${last}`;

    }

    function pollStatusColor() {

        if (!pollEnabled) return C.faint;

        if (Date.now() < pollBackoffUntil || pollNote) return C.red;

        return C.text;

    }

    // renderControls 가 부른다. 홈 색(well)을 같이 맞춘다.
    function renderPollControls(well) {

        paintSwitch(pollSw, pollEnabled, C.green,
                    'linear-gradient(180deg, #5fd472 0%, #3aa64d 100%)');

        pollSw.row.style.background = well;
        pollSw.row.style.border = WELL_BORDER;

        if (pollEnabled) {

            const now = Date.now();

            if (now < pollBackoffUntil) {

                pollSw.state.textContent = '429';
                pollSw.state.style.color = C.red;

            } else if (isLivePage()) {

                pollSw.state.textContent = '쉼';
                pollSw.state.style.color = C.muted;

            } else if (pollNextAt !== null) {

                pollSw.state.textContent =
                    `${Math.max(0, Math.ceil((pollNextAt - now) / 1000))}s`;

            }

        }

        pollIntervalBtn.textContent = `간격 약 ${pollIntervalSec}초 (무작위)  ·  변경`;
        pollIntervalBtn.style.background = well;
        pollIntervalBtn.style.border = WELL_BORDER;

    }


    // =========================
    // Response JSON Hook
    // =========================
    function installResponseHook() {

        if (!Response || !Response.prototype || !Response.prototype.json) {

            fail('INIT', 'Response.prototype.json 이 없어 후킹할 수 없다'
                 + ' — 매물 감지가 전혀 동작하지 않는다.');

            return;

        }

        const originalJson = Response.prototype.json;

        Response.prototype.json = async function (...args) {

            const result = await originalJson.apply(this, args);

            try {

                const url = this.url || '';

                // POE2 는 /api/trade2/fetch, POE1 은 /api/trade/fetch 를 쓴다.
                // @match 에 두 게임이 다 들어 있으므로 양쪽을 받는다.
                //
                // /search 는 가로채지 않는다. 한때 검색 응답의 id 목록을 받아
                // "이건 손으로 검색한 결과" 라고 표시하려 했지만, 거래소는 검색
                // 응답을 Response.prototype.json 으로 읽지 않아 이 후킹에 아예
                // 걸리지 않는다 (fetch 응답만 잡히고 진단 로그도 전혀 안 남았다).
                // 라이브 여부는 소켓 토큰 대조로 판별한다 — "라이브 소켓" 참고.
                const m = url.match(/\/api\/(trade2?)\/fetch/);

                if (m) {

                    const game = m[1] === 'trade2' ? 'POE2' : 'POE1';

                    log('HOOK',
                        `${game} fetch 응답: ${result?.result?.length ?? 0}건`, url);

                    processTradeResults(result, game, url);

                }

            } catch (e) {

                // 여기서 던지면 사이트의 json() 이 깨진다. 삼키되 반드시 남긴다.
                fail('HOOK', '응답 처리 중 예외', e);

            }

            return result;
        };

        log('INIT', 'Response.json 후킹 설치 완료');

    }


    /*********************************************************
     * 탭 간 동기화
     *********************************************************/
    // storage 이벤트는 값을 바꾼 탭에는 오지 않는다. 즉 여기 도달한 변경은
    // 전부 다른 탭이 만든 것이므로, 되쏘지 않도록 applyAutoHideout 만 쓴다.
    function onSharedStateChanged(e) {

        if (!e || e.storageArea !== localStorage) return;

        // localStorage.clear() 는 key 를 null 로 준다. 전체를 다시 읽어 맞춘다.
        if (e.key === null) {

            const armed = readSharedArmed();

            if (armed !== null && armed !== autoHideoutArmed) {
                applyAutoHideout(armed, '다른 탭에서 저장소 초기화');
            }

            const rearm = readSharedRearm();

            if (rearm !== rearmEnabled) applyRearm(rearm, '다른 탭에서 저장소 초기화');

            return;

        }

        if (e.key === LS_ARMED) {

            const next = e.newValue === '1';

            // 같은 값이면 로그도 남기지 않는다. 탭이 많을 때 콘솔이 시끄러워진다.
            if (next === autoHideoutArmed) return;

            applyAutoHideout(next, '다른 탭에서 변경');

            return;

        }

        if (e.key === LS_REARM) {

            const next = e.newValue === '1';

            if (next === rearmEnabled) return;

            applyRearm(next, '다른 탭에서 변경');

            return;

        }

        if (e.key === LS_POLL_SEC) {

            const next = normalizePollSec(e.newValue);

            if (next !== pollIntervalSec) applyPollInterval(next, '다른 탭에서 변경');

            return;

        }

        if (e.key === LS_LAST_TELEPORT) {

            const ms = Number(e.newValue);

            if (!Number.isFinite(ms)) return;

            // 표시도 함께 맞춘다. 쿨다운은 getLastTeleportMs 가 저장소를 직접
            // 보므로 이 대입 없이도 동작하지만, 오버레이의 Last Teleport 가
            // 자기 탭 이동만 보여주면 왜 막혔는지 알 수 없다.
            const before = lastTeleport ? lastTeleport.getTime() : null;

            if (before === ms) return;

            lastTeleport = new Date(ms);
            updateStatus();

            // 뒤로 가는 경우도 받아야 한다. 다른 탭이 404 로 이동에 실패해
            // 쿨다운을 되돌렸는데 여기만 30초를 계속 세고 있으면, 그 사이 매물을
            // 통째로 놓친다.
            if (before !== null && ms < before) {

                log('SYNC', '다른 탭이 이동에 실패해 쿨다운을 되돌렸다');

            } else {

                log('SYNC', `다른 탭이 이동함 — 쿨다운 ${COOLDOWN_MS / 1000}s 공유`);

            }

            return;

        }

    }

    window.addEventListener('storage', onSharedStateChanged);


    /*********************************************************
     * 시작
     *********************************************************/
    try {

        installResponseHook();

        // 응답 후킹보다 먼저 걸어도 되지만, 순서를 이 쪽으로 둔 이유는 없다.
        // 둘 다 사이트가 첫 요청을 보내기 전에 설치되면 된다.
        installWebSocketHook();

        installWhisperWatch();

        checkServerAliveOnce();

        // 다른 탭이 이미 켜져 있으면 그 상태를 따라간다.
        // 무조건 OFF 로 쓰면 새 탭을 열 때마다 전체가 꺼진다.
        const sharedArmed = readSharedArmed();

        applyAutoHideout(
            sharedArmed === true,
            sharedArmed === null ? '초기화' : '다른 탭 상태 적용'
        );

        // 재활성화 설정은 탭을 새로 열어도 유지된다. 예약 자체는 이어받지 않는다
        // (이동한 탭만 건다 — "자동 재활성화" 참고).
        if (readSharedRearm()) applyRearm(true, '저장된 설정 적용');

        // 다른 탭의 이동을 오버레이에 반영한다 (쿨다운은 이미 공유 상태다).
        const sharedTeleportMs = readSharedTeleportMs();

        if (sharedTeleportMs !== null) lastTeleport = new Date(sharedTeleportMs);

        pollIntervalSec = readSharedPollSec();

        // 새로고침해도 이 탭의 주기 검색은 이어간다. 사이트가 로드하면서 스스로
        // 한 번 검색하므로 첫 검색은 한 간격 뒤로 미룬다.
        if (ssRead(SS_POLL) === '1') {

            setPoll(true, '새로고침 후 이어서', pollIntervalSec * 1000);

        }

        renderControls();
        updateStatus();

        log('INIT', `ready (v${version})`);

    } catch (e) {

        fail('INIT', '초기화 실패 — 스크립트가 동작하지 않는다', e);

    }

})();
