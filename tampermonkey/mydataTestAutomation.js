// ==UserScript==
// @name         MyData Test Data - Auto Delete
// @namespace    mydata-test-automation
// @version      6.0.0
// @description  금융 마이데이터 테스트 데이터 자동 삭제
// @match        https://developers.mydatakorea.org/mdtb/myp/tem/ddm/FMTM0201L
// @match        https://developers.mydatakorea.org/mdtb/myp/tem/ddm/FMTM0201W*
// @run-at       document-start
// @grant        none
// @updateURL    https://raw.githubusercontent.com/drsmin/data-01/refs/heads/master/tampermonkey/mydataTestAutomation.js
// @downloadURL  https://raw.githubusercontent.com/drsmin/data-01/refs/heads/master/tampermonkey/mydataTestAutomation.js
// ==/UserScript==

(function () {
    'use strict';

    // ============================================================
    // 설정
    // ============================================================

    const STATE_KEY = '__mydata_auto_delete__';

    const LIST_PATH =
        '/mdtb/myp/tem/ddm/FMTM0201L';

    const DETAIL_PATH =
        '/mdtb/myp/tem/ddm/FMTM0201W';


    // 상세 화면 로딩 API
    const DETAIL_APIS = [
        '/mdtb/entity/getApxCategoryList',
        '/mdtb/entity/getApxApiList',
        '/mdtb/entity/getApxCategoryAndApiList'
    ];


    // 목록 화면 로딩 API
    const LIST_APIS = [
        '/mdtb/entity/getApxCategoryList',
        '/mdtb/myp/tem/ddm/selectTestApiList'
    ];


    // ============================================================
    // 로그
    // ============================================================

    function log(...args) {
        console.log(
            '%c[MyData 자동화]',
            'color:#2196f3;font-weight:bold',
            ...args
        );
    }


    // ============================================================
    // 상태 관리
    // ============================================================

    function getState() {

        const value =
            sessionStorage.getItem(STATE_KEY);

        if (!value) {
            return null;
        }

        try {

            return JSON.parse(value);

        } catch (e) {

            console.error(
                '[MyData 자동화] 상태 파싱 실패',
                e
            );

            sessionStorage.removeItem(
                STATE_KEY
            );

            return null;
        }
    }


    function saveState(state) {

        sessionStorage.setItem(
            STATE_KEY,
            JSON.stringify(state)
        );
    }


    function clearState() {

        sessionStorage.removeItem(
            STATE_KEY
        );

        log('자동화 상태 초기화');
    }


    // ============================================================
    // 목록 페이지
    // ============================================================

    if (
        location.pathname === LIST_PATH
    ) {

        let state =
            getState();


        // ========================================================
        // 자동화 상태가 없는 일반 목록 화면
        // ========================================================

        if (
            !state ||
            state.running !== true
        ) {

            log(
                '일반 목록 화면 - 자동화 대기'
            );


            function createButtons() {

                if (
                    document.querySelector(
                        '#tm-auto-delete-panel'
                    )
                ) {

                    return;
                }


                const panel =
                    document.createElement(
                        'div'
                    );


                panel.id =
                    'tm-auto-delete-panel';


                Object.assign(
                    panel.style,
                    {
                        position: 'fixed',
                        top: '20px',
                        right: '20px',
                        zIndex: '999999',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '10px',
                        background: '#333',
                        borderRadius: '6px',
                        boxShadow:
                            '0 2px 10px rgba(0,0,0,0.35)'
                    }
                );


                const title =
                    document.createElement(
                        'span'
                    );


                title.textContent =
                    '자동 삭제';


                Object.assign(
                    title.style,
                    {
                        color: '#fff',
                        fontSize: '13px',
                        fontWeight: 'bold',
                        marginRight: '4px'
                    }
                );


                panel.appendChild(
                    title
                );


                // =================================================
                // 버튼 생성
                // =================================================

                function createButton(
                    count,
                    text
                ) {

                    const button =
                        document.createElement(
                            'button'
                        );


                    button.textContent =
                        text;


                    Object.assign(
                        button.style,
                        {
                            padding: '8px 13px',
                            border: '0',
                            borderRadius: '4px',
                            cursor: 'pointer',
                            background: '#d9534f',
                            color: '#fff',
                            fontSize: '13px',
                            fontWeight: 'bold'
                        }
                    );


                    button.addEventListener(
                        'click',
                        function () {

                            // -------------------------------------
                            // 이미 실행 중인지 확인
                            // -------------------------------------

                            const currentState =
                                getState();


                            if (
                                currentState &&
                                currentState.running === true
                            ) {

                                alert(
                                    '자동 삭제가 이미 실행 중입니다.'
                                );

                                return;
                            }


                            // -------------------------------------
                            // 첫 번째 데이터 확인
                            // -------------------------------------

                            const firstItem =
                                document.querySelector(
                                    'table.board_list.mt10 tbody tr:first-child a.under_t'
                                );


                            if (!firstItem) {

                                alert(
                                    '삭제할 데이터가 없습니다.'
                                );

                                return;
                            }


                            const itemName =
                                firstItem.textContent.trim();


                            // -------------------------------------
                            // 사용자 확인
                            // -------------------------------------

                            const confirmed =
                                confirm(
                                    `첫 번째 데이터부터 ${count}건을 삭제합니다.\n\n` +
                                    `첫 번째 대상:\n${itemName}\n\n` +
                                    `계속하시겠습니까?`
                                );


                            if (!confirmed) {

                                return;
                            }


                            // -------------------------------------
                            // ★ 여기서만 자동화 시작
                            // -------------------------------------

                            const newState = {

                                running: true,

                                current: 0,

                                target: count,

                                pendingDelete: false,

                                itemName:
                                    itemName,

                                startedAt:
                                    Date.now(),

                                runId:
                                    Date.now() +
                                    '_' +
                                    Math.random()
                            };


                            saveState(
                                newState
                            );


                            log(
                                `자동 삭제 시작: ${count}건`
                            );


                            log(
                                `1/${count}`,
                                itemName
                            );


                            // -------------------------------------
                            // 첫 번째 상세 페이지 진입
                            // -------------------------------------

                            firstItem.click();
                        }
                    );


                    return button;
                }


                panel.appendChild(
                    createButton(
                        1,
                        '1건'
                    )
                );


                panel.appendChild(
                    createButton(
                        10,
                        '10건'
                    )
                );


                panel.appendChild(
                    createButton(
                        100,
                        '100건'
                    )
                );


                document.body.appendChild(
                    panel
                );


                log(
                    '자동 삭제 버튼 생성 완료'
                );
            }


            if (
                document.readyState ===
                'loading'
            ) {

                document.addEventListener(
                    'DOMContentLoaded',
                    createButtons
                );

            } else {

                createButtons();
            }


            // ★ 중요
            // 자동화 상태가 아니므로 여기서 종료
            return;
        }


        // ========================================================
        // 여기부터는 running === true일 때만 실행
        // ========================================================

        log(
            `목록 페이지 진입 ` +
            `(${state.current}/${state.target})`
        );


        // ========================================================
        // 오래된 작업 방지
        // ========================================================

        if (
            !state.startedAt ||
            Date.now() -
            state.startedAt >
            30 * 60 * 1000
        ) {

            log(
                '자동화 상태가 30분 이상 오래되어 중단합니다.'
            );

            clearState();

            return;
        }


        // ========================================================
        // ★ 삭제 후 목록으로 돌아온 경우
        // ========================================================

        if (
            state.pendingDelete === true
        ) {

            log(
                `직전 삭제 완료 확인`
            );


            state.current++;


            state.pendingDelete =
                false;


            state.itemName =
                null;


            saveState(
                state
            );


            log(
                `삭제 완료: ` +
                `${state.current}/${state.target}`
            );
        }


        // ========================================================
        // 목표 건수 완료
        // ========================================================

        if (
            state.current >=
            state.target
        ) {

            const completed =
                state.target;


            clearState();


            alert(
                `${completed}건 삭제가 완료되었습니다.`
            );


            return;
        }


        // ========================================================
        // 목록 AJAX 완료 대기
        // ========================================================

        const completedApis =
            new Set();


        let nextStarted =
            false;


        // ========================================================
        // 다음 데이터 시작
        // ========================================================

        function startNext() {

            if (nextStarted) {
                return;
            }


            // -----------------------------------------------
            // 상태 다시 확인
            // -----------------------------------------------

            const currentState =
                getState();


            if (
                !currentState ||
                currentState.running !== true
            ) {

                log(
                    '자동화 상태가 없어 중단'
                );

                return;
            }


            // -----------------------------------------------
            // 목표 건수 확인
            // -----------------------------------------------

            if (
                currentState.current >=
                currentState.target
            ) {

                const completed =
                    currentState.target;


                clearState();


                alert(
                    `${completed}건 삭제가 완료되었습니다.`
                );


                return;
            }


            // -----------------------------------------------
            // 목록 AJAX 확인
            // -----------------------------------------------

            if (
                completedApis.size <
                LIST_APIS.length
            ) {

                log(
                    `목록 로딩 대기 ` +
                    `(${completedApis.size}/${LIST_APIS.length})`
                );

                return;
            }


            // -----------------------------------------------
            // 첫 번째 항목 찾기
            // -----------------------------------------------

            const firstItem =
                document.querySelector(
                    'table.board_list.mt10 tbody tr:first-child a.under_t'
                );


            if (!firstItem) {

                log(
                    '첫 번째 목록 항목을 찾지 못했습니다.'
                );

                return;
            }


            nextStarted =
                true;


            const itemName =
                firstItem.textContent.trim();


            currentState.itemName =
                itemName;


            saveState(
                currentState
            );


            log(
                `다음 삭제: ` +
                `${currentState.current + 1}/` +
                `${currentState.target}`
            );


            log(
                '대상:',
                itemName
            );


            // -----------------------------------------------
            // 클릭 직전 상태 재확인
            // -----------------------------------------------

            setTimeout(
                function () {

                    const latestState =
                        getState();


                    if (
                        !latestState ||
                        latestState.running !== true
                    ) {

                        log(
                            '자동화가 취소되어 클릭하지 않습니다.'
                        );

                        return;
                    }


                    // ---------------------------------------
                    // 이미 삭제 대기 상태면 클릭 금지
                    // ---------------------------------------

                    if (
                        latestState.pendingDelete === true
                    ) {

                        log(
                            'pendingDelete 상태라 클릭하지 않습니다.'
                        );

                        return;
                    }


                    firstItem.click();

                },
                300
            );
        }


        // ========================================================
        // 목록 jQuery AJAX Hook
        // ========================================================

        function hookListJQuery() {

            if (!window.jQuery) {

                return false;
            }


            const $ =
                window.jQuery;


            if (
                $.__mydataListAjaxHooked
            ) {

                return true;
            }


            $.__mydataListAjaxHooked =
                true;


            log(
                '목록 AJAX 감시 시작'
            );


            const originalAjax =
                $.ajax;


            $.ajax =
                function (options) {

                    let url =
                        '';


                    if (
                        typeof options ===
                        'string'
                    ) {

                        url =
                            options;

                    } else if (
                        options &&
                        options.url
                    ) {

                        url =
                            options.url;
                    }


                    const matchedApi =
                        LIST_APIS.find(
                            function (api) {

                                return url.includes(
                                    api
                                );
                            }
                        );


                    const xhr =
                        originalAjax.apply(
                            this,
                            arguments
                        );


                    if (matchedApi) {

                        log(
                            '목록 API 요청:',
                            matchedApi
                        );


                        xhr.always(
                            function () {

                                if (
                                    completedApis.has(
                                        matchedApi
                                    )
                                ) {

                                    return;
                                }


                                completedApis.add(
                                    matchedApi
                                );


                                log(
                                    '목록 API 완료:',
                                    matchedApi
                                );


                                startNext();
                            }
                        );
                    }


                    return xhr;
                };


            return true;
        }


        const listHookTimer =
            setInterval(
                function () {

                    if (
                        hookListJQuery()
                    ) {

                        clearInterval(
                            listHookTimer
                        );
                    }

                },
                10
            );


        setTimeout(
            function () {

                clearInterval(
                    listHookTimer
                );

            },
            30000
        );


        // ========================================================
        // 목록 AJAX Fallback
        // ========================================================

        const listFallbackTimer =
            setInterval(
                function () {

                    const latestState =
                        getState();


                    if (
                        !latestState ||
                        latestState.running !== true
                    ) {

                        clearInterval(
                            listFallbackTimer
                        );

                        return;
                    }


                    if (
                        completedApis.size ===
                        LIST_APIS.length
                    ) {

                        startNext();
                    }

                },
                300
            );


        setTimeout(
            function () {

                clearInterval(
                    listFallbackTimer
                );

            },
            60000
        );


        return;
    }


    // ============================================================
    // 상세 페이지
    // ============================================================

    if (
        location.pathname !==
        DETAIL_PATH
    ) {

        return;
    }


    // ========================================================
    // 상태 확인
    // ========================================================

    const state =
        getState();


    // ★★★★★
    // 버튼을 누르지 않았다면 절대 삭제하지 않음
    // ========================================================

    if (
        !state ||
        state.running !== true
    ) {

        log(
            '자동화 상태가 아니므로 상세 페이지에서 종료'
        );

        return;
    }


    log(
        `상세 페이지 진입 ` +
        `(${state.current + 1}/${state.target})`
    );


    log(
        '삭제 대상:',
        state.itemName
    );


    // ============================================================
    // 상세 AJAX
    // ============================================================

    const completedApis =
        new Set();


    let deleteExecuted =
        false;


    // ============================================================
    // 삭제 버튼 확인
    // ============================================================

    function checkDelete() {

        if (deleteExecuted) {

            return;
        }


        // -----------------------------------------------
        // 상태 재확인
        // -----------------------------------------------

        const currentState =
            getState();


        if (
            !currentState ||
            currentState.running !== true
        ) {

            log(
                '자동화 상태가 취소되어 삭제하지 않습니다.'
            );

            return;
        }


        // -----------------------------------------------
        // API 완료 확인
        // -----------------------------------------------

        log(
            `상세 로딩 상태 ` +
            `(${completedApis.size}/${DETAIL_APIS.length})`
        );


        if (
            completedApis.size <
            DETAIL_APIS.length
        ) {

            return;
        }


        // -----------------------------------------------
        // 삭제 버튼
        // -----------------------------------------------

        const deleteButton =
            document.querySelector(
                '#delTestData'
            );


        if (!deleteButton) {

            log(
                '삭제 버튼을 찾지 못했습니다.'
            );

            return;
        }


        deleteExecuted =
            true;


        log(
            '상세 데이터 로딩 완료'
        );


        // ====================================================
        // confirm 자동 승인
        // ====================================================

        window.confirm =
            function (message) {

                log(
                    '[CONFIRM]',
                    message
                );


                return true;
            };


        // ====================================================
        // alert 가로채기
        // ====================================================

        window.alert =
            function (message) {

                log(
                    '[ALERT]',
                    message
                );
            };


        // ====================================================
        // ★ 삭제 직전 상태 저장
        // ====================================================

        currentState.pendingDelete =
            true;


        saveState(
            currentState
        );


        log(
            `삭제 버튼 클릭: ` +
            `${currentState.current + 1}/` +
            `${currentState.target}`
        );


        // ====================================================
        // 삭제 버튼 클릭
        // ====================================================

        deleteButton.click();
    }


    // ============================================================
    // 상세 jQuery AJAX Hook
    // ============================================================

    function hookDetailJQuery() {

        if (!window.jQuery) {

            return false;
        }


        const $ =
            window.jQuery;


        if (
            $.__mydataDetailAjaxHooked
        ) {

            return true;
        }


        $.__mydataDetailAjaxHooked =
            true;


        log(
            '상세 AJAX 감시 시작'
        );


        const originalAjax =
            $.ajax;


        $.ajax =
            function (options) {

                let url =
                    '';


                if (
                    typeof options ===
                    'string'
                ) {

                    url =
                        options;

                } else if (
                    options &&
                    options.url
                ) {

                    url =
                        options.url;
                }


                const matchedApi =
                    DETAIL_APIS.find(
                        function (api) {

                            return url.includes(
                                api
                            );
                        }
                    );


                const xhr =
                    originalAjax.apply(
                        this,
                        arguments
                    );


                if (matchedApi) {

                    log(
                        '상세 API 요청:',
                        matchedApi
                    );


                    xhr.always(
                        function () {

                            if (
                                completedApis.has(
                                    matchedApi
                                )
                            ) {

                                return;
                            }


                            completedApis.add(
                                matchedApi
                            );


                            log(
                                '상세 API 완료:',
                                matchedApi
                            );


                            checkDelete();
                        }
                    );
                }


                return xhr;
            };


        return true;
    }


    const detailHookTimer =
        setInterval(
            function () {

                if (
                    hookDetailJQuery()
                ) {

                    clearInterval(
                        detailHookTimer
                    );
                }

            },
            10
        );


    setTimeout(
        function () {

            clearInterval(
                detailHookTimer
            );

        },
        30000
    );


    // ============================================================
    // 상세 AJAX Fallback
    // ============================================================

    const detailFallbackTimer =
        setInterval(
            function () {

                const latestState =
                    getState();


                if (
                    !latestState ||
                    latestState.running !== true
                ) {

                    clearInterval(
                        detailFallbackTimer
                    );

                    return;
                }


                if (
                    completedApis.size ===
                    DETAIL_APIS.length
                ) {

                    checkDelete();
                }

            },
            300
        );


    setTimeout(
        function () {

            clearInterval(
                detailFallbackTimer
            );

        },
        60000
    );

})();
