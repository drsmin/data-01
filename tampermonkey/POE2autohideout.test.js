// POE2autohideout.js 의 탭 간 동기화 회귀 테스트.
//
//   실행: node tampermonkey/POE2autohideout.test.js
//   (의존성 없음. 실패하면 exit code 1.)
//
// 브라우저 없이 검증하기 위해, 스크립트 소스를 그대로 읽어 DOM/localStorage/
// 타이머를 스텁으로 갈아끼운 "가짜 탭" 을 여러 개 만들어 돌린다.
// 탭마다 독립된 Response 클래스와 localStorage 래퍼를 주고, setItem 은 다른 탭에만
// storage 이벤트를 쏜다 — 실제 브라우저 동작과 같다.

const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
    path.join(__dirname, 'POE2autohideout.js'), 'utf8');

const LS_ARMED = 'poeAutoHideout.armed';
const LS_LAST_TELEPORT = 'poeAutoHideout.lastTeleport';


// ==================== 공유 localStorage ====================
function makeSharedStore() {

    const data = new Map();
    const tabs = [];
    let writes = 0;

    return {
        register: (tab) => tabs.push(tab),

        // 되쏘기(ping-pong) 를 직접 재는 지표. 사용자 조작 1회당 쓰기는 1회여야 한다.
        writeCount: () => writes,

        // storage 이벤트는 값을 바꾼 탭에는 오지 않는다 — 그걸 그대로 재현한다.
        forTab: (tab) => ({
            getItem: (k) => (data.has(k) ? data.get(k) : null),
            removeItem: (k) => {
                writes++;
                const oldValue = data.has(k) ? data.get(k) : null;
                data.delete(k);
                for (const t of tabs) {
                    if (t === tab) continue;
                    t.fire({ key: k, oldValue, newValue: null,
                             storageArea: t.localStorage });
                }
            },
            setItem: (k, v) => {
                writes++;
                const oldValue = data.has(k) ? data.get(k) : null;
                data.set(k, String(v));
                for (const t of tabs) {
                    if (t === tab) continue;
                    t.fire({
                        key: k,
                        oldValue,
                        newValue: String(v),
                        storageArea: t.localStorage,
                    });
                }
            },
        }),

        dump: () => Object.fromEntries(data),
    };
}

// 탭 생성 전에 공유 값을 미리 넣는다.
// getLastTeleportMs 는 max(공유, 로컬) 이므로, 탭을 만든 뒤에 과거 시각을 써도
// 쿨다운이 앞당겨지지 않는다(의도된 동작). 초기값은 탭보다 먼저 넣어야 한다.
function seedStore(store, key, value) {
    store.forTab({ fire() {} }).setItem(key, value);
}


// ==================== 제어 가능한 타이머 ====================
function makeClock() {

    let seq = 0;
    const timers = new Map();

    return {
        setTimeout: (fn, ms) => {
            const id = ++seq;
            timers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => { timers.delete(id); },

        // 예약된 것을 지연 시간 순으로 실행한다.
        // 실행 중 clearTimeout 으로 취소된 항목은 건너뛴다 (delete 반환값으로 판별).
        flush() {
            const entries = [...timers.entries()].sort((a, b) => a[1].ms - b[1].ms);
            for (const [id, t] of entries) {
                if (timers.delete(id)) t.fn();
            }
        },

        pending: () => timers.size,
    };
}


// ==================== 가짜 탭 ====================
function makeTab(name, store, clock, src = SRC, opts = {}) {

    const logs = [];
    const clicks = [];
    const rows = new Map();
    const created = [];

    // @run-at document-start 재현: 스크립트가 돌 때 body 가 아직 없는 상태.
    const docListeners = [];
    const bodyNode = { appendChild() { bodyNode.attached = true; } };

    const el = () => ({
        style: { cssText: '' },
        textContent: '',
        appendChild() {},
        focus() {},
    });

    const document = {
        title: '',
        body: opts.noBody ? null : bodyNode,
        documentElement: { tag: 'html' },
        addEventListener: (type, fn) => docListeners.push({ type, fn }),
        createElement() { const e = el(); created.push(e); return e; },
        querySelector(sel) {
            if (sel === 'button.search-btn') return tab.searchBtn || null;
            const m = /data-id="([^"]+)"/.exec(sel);
            if (!m) return null;
            return rows.get(m[1]) || null;
        },
    };

    const listeners = [];

    // 탭 전용 sessionStorage. opts.session 을 넘기면 "같은 탭 새로고침" 을 흉내 낸다.
    const session = opts.session || new Map();
    const window = {
        innerWidth: opts.width || 1728,
        innerHeight: opts.height || 1084,
        addEventListener: (type, fn) => listeners.push({ type, fn }),
        location: { pathname: opts.path || '' },
        sessionStorage: {
            getItem: (k) => (session.has(k) ? session.get(k) : null),
            setItem: (k, v) => session.set(k, String(v)),
        },
    };

    const tab = { name, logs, clicks, rows };

    tab.localStorage = store.forTab(tab);

    tab.fire = (e) => {
        for (const l of listeners) {
            if (l.type === 'storage') l.fn(e);
        }
    };

    store.register(tab);

    const console_ = {
        log: (...a) => logs.push(['log', a.join(' ')]),
        warn: (...a) => logs.push(['warn', a.join(' ')]),
        error: (...a) => logs.push(['error', a.join(' ')]),
    };

    // 탭마다 독립된 Response 클래스 — 실제 브라우저와 같다.
    // 공유하면 후킹이 겹쳐 한 응답을 여러 탭이 처리해버린다.
    const Response = class FakeResponse {
        constructor(url, data) { this.url = url; this._data = data; }
        async json() { return this._data; }
    };

    const MouseEvent = class { constructor(type) { this.type = type; } };

    // 라이브 소켓 후킹은 프로토타입을 갈아끼운다. 실제 브라우저와 같은 모양을
    // 줘야 (EventTarget 상속 + onmessage 접근자) 후킹 경로가 그대로 검증된다.
    const EventTarget_ = class {
        constructor() { this._listeners = {}; }
        addEventListener(type, fn) {
            (this._listeners[type] = this._listeners[type] || []).push(fn);
        }
        removeEventListener(type, fn) {
            const l = this._listeners[type];
            if (l) this._listeners[type] = l.filter((f) => f !== fn);
        }
    };

    const WebSocket_ = class extends EventTarget_ {
        constructor(url) { super(); this.url = url; }
        // 서버에서 메시지가 온 것처럼 흘려보낸다.
        deliver(data) {
            const ev = { data };
            for (const fn of this._listeners.message || []) fn(ev);
            if (this.onmessage) this.onmessage(ev);
        }
    };

    Object.defineProperty(WebSocket_.prototype, 'onmessage', {
        configurable: true,
        get() { return this._onmessage || null; },
        set(fn) { this._onmessage = fn; },
    });

    tab.WebSocket = WebSocket_;

    // 사이트가 소켓을 열고 핸들러를 다는 흉내.
    // way: 사이트가 쓰는 두 경로 중 어느 쪽인지 ('addEventListener' | 'onmessage')
    tab.openSocket = (url, way = 'addEventListener') => {
        const sock = new WebSocket_(url);
        const siteHandler = (ev) => { (tab.siteMessages = tab.siteMessages || []).push(ev.data); };
        if (way === 'onmessage') sock.onmessage = siteHandler;
        else sock.addEventListener('message', siteHandler);
        sock.siteHandler = siteHandler;
        return sock;
    };

    const ensureSock = () => {
        if (!tab.sock) {
            tab.sock = tab.openSocket(
                'wss://poe.kakaogames.com/api/trade/live/Standard/9zRwreG8CK');
        }
        return tab.sock;
    };

    // 구 프로토콜: 소켓이 매물 id 목록을 준다.
    tab.livePush = (...ids) => {
        ensureSock().deliver(JSON.stringify({ new: ids }));
    };

    // 실제 카카오 프로토콜: 소켓이 서명 토큰 하나를 주고, 사이트는 그 토큰을
    // fetch 경로에 그대로 박아 요청한다. 매물 id 는 응답 본문에만 있다.
    tab.livePushToken = (token) => {
        ensureSock().deliver(JSON.stringify({ result: token }));
    };

    // 거래소가 보내는 whisper 요청의 응답 코드를 관찰하는 쪽.
    const PerformanceObserver_ = class {
        constructor(cb) { this.cb = cb; tab.perfObserver = this; }
        observe() {}
        disconnect() {}
    };

    // 은신처 버튼을 누른 뒤 거래소가 보내는 POST /api/trade/whisper 의 결과.
    tab.whisper = (status, api = 'trade') => {
        tab.perfObserver.cb({
            getEntries: () => [{
                name: `https://poe.kakaogames.com/api/${api}/whisper`,
                responseStatus: status,
            }],
        });
    };

    // 응답 코드를 못 읽는 브라우저.
    tab.whisperNoStatus = () => {
        tab.perfObserver.cb({
            getEntries: () => [{
                name: 'https://poe.kakaogames.com/api/trade/whisper',
            }],
        });
    };

    const MutationObserver = class {
        constructor(cb) { this.cb = cb; tab.observer = this; }
        observe() {}
        disconnect() { if (tab.observer === this) tab.observer = null; }
    };

    // 스크립트는 IIFE 라 즉시 실행된다. 전역 의존성을 인자로 주입한다.
    const fn = new Function(
        'window', 'document', 'localStorage', 'console',
        'Response', 'MouseEvent', 'MutationObserver', 'CSS',
        'setTimeout', 'clearTimeout', 'GM_xmlhttpRequest', 'GM_info',
        'WebSocket', 'EventTarget', 'PerformanceObserver', 'GM_notification',
        src);

    // 탭 활성화 요청(highlight)을 기록한다. opts.noNotify 면 @grant 누락을 흉내 낸다.
    tab.notifications = [];
    tab.document = document;

    fn(window, document, tab.localStorage, console_,
       Response, MouseEvent, MutationObserver, { escape: (s) => s },
       clock.setTimeout, clock.clearTimeout,
       () => {}, { script: { version: 'test' } },
       WebSocket_, EventTarget_, PerformanceObserver_,
       opts.noNotify ? undefined : (o) => tab.notifications.push(o));

    // 생성 순서가 아니라 클래스명으로 찾는다. 오버레이에 노드가 늘어도 안 깨진다.
    const byClass = (c) => created.find((e) => e.className === c);
    tab.byClass = byClass;

    // 개발자 도구를 열어 창이 좁아진 상황.
    tab.resizeTo = (w, h) => {
        window.innerWidth = w;
        window.innerHeight = h;
        for (const l of listeners) {
            if (l.type === 'resize') l.fn();
        }
    };

    tab.pos = () => [tab.overlay.style.right, tab.overlay.style.bottom];

    tab.overlay = byClass('poe-overlay');
    tab.panel = byClass('poe-panel');
    tab.caption = byClass('poe-caption');
    tab.btn = byClass('poe-switch-all');
    tab.tabBtn = byClass('poe-switch-tab');
    tab.detailBtn = byClass('poe-detail-btn');
    tab.details = byClass('poe-details');

    // 카드가 호박색으로 빛나고 있는가 = "지금 여기서 실제로 이동한다".
    tab.cardGlowing = () =>
        String(tab.panel.style.boxShadow).includes('240, 160, 32');

    // 상세만 접힌다. 버튼 3개는 언제나 보인다.
    tab.isCollapsed = () => tab.details.style.display === 'none';
    tab.detailText = () => tab.detailBtn.textContent;
    tab.clickDetail = () => tab.detailBtn.onclick();

    // 마우스로 끌기. document 리스너를 그대로 태운다.
    tab.dragBy = (dx, dy) => {
        tab.overlay.onmousedown({ button: 0, clientX: 100, clientY: 100 });
        const fire = (type, x, y) => {
            for (const l of docListeners) {
                if (l.type === type) l.fn({ clientX: x, clientY: y, preventDefault() {} });
            }
        };
        fire('mousemove', 100 + dx, 100 + dy);
        fire('mouseup', 100 + dx, 100 + dy);
    };
    tab.value = (key) => byClass(`poe-v-${key}`);

    // body 가 생기고 DOMContentLoaded 가 발화한 시점.
    tab.domReady = () => {
        document.body = bodyNode;
        for (const l of docListeners) {
            if (l.type === 'DOMContentLoaded') l.fn();
        }
    };

    tab.overlayAttached = () => bodyNode.attached === true;

    // 스위치는 글자가 아니라 손잡이 위치가 상태다. 둘 다 볼 수 있게 열어둔다.
    tab.armedText = () => byClass('poe-state-all').textContent;
    tab.tabText = () => byClass('poe-state-tab').textContent;
    tab.rearmText = () => byClass('poe-state-rearm').textContent;

    tab.knobAt = (key) => byClass(`poe-knob-${key}`).style.left;

    tab.clickToggle = () => tab.btn.onclick();
    tab.clickTabToggle = () => tab.tabBtn.onclick();
    tab.clickRearmToggle = () => byClass('poe-switch-rearm').onclick();

    // 주기 검색
    tab.session = session;
    tab.window = window;
    tab.pollText = () => byClass('poe-state-poll').textContent;
    tab.pollValue = () => byClass('poe-v-poll').textContent;
    tab.clickPollToggle = () => byClass('poe-switch-poll').onclick();
    tab.clickPollInterval = () => byClass('poe-poll-interval').onclick();
    tab.pollIntervalText = () => byClass('poe-poll-interval').textContent;
    tab.searchClicks = 0;
    tab.addSearchButton = () => {
        tab.searchBtn = { disabled: false, click() { tab.searchClicks++; } };
    };

    // 거래소 search 요청의 응답 코드 (PerformanceObserver 경유).
    tab.searchStatus = (status, api = 'trade2') => {
        tab.perfObserver.cb({
            getEntries: () => [{
                name: `https://poe.kakaogames.com/api/${api}/search/poe2/Standard`,
                responseStatus: status,
                startTime: performance.now(),
            }],
        });
    };

    // 이동 1회를 끝까지 돌린다: 행 렌더링 → 라이브 푸시 → fetch → 예약된 클릭 실행.
    tab.teleportOnce = async (id) => {
        tab.addRow(id);
        tab.livePush(id);
        await tab.feed(id, new Date().toISOString());
        clock.flush();
    };

    // 특정 id 의 결과 행이 이미 렌더링돼 있는 것처럼 만든다.
    // 실제 마크업(POE1·POE2 동일):
    //   <div class="row" data-id="<64자리 16진수>">
    //     … <button class="btn btn-xs btn-default direct-btn">은신처로 이동</button>
    //     … <button class="btn btn-default ignore-btn">플레이어 차단</button>
    // 클래스가 여럿 붙으므로 스텁도 정확한 셀렉터에만 응답하게 둔다.
    tab.addRow = (id) => {
        const button = {
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
            dispatchEvent: (e) => { if (e.type === 'click') clicks.push(id); },
            focus() {},
        };
        rows.set(id, {
            querySelector: (s) => (s === 'button.direct-btn' ? button : null),
        });
    };

    // 거래소 fetch 응답 1건을 흘려보낸다.
    // 기본은 POE1(/api/trade/fetch) — 실제 응답/DOM 을 대조해 확인된 쪽이다.
    // POE2 경로를 보려면 api='trade2' 로 넘긴다.
    // path 를 주면 그 경로로 요청한 것처럼 만든다 (라이브는 토큰 경로를 쓴다).
    tab.feed = async (id, indexedIso, api = 'trade', path = null) => {
        const res = new Response(
            `https://poe.kakaogames.com/api/${api}/fetch/`
            + (path || id) + '?query=6zBYj3w9sG',
            {
                result: [{
                    id,
                    listing: {
                        indexed: indexedIso,
                        price: { type: '~b/o', amount: 40, currency: 'divine' },
                        fee: 6758,
                        account: { name: 'seller#0001' },
                    },
                    item: { name: '테스트', typeLine: '건틀릿' },
                }],
            });
        await res.json();
    };

    return tab;
}


// ==================== 검증 ====================
let failures = 0;

function check(label, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`
                + (ok ? '' : `\n        기대=${JSON.stringify(expected)}`
                          + ` 실제=${JSON.stringify(actual)}`));
}

function section(title) {
    console.log(`\n--- ${title} ---`);
}


(async () => {

    const store = makeSharedStore();
    const clock = makeClock();

    const A = makeTab('A', store, clock);
    const B = makeTab('B', store, clock);

    section('T1: A 에서 켜면 B 도 켜진다');
    A.clickToggle();
    check('A ON', A.armedText(), 'ON');
    check('B ON (전파됨)', B.armedText(), 'ON');
    check('저장소 armed', store.dump()[LS_ARMED], '1');

    section('T2: B 에서 끄면 A 도 꺼진다');
    B.clickToggle();
    check('B OFF', B.armedText(), 'OFF');
    check('A OFF (전파됨)', A.armedText(), 'OFF');

    section('T3: 켜둔 채로 새 탭을 열면 상태를 이어받고, 기존 탭을 끄지 않는다');
    A.clickToggle();                       // 다시 ON
    const C = makeTab('C', store, clock);
    check('C 가 ON 으로 시작', C.armedText(), 'ON');
    check('A 는 여전히 ON', A.armedText(), 'ON');
    check('B 는 여전히 ON', B.armedText(), 'ON');

    section('T4: A 가 이동하면 모든 탭이 꺼지고 쿨다운이 공유된다');
    const id1 = 'a'.repeat(64);
    A.addRow(id1);
    A.livePush(id1);
    await A.feed(id1, new Date().toISOString());
    clock.flush();                         // 예약된 클릭 실행
    check('A 가 클릭 1회', A.clicks, [id1]);
    check('A OFF (자동으로 꺼짐)', A.armedText(), 'OFF');
    check('B OFF (전파됨)', B.armedText(), 'OFF');
    check('C OFF (전파됨)', C.armedText(), 'OFF');
    check('저장소에 lastTeleport 기록',
          typeof store.dump()[LS_LAST_TELEPORT], 'string');

    section('T5: 쿨다운 중 다른 탭은 이동하지 않는다');
    B.clickToggle();                       // 모든 탭 다시 켜기
    check('B ON', B.armedText(), 'ON');
    const id2 = 'b'.repeat(64);
    B.addRow(id2);
    B.livePush(id2);                       // 라이브 확인은 통과시키고 쿨다운만 남긴다
    await B.feed(id2, new Date().toISOString());
    clock.flush();
    check('B 는 클릭하지 않음 (쿨다운 공유)', B.clicks, []);
    check('B 에 쿨다운 로그 있음',
          B.logs.some(([, m]) => m.includes('쿨다운') && m.includes('탭 공유')),
          true);

    section('T6: 무한 되쏘기(ping-pong) 없음');
    // storage 이벤트로 받은 변경을 다시 저장소에 쓰면 탭끼리 서로 되쏜다.
    // applyAutoHideout 이 쓰기를 안 하므로, 탭이 3개여도 사용자 조작 1회 =
    // 저장소 쓰기 1회로 끝나야 한다. 로그 개수가 아니라 쓰기 횟수를 세야
    // 되쏘기가 실제로 없는지 판별된다.
    const writesBefore = store.writeCount();
    A.clickToggle();
    check('탭 3개인데도 토글 1회 = 저장소 쓰기 1회',
          store.writeCount() - writesBefore, 1);

    section('T7: 두 탭이 같은 매물을 동시에 잡아도 클릭은 1회 (자동 해제 모드)');
    // 실제로 가장 위험한 경합. 두 탭 모두 켜진 상태에서 같은 응답을 받으면
    // 둘 다 canTriggerHideout 을 통과한 뒤 각자 랜덤 딜레이로 클릭을 예약한다.
    const store2 = makeSharedStore();
    const clock2 = makeClock();

    seedStore(store2, LS_LAST_TELEPORT, String(Date.now() - 60_000));

    const D = makeTab('D', store2, clock2);
    const E = makeTab('E', store2, clock2);

    D.clickToggle();
    check('D ON', D.armedText(), 'ON');
    check('E ON', E.armedText(), 'ON');

    const id3 = 'c'.repeat(64);
    D.addRow(id3);
    E.addRow(id3);

    D.livePush(id3);
    E.livePush(id3);

    const iso3 = new Date().toISOString();
    await D.feed(id3, iso3);
    await E.feed(id3, iso3);

    check('두 탭 모두 클릭 예약됨', clock2.pending() >= 2, true);

    clock2.flush();

    check('전체 클릭 합계 = 1', D.clicks.length + E.clicks.length, 1);

    // 이 모드에서 억제되는 경로: 먼저 이동한 탭이 "꺼짐" 을 브로드캐스트하고,
    // 늦은 탭은 applyAutoHideout → cancelHideout 으로 예약이 취소된다.
    // (클릭 직전 쿨다운 재확인까지 갈 필요가 없다.)
    check('늦은 탭은 꺼짐 전파로 예약이 취소됨',
          [...D.logs, ...E.logs].some(([, m]) =>
              m.includes('모든 탭 자동이동 OFF') && m.includes('다른 탭에서 변경')),
          true);

    section('T8: 연속 이동 모드(DISARM_AFTER_TELEPORT=false)에서도 클릭은 1회');
    // 자동으로 꺼지지 않으므로 이번엔 클릭 직전 쿨다운 재확인이 유일한 방어선이다.
    const SRC_NO_DISARM = SRC.replace(
        'const DISARM_AFTER_TELEPORT = true;',
        'const DISARM_AFTER_TELEPORT = false;');

    check('소스 패치 적용됨', SRC_NO_DISARM !== SRC, true);

    const store3 = makeSharedStore();
    const clock3 = makeClock();

    seedStore(store3, LS_LAST_TELEPORT, String(Date.now() - 60_000));

    const G = makeTab('G', store3, clock3, SRC_NO_DISARM);
    const H = makeTab('H', store3, clock3, SRC_NO_DISARM);

    G.clickToggle();
    check('G ON', G.armedText(), 'ON');
    check('H ON', H.armedText(), 'ON');

    const id4 = 'd'.repeat(64);
    G.addRow(id4);
    H.addRow(id4);

    G.livePush(id4);
    H.livePush(id4);

    const iso4 = new Date().toISOString();
    await G.feed(id4, iso4);
    await H.feed(id4, iso4);

    clock3.flush();

    check('전체 클릭 합계 = 1', G.clicks.length + H.clicks.length, 1);
    check('둘 다 여전히 켜진 상태',
          [G.armedText(), H.armedText()], ['ON', 'ON']);
    check('늦은 탭에 click 취소(쿨다운 재확인) 로그 있음',
          [...G.logs, ...H.logs].some(([, m]) =>
              m.includes('click 취소') && m.includes('다른 탭이 이동')),
          true);

    section('T9: localStorage 가 막혀도 탭 단독으로 동작');
    // 시크릿 모드나 사이트 데이터 차단 설정에서 localStorage 가 던진다.
    const blockedStore = {
        register() {},
        forTab: () => ({
            getItem() { throw new Error('blocked'); },
            setItem() { throw new Error('blocked'); },
        }),
        dump: () => ({}),
    };

    const F = makeTab('F', blockedStore, clock);
    check('F 가 크래시 없이 초기화됨', F.armedText(), 'OFF');
    F.clickToggle();
    check('F 수동 토글은 여전히 동작', F.armedText(), 'ON');
    check('F 에 공유 불가 경고 있음',
          F.logs.some(([lvl, m]) =>
              lvl === 'warn' && m.includes('localStorage') && m.includes('탭 간 공유')),
          true);

    section('T10: POE1 / POE2 fetch URL 을 각각 올바른 스코프로 구분한다');
    // @match 가 두 게임을 다 받으므로 후킹은 /api/trade/fetch 와 /api/trade2/fetch
    // 양쪽을 잡아야 한다. 정규식이 trade2 를 trade 로 잘못 읽으면 로그 스코프가
    // 뒤바뀌어, 어느 게임에서 난 문제인지 추적할 수 없게 된다.
    const storeG = makeSharedStore();
    const clockG = makeClock();

    const P1 = makeTab('P1', storeG, clockG);
    await P1.feed('e'.repeat(64), new Date().toISOString(), 'trade');

    check('POE1 URL → [POE][POE1] 스코프',
          P1.logs.some(([, m]) => m.includes('[POE][POE1] trigger')), true);
    check('POE1 로그에 POE2 스코프 없음',
          P1.logs.some(([, m]) => m.includes('[POE][POE2]')), false);

    const P2 = makeTab('P2', storeG, clockG);
    await P2.feed('f'.repeat(64), new Date().toISOString(), 'trade2');

    check('POE2 URL → [POE][POE2] 스코프',
          P2.logs.some(([, m]) => m.includes('[POE][POE2] trigger')), true);
    check('POE2 로그에 POE1 스코프 없음',
          P2.logs.some(([, m]) => m.includes('[POE][POE1]')), false);

    section('T11: 라이브 푸시가 없으면 이동하지 않는다 (수동 검색 시나리오)');
    // 원래 버그. 라이브가 꺼진 탭에서 손으로 검색해도 스위치는 탭 간 공유라
    // 그대로 발동했다. 이제는 소켓이 알려준 id 가 아니면 이동하지 않는다.
    const storeS = makeSharedStore();
    const clockS = makeClock();

    const S = makeTab('S', storeS, clockS);

    S.clickToggle();
    check('S ON', S.armedText(), 'ON');

    const idSearch = '1'.repeat(64);
    S.addRow(idSearch);

    await S.feed(idSearch, new Date().toISOString());      // 검색 결과 본문 fetch
    clockS.flush();

    check('라이브 확인 없으면 클릭하지 않음', S.clicks, []);
    check('스위치 유지 (꺼지지 않음)', S.armedText(), 'ON');
    check('소켓을 못 봤다는 이유가 남는다',
          S.logs.some(([, m]) =>
              m.includes('skip: 라이브 소켓을 하나도 못 봤다')), true);
    check('알림은 그대로 나감 (막는 건 이동뿐)',
          S.logs.some(([, m]) => m.includes('trigger')), true);

    section('T12: 소켓이 밀어준 매물은 이동한다');
    // T11 의 억제가 기능을 통째로 죽이면 안 된다.
    const idLive = '2'.repeat(64);
    S.addRow(idLive);
    S.livePush(idLive);
    await S.feed(idLive, new Date().toISOString());
    clockS.flush();

    check('라이브 푸시는 클릭됨', S.clicks, [idLive]);
    check('이동 후 자동으로 꺼짐', S.armedText(), 'OFF');
    check('푸시 수신 로그 있음',
          S.logs.some(([, m]) => m.includes('[POE][LIVE] 푸시 1건')), true);

    section('T13: 소켓을 본 뒤에도 목록에 없는 매물은 막고, 이유를 구분한다');
    // 소켓이 살아 있는 탭에서 손으로 검색한 경우. "소켓을 못 봤다" 와는
    // 대처가 다르므로 로그가 달라야 한다.
    const idOther = '7'.repeat(64);
    S.clickToggle();                       // 다시 켜기
    S.addRow(idOther);
    await S.feed(idOther, new Date().toISOString());
    clockS.flush();

    check('목록에 없으면 클릭하지 않음', S.clicks, [idLive]);
    check('소켓은 봤지만 확인 안 됐다는 이유가 남는다',
          S.logs.some(([, m]) =>
              m.includes('skip: 라이브 푸시로 확인되지 않았다')), true);

    section('T14: 라이브 푸시는 1회만 유효하다 (소비)');
    // 목록에 남겨두면 같은 id 의 오래된 fetch 가 나중에 이동을 일으킬 수 있다.
    const storeC = makeSharedStore();
    const clockC = makeClock();

    const Cs = makeTab('Cs', storeC, clockC);
    Cs.clickToggle();

    const idOnce = '8'.repeat(64);
    Cs.addRow(idOnce);
    Cs.livePush(idOnce);

    const oldIso = new Date(Date.now() - 300_000).toISOString();
    await Cs.feed(idOnce, oldIso);         // 첫 fetch — 나이로 skip, 허가는 소비됨
    clockC.flush();

    check('오래된 매물이라 이동 없음', Cs.clicks, []);

    await Cs.feed(idOnce, new Date().toISOString());   // 같은 id 재등장
    clockC.flush();

    check('소비된 허가로는 다시 이동하지 않음', Cs.clicks, []);
    check('두 번째는 확인 안 됨 이유',
          Cs.logs.filter(([, m]) =>
              m.includes('라이브 푸시로 확인되지 않았다')).length, 1);

    section('T15: 사이트가 onmessage 로 핸들러를 달아도 소켓을 관찰한다');
    // 사이트가 addEventListener 를 쓸지 onmessage 를 쓸지 모른다. 둘 다 잡아야 한다.
    // 그리고 후킹이 사이트의 원래 핸들러를 깨면 라이브 검색 자체가 죽는다.
    const storeW = makeSharedStore();
    const clockW = makeClock();

    const W = makeTab('W', storeW, clockW);
    W.clickToggle();

    const sock = W.openSocket(
        'wss://poe.kakaogames.com/api/trade/live/Standard/abc', 'onmessage');

    const idOn = '9'.repeat(64);
    W.addRow(idOn);
    sock.deliver(JSON.stringify({ new: [idOn] }));

    await W.feed(idOn, new Date().toISOString());
    clockW.flush();

    check('onmessage 경로로도 이동한다', W.clicks, [idOn]);
    check('사이트의 원래 핸들러도 그대로 호출된다',
          W.siteMessages.length, 1);
    check('소켓 URL 을 남긴다',
          W.logs.some(([, m]) =>
              m.includes('소켓 관찰 시작') && m.includes('/api/trade/live/')), true);

    section('T17: body 가 없는 시점(document-start)에 시작해도 살아남는다');
    // 후킹을 사이트보다 먼저 걸려면 document-start 여야 하는데, 그 시점엔 body 가
    // 없다. 오버레이를 못 붙였다고 후킹까지 죽으면 본전도 못 찾는다.
    const storeE = makeSharedStore();
    const clockE = makeClock();

    const Es = makeTab('Es', storeE, clockE, SRC, { noBody: true });

    check('body 없이도 초기화됨', Es.armedText(), 'OFF');
    check('아직 오버레이는 안 붙었다', Es.overlayAttached(), false);
    check('오버레이 실패 오류를 남기지 않는다',
          Es.logs.some(([lvl]) => lvl === 'error'), false);

    Es.domReady();
    check('DOMContentLoaded 에서 오버레이가 붙는다', Es.overlayAttached(), true);

    // body 가 없던 동안에도 후킹은 살아 있어야 한다.
    Es.clickToggle();
    const idLate = 'ab'.repeat(32);
    Es.addRow(idLate);
    Es.livePush(idLate);
    await Es.feed(idLate, new Date().toISOString());
    clockE.flush();

    check('후킹은 그대로 동작한다', Es.clicks, [idLate]);

    section('T18: 오버레이가 상태를 값 노드에 반영한다');
    // Live 줄은 장식이 아니라 고장 표시다. 소켓이 없으면 자동 이동은 절대
    // 발동하지 않으므로 빨간색이어야 하고, 소켓을 잡으면 초록으로 바뀌어야 한다.
    const storeU = makeSharedStore();
    const clockU = makeClock();

    const U = makeTab('U', storeU, clockU);

    check('소켓 없으면 Live 가 경고색', U.value('live').style.color, '#ff6b60');
    check('소켓 없음 문구', U.value('live').textContent, '● 소켓 없음');
    check('이동 이력 없으면 대시', U.value('teleport').textContent, '—');

    U.livePush('cd'.repeat(32));

    check('소켓을 잡으면 초록', U.value('live').style.color, '#4ac25e');
    check('소켓/푸시 개수 표시', U.value('live').textContent, '● 1 / 푸시 1');

    // 스위치는 손잡이 위치가 상태다. 글자만 바뀌고 손잡이가 안 움직이면
    // 스위치로 바꾼 의미가 없다.
    check('꺼져 있으면 손잡이가 왼쪽', U.knobAt('all'), '3px');

    U.clickToggle();
    check('켜면 손잡이가 오른쪽으로 간다', U.knobAt('all'), '19px');
    check('트랙도 호박색',
          U.panel.style.background.includes('58, 47, 34'), true);

    section('T19: 기본값 — 전체 OFF, 개별 사용');
    const storeT = makeSharedStore();
    const clockT = makeClock();

    const T1 = makeTab('T1', storeT, clockT);
    const T2 = makeTab('T2', storeT, clockT);

    check('모든 탭 기본 OFF', T1.armedText(), 'OFF');
    check('이 탭 기본 ON', T1.tabText(), 'ON');

    section('T20: 이 탭 OFF 는 이 탭만 멈추고 다른 탭은 계속 이동한다');
    // 여러 탭에 다른 검색을 띄워두고 그중 하나만 재우는 게 목적이다.
    // 이게 전체를 건드리면 나머지 탭까지 같이 죽는다.
    T1.clickToggle();                      // 전체 ON (양쪽 탭)
    check('T2 도 ON (전파됨)', T2.armedText(), 'ON');

    const writesBeforeMute = storeT.writeCount();
    T1.clickTabToggle();                   // T1 만 정지

    check('T1 OFF 표시', T1.tabText(), 'OFF');
    check('T1 의 전체 스위치는 그대로 ON', T1.armedText(), 'ON');
    check('T2 는 영향 없음', T2.tabText(), 'ON');
    check('저장소에 아무것도 쓰지 않는다',
          storeT.writeCount() - writesBeforeMute, 0);

    const idMuted = 'e1'.repeat(32);
    T1.addRow(idMuted);
    T2.addRow(idMuted);
    T1.livePush(idMuted);
    T2.livePush(idMuted);

    const isoMuted = new Date().toISOString();
    await T1.feed(idMuted, isoMuted);
    await T2.feed(idMuted, isoMuted);
    clockT.flush();

    check('정지된 탭은 이동하지 않음', T1.clicks, []);
    check('다른 탭은 정상 이동', T2.clicks, [idMuted]);

    section('T21: 정지시키면 이미 예약된 이동도 취소된다');
    // 예약만 걸어두고 안 끊으면, 방금 정지 눌렀는데 몇 초 뒤에 끌려간다.
    const storeM = makeSharedStore();
    const clockM = makeClock();

    seedStore(storeM, LS_LAST_TELEPORT, String(Date.now() - 60_000));

    const M = makeTab('M', storeM, clockM);
    M.clickToggle();

    const idPending = 'f1'.repeat(32);
    M.addRow(idPending);
    M.livePush(idPending);
    await M.feed(idPending, new Date().toISOString());

    check('클릭이 예약됨', clockM.pending() >= 1, true);

    M.clickTabToggle();                    // 예약과 실행 사이에 정지
    clockM.flush();

    check('예약된 이동이 취소됨', M.clicks, []);

    section('T22: 다시 사용으로 돌리면 그대로 이동한다');
    // 정지가 탭을 영구히 망가뜨리면 안 된다.
    M.clickTabToggle();
    check('사용 상태로 복귀', M.tabText(), 'ON');
    check('전체는 계속 ON', M.armedText(), 'ON');

    const idResume = 'f2'.repeat(32);
    M.addRow(idResume);
    M.livePush(idResume);
    await M.feed(idResume, new Date().toISOString());
    clockM.flush();

    check('복귀 후 정상 이동', M.clicks, [idResume]);

    section('T23: 모든 탭 ON + 이 탭 OFF 면 카드가 빛나지 않는다');
    // 카드가 빛나는 건 "지금 여기서 실제로 이동한다" 는 뜻이어야 한다.
    const storeV = makeSharedStore();
    const clockV = makeClock();

    const V = makeTab('V', storeV, clockV);

    V.clickToggle();
    check('작동 중이면 카드가 빛난다', V.cardGlowing(), true);

    V.clickTabToggle();
    check('이 탭을 끄면 광채가 꺼진다', V.cardGlowing(), false);
    check('상위 스위치는 흐려지지 않는다', V.btn.style.opacity, '1');
    check('모든 탭 상태 자체는 ON 유지', V.armedText(), 'ON');

    V.clickTabToggle();
    check('다시 켜면 광채가 돌아온다', V.cardGlowing(), true);

    section('T23b: 모든 탭이 OFF 면 이 탭 스위치는 결정권이 없다');
    // 흐려지는 쪽은 항상 하위여야 한다. 상위를 흐리게 하면 종속 관계가
    // 뒤집혀 보인다 — "모든 탭 OFF 인데 이 탭 ON 이니 여긴 움직이나?"
    V.clickToggle();                       // 모든 탭 OFF

    check('OFF', V.armedText(), 'OFF');
    check('이 탭은 ON 인 채로 남는다', V.tabText(), 'ON');
    check('하위 스위치가 흐려진다', V.tabBtn.style.opacity, '0.4');
    check('상위 스위치는 선명하다', V.btn.style.opacity, '1');
    check('광채 없음', V.cardGlowing(), false);

    // 그리고 실제로 움직이지 않아야 한다 — 상위 조건이 우선이다.
    const idTopOff = 'a7'.repeat(32);
    V.addRow(idTopOff);
    V.livePush(idTopOff);
    await V.feed(idTopOff, new Date().toISOString());
    clockV.flush();

    check('모든 탭 OFF 면 이 탭이 ON 이어도 이동하지 않는다', V.clicks, []);

    V.clickToggle();                       // 다시 모든 탭 ON
    check('되켜면 하위 스위치도 선명해진다', V.tabBtn.style.opacity, '1');

    section('T24: 키 이름이 new 가 아니어도 64자리 id 를 주워 이동한다');
    // 실제로 막힌 지점. {"new":[...]} 를 전제한 파서가 조용히 통과시켰다.
    // 키 이름을 맞히는 대신 값의 모양(64자리 16진수)으로 찾는다.
    const hex = (c) => c.repeat(64);

    for (const [label, payload, id] of [
        ['{"new":[id]}', (i) => ({ new: [i] }), hex('1')],
        ['{"ids":[id]}', (i) => ({ ids: [i] }), hex('2')],
        ['중첩 {"data":{"items":[{"id":id}]}}',
         (i) => ({ data: { items: [{ id: i }] } }), hex('3')],
        ['벌거벗은 배열 [id]', (i) => [i], hex('4')],
    ]) {

        const st = makeSharedStore();
        const ck = makeClock();
        const tb = makeTab('K', st, ck);

        tb.clickToggle();
        tb.addRow(id);

        const sk = tb.openSocket('wss://poe.kakaogames.com/api/trade/live/L/x');
        sk.deliver(JSON.stringify(payload(id)));

        await tb.feed(id, new Date().toISOString());
        ck.flush();

        check(`${label} → 이동`, tb.clicks, [id]);

    }

    section('T25: 매물 id 가 아닌 문자열은 줍지 않는다');
    // 아무 문자열이나 주우면 인증 토큰 같은 게 허가로 둔갑한다.
    const storeN = makeSharedStore();
    const clockN = makeClock();

    const N = makeTab('N', storeN, clockN);
    N.clickToggle();

    const idNoise = hex('5');
    N.addRow(idNoise);

    const skN = N.openSocket('wss://poe.kakaogames.com/api/trade/live/L/x');
    skN.deliver(JSON.stringify({ auth: true, token: 'abc123', name: '짧은문자열' }));

    await N.feed(idNoise, new Date().toISOString());
    clockN.flush();

    check('무관한 메시지로는 허가가 생기지 않음', N.clicks, []);

    section('T26: 문자열이 아닌 프레임도 로그를 남긴다');
    // 앞 버전은 여기서 로그 한 줄 없이 빠져나갔다 — 매물이 떠도 콘솔이 조용했다.
    const storeB = makeSharedStore();
    const clockB = makeClock();

    const Bn = makeTab('Bn', storeB, clockB);
    Bn.clickToggle();

    const idBin = hex('6');
    Bn.addRow(idBin);

    const skB = Bn.openSocket('wss://poe.kakaogames.com/api/trade/live/L/x');
    skB.deliver(new TextEncoder().encode(JSON.stringify({ new: [idBin] })).buffer);

    await Bn.feed(idBin, new Date().toISOString());
    clockB.flush();

    check('ArrayBuffer 프레임도 해석해 이동', Bn.clicks, [idBin]);
    check('원문 로그를 남긴다',
          Bn.logs.some(([, m]) => m.includes('[POE][LIVE] 원문 #1')), true);

    section('T27: 원문 로그는 상한에서 멈춘다');
    const storeQ = makeSharedStore();
    const clockQ = makeClock();

    const Q = makeTab('Q', storeQ, clockQ);
    const skQ = Q.openSocket('wss://poe.kakaogames.com/api/trade/live/L/x');

    for (let i = 0; i < 20; i++) skQ.deliver('ping');

    const raws = Q.logs.filter(([, m]) => m.includes('[POE][LIVE] 원문 #'));

    check('상한 8건에서 멈춘다', raws.length, 8);
    check('마지막 줄이 끝을 알린다',
          raws[raws.length - 1][1].includes('원문 로그는 여기까지만'), true);

    section('T28: 실제 카카오 프로토콜 — 소켓 토큰과 fetch 경로를 대조한다');
    // 소켓은 매물 id 를 주지 않는다. 서명 토큰 하나를 주고, 사이트가 그 토큰을
    // fetch 경로에 박아 요청한다. id 는 응답 본문에만 나온다.
    const TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9'
        + '.eyJpc3MiOiI2ekJZajN3OXNHIiwiZXhwIjoxNzg1OTAyNDU3fQ'
        + '.NcEpUwju3SFrQbk8-gIRTVS5k71WGz1nNAdLUhqpr0BpB7UpEOCfJHb4ScXIPW8';

    const storeZ = makeSharedStore();
    const clockZ = makeClock();

    const Z = makeTab('Z', storeZ, clockZ);
    Z.clickToggle();

    const idTok = '9c'.repeat(32);
    Z.addRow(idTok);

    Z.livePushToken(TOKEN);
    await Z.feed(idTok, new Date().toISOString(), 'trade', TOKEN);
    clockZ.flush();

    check('토큰 경로로 온 응답은 이동한다', Z.clicks, [idTok]);
    check('토큰 수신 로그에 종류가 남는다',
          Z.logs.some(([, m]) => m.includes('[POE][LIVE] 푸시 1건')
                     && m.includes('토큰')), true);

    section('T29: 소켓이 준 적 없는 토큰 경로는 막고 경고를 남긴다');
    // 다른 탭의 토큰이거나 소켓 메시지를 놓친 경우. 조용히 막으면 또 원인을 못 찾는다.
    const storeY = makeSharedStore();
    const clockY = makeClock();

    const Y = makeTab('Y', storeY, clockY);
    Y.clickToggle();

    const idBad = '9d'.repeat(32);
    Y.addRow(idBad);

    await Y.feed(idBad, new Date().toISOString(), 'trade', TOKEN);   // 푸시 없이
    clockY.flush();

    check('기록에 없는 토큰이면 이동하지 않음', Y.clicks, []);
    check('토큰 불일치 경고를 남긴다',
          Y.logs.some(([lvl, m]) =>
              lvl === 'warn' && m.includes('소켓 기록에 없다')), true);

    section('T30: 수동 검색의 id 콤마 경로는 토큰으로 오인하지 않는다');
    // 수동 검색은 /fetch/<id>,<id>,... 로 온다. 이게 토큰으로 통과하면
    // 원래 고치려던 버그가 그대로 돌아온다.
    const storeX = makeSharedStore();
    const clockX = makeClock();

    const X = makeTab('X', storeX, clockX);
    X.clickToggle();
    X.livePushToken(TOKEN);            // 소켓은 살아 있고 토큰도 기록돼 있다

    const idManual = '9e'.repeat(32);
    X.addRow(idManual);

    await X.feed(idManual, new Date().toISOString(), 'trade',
                 `${idManual},${'9f'.repeat(32)}`);
    clockX.flush();

    check('id 콤마 경로로는 이동하지 않음', X.clicks, []);
    check('토큰 경고를 남기지 않는다 (토큰 모양이 아니므로)',
          X.logs.some(([lvl]) => lvl === 'warn'), false);

    section('T31: 조작 3개는 언제나 보인다 (상세만 접힌다)');
    // 휴대폰으로 PC 를 원격하며 쓴다. 화면이 축소돼 보이니 작은 표적을 조준하는
    // 것 자체가 노동이다. 가장 자주 하는 조작이 가장 어려우면 안 된다.
    const storeO = makeSharedStore();
    const clockO = makeClock();

    const O = makeTab('O', storeO, clockO);

    check('스위치 2개 + 상세 버튼이 모두 있다',
          [!!O.btn, !!O.tabBtn, !!O.detailBtn], [true, true, true]);
    check('셋 다 숨지 않는다',
          [O.btn.style.display, O.tabBtn.style.display, O.detailBtn.style.display]
              .every((d) => d !== 'none'), true);
    check('상세는 접힌 채로 시작', O.isCollapsed(), true);
    check('접기 버튼이 여는 쪽을 가리킨다',
          O.detailText().includes('자세히 보기'), true);

    O.clickDetail();
    check('누르면 상세가 열린다', O.isCollapsed(), false);
    check('같은 버튼이 접는 쪽으로 바뀐다',
          O.detailText().includes('접기'), true);

    O.clickDetail();
    check('다시 누르면 접힌다', O.isCollapsed(), true);

    section('T32: 상세를 접어둬도 "켜뒀는데 소켓 없음" 은 드러난다');
    // 켜진 줄 알고 자리를 비우게 만드는 상태라 접힌 채로도 보여야 한다.
    check('꺼져 있을 땐 경고하지 않는다',
          O.detailText().includes('소켓 없음'), false);

    O.clickToggle();                       // 모든 탭 ON (소켓은 없음)
    check('켜면 접기 버튼에 경고가 붙는다',
          O.detailText().includes('소켓 없음'), true);
    check('경고색', O.detailBtn.style.color, '#ff6b60');

    O.livePushToken('aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc');
    check('소켓이 살아나면 경고가 사라진다',
          O.detailText().includes('소켓 없음'), false);

    O.clickTabToggle();                    // 이 탭만 정지 → 이 탭은 안 움직인다
    check('이 탭이 빠져 있으면 소켓 경고도 무의미하다',
          O.detailText().includes('소켓 없음'), false);

    section('T33: 끌어서 옮기면 위치를 기억한다');
    // 어느 자리가 안전한지는 사이트 레이아웃과 창 크기에 달렸다. 사람이 고른다.
    const storeDr = makeSharedStore();
    const clockDr = makeClock();

    const Dr = makeTab('Dr', storeDr, clockDr);

    check('기본 위치', [Dr.overlay.style.right, Dr.overlay.style.bottom],
          ['20px', '80px']);

    Dr.dragBy(-30, -50);                   // 왼쪽 아래로 → right/bottom 증가

    check('끈 만큼 옮겨진다',
          [Dr.overlay.style.right, Dr.overlay.style.bottom], ['50px', '130px']);
    check('위치 저장 로그',
          Dr.logs.some(([, m]) => m.includes('오버레이 위치 저장')), true);

    const Dr2 = makeTab('Dr2', storeDr, clockDr);
    check('새 탭이 저장된 위치를 이어받는다',
          [Dr2.overlay.style.right, Dr2.overlay.style.bottom], ['50px', '130px']);

    section('T34: 옮기려던 손짓이 스위치를 건드리지 않는다');
    // 버튼 위에서 끌기 시작해도 되게 했으므로, 이동 뒤 click 은 삼켜야 한다.
    const storeDg = makeSharedStore();
    const clockDg = makeClock();

    const Dg2 = makeTab('Dg2', storeDg, clockDg);
    Dg2.clickDetail();                     // 상세를 펼쳐두고

    const armedBefore = Dg2.armedText();

    Dg2.dragBy(-40, 0);
    Dg2.btn.onclick();                     // 이동 직후 브라우저가 쏘는 click

    check('이동 뒤 click 은 무시된다', Dg2.armedText(), armedBefore);

    Dg2.btn.onclick();                     // 다음 클릭은 정상 동작
    check('그 다음 클릭은 먹힌다', Dg2.armedText(), 'ON');

    check('4px 미만은 이동이 아니다', (() => {
        Dg2.dragBy(1, 1);
        return Dg2.overlay.style.right;
    })(), '60px');

    section('T35: 작동 중이면 카드 바탕까지 호박빛으로 물든다');
    // 테두리만 물들이면 화면 구석에서는 선 한 줄이라 놓친다. 면이 물들어야
    // 눈길이 안 가 있어도 "저거 켜져 있다" 가 읽힌다.
    const storeTn = makeSharedStore();
    const clockTn = makeClock();

    const Tn = makeTab('Tn', storeTn, clockTn);

    check('꺼져 있으면 차가운 회청색', Tn.panel.style.background,
          'rgba(38, 44, 56, 0.97)');

    Tn.clickToggle();
    check('작동 중이면 호박빛 바탕', Tn.panel.style.background,
          'rgba(58, 47, 34, 0.97)');
    check('그 위의 홈도 같이 따뜻해진다', Tn.tabBtn.style.background, '#241c11');

    // 소켓이 없으면 접기 버튼은 경고(빨강)가 우선이다 — 색이 겹치면 경고가 이긴다.
    check('소켓 없을 땐 경고색이 이긴다', Tn.detailBtn.style.background,
          'rgba(255, 107, 96, 0.14)');

    Tn.livePushToken('aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc');
    check('소켓이 살면 접기 버튼도 따뜻해진다',
          Tn.detailBtn.style.background, '#241c11');

    // 모든 탭만 켜지고 이 탭이 빠지면 여기선 안 움직인다 → 물들면 안 된다.
    Tn.clickTabToggle();
    check('이 탭이 빠지면 바탕이 돌아온다', Tn.panel.style.background,
          'rgba(38, 44, 56, 0.97)');
    check('홈도 차가운 쪽으로', Tn.detailBtn.style.background, '#13161d');

    section('T36: 창이 좁아져도 오버레이가 화면 밖으로 사라지지 않는다');
    // 실제로 겪은 버그. 왼쪽 아래로 옮겨두면 right 가 창 폭에 가까운 큰 값이
    // 된다. 개발자 도구를 열어 창이 좁아지면 그 값이 그대로 남아 패널이 왼쪽
    // 밖으로 밀려나 사라졌고, 폭을 되돌리기 전까지 다시 잡을 방법이 없었다.
    const storeRz = makeSharedStore();
    const clockRz = makeClock();

    const Rz = makeTab('Rz', storeRz, clockRz, SRC, { width: 1728, height: 1084 });

    Rz.dragBy(-1400, -800);                // 왼쪽 아래 구석으로

    check('넓은 창에서는 끈 자리에 있다', Rz.pos(), ['1420px', '880px']);

    Rz.resizeTo(900, 700);                 // 개발자 도구를 열어 창이 좁아짐

    const [r, b] = Rz.pos().map((v) => parseInt(v, 10));

    check('좁아지면 화면 안으로 다시 들어온다',
          [r <= 900 - 216, b <= 700 - 120], [true, true]);
    check('음수로 밀려나지도 않는다', [r >= 0, b >= 0], [true, true]);

    Rz.resizeTo(1728, 1084);               // 개발자 도구를 닫음

    check('창이 돌아오면 원래 자리로 복귀한다', Rz.pos(), ['1420px', '880px']);

    section('T37: 좁은 창에서 새로 연 탭도 화면 안에 그린다');
    // 저장된 값이 이미 지금 창보다 클 수 있다. 시작할 때부터 가둬야 한다.
    const Rz2 = makeTab('Rz2', storeRz, clockRz, SRC, { width: 800, height: 600 });

    const [r2, b2] = Rz2.pos().map((v) => parseInt(v, 10));

    check('처음부터 화면 안', [r2 <= 800 - 216, b2 <= 600 - 120], [true, true]);

    section('T38: whisper 가 404 면 이동하지 않은 것 — 되돌린다');
    // 클릭이 나갔다고 이동한 게 아니다. 매물이 이미 팔렸으면 거래소가 404 를
    // 준다. 그런데도 스위치가 꺼지고 쿨다운이 걸리면, 아무 일도 안 했는데
    // 다음 매물까지 통째로 놓친다.
    const storeWh = makeSharedStore();
    const clockWh = makeClock();

    const Wf = makeTab('Wf', storeWh, clockWh);
    Wf.clickToggle();

    const idGone = 'aa'.repeat(32);
    Wf.addRow(idGone);
    Wf.livePush(idGone);
    await Wf.feed(idGone, new Date().toISOString());
    clockWh.flush();

    check('클릭은 나갔다', Wf.clicks, [idGone]);
    check('일단 꺼진다 (낙관적)', Wf.armedText(), 'OFF');
    check('쿨다운도 걸린다', typeof storeWh.dump()[LS_LAST_TELEPORT], 'string');

    Wf.whisper(404);

    check('404 면 다시 켜진다', Wf.armedText(), 'ON');
    check('쿨다운도 되돌린다', storeWh.dump()[LS_LAST_TELEPORT], undefined);
    check('실패 이유를 남긴다',
          Wf.logs.some(([lvl, m]) =>
              lvl === 'error' && m.includes('HTTP 404 로 거절')), true);

    // 되돌렸으니 바로 다음 매물을 잡을 수 있어야 한다. 그게 되돌린 이유다.
    const idNext = 'bb'.repeat(32);
    Wf.addRow(idNext);
    Wf.livePush(idNext);
    await Wf.feed(idNext, new Date().toISOString());
    clockWh.flush();

    check('곧바로 다음 매물로 이동한다', Wf.clicks, [idGone, idNext]);

    section('T39: whisper 가 200 이면 꺼진 채로 둔다');
    const storeW2 = makeSharedStore();
    const clockW2 = makeClock();

    const Ok = makeTab('Ok', storeW2, clockW2);
    Ok.clickToggle();

    const idOk = 'cc'.repeat(32);
    Ok.addRow(idOk);
    Ok.livePush(idOk);
    await Ok.feed(idOk, new Date().toISOString());
    clockW2.flush();

    Ok.whisper(200);

    check('성공이면 꺼진 채 유지', Ok.armedText(), 'OFF');
    check('쿨다운 유지', typeof storeW2.dump()[LS_LAST_TELEPORT], 'string');
    check('확인 로그를 남긴다',
          Ok.logs.some(([, m]) => m.includes('이동 확인: whisper HTTP 200')), true);

    section('T40: 실패했어도 사용자가 그 사이 직접 껐으면 존중한다');
    // 되돌리기가 사용자 조작을 덮으면 안 된다.
    const storeW3 = makeSharedStore();
    const clockW3 = makeClock();

    const Rs = makeTab('Rs', storeW3, clockW3);
    Rs.clickToggle();

    const idRs = 'dd'.repeat(32);
    Rs.addRow(idRs);
    Rs.livePush(idRs);
    await Rs.feed(idRs, new Date().toISOString());
    clockW3.flush();

    check('자동으로 꺼짐', Rs.armedText(), 'OFF');

    Rs.clickToggle();                      // 사용자가 직접 다시 켬
    Rs.clickToggle();                      // 그리고 다시 끔 — 의도적으로 꺼둔 상태
    Rs.whisper(404);

    check('사용자가 끈 상태를 되돌리지 않는다', Rs.armedText(), 'OFF');

    section('T41: 한참 뒤에 온 whisper 는 우리 클릭의 결과가 아니다');
    // 사용자가 직접 누른 귓속말까지 우리 클릭의 성패로 삼으면 안 된다.
    const storeW4 = makeSharedStore();
    const clockW4 = makeClock();

    const Lt = makeTab('Lt', storeW4, clockW4);
    Lt.clickToggle();

    const idLt = 'ee'.repeat(32);
    Lt.addRow(idLt);
    Lt.livePush(idLt);
    await Lt.feed(idLt, new Date().toISOString());
    clockW4.flush();

    // 확인 창(10초)을 넘긴 상황을 만든다.
    const realNow = Date.now;
    Date.now = () => realNow() + 20_000;

    Lt.whisper(404);

    Date.now = realNow;

    check('창을 넘긴 응답은 되돌리지 않는다', Lt.armedText(), 'OFF');

    section('T42: 응답 코드를 못 읽으면 예전 동작으로 남고 경고를 남긴다');
    const storeW5 = makeSharedStore();
    const clockW5 = makeClock();

    const Ns = makeTab('Ns', storeW5, clockW5);
    Ns.clickToggle();

    const idNs = 'ff'.repeat(32);
    Ns.addRow(idNs);
    Ns.livePush(idNs);
    await Ns.feed(idNs, new Date().toISOString());
    clockW5.flush();

    Ns.whisperNoStatus();

    check('꺼진 채로 남는다 (낙관적 동작 유지)', Ns.armedText(), 'OFF');
    check('확인 불가 경고를 남긴다',
          Ns.logs.some(([lvl, m]) =>
              lvl === 'warn' && m.includes('응답 코드를 읽을 수 없다')), true);

    section('T43: 알림이 나가면 그 탭 활성화를 요청한다 (데스크톱 알림은 띄우지 않는다)');
    const storeNotify = makeSharedStore();
    const clockNotify = makeClock();

    const Nt = makeTab('Nt', storeNotify, clockNotify);

    const idNt = 'ab'.repeat(32);
    Nt.addRow(idNt);
    Nt.livePush(idNt);
    await Nt.feed(idNt, new Date().toISOString());

    check('highlight 요청 1회', Nt.notifications, [{ highlight: true }]);
    check('제목에 표식', Nt.document.title.startsWith('🔔🔔'), true);

    section('T44: GM_notification 이 없으면 제목만 바꾸고 경고는 한 번만 남긴다');
    const storeNotifyOff = makeSharedStore();
    const clockNotifyOff = makeClock();

    const Nm = makeTab('Nm', storeNotifyOff, clockNotifyOff, SRC, { noNotify: true });

    for (const id of ['cd'.repeat(32), 'ef'.repeat(32)]) {
        Nm.addRow(id);
        Nm.livePush(id);
        await Nm.feed(id, new Date().toISOString());
    }

    check('제목에 표식', Nm.document.title.startsWith('🔔🔔'), true);
    check('누락 경고 1회',
          Nm.logs.filter(([lvl, m]) =>
              lvl === 'warn' && m.includes('GM_notification 을 쓸 수 없다')).length, 1);

    section('T45: 재활성화 기본값은 OFF — 이동 후 꺼진 채로 남는다');
    const storeR0 = makeSharedStore();
    const clockR0 = makeClock();

    const R0 = makeTab('R0', storeR0, clockR0);
    check('재활성화 OFF 로 시작', R0.rearmText(), 'OFF');

    R0.clickToggle();
    await R0.teleportOnce('10'.repeat(32));
    check('이동 후 OFF', R0.armedText(), 'OFF');
    check('예약된 타이머 없음', clockR0.pending(), 0);

    section('T46: 재활성화 ON — 쿨다운이 끝나면 모든 탭이 다시 켜진다');
    const storeR1 = makeSharedStore();
    const clockR1 = makeClock();

    const R1 = makeTab('R1', storeR1, clockR1);
    const R1b = makeTab('R1b', storeR1, clockR1);

    R1.clickRearmToggle();
    check('재활성화 ON', R1.rearmText(), 'ON');
    check('다른 탭에도 전파', R1b.rearmText(), 'ON');
    check('저장소에 기록', storeR1.dump()['poeAutoHideout.rearm'], '1');

    R1.clickToggle();
    await R1.teleportOnce('11'.repeat(32));
    check('이동 직후 OFF', R1.armedText(), 'OFF');
    check('다른 탭도 OFF', R1b.armedText(), 'OFF');
    check('남은 초 표시', /^\d+s$/.test(R1.rearmText()), true);

    clockR1.flush();                       // 재활성화 실행
    check('다시 ON', R1.armedText(), 'ON');
    check('다른 탭도 다시 ON', R1b.armedText(), 'ON');
    check('표시가 ON 으로 돌아옴', R1.rearmText(), 'ON');
    check('재활성화 로그',
          R1.logs.some(([, m]) => m.includes('자동으로 다시 켬')), true);

    clockR1.flush();
    check('남은 타이머 없음 (틱이 새지 않는다)', clockR1.pending(), 0);

    section('T47: 기다리는 사이 사람이 스위치를 건드리면 재활성화하지 않는다');
    const storeR2 = makeSharedStore();
    const clockR2 = makeClock();

    const R2 = makeTab('R2', storeR2, clockR2);
    R2.clickRearmToggle();
    R2.clickToggle();
    await R2.teleportOnce('12'.repeat(32));

    R2.clickToggle();                      // 사람이 직접 켰다가
    R2.clickToggle();                      // 다시 껐다
    clockR2.flush();
    check('사람이 끈 상태가 유지된다', R2.armedText(), 'OFF');

    section('T48: 기다리는 사이 재활성화 스위치를 끄면 예약이 취소된다 (다른 탭에서 꺼도)');
    const storeR3 = makeSharedStore();
    const clockR3 = makeClock();

    const R3 = makeTab('R3', storeR3, clockR3);
    const R3b = makeTab('R3b', storeR3, clockR3);
    R3.clickRearmToggle();
    R3.clickToggle();
    await R3.teleportOnce('13'.repeat(32));

    R3b.clickRearmToggle();                // 다른 탭에서 끈다
    check('이동한 탭의 재활성화도 OFF', R3.rearmText(), 'OFF');
    clockR3.flush();
    check('켜지지 않는다', R3.armedText(), 'OFF');

    section('T49: 이동이 404 로 실패하면 즉시 되켜지고 예약은 취소된다');
    const storeR4 = makeSharedStore();
    const clockR4 = makeClock();

    const R4 = makeTab('R4', storeR4, clockR4);
    R4.clickRearmToggle();
    R4.clickToggle();
    await R4.teleportOnce('14'.repeat(32));
    R4.whisper(404);
    check('즉시 ON (실패 되돌림)', R4.armedText(), 'ON');
    check('재활성화 표시는 ON (예약 없음)', R4.rearmText(), 'ON');
    clockR4.flush();
    check('재활성화 로그 없음',
          R4.logs.some(([, m]) => m.includes('자동으로 다시 켬')), false);

    section('T50: 재활성화 설정은 새로 연 탭에도 이어진다');
    const R4c = makeTab('R4c', storeR4, clockR4);
    check('새 탭도 ON', R4c.rearmText(), 'ON');

    // ==================== 주기 검색 (라이브 대용) ====================
    const NORMAL = '/trade2/search/poe2/Standard/abcDEF123';
    const LIVE = '/trade2/search/poe2/Standard/abcDEF123/live';
    const ago = (ms) => new Date(Date.now() - ms).toISOString();

    section('T51: 기본값 — 주기 검색 OFF, 간격 30초');
    const storeQ0 = makeSharedStore();
    const clockQ0 = makeClock();
    const Q0 = makeTab('Q0', storeQ0, clockQ0, SRC, { path: NORMAL });
    Q0.addSearchButton();
    check('OFF 로 시작', Q0.pollText(), 'OFF');
    check('간격 표시', Q0.pollIntervalText().startsWith('간격 약 30초'), true);
    clockQ0.flush();
    check('검색 안 누름', Q0.searchClicks, 0);

    section('T52: 켜면 곧바로 한 번, 그 뒤 간격마다 검색 버튼을 누른다');
    Q0.clickPollToggle();
    check('ON 상태는 남은 초로 보인다', /^\d+s$/.test(Q0.pollText()), true);
    check('탭 저장소에 기록', Q0.session.get('poeAutoHideout.poll'), '1');
    clockQ0.flush();
    check('검색 1회', Q0.searchClicks, 1);
    check('검색 로그', Q0.logs.some(([, m]) => m.includes('[POLL] 검색 #1')), true);
    storeQ0.forTab({ fire() {} }).removeItem('poeAutoHideout.pollLast');  // 탭 간 간격 제한 해제
    clockQ0.flush();
    check('다음 간격에 또 검색', Q0.searchClicks, 2);

    section('T53: 새로 올라온 매물 + 모든 탭 ON → 은신처 버튼 클릭 (라이브 푸시 없이)');
    Q0.clickToggle();                       // 모든 탭 ON
    const pNew = 'a1'.repeat(32);
    Q0.addRow(pNew);
    await Q0.feed(pNew, ago(5_000), 'trade2');
    clockQ0.flush();
    check('클릭됨', Q0.clicks, [pNew]);
    check('이동 후 모든 탭 OFF', Q0.armedText(), 'OFF');
    check('주기 검색은 계속 ON', Q0.pollText() !== 'OFF', true);

    section('T54: 직전 검색 전에 이미 있던 매물은 무시한다');
    const storeQ1 = makeSharedStore();
    const clockQ1 = makeClock();
    const Q1 = makeTab('Q1', storeQ1, clockQ1, SRC, { path: NORMAL });
    Q1.addSearchButton();
    Q1.clickToggle();
    Q1.clickPollToggle();
    clockQ1.flush();
    const pOld = 'b2'.repeat(32);
    Q1.addRow(pOld);
    await Q1.feed(pOld, ago(10 * 60_000), 'trade2');
    clockQ1.flush();
    check('클릭 없음', Q1.clicks, []);
    check('알림 없음', Q1.notifications.length, 0);

    section('T55: 모든 탭 OFF 면 알림만 (이동 없음), 로컬 서버가 꺼져 있으면 데스크톱 알림');
    const storeQ2 = makeSharedStore();
    const clockQ2 = makeClock();
    const Q2 = makeTab('Q2', storeQ2, clockQ2, SRC, { path: NORMAL });
    Q2.addSearchButton();
    Q2.clickPollToggle();
    clockQ2.flush();
    const pN2 = 'c3'.repeat(32);
    Q2.addRow(pN2);
    await Q2.feed(pN2, ago(1_000), 'trade2');
    clockQ2.flush();
    check('클릭 없음', Q2.clicks, []);
    check('알림 1회', Q2.notifications.length, 1);
    check('데스크톱 알림 본문', Q2.notifications[0] && Q2.notifications[0].text,
          '테스트 건틀릿 40 divine');
    check('탭 제목', Q2.document.title, '🔔🔔테스트 건틀릿 40 divine');

    section('T56: 같은 매물은 다음 검색에서 다시 알리지 않는다');
    await Q2.feed(pN2, ago(1_000), 'trade2');
    check('알림 그대로 1회', Q2.notifications.length, 1);

    section('T57: 라이브 화면에서는 검색 버튼을 누르지 않는다');
    const storeQ3 = makeSharedStore();
    const clockQ3 = makeClock();
    const Q3 = makeTab('Q3', storeQ3, clockQ3, SRC, { path: LIVE });
    Q3.addSearchButton();
    Q3.clickPollToggle();
    clockQ3.flush();
    check('검색 안 누름', Q3.searchClicks, 0);
    check('쉼 표시', Q3.pollText(), '쉼');

    section('T58: 라이브 화면의 기존 동작은 그대로 — 라이브 푸시 없는 매물은 이동 안 함');
    Q3.clickToggle();
    const pL = 'd4'.repeat(32);
    Q3.addRow(pL);
    await Q3.feed(pL, ago(1_000), 'trade2');
    clockQ3.flush();
    check('클릭 없음', Q3.clicks, []);
    check('라이브 푸시 확인 로그',
          Q3.logs.some(([, m]) => m.includes('skip: 라이브')), true);
    check('라이브 알림은 하이라이트만', Q3.notifications[0], { highlight: true });

    section('T59: 429 를 받으면 쉬고, 쉬는 동안 검색하지 않는다');
    const storeQ4 = makeSharedStore();
    const clockQ4 = makeClock();
    const Q4 = makeTab('Q4', storeQ4, clockQ4, SRC, { path: NORMAL });
    Q4.addSearchButton();
    Q4.clickPollToggle();
    clockQ4.flush();
    check('검색 1회', Q4.searchClicks, 1);
    Q4.searchStatus(429);
    check('429 표시', Q4.pollText(), '429');
    check('상세 표시', Q4.pollValue().startsWith('429 대기 60s'), true);
    check('경고 로그', Q4.logs.some(([l, m]) => l === 'warn' && m.includes('60s 쉰다')), true);
    clockQ4.flush();
    check('쉬는 중엔 검색 안 함', Q4.searchClicks, 1);
    Q4.searchStatus(429);                   // 같은 대기 중의 429 는 폭을 늘리지 않는다
    check('대기 폭 그대로', Q4.pollValue().startsWith('429 대기 60s'), true);

    section('T60: 끄면 예약이 모두 사라진다');
    Q4.clickPollToggle();
    check('OFF', Q4.pollText(), 'OFF');
    check('탭 저장소에 기록', Q4.session.get('poeAutoHideout.poll'), '0');
    clockQ4.flush();
    check('남은 타이머 없음', clockQ4.pending(), 0);
    check('검색 그대로', Q4.searchClicks, 1);

    section('T61: 새로고침해도 이 탭의 주기 검색은 이어진다 (다른 탭은 아님)');
    const storeQ5 = makeSharedStore();
    const clockQ5 = makeClock();
    const Q5 = makeTab('Q5', storeQ5, clockQ5, SRC, { path: NORMAL });
    Q5.clickPollToggle();
    const Q5r = makeTab('Q5r', storeQ5, clockQ5, SRC,
                        { path: NORMAL, session: Q5.session });
    const Q5o = makeTab('Q5o', storeQ5, clockQ5, SRC, { path: NORMAL });
    check('새로고침한 탭은 ON', Q5r.pollText() !== 'OFF', true);
    check('다른 탭은 OFF', Q5o.pollText(), 'OFF');

    section('T62: 간격 버튼은 값을 돌리고 모든 탭에 공유된다');
    Q5.clickPollInterval();
    check('30 → 45', Q5.pollIntervalText().startsWith('간격 약 45초'), true);
    check('다른 탭도 45', Q5o.pollIntervalText().startsWith('간격 약 45초'), true);
    check('저장', storeQ5.dump()['poeAutoHideout.pollSec'], '45');
    const Q5n = makeTab('Q5n', storeQ5, clockQ5, SRC, { path: NORMAL });
    check('새 탭도 45', Q5n.pollIntervalText().startsWith('간격 약 45초'), true);

    section('T63: 검색 버튼이 없으면 경고 한 번만 남기고 계속 기다린다');
    const storeQ6 = makeSharedStore();
    const clockQ6 = makeClock();
    const Q6 = makeTab('Q6', storeQ6, clockQ6, SRC, { path: NORMAL });
    Q6.clickPollToggle();
    clockQ6.flush();
    clockQ6.flush();
    check('경고 1회',
          Q6.logs.filter(([l, m]) => l === 'warn' && m.includes('검색 버튼을 찾지 못했다')).length, 1);
    check('상세 표시', Q6.pollValue(), '검색 버튼 없음');
    Q6.addSearchButton();
    clockQ6.flush();
    check('버튼이 생기면 검색', Q6.searchClicks, 1);

    section('T65: 대기 시간은 평균의 0.6~1.5배에서 뽑고, 가끔 더 길게 쉰다');
    {
        const storeR = makeSharedStore();
        const clockR = makeClock();
        const R = makeTab('R', storeR, clockR, SRC, { path: NORMAL });
        R.addSearchButton();
        const realRandom = Math.random;
        const delays = [];
        for (const seq of [[0, 0, 0.99], [1 - 1e-9, 1 - 1e-9, 0.99], [0.5, 0.5, 0.05, 1 - 1e-9]]) {
            let i = 0;
            Math.random = () => seq[i++ % seq.length];
            const t0 = Date.now();
            R.clickPollToggle();            // 켜기 (첫 검색은 2초 고정)
            clockR.flush();                 // 첫 검색 → 다음 예약은 무작위
            const left = Number(R.pollText().replace('s', ''));
            delays.push(left);
            R.clickPollToggle();            // 끄기
            storeR.forTab({ fire() {} }).removeItem('poeAutoHideout.pollLast');
            void t0;
        }
        Math.random = realRandom;
        check('가장 짧게 = 30×0.6 = 18s', delays[0], 18);
        check('가장 길게 = 30×1.5 = 45s', delays[1], 45);
        check('쉬어 가기 = 30×1.05 + 30×3 = 122s', delays[2], 122);
        check('쉬어 가기 로그', R.logs.some(([, m]) => m.includes('잠깐 쉬어 간다')), true);
    }

    section('T64: 주기 검색 중엔 소켓이 없어도 "소켓 없음" 경고를 띄우지 않는다');
    const storeQ7 = makeSharedStore();
    const clockQ7 = makeClock();
    const Q7 = makeTab('Q7', storeQ7, clockQ7, SRC, { path: NORMAL });
    Q7.clickToggle();
    check('주기 검색 전엔 경고', Q7.detailText().includes('소켓 없음'), true);
    Q7.clickPollToggle();
    check('주기 검색 중엔 경고 없음', Q7.detailText().includes('소켓 없음'), false);

    section('T66: 작게 접기 — 패널 대신 알약만 보이고, 누르면 펼친다. 상태는 저장된다');
    {
        const storeM = makeSharedStore();
        const clockM = makeClock();
        const M = makeTab('M', storeM, clockM, SRC, { path: '/trade2/search/poe2/Standard/x' });
        const mini = () => M.byClass('poe-mini');
        check('처음엔 패널', [M.panel.style.display, mini().style.display], ['block', 'none']);
        M.byClass('poe-mini-btn').onclick({ stopPropagation() {} });
        check('작게 접힘', [M.panel.style.display, mini().style.display], ['none', 'flex']);
        check('알약은 패널 윗변에 붙는다 (bottom 80 + 330 - 30)', M.pos()[1], '380px');
        check('알약 글자', M.byClass('poe-mini-text').textContent, '이동 OFF');
        M.clickToggle();
        check('이동 ON 이 알약에 보인다', M.byClass('poe-mini-text').textContent, '이동 ON');
        M.clickPollToggle();
        check('주기 검색 남은 초도 보인다',
              /^이동 ON · 검색 \d+s$/.test(M.byClass('poe-mini-text').textContent), true);
        check('저장', JSON.parse(storeM.dump()['poeAutoHideout.ui']).m, true);
        const M2 = makeTab('M2', storeM, clockM);
        check('새 탭도 작게 시작', M2.byClass('poe-mini').style.display, 'flex');
        mini().onclick();
        check('펼침', [M.panel.style.display, mini().style.display], ['block', 'none']);
        check('펼침 저장', JSON.parse(storeM.dump()['poeAutoHideout.ui']).m, false);
        M.dragBy(-50, -50);
        mini().onclick();
        check('끌기 직후 클릭은 삼킨다 (펼친 상태 유지)', M.panel.style.display, 'block');
        M.clickPollToggle();
    }

    section('A 탭 로그 전문 (형식 눈으로 확인용)');
    for (const [lvl, m] of A.logs) console.log(`  [${lvl}] ${m}`);

    console.log(`\n${failures === 0 ? '전체 통과' : failures + '건 실패'}`);
    process.exit(failures === 0 ? 0 : 1);

})();
