(function () {
    // SPA 재진입 시 이전 인스턴스 전역 클린업
    if (typeof window.__ALIVE_CLEANUP__ === 'function') {
        window.__ALIVE_CLEANUP__();
    }

    // 전역 세션 캐시
    window.__ALIVE_CACHE__ = window.__ALIVE_CACHE__ || {
        channels: [],
        epgData1: {},
        epgData2: {},
        lastChannel: null,
        channelHealth: {},
        loaded: false
    };

    function ensureHlsLoaded(callback) {
        if (window.Hls) {
            callback();
            return;
        }

        // 네트워크 문제나 광고 차단기로 hls.js 로드가 막히면 onload/onerror 둘 다
        // 안 뜨는 경우는 없지만, onerror를 안 잡으면 콜백이 영원히 안 불려서
        // 플레이어가 아무 안내 없이 그냥 멈춘 것처럼 보인다. 기본 CDN 실패 시
        // 대체 CDN으로 한 번 더 시도하고, 그마저 실패하면 사용자에게 알린다.
        function loadScript(src, onFail) {
            // 같은 URL의 <script> 태그가 이미 DOM에 있으면(SPA 재진입 타이밍이 겹치거나,
            // 호스트 페이지의 다른 코드가 이미 추가해둔 경우) 중복으로 추가하지 않고
            // 그 태그의 로드 결과를 그대로 기다린다.
            const existing = document.querySelector(`script[src="${src}"]`);
            if (existing) {
                if (window.Hls) { callback(); return; }
                existing.addEventListener('load', () => {
                    if (window.Hls) callback(); else onFail();
                });
                existing.addEventListener('error', onFail);
                return;
            }
            const script = document.createElement('script');
            script.src = src;
            script.onload = () => {
                if (window.Hls) {
                    callback();
                } else {
                    // 스크립트 응답은 왔지만 전역 Hls가 없는 비정상 상황(예: CDN이 에러 페이지를 반환)
                    onFail();
                }
            };
            script.onerror = onFail;
            document.head.appendChild(script);
        }

        function showLoadFailure() {
            console.error('[ALIVE Player] hls.js 로드 실패 - 네트워크 상태 또는 광고 차단기를 확인해 주세요.');
            const container = document.querySelector('.m3u-container');
            if (container) {
                container.innerHTML = '<div style="padding:24px;text-align:center;color:#fff;">플레이어를 불러오지 못했습니다.<br>네트워크 연결 또는 광고 차단기를 확인한 뒤 새로고침 해주세요.</div>';
            }
        }

        // 버전은 고정한다 — @latest는 예고 없는 파괴적 변경이나 CDN 쪽 사고가
        // 그대로 플레이어 장애가 되고, 어떤 코드가 실행될지 재현도 안 된다.
        loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.6.13', () => {
            console.warn('[ALIVE Player] 기본 CDN에서 hls.js 로드 실패, 대체 CDN으로 재시도...');
            loadScript('https://unpkg.com/hls.js@1.6.13', showLoadFailure);
        });
    }

    const LS_PREFIX = 'bookoasis_m3u_player_';
    const PLUGIN_ID = 'bookoasis_m3u_player';
    const CONFIG_SCOPE = 'general';

    // 서버(bookoasis_m3u_player.py)의 playlist.json에서 설정을 읽어온다.
    // 실패하면 null을 반환 — 호출부는 localStorage 값으로 폴백한다.
    async function loadConfigFromServer() {
        try {
            const res = await fetch(`/api/media/dashboard/widgets/${PLUGIN_ID}/data?type=${CONFIG_SCOPE}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (data && data.success === false) throw new Error(data.error || 'success:false');
            if (data && data.config && typeof data.config === 'object') {
                return data.config;
            }
            return null;
        } catch (e) {
            console.warn('[ALIVE Player] 서버 설정 조회 실패, 로컬 값을 사용합니다:', e.message);
            return null;
        }
    }

    // 현재 설정을 서버(playlist.json)에 저장한다. 성공/실패를 { ok, message } 형태로 반환.
    async function saveConfigToServer(config) {
        try {
            const res = await fetch('/api/media/books/0/apply-metadata', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: CONFIG_SCOPE,
                    source: PLUGIN_ID,
                    item_data: { action: 'save_settings', config },
                }),
            });
            if (res.status === 401 || res.status === 403) {
                return { ok: false, message: '권한이 없습니다 (관리자 계정만 설정을 저장할 수 있습니다).' };
            }
            const result = await res.json().catch(() => null);
            if (!res.ok || (result && result.success === false)) {
                return { ok: false, message: (result && (result.error || result.message)) || `HTTP ${res.status}` };
            }
            return { ok: true, message: (result && result.message) || '저장되었습니다.' };
        } catch (e) {
            return { ok: false, message: e.message };
        }
    }

    const LS = {
        url1: LS_PREFIX + 'url1',
        url2: LS_PREFIX + 'url2',
        sources: LS_PREFIX + 'sources',
        epgUrl1: LS_PREFIX + 'epg_url1',
        epgUrl2: LS_PREFIX + 'epg_url2',
        epgInterval: LS_PREFIX + 'epg_interval',
        favorites: LS_PREFIX + 'favorites',
        sidebarCollapsed: LS_PREFIX + 'sidebar_collapsed',
        playbackMode: LS_PREFIX + 'playback_mode',
        autoResume: LS_PREFIX + 'autoresume',
        streamProxyMode: LS_PREFIX + 'stream_proxy_mode',
        lastUrl: LS_PREFIX + 'last_url',
        // "원본 URL이 안 되고 프록시가 필요했다"고 학습한 기록.
        // { "host::소스구분값": 마지막으로 확인된 시각(ms) } 형태. host만 쓰지 않는
        // 이유는 하나의 릴레이 서버가 쿼리스트링(s=tving, s=chzzk 등)만 바꿔
        // 여러 소스를 서빙하는 구조라, host 단위로 학습하면 티빙 실패가 같은
        // host의 CHZZK 등 잘 되는 소스까지 프록시로 밀어넣어 예전 hls-proxy
        // 403 버그를 엉뚱한 소스에 되살릴 수 있기 때문이다. 자세한 내용은
        // getProxyLearningKey() 주석 참고.
        proxyRequiredHosts: LS_PREFIX + 'proxy_required_hosts',
    };

    function migrateLegacyStorageKeys() {
        const legacyMap = {
            'hoon_m3u_url1': LS.url1,
            'hoon_m3u_url2': LS.url2,
            'hoon_epg_url1': LS.epgUrl1,
            'hoon_epg_url2': LS.epgUrl2,
            'hoon_epg_interval': LS.epgInterval,
            'hoon_m3u_favorites': LS.favorites,
            'bookoasis_m3u_sidebar_collapsed': LS.sidebarCollapsed,
            'bookoasis_m3u_playback_mode': LS.playbackMode,
            'bookoasis_m3u_autoresume': LS.autoResume,
            'bookoasis_m3u_last_url': LS.lastUrl,
        };
        Object.entries(legacyMap).forEach(([oldKey, newKey]) => {
            const val = localStorage.getItem(oldKey);
            if (val !== null && localStorage.getItem(newKey) === null) {
                localStorage.setItem(newKey, val);
            }
            localStorage.removeItem(oldKey);
        });

        // url1/url2(고정 2슬롯) → sources(가변 배열) 이관
        if (localStorage.getItem(LS.sources) === null) {
            const legacyUrl1 = localStorage.getItem(LS.url1) || '';
            const legacyUrl2 = localStorage.getItem(LS.url2) || '';
            const migratedSources = [];
            if (legacyUrl1) migratedSources.push({ id: 'src_' + Date.now() + '_1', name: '소스1', url: legacyUrl1 });
            if (legacyUrl2) migratedSources.push({ id: 'src_' + Date.now() + '_2', name: '소스2', url: legacyUrl2 });
            localStorage.setItem(LS.sources, JSON.stringify(migratedSources));
            localStorage.removeItem(LS.url1);
            localStorage.removeItem(LS.url2);
        }
    }

    function initM3UPlayer() {
        migrateLegacyStorageKeys();
        const container = document.querySelector('.m3u-container');

        // 호스트 앱의 상단 UI 높이는 화면/기기마다 달라 고정값(CSS calc)으로는
        // 어긋날 수 있다. 실제 뷰포트에서 컨테이너가 시작하는 위치를 기준으로
        // 남은 높이를 매번 계산해 적용한다.
        // window(브라우저 창) 기준으로 계산하면, 실제로 스크롤을 만드는 건
        // window가 아니라 호스트 앱의 내부 콘텐츠 영역(overflow:auto인 조상
        // 요소)인 경우가 있다. 그 실제 스크롤 조상을 찾아 그 박스 안에 정확히
        // 맞춘다 — window 전체 높이를 기준으로 하면 그 조상의 실제 여유 공간과
        // 어긋날 수 있다.
        function findScrollableAncestor(el) {
            let node = el.parentElement;
            while (node && node !== document.body) {
                const style = getComputedStyle(node);
                if (/(auto|scroll)/.test(style.overflowY)) return node;
                node = node.parentElement;
            }
            return null;
        }

        // 목록(380px)과 영상을 나란히 두기에 좁으면 목록을 영상 위에 겹쳐 띄운다.
        // 호스트 사이드바 때문에 창 너비와 플러그인 너비가 다를 수 있어 미디어
        // 쿼리 대신 컨테이너의 실제 너비로 판단한다(스타일은 .m3u-compact 참고).
        const COMPACT_MAX_WIDTH = 720;

        function updateCompactLayout() {
            const width = container.clientWidth;
            if (width > 0) container.classList.toggle('m3u-compact', width < COMPACT_MAX_WIDTH);
        }

        function adjustContainerHeight() {
            updateCompactLayout();
            const containerTop = container.getBoundingClientRect().top;
            const scrollAncestor = findScrollableAncestor(container);
            const bottom = scrollAncestor
                ? scrollAncestor.getBoundingClientRect().bottom
                : window.innerHeight;
            const available = bottom - containerTop;
            if (available > 100) {
                container.style.height = `${available}px`;
            }
        }
        adjustContainerHeight();
        // 호스트 앱 상단 UI가 스크립트 실행 시점 이후에 비동기로 그려지거나
        // 크기가 바뀌는 경우를 대비해 초기 진입 구간에 몇 차례 더 재보정한다.
        [50, 150, 300, 600, 1200, 2000].forEach((delay) => setTimeout(adjustContainerHeight, delay));

        window.addEventListener('resize', adjustContainerHeight);
        window.addEventListener('orientationchange', adjustContainerHeight);

        // window의 resize 이벤트로는 안 잡히는 호스트 레이아웃 변화(상단바 높이 변경 등)를
        // 감지하기 위해 문서 전체 및 실제 스크롤 조상의 크기 변화를 실시간으로 관찰한다.
        let containerResizeObserver = null;
        if (window.ResizeObserver) {
            containerResizeObserver = new ResizeObserver(() => adjustContainerHeight());
            containerResizeObserver.observe(document.body);
            const scrollAncestor = findScrollableAncestor(container);
            if (scrollAncestor) containerResizeObserver.observe(scrollAncestor);
        }

        const sidebar = document.getElementById('m3u-sidebar');
        const hotspot = document.getElementById('m3u-sidebar-hotspot');
        const btnSidebarToggle = document.getElementById('btn-sidebar-toggle');
        const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');

        const btnOpenSources = document.getElementById('btn-open-sources');
        const btnCheckHealth = document.getElementById('btn-check-health');
        const btnRefreshAll = document.getElementById('btn-refresh-all');

        const modalOverlay = document.getElementById('m3u-modal-overlay');
        const btnCloseModal = document.getElementById('btn-close-modal');
        const btnModalCancel = document.getElementById('btn-modal-cancel');
        const btnModalSave = document.getElementById('btn-modal-save');

        const btnAddSource = document.getElementById('btn-add-source');
        const sourceListEl = document.getElementById('m3u-source-list');
        const cfgEpgUrl1 = document.getElementById('cfg-epg-url1');
        const cfgEpgUrl2 = document.getElementById('cfg-epg-url2');
        const cfgEpgInterval = document.getElementById('cfg-epg-interval');
        const cfgPlaybackMode = document.getElementById('cfg-playback-mode');
        const cfgAutoResume = document.getElementById('cfg-auto-resume');
        const cfgStreamProxyMode = document.getElementById('cfg-stream-proxy-mode');

        const sourceSelect = document.getElementById('m3u-source-select');
        const groupSelect = document.getElementById('m3u-group-select');
        const searchInput = document.getElementById('m3u-search-input');
        const channelList = document.getElementById('m3u-channel-list');
        const channelCountBadge = document.getElementById('channel-count-badge');
        const healthStatusBadge = document.getElementById('health-status-badge');
        const loadingSpinner = document.getElementById('loading-spinner');

        let videoElement = document.getElementById('video-element');
        const playerWrapper = document.querySelector('.m3u-player-wrapper');
        const videoOverlayMsg = document.getElementById('video-overlay-msg');
        const btnFavCurrent = document.getElementById('btn-fav-current');
        const currentChannelName = document.getElementById('current-channel-name');
        const currentChannelGroup = document.getElementById('current-channel-group');
        const currentResolutionBadge = document.getElementById('current-resolution-badge');
        const currentEpgInfo = document.getElementById('current-epg-info');
        const btnPrevChannel = document.getElementById('btn-prev-channel');
        const btnNextChannel = document.getElementById('btn-next-channel');
        const btnOpenExternal = document.getElementById('btn-open-external');

        if (!btnOpenSources || !videoElement || !container || !sidebar || !btnSidebarToggle) return;

        let allChannels = window.__ALIVE_CACHE__.channels || [];
        let filteredChannels = [];
        let epgData1 = window.__ALIVE_CACHE__.epgData1 || {}; 
        let epgData2 = window.__ALIVE_CACHE__.epgData2 || {}; 
        let channelHealth = window.__ALIVE_CACHE__.channelHealth || {}; 
        let favorites = []; 
        let currentChannel = window.__ALIVE_CACHE__.lastChannel || null;
        let hls = null;
        let epgTimer = null;
        // 시간이 흐르면 "현재 방송" 표시를 다음 프로그램으로 넘기는 타이머.
        let epgClockTimer = null;
        let renderedEpgKey = '';
        let epgLoadToken = 0;
        // cleanupAll() 이후 뒤늦게 끝난 비동기 작업이 타이머를 다시 거는 것을 막는다.
        let disposed = false;
        // 버그2 수정: hls.js가 에러 자체를 안 내는 "무음 정지"를 잡아내기 위한 워치독 타이머.
        // stopPlayback()에서도 정리해야 해서 모듈 스코프에 둔다.
        let playbackWatchdogTimer = null;
        // 네이티브(Safari) HLS 재생 경로용 error 리스너 참조. 채널 전환/정지 시
        // 반드시 해제해야, 재사용되는 videoElement에 리스너가 계속 쌓이지 않는다.
        let nativeVideoErrorHandler = null;
        // 채널을 빠르게 연달아 전환할 때, 이전 채널에서 파생된 낡은 비동기 콜백(프록시 재시도
        // 등)이 그 사이 새로 시작된 채널의 상태를 잘못 건드리는 걸 막기 위한 토큰.
        // currentChannel !== channel 비교만으로는, 같은 채널 객체를 연달아 두 번 고르는
        // 경우(더블클릭 등) 낡은 시도를 걸러내지 못한다 — playChannel()이 호출될 때마다
        // 이 값을 1씩 증가시키고, 그 시점의 값을 각 재생 시도가 스냅샷으로 들고 있다가
        // 비동기 콜백이 돌아왔을 때 지금 값과 비교해서 낡았으면 무시한다.
        let playToken = 0;
        // playChannel()이 채널마다 거는 'playing' once 리스너의 현재 등록분.
        // 재생이 시작되지 못한 채 채널만 계속 바꾸면, 발화하지 않은 once 리스너가
        // videoElement에 계속 쌓이므로, 새 채널을 걸기 전에 이전 등록분을 먼저 뗀다.
        let playingOverlayHandler = null;
        let playingOverlayElement = null;
        // 직전 채널이 프록시까지 실패해서 최종적으로 오프라인 판정이 났을 때 true로 세팅.
        // 브라우저에 따라 <video>의 MediaSource가 한 번 fatal 상태에 빠지면 같은 엘리먼트를
        // 재사용해도 디코더가 복구되지 않는 경우가 있어(재생 실패한 채널을 고른 뒤로 원래
        // 잘 나오던 채널까지 안 나오는 증상), 실제 교체는 다음 playChannel() 시작 시점에
        // 그 채널의 어떤 재생 시도보다도 먼저 동기적으로 수행한다(recreateVideoElement 참고).
        let videoNeedsRecreate = false;
        let autoHideTimer = null;
        let lastVisibleState = true;

        // 사이드바 상태 제어
        let isSidebarCollapsed = localStorage.getItem(LS.sidebarCollapsed) === 'true';

        function updateSidebarUI(triggerTempShow = false) {
            if (autoHideTimer) {
                clearTimeout(autoHideTimer);
                autoHideTimer = null;
            }

            if (isSidebarCollapsed) {
                container.classList.add('sidebar-collapsed');
                btnSidebarToggle.setAttribute('title', '채널 목록 펼치기');

                if (triggerTempShow) {
                    btnSidebarToggle.classList.add('show-temporarily');
                    autoHideTimer = setTimeout(() => {
                        btnSidebarToggle.classList.remove('show-temporarily');
                    }, 3000);
                } else {
                    btnSidebarToggle.classList.remove('show-temporarily');
                }
            } else {
                container.classList.remove('sidebar-collapsed');
                btnSidebarToggle.classList.remove('show-temporarily');
                btnSidebarToggle.setAttribute('title', '채널 목록 접기');
            }
            localStorage.setItem(LS.sidebarCollapsed, isSidebarCollapsed ? 'true' : 'false');
        }

        updateSidebarUI(false);

        // 유휴 3초 자동 숨김 + 호버 시 즉시 표시
        let idleHideTimer = null;

        function clearIdleHideTimer() {
            if (idleHideTimer) {
                clearTimeout(idleHideTimer);
                idleHideTimer = null;
            }
        }

        // 마우스가 없는 기기에서는 목록을 스크롤해도 mouseenter가 오지 않아 보고 있는
        // 중에 사라지고, 다시 여는 손잡이도 호버로만 나타난다. 그래서 자동 숨김은
        // 호버가 되는 기기에서만 쓴다.
        function canHover() {
            return !window.matchMedia || window.matchMedia('(hover: hover)').matches;
        }

        function scheduleIdleHide() {
            clearIdleHideTimer();
            if (!canHover()) return;
            idleHideTimer = setTimeout(() => {
                if (!container.classList.contains('sidebar-collapsed')) {
                    container.classList.add('sidebar-collapsed');
                }
            }, 3000);
        }

        function revealSidebarOnHover() {
            clearIdleHideTimer();
            if (container.classList.contains('sidebar-collapsed')) {
                container.classList.remove('sidebar-collapsed');
            }
        }

        // 터치하면 브라우저가 mouseenter를 흉내 낸 뒤 click을 보내서, 손잡이를 누르면
        // 열리자마자 다시 닫힌다. 포인터 종류를 구분해 진짜 호버에만 반응한다.
        const onHoverOnly = (handler) => (e) => {
            if (e.pointerType !== 'touch') handler();
        };
        sidebar.addEventListener('pointerenter', onHoverOnly(revealSidebarOnHover));
        sidebar.addEventListener('pointerleave', onHoverOnly(scheduleIdleHide));
        hotspot.addEventListener('pointerenter', onHoverOnly(revealSidebarOnHover));
        hotspot.addEventListener('click', revealSidebarOnHover);
        btnSidebarToggle.addEventListener('pointerenter', onHoverOnly(revealSidebarOnHover));

        if (!isSidebarCollapsed) scheduleIdleHide();

        // 화면(비디오) 위 채널 정보 오버레이: 마우스가 "올라가 있는 것"이 아니라
        // "움직이는 동안"에만 보이도록 한다. 가만히 올려두면 3초 뒤 사라지고,
        // 다시 움직이면 즉시 나타난다. 네이티브 비디오 컨트롤의 자동 숨김과
        // 동일한 사용자 경험을 맞추기 위함.
        let infoOverlayHideTimer = null;

        function showInfoOverlay() {
            if (!playerWrapper) return;
            playerWrapper.classList.add('show-info');
            if (infoOverlayHideTimer) clearTimeout(infoOverlayHideTimer);
            infoOverlayHideTimer = setTimeout(() => {
                playerWrapper.classList.remove('show-info');
            }, 3000);
        }

        function hideInfoOverlayNow() {
            if (!playerWrapper) return;
            if (infoOverlayHideTimer) {
                clearTimeout(infoOverlayHideTimer);
                infoOverlayHideTimer = null;
            }
            playerWrapper.classList.remove('show-info');
        }

        if (playerWrapper) {
            playerWrapper.addEventListener('mousemove', showInfoOverlay);
            playerWrapper.addEventListener('mouseenter', showInfoOverlay);
            playerWrapper.addEventListener('mouseleave', hideInfoOverlayNow);
        }

        function toggleSidebar(e) {
            if (e) {
                e.preventDefault();
                e.stopPropagation();
            }
            clearIdleHideTimer();
            // 유휴 자동 숨김(scheduleIdleHide)은 상태 변수를 바꾸지 않고 클래스만으로
            // 숨기므로, 변수 기준으로 뒤집으면 "숨겨져 있는데 한 번 눌러도 반응 없는"
            // 상태 어긋남이 생긴다. 토글은 지금 화면에 보이는 상태를 기준으로 뒤집는다.
            isSidebarCollapsed = !container.classList.contains('sidebar-collapsed');
            updateSidebarUI(true);
            if (!isSidebarCollapsed) scheduleIdleHide();
        }

        btnSidebarToggle.onclick = toggleSidebar;
        if (btnToggleSidebar) btnToggleSidebar.onclick = toggleSidebar;

        // 이벤트 위임
        container.addEventListener('click', (e) => {
            const toggleBtn = e.target.closest('#btn-sidebar-toggle, #btn-toggle-sidebar');
            if (toggleBtn) {
                toggleSidebar(e);
            }
        });

        function isAutoResumeEnabled() {
            return localStorage.getItem(LS.autoResume) === 'true';
        }

        function isPipActive() {
            return (
                document.pictureInPictureElement === videoElement ||
                (videoElement.webkitPresentationMode && videoElement.webkitPresentationMode === 'picture-in-picture')
            );
        }

        function isElementVisible(el) {
            if (!el || !document.body.contains(el)) return false;
            if (el.offsetWidth === 0 && el.offsetHeight === 0) return false;
            
            let curr = el;
            while (curr && curr !== document.body) {
                const style = window.getComputedStyle(curr);
                if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                    return false;
                }
                curr = curr.parentElement;
            }
            return true;
        }

        function stopPlayback() {
            if (playbackWatchdogTimer) {
                clearInterval(playbackWatchdogTimer);
                playbackWatchdogTimer = null;
            }
            if (hls) {
                try {
                    hls.stopLoad();
                    hls.detachMedia();
                    hls.destroy();
                } catch (e) {}
                hls = null;
            }

            if (nativeVideoErrorHandler && videoElement) {
                videoElement.removeEventListener('error', nativeVideoErrorHandler);
                nativeVideoErrorHandler = null;
            }

            if (videoElement) {
                videoElement.pause();
                videoElement.removeAttribute('src');
                videoElement.load();
            }
        }

        // leavepictureinpicture/resize 리스너를 지금의 videoElement에 붙인다.
        // 초기 1회 호출과, recreateVideoElement()로 노드를 교체한 직후 다시 붙일 때 둘 다 쓴다.
        function bindVideoElementListeners() {
            videoElement.addEventListener('leavepictureinpicture', handleVideoLeavePip);
            videoElement.addEventListener('resize', handleVideoResize);
        }

        // 브라우저에 따라 <video>에 붙은 MediaSource가 한 번 fatal 상태(네트워크 오류로
        // 프록시까지 실패해 완전히 오프라인 판정이 난 경우 등)에 빠지면, destroy()/
        // removeAttribute('src')/load()로 우리 쪽 상태를 다 정리해도 브라우저 내부 디코더
        // 파이프라인 자체는 복구되지 않아 같은 엘리먼트로는 계속 재생에 실패하는 경우가
        // 있다("실패한 채널을 고른 뒤로 잘 나오던 다른 채널도 안 나오고 새로고침해야 풀리는"
        // 증상). 최종 실패가 확정되면 <video> 엘리먼트 자체를 새 노드로 교체해 다음 채널은
        // 깨끗한 디코더로 시작하게 한다. 네이티브 PIP 중이면 노드를 바꾸면 그 세션이
        // 끊어지므로 건드리지 않는다(다음 기회에 다시 시도됨).
        function recreateVideoElement() {
            if (!videoElement || !videoElement.parentNode) return;
            if (isPipActive()) return;

            const parent = videoElement.parentNode;
            const nextSibling = videoElement.nextSibling;
            const wasMuted = videoElement.muted;

            const fresh = document.createElement('video');
            fresh.id = videoElement.id;
            fresh.className = videoElement.className;
            fresh.controls = videoElement.controls;
            fresh.playsInline = true;
            fresh.muted = wasMuted;
            fresh.volume = videoElement.volume;

            parent.insertBefore(fresh, nextSibling);
            parent.removeChild(videoElement);
            videoElement = fresh;
            bindVideoElementListeners();
        }

        function resetToInitialUI() {
            playToken += 1; // 진행 중이던 경로 전환·복구 예약이 뒤늦게 재생을 되살리지 않게 한다
            stopPlayback();
            currentChannel = null;
            window.__ALIVE_CACHE__.lastChannel = null;
            if (currentChannelName) currentChannelName.textContent = '선택된 채널 없음';
            if (currentChannelGroup) currentChannelGroup.textContent = '그룹: -';
            if (currentEpgInfo) currentEpgInfo.textContent = '편성 정보 없음';
            if (currentResolutionBadge) currentResolutionBadge.style.display = 'none';
            if (videoOverlayMsg) {
                videoOverlayMsg.textContent = '재생할 채널을 선택해 주세요.';
                videoOverlayMsg.style.display = 'block';
            }
            updateFavButtons();
            renderChannelList();
        }

        function cleanupAll() {
            disposed = true;
            playToken += 1;
            stopPlayback();

            if (epgTimer) {
                clearInterval(epgTimer);
                epgTimer = null;
            }
            if (epgClockTimer) {
                clearInterval(epgClockTimer);
                epgClockTimer = null;
            }
            if (visibilityObserver) visibilityObserver.disconnect();
            if (mutationObserver) mutationObserver.disconnect();
            if (autoHideTimer) {
                clearTimeout(autoHideTimer);
                autoHideTimer = null;
            }
            clearIdleHideTimer();
            if (infoOverlayHideTimer) {
                clearTimeout(infoOverlayHideTimer);
                infoOverlayHideTimer = null;
            }
            window.removeEventListener('popstate', handleNavChange);
            window.removeEventListener('hashchange', handleNavChange);
            window.removeEventListener('beforeunload', cleanupAll);
            document.removeEventListener('click', handleDocumentNavClick);
            window.removeEventListener('resize', adjustContainerHeight);
            window.removeEventListener('orientationchange', adjustContainerHeight);
            if (containerResizeObserver) containerResizeObserver.disconnect();
            // videoElement는 SPA 재진입 시에도 재사용되는 고정 요소라, 여기서 해제하지
            // 않으면 initM3UPlayer()가 다시 실행될 때마다 리스너가 계속 누적된다.
            if (videoElement) {
                videoElement.removeEventListener('leavepictureinpicture', handleVideoLeavePip);
                videoElement.removeEventListener('resize', handleVideoResize);
            }
        }

        window.__ALIVE_CLEANUP__ = cleanupAll;

        function onTabRestored() {
            updateSidebarUI(false);
            if (!isSidebarCollapsed) scheduleIdleHide();
            adjustContainerHeight();

            if (!window.__ALIVE_CACHE__.loaded || allChannels.length === 0) {
                refreshAllSources(false);
            } else {
                updateFilterSelects();
                applyFilter();

                if (isAutoResumeEnabled()) {
                    if (currentChannel) {
                        playChannel(currentChannel);
                    } else {
                        const lastUrl = localStorage.getItem(LS.lastUrl);
                        if (lastUrl) {
                            const found = allChannels.find(c => c.url === lastUrl);
                            if (found) playChannel(found);
                        }
                    }
                } else {
                    resetToInitialUI();
                }
            }
        }

        function handleVisibilityChange() {
            const currentlyVisible = isElementVisible(container);

            if (!lastVisibleState && currentlyVisible) {
                lastVisibleState = true;
                onTabRestored();
            } else if (lastVisibleState && !currentlyVisible) {
                lastVisibleState = false;
                if (!isPipActive()) {
                    if (hls || (videoElement && !videoElement.paused)) {
                        stopPlayback();
                    }
                }
            }
        }

        // IntersectionObserver: 뷰포트 진입/이탈 감지 (display:none 전환은 감지 못함)
        const visibilityObserver = new IntersectionObserver(() => {
            handleVisibilityChange();
        }, { threshold: 0.01 });
        visibilityObserver.observe(container);

        // MutationObserver: display:none 등 style/class 전환 감지 (부모 트리 포함)
        const mutationObserver = new MutationObserver(() => {
            handleVisibilityChange();
        });
        let mutationTarget = container.parentElement || container;
        mutationObserver.observe(mutationTarget, {
            attributes: true,
            attributeFilter: ['style', 'class'],
            subtree: true,
        });

        function handleVideoLeavePip() {
            setTimeout(() => {
                if (!isElementVisible(container)) {
                    stopPlayback();
                }
            }, 50);
        }
        bindVideoElementListeners();

        function handleNavChange() {
            if (!isPipActive() && !isElementVisible(container)) {
                stopPlayback();
            }
        }

        window.addEventListener('popstate', handleNavChange);
        window.addEventListener('hashchange', handleNavChange);
        window.addEventListener('beforeunload', cleanupAll);

        // document 레벨 리스너는 cleanupAll()에서 반드시 해제할 수 있도록
        // 이름 있는 함수로 등록한다 — 익명 함수로 붙이면 SPA 재진입 때마다
        // 해제 불가능한 리스너가 하나씩 누적된다.
        function handleDocumentNavClick(e) {
            const navTarget = e.target.closest('a, button, [data-category], [data-tab], .sidebar-item, .nav-link');
            if (navTarget && !container.contains(navTarget)) {
                setTimeout(handleNavChange, 50);
            }
        }
        document.addEventListener('click', handleDocumentNavClick);

        // 이미 우리 호스트의 프록시(/api/webview/hls-proxy 또는 /api/webview/proxy)로
        // 한 번 감싸진 URL인지 확인한다. M3U 소스가 이미 프록시로 감싼 링크를 줄 때,
        // 그걸 모르고 getStreamProxyUrl/getProxyUrl로 또 감싸면 "프록시의 프록시"
        // (/proxy?url=/proxy?url=...) 형태가 되어 서버가 예상 밖의 응답(403, 로그인
        // 필요 등)을 줄 수 있다. 재생 전 항상 이 함수로 한 번 풀어서 진짜 원본
        // URL을 얻은 뒤에만 프록시를 씌운다.
        function unwrapProxyUrl(url) {
            let cur = String(url || '').trim();
            let origin = 'http://127.0.0.1';
            try {
                if (window.location && window.location.origin) origin = window.location.origin;
            } catch (e) { /* ignore */ }

            for (let n = 0; n < 8; n += 1) {
                try {
                    const abs = new URL(cur, origin);
                    if (!/\/api\/webview\/(hls-)?proxy(?:$|[/?])/i.test(abs.pathname + abs.search)) break;
                    if (!abs.searchParams.has('url')) break;
                    const inner = abs.searchParams.get('url') || '';
                    if (!inner || inner === cur) break;
                    cur = inner;
                } catch (e) {
                    break;
                }
            }
            return cur;
        }

        async function resolveProxyUrl(url) {
            if (!url) return null;
            const real = unwrapProxyUrl(url);
            if (window.BookOasisPlugin && typeof window.BookOasisPlugin.getProxyUrl === 'function') {
                const proxied = await window.BookOasisPlugin.getProxyUrl(real);
                return proxied || real;
            }
            return real;
        }

        async function resolveStreamUrl(url) {
            if (!url) return null;
            const real = unwrapProxyUrl(url);
            if (window.BookOasisPlugin && typeof window.BookOasisPlugin.getStreamProxyUrl === 'function') {
                const streamProxied = await window.BookOasisPlugin.getStreamProxyUrl(real);
                return streamProxied || real;
            }
            return real;
        }

        // ── host+소스 단위 프록시 필요 여부 학습 캐시 ─────────────────────────
        // "원본 URL 먼저 시도 → 실패시 프록시" 기본 전략은 그대로 유지하되,
        // 원본은 실패하고 프록시로는 재생된 적이 있으면 그 사실을 기억해서, 같은
        // 업스트림의 다른 채널까지 매번 헛된 원본 시도를 반복하지 않게 한다.
        // 프록시로도 안 되는 채널은 그냥 죽은 채널이므로 기억하지 않는다 —
        // 기억하면 같은 소스의 멀쩡한 채널까지 전부 프록시로 밀려난다.
        // 단, 서버 쪽(hls-proxy) 문제가 나중에 고쳐질 수도 있으니 TTL을 두어
        // 일정 시간 뒤엔 다시 원본부터 검증한다.
        //
        // 주의: 우리 릴레이 서버(예: s1f.oracle1126.duckdns.org)는 host 하나가
        // 쿼리스트링(s=chzzk, s=tving 등)만 바꿔서 서로 다른 업스트림(CHZZK,
        // 티빙 등)을 서빙하는 구조다. 즉 host가 같아도 실제 CORS/403 특성은
        // 소스마다 완전히 다를 수 있다 — 예: 티빙(s=tving)은 원본이 막히고
        // CHZZK(s=chzzk)는 원본이 잘 되는데, host만 보고 학습하면 티빙 실패가
        // CHZZK까지 "프록시 필요"로 오염시켜서, 원래 문제였던 hls-proxy의
        // 특정 쿼리스트링 403 버그를 CHZZK 쪽에 되살릴 위험이 있다.
        // 그래서 host만이 아니라 "소스 구분값"까지 포함해 키를 만든다:
        // 쿼리스트링에 s/source/type 같은 구분 파라미터가 있으면 그 값을,
        // 없으면 pathname(첫 segment 등 실제 라우팅에 쓰이는 부분)을 fallback
        // 구분값으로 써서, 같은 host 안에서도 소스별로 독립적으로 학습한다.
        const PROXY_LEARNING_TTL_MS = 6 * 60 * 60 * 1000; // 6시간

        function getProxyLearningKey(url) {
            try {
                const abs = new URL(unwrapProxyUrl(url), window.location.origin);
                if (!abs.host) return null;
                const sourceParam =
                    abs.searchParams.get('s') ||
                    abs.searchParams.get('source') ||
                    abs.searchParams.get('type');
                const discriminator = sourceParam || abs.pathname || '';
                return `${abs.host}::${discriminator}`;
            } catch (e) {
                return null;
            }
        }

        function loadProxyRequiredMap() {
            try {
                return JSON.parse(localStorage.getItem(LS.proxyRequiredHosts) || '{}');
            } catch (e) {
                return {};
            }
        }

        function saveProxyRequiredMap(map) {
            try {
                localStorage.setItem(LS.proxyRequiredHosts, JSON.stringify(map));
            } catch (e) { /* ignore */ }
        }

        function shouldTryProxyFirst(url) {
            const key = getProxyLearningKey(url);
            if (!key) return false;
            const map = loadProxyRequiredMap();
            const markedAt = map[key];
            if (!markedAt) return false;
            if (Date.now() - markedAt > PROXY_LEARNING_TTL_MS) {
                // TTL 만료 — 그동안 서버/CDN 쪽이 고쳐졌을 수 있으니 다시 원본부터 검증
                delete map[key];
                saveProxyRequiredMap(map);
                return false;
            }
            return true;
        }

        function markHostNeedsProxy(url) {
            const key = getProxyLearningKey(url);
            if (!key) return;
            const map = loadProxyRequiredMap();
            map[key] = Date.now();
            saveProxyRequiredMap(map);
        }

        function forgetHostNeedsProxy(url) {
            const key = getProxyLearningKey(url);
            if (!key) return;
            const map = loadProxyRequiredMap();
            if (!(key in map)) return;
            delete map[key];
            saveProxyRequiredMap(map);
        }

        // ── 스트림 프록시 모드 (설정 > 스트림 프록시) ─────────────────────
        // auto:   기존 전략 — 원본 직접 재생 먼저, 실패하면 서버 경유로 폴백
        //         (+ host 학습으로 반복 실패 채널은 처음부터 경유)
        // always: 처음부터 모든 스트림을 BookOasis 서버 경유(getStreamProxyUrl)로
        //         재생한다. 브라우저가 스트림 서버에 직접 닿지 않으므로 CORS/403
        //         차단을 우회하지만, 재생 트래픽 전부가 서버 회선을 거친다.
        // off:    서버 경유를 아예 쓰지 않는다 — 직접 재생만 시도하고 폴백도 없다.
        function getStreamProxyMode() {
            const value = localStorage.getItem(LS.streamProxyMode);
            return (value === 'always' || value === 'off') ? value : 'auto';
        }

        function canUseStreamProxy() {
            return getStreamProxyMode() !== 'off';
        }


        function cleanChannelName(str) {
            if (!str) return '';
            return str
                .replace(/\([^)]*\)/g, '')   
                .replace(/\[[^\]]*\]/g, '')   
                .replace(/FHD|HD|UHD|4K|PLUS|플러스|TV|티비|티빙|tving/gi, '')
                .replace(/[\s\-_.:]/g, '')
                .toLowerCase();
        }

        function loadFavorites() {
            try {
                favorites = JSON.parse(localStorage.getItem(LS.favorites) || '[]');
            } catch (e) {
                favorites = [];
            }
        }

        function toggleFavorite(channel) {
            const idx = favorites.indexOf(channel.name);
            if (idx > -1) {
                favorites.splice(idx, 1);
            } else {
                favorites.push(channel.name);
            }
            localStorage.setItem(LS.favorites, JSON.stringify(favorites));
            updateFavButtons();
            if (groupSelect.value === 'FAVORITES') {
                applyFilter();
            } else {
                renderChannelList();
            }
        }

        function updateFavButtons() {
            if (!currentChannel) {
                btnFavCurrent.classList.remove('active');
                btnFavCurrent.innerHTML = '<i class="fa-regular fa-star far fa-star"></i>';
                return;
            }
            const isFav = favorites.includes(currentChannel.name);
            btnFavCurrent.classList.toggle('active', isFav);
            btnFavCurrent.innerHTML = isFav ? '<i class="fa-solid fa-star fas fa-star"></i>' : '<i class="fa-regular fa-star far fa-star"></i>';
        }

        btnFavCurrent.onclick = () => {
            if (currentChannel) toggleFavorite(currentChannel);
        };

        function getSources() {
            try {
                const parsed = JSON.parse(localStorage.getItem(LS.sources) || '[]');
                return Array.isArray(parsed) ? parsed : [];
            } catch (e) {
                return [];
            }
        }

        function renderSourceRows(sources) {
            if (!sourceListEl) return;
            sourceListEl.innerHTML = '';
            sources.forEach((src) => {
                const row = document.createElement('div');
                row.className = 'm3u-source-row';
                row.dataset.sourceId = src.id;

                const nameInput = document.createElement('input');
                nameInput.type = 'text';
                nameInput.className = 'm3u-input m3u-source-name';
                nameInput.placeholder = '소스명';
                nameInput.value = src.name || '';

                const urlInput = document.createElement('input');
                urlInput.type = 'text';
                urlInput.className = 'm3u-input m3u-source-url';
                urlInput.placeholder = 'https://.../playlist.m3u';
                urlInput.value = src.url || '';

                const removeBtn = document.createElement('button');
                removeBtn.type = 'button';
                removeBtn.className = 'btn-remove-source';
                removeBtn.title = '소스 삭제';
                removeBtn.innerHTML = '<i class="fa-solid fa-trash fas fa-trash"></i>';
                removeBtn.onclick = () => row.remove();

                row.appendChild(nameInput);
                row.appendChild(urlInput);
                row.appendChild(removeBtn);
                sourceListEl.appendChild(row);
            });
        }

        function addSourceRow(name = '', url = '') {
            const sources = readSourceRowsFromDOM();
            sources.push({ id: 'src_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), name: name || `소스${sources.length + 1}`, url });
            renderSourceRows(sources);
        }

        function readSourceRowsFromDOM() {
            if (!sourceListEl) return [];
            return Array.from(sourceListEl.querySelectorAll('.m3u-source-row')).map((row) => ({
                id: row.dataset.sourceId,
                name: row.querySelector('.m3u-source-name').value.trim() || '이름없음',
                url: row.querySelector('.m3u-source-url').value.trim(),
            })).filter((s) => s.url);
        }

        if (btnAddSource) btnAddSource.onclick = () => addSourceRow();

        function openModal() {
            renderSourceRows(getSources());
            cfgEpgUrl1.value = localStorage.getItem(LS.epgUrl1) || '';
            cfgEpgUrl2.value = localStorage.getItem(LS.epgUrl2) || '';
            cfgEpgInterval.value = localStorage.getItem(LS.epgInterval) || '60';
            cfgPlaybackMode.value = localStorage.getItem(LS.playbackMode) || 'smooth';
            cfgAutoResume.checked = localStorage.getItem(LS.autoResume) === 'true';
            if (cfgStreamProxyMode) cfgStreamProxyMode.value = getStreamProxyMode();
            modalOverlay.style.display = 'flex';
        }

        function closeModal() {
            modalOverlay.style.display = 'none';
        }

        btnOpenSources.onclick = openModal;
        btnCloseModal.onclick = closeModal;
        btnModalCancel.onclick = closeModal;

        btnModalSave.onclick = async () => {
            const config = {
                sources: readSourceRowsFromDOM(),
                epgUrl1: cfgEpgUrl1.value.trim(),
                epgUrl2: cfgEpgUrl2.value.trim(),
                epgInterval: cfgEpgInterval.value,
                playbackMode: cfgPlaybackMode.value,
                autoResume: cfgAutoResume.checked,
                streamProxyMode: cfgStreamProxyMode ? cfgStreamProxyMode.value : 'auto',
            };

            const playbackSettingChanged =
                config.playbackMode !== (localStorage.getItem(LS.playbackMode) || 'smooth') ||
                config.streamProxyMode !== getStreamProxyMode();

            // 서버 저장 실패에 대비한 로컬 백업(이 브라우저 한정 폴백)
            localStorage.setItem(LS.sources, JSON.stringify(config.sources));
            localStorage.setItem(LS.epgUrl1, config.epgUrl1);
            localStorage.setItem(LS.epgUrl2, config.epgUrl2);
            localStorage.setItem(LS.epgInterval, config.epgInterval);
            localStorage.setItem(LS.playbackMode, config.playbackMode);
            localStorage.setItem(LS.autoResume, config.autoResume ? 'true' : 'false');
            localStorage.setItem(LS.streamProxyMode, config.streamProxyMode);

            const originalBtnHtml = btnModalSave.innerHTML;
            btnModalSave.disabled = true;
            btnModalSave.textContent = '저장 중...';

            const result = await saveConfigToServer(config);

            btnModalSave.disabled = false;
            btnModalSave.innerHTML = originalBtnHtml;

            closeModal();
            refreshAllSources(true);
            // 버퍼·프록시 설정은 재생을 시작할 때만 읽으므로, 바뀌었으면 보던 채널을 다시 연다.
            if (playbackSettingChanged && hasActiveSelection()) playChannel(currentChannel);

            if (!result.ok) {
                alert(`서버 저장에 실패했습니다 (${result.message}).\n이 기기에만 임시로 저장된 상태이니, 다른 기기/새로고침 후에는 사라질 수 있습니다.`);
            }
        };

        // 소스 저장 API(/api/media/books/0/apply-metadata)는 서버에서 관리자 권한을 요구한다.
        // 예전에는 저장 버튼이 항상 활성 상태라, 일반 사용자는 값을 입력하고 저장을 눌러야만
        // (그것도 그 시점에야) 권한이 없다는 걸 알 수 있었다. 이미 admin_required로 보호된
        // 기존 엔드포인트 하나를 가벼운 프로브로 재사용해 미리 판별해서, 버튼을 비활성화하고
        // 이유를 안내한다. 판별 자체가 실패(네트워크 오류 등)하면 기존 동작을 유지하기 위해
        // 기본값은 true(허용)로 둔다 — 오탐으로 정상 관리자를 막는 것보다 안전한 쪽을 택함.
        let isAdminUser = true;
        async function detectAdminAccess() {
            try {
                const res = await fetch('/api/media/metadata/plugins/manage', { method: 'GET' });
                isAdminUser = !(res.status === 401 || res.status === 403);
            } catch (e) {
                // 판별 자체가 실패했다면 기존 동작(버튼 노출)을 유지한다.
            }
            applyAdminUiState();
        }

        function applyAdminUiState() {
            if (btnOpenSources) {
                btnOpenSources.disabled = !isAdminUser;
                btnOpenSources.title = isAdminUser ? '' : '소스 설정 변경은 관리자 계정만 가능합니다.';
            }
            if (btnModalSave) {
                btnModalSave.disabled = !isAdminUser;
                btnModalSave.title = isAdminUser ? '' : '설정 저장은 관리자 계정만 가능합니다.';
            }
        }

        // 이 화면에서 사용자가 고른 채널이 있는지. 재진입 직후 캐시에서 되살린
        // lastChannel(아직 재생한 적 없음)과 구분하기 위해 playToken도 함께 본다.
        function hasActiveSelection() {
            return !!currentChannel && playToken > 0;
        }

        // 목록 관련 안내. 시청 중이면 영상을 가리지 않도록 알림(토스트)으로 보낸다.
        function showListNotice(text) {
            if (hasActiveSelection()) {
                if (typeof window.showToast === 'function') window.showToast(text, 'error');
                return;
            }
            if (videoOverlayMsg) {
                videoOverlayMsg.textContent = text;
                videoOverlayMsg.style.display = 'block';
            }
        }

        async function refreshAllSources(forceRefresh = false) {
            if (!forceRefresh && window.__ALIVE_CACHE__.loaded && window.__ALIVE_CACHE__.channels.length > 0) {
                allChannels = window.__ALIVE_CACHE__.channels;
                epgData1 = window.__ALIVE_CACHE__.epgData1;
                epgData2 = window.__ALIVE_CACHE__.epgData2;
                channelHealth = window.__ALIVE_CACHE__.channelHealth;
                updateFilterSelects();
                applyFilter();
                
                if (isAutoResumeEnabled() && currentChannel) {
                    playChannel(currentChannel);
                } else if (!isAutoResumeEnabled()) {
                    resetToInitialUI();
                }
                // 메뉴를 나갔다 오면 이전 화면의 타이머는 정리된 상태이므로 여기서도
                // 다시 걸어야 자동 갱신이 이어진다. 그 사이 갱신 주기가 지났으면 바로 받는다.
                if (isEpgStale()) loadAllEPGs();
                setupEpgInterval();
                return;
            }

            showLoading(true);
            allChannels = [];
            channelHealth = {};
            const sources = getSources();

            try {
                const results = await Promise.all(
                    sources.map((src) => src.url ? fetchAndParseM3U(src.url, src.name || '소스') : Promise.resolve([]))
                );

                allChannels = results.flat();
                window.__ALIVE_CACHE__.channels = allChannels;
                window.__ALIVE_CACHE__.loaded = true;

                if (allChannels.length === 0) {
                    showListNotice('[소스 관리]에서 M3U 주소를 등록해 주세요.');
                    channelCountBadge.textContent = '채널 0개';
                } else {
                    if (!currentChannel && videoOverlayMsg) {
                        videoOverlayMsg.textContent = '재생할 채널을 선택해 주세요.';
                        videoOverlayMsg.style.display = 'block';
                    }
                }

                updateFilterSelects();
                applyFilter();

                if (isAutoResumeEnabled()) {
                    const lastUrl = localStorage.getItem(LS.lastUrl);
                    if (lastUrl && !currentChannel) {
                        const found = allChannels.find(c => c.url === lastUrl);
                        if (found) playChannel(found);
                    }
                } else if (!(forceRefresh && hasActiveSelection())) {
                    // 시청 중에 새로고침·설정 저장을 눌렀을 때는 보던 방송을 끊지 않는다.
                    resetToInitialUI();
                }
            } catch (err) {
                console.error('[ALIVE Player] 로드 에러:', err);
            } finally {
                showLoading(false);
            }

            loadAllEPGs();
            setupEpgInterval();
        }

        btnRefreshAll.onclick = () => refreshAllSources(true);

        async function fetchAndParseM3U(rawUrl, sourceLabel) {
            try {
                const targetUrl = await resolveProxyUrl(rawUrl);
                const response = await fetch(targetUrl);
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const textData = await response.text();
                return parseM3U(textData, sourceLabel);
            } catch (e) {
                console.warn(`[ALIVE Player] ${sourceLabel} 로드 실패:`, e);
                showListNotice(`${sourceLabel} 로드 실패 (${e.message}). 주소를 확인해 주세요.`);
                return [];
            }
        }

        function parseM3U(content, sourceLabel) {
            const lines = content.split(/\r?\n/);
            const channels = [];
            let currentItem = null;

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (!line) continue;

                if (line.startsWith('#EXTINF:')) {
                    currentItem = { source: sourceLabel };
                    const idMatch = line.match(/tvg-id="([^"]+)"/i);
                    currentItem.id = idMatch ? idMatch[1] : '';

                    const nameAttrMatch = line.match(/tvg-name="([^"]+)"/i);
                    currentItem.tvgName = nameAttrMatch ? nameAttrMatch[1] : '';

                    const groupMatch = line.match(/group-title="([^"]+)"/i);
                    currentItem.group = groupMatch ? groupMatch[1] : '기타';

                    const logoMatch = line.match(/tvg-logo="([^"]+)"/i);
                    let rawLogo = (logoMatch ? logoMatch[1] : '').trim();
                    
                    if (rawLogo && rawLogo.toLowerCase() !== 'none' && (rawLogo.startsWith('http://') || rawLogo.startsWith('https://'))) {
                        currentItem.logo = rawLogo.replace(/^http:\/\//i, 'https://');
                    } else {
                        currentItem.logo = '';
                    }

                    // 채널명은 속성부 뒤의 첫 쉼표부터 끝까지다. 단, 속성값 안에 든
                    // 쉼표(예: group-title="뉴스,속보")를 구분자로 오인하면 이름이
                    // 깨지므로, 따옴표 밖에 있는 첫 쉼표를 찾는다.
                    let inQuotes = false;
                    let commaIdx = -1;
                    for (let k = 0; k < line.length; k++) {
                        const ch = line[k];
                        if (ch === '"') inQuotes = !inQuotes;
                        else if (ch === ',' && !inQuotes) { commaIdx = k; break; }
                    }
                    currentItem.name = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
                    if (!currentItem.name) currentItem.name = currentItem.tvgName || '이름 없는 채널';
                } else if (!line.startsWith('#') && currentItem) {
                    currentItem.url = line;
                    channels.push(currentItem);
                    currentItem = null;
                }
            }
            return channels;
        }

        function getEpgIntervalMinutes() {
            return parseInt(localStorage.getItem(LS.epgInterval) || '60', 10) || 0;
        }

        // 마지막으로 제대로 받은 뒤 갱신 주기가 지났는지 (수동 모드면 받은 적이 없을 때만)
        function isEpgStale() {
            const loadedAt = window.__ALIVE_CACHE__.epgLoadedAt || 0;
            if (!loadedAt) return true;
            const mins = getEpgIntervalMinutes();
            return mins > 0 && Date.now() - loadedAt >= mins * 60 * 1000;
        }

        async function loadAllEPGs() {
            const cache = window.__ALIVE_CACHE__;
            const token = ++epgLoadToken;
            const urls = [localStorage.getItem(LS.epgUrl1) || '', localStorage.getItem(LS.epgUrl2) || ''];

            const results = await Promise.all(urls.map((url) => (url ? fetchAndParseEPG(url) : {})));
            if (token !== epgLoadToken) return; // 더 나중에 시작한 갱신이 있으면 그 결과를 쓴다

            // 받기에 실패(null)하면 같은 주소로 받아 둔 기존 편성표를 그대로 둔다.
            // 주소가 바뀌었거나 비워졌다면 옛 편성표를 남기지 않는다.
            const loadedUrls = cache.epgUrls || ['', ''];
            const keepOrReplace = (idx, previous) => (
                results[idx] || (urls[idx] === loadedUrls[idx] ? previous : {})
            );
            epgData1 = keepOrReplace(0, epgData1);
            epgData2 = keepOrReplace(1, epgData2);

            cache.epgData1 = epgData1;
            cache.epgData2 = epgData2;
            cache.epgUrls = urls;
            if (results.every(Boolean)) cache.epgLoadedAt = Date.now();

            renderChannelList();
            if (currentChannel) updateCurrentEpgDisplay(currentChannel);
        }

        // 성공하면 편성 데이터, 실패하면 null을 돌려준다.
        async function fetchAndParseEPG(rawUrl) {
            try {
                const targetUrl = await resolveProxyUrl(rawUrl);
                const res = await fetch(targetUrl);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = parseXMLTV(await res.text());
                if (Object.keys(data).length === 0) throw new Error('편성 정보가 없는 응답');
                return data;
            } catch (err) {
                console.warn('[ALIVE Player] EPG 가져오기 실패:', err);
                return null;
            }
        }

        function parseXMLTVDate(dateStr) {
            if (!dateStr) return new Date(0);
            const clean = dateStr.trim();
            const y = clean.substring(0, 4);
            const m = clean.substring(4, 6);
            const d = clean.substring(6, 8);
            const h = clean.substring(8, 10);
            const min = clean.substring(10, 12);
            const s = (clean.length >= 14 && !isNaN(clean.substring(12, 14))) ? clean.substring(12, 14) : '00';

            let tz = '+09:00';
            const tzMatch = clean.match(/([+-]\d{2})(\d{2})$/);
            if (tzMatch) tz = `${tzMatch[1]}:${tzMatch[2]}`;

            const iso = `${y}-${m}-${d}T${h}:${min}:${s}${tz}`;
            const parsed = new Date(iso);
            return isNaN(parsed.getTime()) ? new Date(0) : parsed;
        }

        function parseXMLTV(xmlStr) {
            const parser = new DOMParser();
            const xmlDoc = parser.parseFromString(xmlStr, 'text/xml');
            
            const channelNodes = xmlDoc.getElementsByTagName('channel');
            const aliasMap = {}; 
            for (let i = 0; i < channelNodes.length; i++) {
                const cNode = channelNodes[i];
                const cId = cNode.getAttribute('id');
                if (!cId) continue;

                if (!aliasMap[cId]) aliasMap[cId] = [];
                aliasMap[cId].push(cId);
                aliasMap[cId].push(cleanChannelName(cId));
                
                const dispNames = cNode.getElementsByTagName('display-name');
                for (let j = 0; j < dispNames.length; j++) {
                    const dName = dispNames[j].textContent.trim();
                    if (dName) {
                        aliasMap[cId].push(dName);
                        aliasMap[cId].push(cleanChannelName(dName));
                    }
                }
            }

            const programmes = xmlDoc.getElementsByTagName('programme');
            const resultData = {};

            for (let i = 0; i < programmes.length; i++) {
                const prog = programmes[i];
                const channelAttr = prog.getAttribute('channel');
                const startStr = prog.getAttribute('start');
                const stopStr = prog.getAttribute('stop');
                const titleElem = prog.getElementsByTagName('title')[0];
                const title = titleElem ? titleElem.textContent.trim() : '제목 없음';

                if (channelAttr && startStr && stopStr) {
                    const item = {
                        start: parseXMLTVDate(startStr),
                        stop: parseXMLTVDate(stopStr),
                        title: title
                    };

                    if (!resultData[channelAttr]) resultData[channelAttr] = [];
                    resultData[channelAttr].push(item);

                    const cleanKey = cleanChannelName(channelAttr);
                    if (cleanKey && !resultData[cleanKey]) resultData[cleanKey] = resultData[channelAttr];

                    if (aliasMap[channelAttr]) {
                        aliasMap[channelAttr].forEach(alias => {
                            if (alias && !resultData[alias]) resultData[alias] = resultData[channelAttr];
                        });
                    }
                }
            }
            // queryEpg()는 배열이 시간순이라는 전제(findIndex + 다음 원소 = 다음 방송)로
            // 동작한다. XMLTV 원본의 programme 순서가 채널별로 시간순이라는 보장은
            // 없으므로(채널끼리 섞여 있거나 소스가 정렬 없이 내보내는 경우) 여기서
            // 채널별 시작 시각 순으로 정렬해 그 전제를 보장한다. 별칭 키들은 같은
            // 배열을 공유하므로 Set으로 중복 정렬을 피한다.
            Array.from(new Set(Object.values(resultData))).forEach((list) => {
                list.sort((a, b) => a.start - b.start);
            });
            return resultData;
        }

        function getEpgInfo(channel) {
            const p1 = queryEpg(channel, epgData1);
            if (p1) return p1;
            return queryEpg(channel, epgData2);
        }

        function queryEpg(channel, dataMap) {
            if (!dataMap || Object.keys(dataMap).length === 0) return null;
            const candidateKeys = [
                channel.id,
                cleanChannelName(channel.id),
                channel.tvgName,
                cleanChannelName(channel.tvgName),
                channel.name,
                cleanChannelName(channel.name)
            ];

            let programList = null;
            for (const key of candidateKeys) {
                if (key && dataMap[key]) {
                    programList = dataMap[key];
                    break;
                }
            }

            // ⚠️ 과거에는 정확히 일치하는 키가 없을 때 부분일치(includes)로 한 번 더
            // 찾아주는 폴백이 있었으나, CHZZK/KBO처럼 채널명이 매번 바뀌는 동적
            // 방송 제목형 채널에서 짧은 EPG 키가 우연히 그 안에 포함되어 전혀 다른
            // 프로그램과 오매칭되는 사고가 반복적으로 발생해 완전히 제거했다.
            // 정확히 일치하는 키가 없으면 "편성 정보 없음"으로 두는 편이
            // 틀린 정보를 보여주는 것보다 안전하다.

            if (!programList || programList.length === 0) return null;
            const now = new Date();
            const nowIndex = programList.findIndex(p => now >= p.start && now < p.stop);
            if (nowIndex === -1) return null;
            return {
                now: programList[nowIndex],
                next: programList[nowIndex + 1] || null,
            };
        }

        function setupEpgInterval() {
            if (epgTimer) clearInterval(epgTimer);
            epgTimer = null;
            if (disposed) return;
            const mins = getEpgIntervalMinutes();
            if (mins > 0) {
                epgTimer = setInterval(() => {
                    loadAllEPGs();
                }, mins * 60 * 1000);
            }
        }

        // 지금 목록에 보이는 채널들의 "현재 방송"을 한 줄로 요약한 값. 이 값이 달라졌을
        // 때만 목록을 다시 그려, 스크롤·클릭 중에 불필요하게 갈아엎지 않는다.
        function epgKeyOf(info) {
            return info ? `${info.now.start.getTime()}${info.now.title}` : '';
        }

        function buildEpgKey() {
            return filteredChannels.map((channel) => epgKeyOf(getEpgInfo(channel))).join('|');
        }

        epgClockTimer = setInterval(() => {
            if (!isElementVisible(container)) return;
            if (buildEpgKey() !== renderedEpgKey) renderChannelList();
            if (currentChannel) updateCurrentEpgDisplay(currentChannel);
        }, 30000);

        btnCheckHealth.onclick = async () => {
            if (filteredChannels.length === 0) return;
            healthStatusBadge.style.display = 'inline-block';
            healthStatusBadge.textContent = '점검 중 (0%)';
            btnCheckHealth.disabled = true;

            // 이미 재생 중인 채널은 online이 자명하므로 점검 대상에서 제외 (동시접속 제한 회피).
            // 고르기만 하고 연결 중이거나 실패한 채널은 영상 데이터가 없으므로 똑같이 점검한다.
            const playingUrl = (currentChannel && videoElement.readyState >= 2) ? currentChannel.url : null;
            const queue = filteredChannels.filter(c => c.url !== playingUrl);
            if (playingUrl) channelHealth[playingUrl] = 'online';

            const total = queue.length;
            let finished = 0;

            async function checkOne(url, timeoutMs) {
                async function attempt(targetUrl) {
                    const controller = new AbortController();
                    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
                    try {
                        const resp = await fetch(targetUrl, { method: 'GET', signal: controller.signal });
                        const ok = (resp.ok || resp.status === 206);
                        // 상태 확인만 하면 되므로 본문은 즉시 끊는다. 끊지 않으면
                        // 라이브 스트림(TS 등) URL은 응답이 끝나지 않아 연결이
                        // 열린 채로 대역폭을 계속 먹고, 점검 워커 5개가 동시에
                        // 채널 수만큼 스트림을 당기는 꼴이 된다.
                        if (resp.body) {
                            try { resp.body.cancel(); } catch (e) { /* ignore */ }
                        }
                        return ok;
                    } finally {
                        clearTimeout(timeoutId);
                    }
                }

                try {
                    // 재생 로직과 동일하게 원본 URL을 먼저 검사
                    const ok = await attempt(url);
                    if (ok) return true;
                } catch (e) {
                    // 원본 실패 시 프록시로 폴백 검사 (프록시 모드가 off면 폴백 없음)
                }
                if (!canUseStreamProxy()) return false;
                const proxied = await resolveStreamUrl(url);
                return attempt(proxied);
            }

            const workers = Array(5).fill(null).map(async () => {
                while (queue.length > 0) {
                    const item = queue.shift();
                    channelHealth[item.url] = 'checking';
                    window.__ALIVE_CACHE__.channelHealth = channelHealth;
                    renderChannelList();

                    let ok = false;
                    try {
                        ok = await checkOne(item.url, 25000);
                    } catch (e) {
                        // 첫 시도 실패(진짜 타임아웃/일시적 거부) 시 1회 재시도
                        try {
                            ok = await checkOne(item.url, 25000);
                        } catch (e2) {
                            ok = false;
                        }
                    }
                    channelHealth[item.url] = ok ? 'online' : 'offline';

                    finished++;
                    window.__ALIVE_CACHE__.channelHealth = channelHealth;
                    healthStatusBadge.textContent = `점검 중 (${Math.round((finished / total) * 100)}%)`;
                    renderChannelList();
                }
            });

            await Promise.all(workers);
            healthStatusBadge.textContent = '점검 완료';
            healthStatusBadge.classList.add('cyan');
            btnCheckHealth.disabled = false;
        };

        function updateFilterSelects() {
            if (!groupSelect) return;
            const curGroup = groupSelect.value;
            const curSource = sourceSelect ? sourceSelect.value : 'ALL';

            // 그룹 목록은 "현재 선택된 소스"에 속한 채널만 기준으로 만든다
            const channelsForGroupList = (curSource === 'ALL')
                ? allChannels
                : allChannels.filter(c => (c.source || '기본') === curSource);
            const groups = Array.from(new Set(channelsForGroupList.map(c => c.group || '기타'))).sort();

            groupSelect.innerHTML = `
                <option value="ALL">전체 그룹</option>
                <option value="FAVORITES">⭐ 즐겨찾기 (${favorites.length})</option>
            `;

            groups.forEach(group => {
                const option = document.createElement('option');
                option.value = group;
                option.textContent = group;
                groupSelect.appendChild(option);
            });

            if (curGroup && (groups.includes(curGroup) || curGroup === 'FAVORITES')) {
                groupSelect.value = curGroup;
            }

            if (sourceSelect) {
                const sourceNames = Array.from(new Set(allChannels.map(c => c.source || '기본'))).sort();

                sourceSelect.innerHTML = `<option value="ALL">전체 소스</option>`;
                sourceNames.forEach(name => {
                    const option = document.createElement('option');
                    option.value = name;
                    option.textContent = name;
                    sourceSelect.appendChild(option);
                });

                if (curSource && sourceNames.includes(curSource)) {
                    sourceSelect.value = curSource;
                }
            }
        }

        function applyFilter() {
            if (!groupSelect || !searchInput) return;
            const selectedGroup = groupSelect.value;
            const selectedSource = sourceSelect ? sourceSelect.value : 'ALL';
            const searchQuery = searchInput.value.toLowerCase().trim();

            filteredChannels = allChannels.filter(c => {
                let matchGroup = true;
                if (selectedGroup === 'FAVORITES') {
                    matchGroup = favorites.includes(c.name);
                } else if (selectedGroup !== 'ALL') {
                    matchGroup = (c.group === selectedGroup);
                }
                const matchSource = selectedSource === 'ALL' || (c.source || '기본') === selectedSource;
                const matchSearch = !searchQuery || (c.name && c.name.toLowerCase().includes(searchQuery));
                return matchGroup && matchSource && matchSearch;
            });

            channelCountBadge.textContent = `채널 ${filteredChannels.length}개`;
            renderChannelList();
        }

        function renderChannelList() {
            if (!channelList) return;
            channelList.innerHTML = '';
            const epgKeys = [];

            filteredChannels.forEach((channel) => {
                const li = document.createElement('li');
                li.className = 'm3u-channel-item';
                if (currentChannel && currentChannel.url === channel.url) {
                    li.classList.add('active');
                }

                const favBtn = document.createElement('button');
                const isFav = favorites.includes(channel.name);
                favBtn.className = `channel-fav-btn ${isFav ? 'active' : ''}`;
                favBtn.innerHTML = isFav ? '<i class="fa-solid fa-star fas fa-star"></i>' : '<i class="fa-regular fa-star far fa-star"></i>';
                favBtn.onclick = (e) => {
                    e.stopPropagation();
                    toggleFavorite(channel);
                };

                const healthDot = document.createElement('span');
                const state = channelHealth[channel.url] || 'none';
                healthDot.className = `channel-health-dot ${state}`;
                li.appendChild(healthDot);

                if (channel.logo && channel.logo.startsWith('https://')) {
                    const img = document.createElement('img');
                    img.className = 'channel-logo';
                    img.src = channel.logo;
                    img.alt = '';
                    img.onerror = () => img.remove();
                    li.appendChild(img);
                }

                const details = document.createElement('div');
                details.className = 'channel-details';

                const nameDiv = document.createElement('div');
                nameDiv.className = 'channel-name';
                nameDiv.textContent = channel.name;

                const groupDiv = document.createElement('div');
                groupDiv.className = 'channel-group';
                groupDiv.textContent = `${channel.group} • ${channel.source || '기본'}`;

                details.appendChild(nameDiv);
                details.appendChild(groupDiv);

                const epgInfo = getEpgInfo(channel);
                epgKeys.push(epgKeyOf(epgInfo));
                if (epgInfo && epgInfo.now) {
                    const timeFormat = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
                    const epgDiv = document.createElement('div');
                    epgDiv.className = 'channel-epg-now';
                    epgDiv.textContent = `▶ ${epgInfo.now.title} (${timeFormat(epgInfo.now.start)}~)`;
                    details.appendChild(epgDiv);
                }

                li.appendChild(details);
                li.appendChild(favBtn);
                li.onclick = () => {
                    playChannel(channel);
                    // 좁은 화면에서는 목록이 영상을 덮고 있으므로 고르면 바로 비켜 준다.
                    if (container.classList.contains('m3u-compact')) {
                        clearIdleHideTimer();
                        container.classList.add('sidebar-collapsed');
                    }
                };
                channelList.appendChild(li);
            });
            renderedEpgKey = epgKeys.join('|');
        }

        function resolutionLabel(height) {
            if (!height) return null;
            if (height >= 2160) return '4K';
            if (height >= 1080) return 'FHD';
            if (height >= 720) return 'HD';
            if (height >= 480) return 'SD';
            return `${height}p`;
        }

        function updateResolutionBadge(height) {
            if (!currentResolutionBadge) return;
            const label = resolutionLabel(height);
            if (label) {
                currentResolutionBadge.textContent = label;
                currentResolutionBadge.style.display = 'inline-block';
            } else {
                currentResolutionBadge.style.display = 'none';
            }
        }

        // 매니페스트에 RESOLUTION 속성이 없는 단일 화질 스트림 등, hls.js의
        // LEVEL_SWITCHED만으로는 해상도를 못 잡는 경우가 있다. 실제 디코딩된
        // 프레임 크기가 바뀔 때 브라우저가 쏘는 네이티브 'resize' 이벤트를
        // 보조 수단으로 쓰면 재생 방식(hls.js/네이티브)과 무관하게 항상 동작한다.
        // videoElement는 채널 전환 시에는 재사용되는 고정 요소지만, 최종 실패 후에는
        // recreateVideoElement()로 교체될 수 있다 — 리스너 등록은 bindVideoElementListeners()가
        // 초기 1회 + 교체 시마다 담당한다(여기서 개별로 등록하면 교체 후 리스너가 안 붙는다).
        function handleVideoResize() {
            if (currentChannel) updateResolutionBadge(videoElement.videoHeight);
        }

        function updateCurrentEpgDisplay(channel) {
            const epgInfo = getEpgInfo(channel);
            if (!currentEpgInfo) return;

            currentEpgInfo.textContent = '';
            const timeFormat = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

            if (epgInfo && epgInfo.now) {
                const nowDiv = document.createElement('div');
                nowDiv.className = 'epg-now';
                const strong = document.createElement('strong');
                strong.textContent = '현재 방송:';
                nowDiv.append(strong, ` ${epgInfo.now.title} (${timeFormat(epgInfo.now.start)} ~ ${timeFormat(epgInfo.now.stop)})`);
                currentEpgInfo.appendChild(nowDiv);

                if (epgInfo.next) {
                    const nextDiv = document.createElement('div');
                    nextDiv.className = 'epg-next';
                    const label = document.createElement('span');
                    label.className = 'epg-next-label';
                    label.textContent = '다음 방송:';
                    nextDiv.append(label, ` ${epgInfo.next.title} (${timeFormat(epgInfo.next.start)}~)`);
                    currentEpgInfo.appendChild(nextDiv);
                }
            } else {
                currentEpgInfo.textContent = '편성 정보 없음';
            }
        }

        function isFragOrKeyError(details) {
            return [
                Hls.ErrorDetails.FRAG_LOAD_ERROR,
                Hls.ErrorDetails.FRAG_LOAD_TIMEOUT,
                Hls.ErrorDetails.KEY_LOAD_ERROR,
                Hls.ErrorDetails.KEY_LOAD_TIMEOUT,
            ].includes(details);
        }

        function getHlsConfig(mode) {
            const baseConfig = {
                enableWorker: true,
                liveDurationInfinity: true,
                levelLoadingTimeOut: 12000,
                levelLoadingMaxRetry: 5,
                fragLoadingTimeOut: 18000,
                fragLoadingMaxRetry: 6,
            };

            if (mode === 'smooth') {
                return {
                    ...baseConfig,
                    lowLatencyMode: true,
                    backBufferLength: 20,
                    maxBufferLength: 30,
                    maxMaxBufferLength: 60,
                    liveSyncDurationCount: 3,
                    liveMaxLatencyDurationCount: 8,
                    maxBufferHole: 0.5,
                    nudgeOffset: 0.1,
                    nudgeMaxRetry: 5,
                };
            } else if (mode === 'low_latency') {
                return {
                    ...baseConfig,
                    lowLatencyMode: true,
                    backBufferLength: 10,
                    maxBufferLength: 12,
                    maxMaxBufferLength: 24,
                    liveSyncDurationCount: 2,
                    liveMaxLatencyDurationCount: 5,
                    maxBufferHole: 0.3,
                    nudgeMaxRetry: 4,
                };
            } else {
                return {
                    ...baseConfig,
                    lowLatencyMode: true,
                    backBufferLength: 15,
                    maxBufferLength: 20,
                    maxMaxBufferLength: 40,
                    liveSyncDurationCount: 3,
                    liveMaxLatencyDurationCount: 6,
                    maxBufferHole: 0.4,
                    nudgeMaxRetry: 5,
                };
            }
        }

        // 재생 실패가 확정됐을 때의 안내와 재연결 버튼. 버튼은 안내 문구 안에 넣어 두면
        // 다른 안내로 바뀔 때(textContent 교체) 함께 사라진다.
        function showPlaybackFailure(channel) {
            if (!videoOverlayMsg) return;
            videoOverlayMsg.textContent = `${channel.name} 채널을 재생할 수 없습니다. 방송이 종료됐거나 연결이 막힌 채널입니다.`;
            const btnReconnect = document.createElement('button');
            btnReconnect.type = 'button';
            btnReconnect.className = 'm3u-btn m3u-btn-primary m3u-btn-reconnect';
            btnReconnect.textContent = '재연결';
            btnReconnect.onclick = () => playChannel(channel);
            videoOverlayMsg.appendChild(btnReconnect);
            videoOverlayMsg.style.display = 'block';
        }

        async function playChannel(channel) {
            if (!isElementVisible(container) && !isPipActive()) return;

            // 직전 채널이 최종 실패(프록시까지 실패)했던 경우, 그 실패 처리 코드가 세워둔
            // videoNeedsRecreate 플래그를 여기서 — 이번 채널의 그 어떤 재생 시도보다도 먼저 —
            // 동기적으로 처리한다. 순서를 여기서 강제해서 "실패 처리 중 비동기로 교체하다가
            // 그 사이 다음 채널이 낡은 엘리먼트를 먼저 잡아버리는" 레이스가 생기지 않는다.
            if (videoNeedsRecreate) {
                videoNeedsRecreate = false;
                recreateVideoElement();
            }

            currentChannel = channel;
            // 채널을 빠르게 연달아 전환할 때, 이전 채널에서 파생된 낡은 비동기 콜백(프록시
            // 재시도 등)이 새로 시작된 이번 채널의 상태를 잘못 건드리지 않도록 이번 재생
            // 시도만의 고유 토큰을 발급한다. 아래 각 콜백은 currentChannel 비교 대신(또는
            // 함께) 이 토큰이 여전히 최신인지로 낡은 시도 여부를 판별한다.
            const myToken = ++playToken;
            window.__ALIVE_CACHE__.lastChannel = channel;
            localStorage.setItem(LS.lastUrl, channel.url);

            if (currentChannelName) currentChannelName.textContent = channel.name;
            if (currentChannelGroup) currentChannelGroup.textContent = `그룹: ${channel.group} (${channel.source || '기본'})`;
            if (videoOverlayMsg) {
                videoOverlayMsg.textContent = `${channel.name} 연결 중...`;
                videoOverlayMsg.style.display = 'block';
            }

            updateFavButtons();
            updateCurrentEpgDisplay(channel);
            renderChannelList();

            if (playingOverlayHandler && playingOverlayElement) {
                playingOverlayElement.removeEventListener('playing', playingOverlayHandler);
                playingOverlayHandler = null;
                playingOverlayElement = null;
            }

            // ── 재생 경로 ──────────────────────────────────────────────
            // 시도할 경로를 순서대로 담아 두고, 하나가 실패하면 다음으로 넘어간다.
            // 남은 경로가 없으면 실패를 확정해 안내와 재연결 버튼을 보여준다.
            // - always: 서버 경유만 / off: 직접만
            // - auto: 직접 → 서버 경유. CORS를 여는 CDN이면 직접이 더 빠르고 안정적이다.
            //   최근 이 업스트림이 서버 경유로만 됐다고 학습돼 있으면 순서를 뒤집어
            //   헛된 직접 시도를 건너뛰되, 서버 경유가 고장 나면 직접으로 돌아온다.
            const proxyMode = getStreamProxyMode();
            let pendingRoutes;
            if (proxyMode === 'always') pendingRoutes = ['proxy'];
            else if (proxyMode === 'off') pendingRoutes = ['direct'];
            else pendingRoutes = shouldTryProxyFirst(channel.url) ? ['proxy', 'direct'] : ['direct', 'proxy'];

            const failedRoutes = [];
            let currentRoute = null;
            let hasPlayed = false;    // 이번 시도에서 한 번이라도 화면이 나왔는지
            let directPlayed = false; // 그중 직접 경로로 나온 적이 있는지
            let recoveryCount = 0;    // 진행 없이 연속으로 복구를 시도한 횟수
            let troubleSince = 0;     // 그 첫 복구를 시도한 시각

            const hideConnectingOverlay = () => {
                playingOverlayHandler = null;
                playingOverlayElement = null;
                if (myToken !== playToken) return;
                hasPlayed = true;
                if (currentRoute === 'direct') {
                    directPlayed = true;
                    if (failedRoutes.includes('proxy')) forgetHostNeedsProxy(channel.url);
                } else if (!directPlayed) {
                    // 직접으로는 안 되고 서버 경유로만 나오는 채널: 도중에 끊겨도 직접
                    // 경로로 보내지 않고, 다음부터 바로 서버 경유로 시작하도록 기억한다.
                    pendingRoutes = [];
                    if (failedRoutes.includes('direct')) markHostNeedsProxy(channel.url);
                }
                if (videoOverlayMsg && videoOverlayMsg.style.display !== 'none') {
                    videoOverlayMsg.style.display = 'none';
                }
                if (channelHealth[channel.url] !== 'online') {
                    channelHealth[channel.url] = 'online';
                    window.__ALIVE_CACHE__.channelHealth = channelHealth;
                    renderChannelList();
                }
            };
            function waitForPlaying() {
                if (playingOverlayHandler) return;
                playingOverlayHandler = hideConnectingOverlay;
                playingOverlayElement = videoElement;
                videoElement.addEventListener('playing', hideConnectingOverlay, { once: true });
            }
            waitForPlaying();

            // 보던 방송을 처음부터 다시 여는 동안에는 화면이 비므로 상태를 알려 준다.
            function showReconnecting() {
                if (!hasPlayed) return;
                waitForPlaying();
                if (videoOverlayMsg) {
                    videoOverlayMsg.textContent = `${channel.name} 연결이 끊겨 다시 연결 중...`;
                    videoOverlayMsg.style.display = 'block';
                }
            }

            // 버그1 수정: fatal이 아닌 에러(버퍼 스톨 등)도 완전히 무시하지 않도록 최근 발생 시각을 추적한다.
            let nonFatalStallTimestamps = [];
            // 매니페스트를 한 번이라도 읽었는지. 읽기 전의 fatal 에러는 startLoad()로
            // 되살릴 수 없어(hls.js가 불러올 대상이 없음) 바로 다음 경로로 넘긴다.
            let manifestParsed = false;
            // 매니페스트는 열리는데 세그먼트나 복호화 키만 막힌 경로를 가려내기 위한 값.
            // hls.js는 이 에러를 다른 조각으로 넘어가며 계속 non-fatal로만 알린다.
            let fragLoaded = false;
            let fragFailCount = 0;

            function failPlayback(reason) {
                if (myToken !== playToken) return;
                console.error(`[ALIVE] ${channel.name} 재생 실패 확정:`, reason);
                playToken += 1; // 이 시도에서 파생된 콜백을 모두 무효화
                stopPlayback();
                // 브라우저에 따라 디코더가 복구되지 않는 경우가 있으니 다음 재생은
                // 새 <video> 노드로 시작한다.
                videoNeedsRecreate = true;
                channelHealth[channel.url] = 'offline';
                window.__ALIVE_CACHE__.channelHealth = channelHealth;
                renderChannelList();
                showPlaybackFailure(channel);
            }

            async function startNextRoute(reason) {
                if (myToken !== playToken) return;
                if (currentRoute) failedRoutes.push(currentRoute);
                const nextRoute = pendingRoutes.shift();
                if (!nextRoute) {
                    failPlayback(reason);
                    return;
                }
                if (currentRoute) {
                    console.warn(`[ALIVE] ${currentRoute === 'proxy' ? '서버 경유' : '직접'} 재생 실패(${reason}), ${nextRoute === 'proxy' ? '서버 경유로' : '직접 재생으로'} 전환...`);
                }
                // 직접으로 잘 나오던 방송이면, 서버 경유가 안 될 때 돌아올 수 있게 남겨 둔다.
                if (currentRoute === 'direct' && directPlayed && failedRoutes.length === 1) {
                    pendingRoutes.push('direct');
                }
                currentRoute = nextRoute;
                recoveryCount = 0;
                troubleSince = 0;
                showReconnecting();
                // 전환을 기다리는 동안 이전 경로의 에러가 또 들어와 경로를 두 번 넘기지
                // 않도록 먼저 완전히 멈춘다.
                stopPlayback();

                if (nextRoute === 'direct') {
                    startHlsPlayback(channel.url);
                    return;
                }

                let proxiedUrl = null;
                try {
                    proxiedUrl = await resolveStreamUrl(channel.url);
                } catch (e) {
                    console.warn('[ALIVE] 서버 경유 주소를 만들지 못했습니다:', e);
                }
                if (myToken !== playToken) return;
                if (!isElementVisible(container) && !isPipActive()) return;
                // 미등록 도메인이면 원본 주소가 그대로 돌아온다. 직접 재생이 이미 실패했다면
                // 같은 주소이므로 서버 경유로 치지 않고 다음 경로로 넘긴다.
                const sameAsDirect = proxiedUrl === unwrapProxyUrl(channel.url);
                if (!proxiedUrl || (sameAsDirect && failedRoutes.includes('direct'))) {
                    startNextRoute('서버 경유 불가');
                    return;
                }
                startHlsPlayback(proxiedUrl);
            }

            // 같은 경로에서 복구를 시도하되, 진행 없이 되풀이되면 다음 경로로 넘긴다.
            // 처음부터 안 나오는 경로는 한 번만 더 해 보고, 잘 나오던 방송은 방송 서버가
            // 잠깐 끊겼을 가능성이 크므로 시간을 두고 기다려 준다.
            function recoverOrMoveOn(reason, recover) {
                const now = Date.now();
                if (!troubleSince) troubleSince = now;
                recoveryCount += 1;
                const patienceMs = pendingRoutes.length > 0 ? 10000 : 20000;
                const giveUp = hasPlayed ? (now - troubleSince > patienceMs) : (recoveryCount > 1);
                if (giveUp) {
                    startNextRoute(reason);
                    return;
                }
                const target = hls;
                setTimeout(() => {
                    if (myToken !== playToken || hls !== target) return;
                    recover();
                }, Math.min((recoveryCount - 1) * 2000, 6000));
            }

            // 버그2 수정: hls.js가 에러를 아예 내지 않는 "무음 정지"를 잡아내기 위한 워치독.
            // 재생 중(paused 아님)인데 videoElement.currentTime이 일정 시간 이상 전혀 진행되지
            // 않으면, 에러 이벤트 유무와 무관하게 강제로 복구를 시도한다.
            function startPlaybackWatchdog(streamUrl) {
                if (playbackWatchdogTimer) {
                    clearInterval(playbackWatchdogTimer);
                }

                const STALL_THRESHOLD_MS = 15000; // 이 시간 동안 진행이 없으면 무음 정지로 간주
                const CHECK_INTERVAL_MS = 3000;
                let lastCurrentTime = -1;
                let lastProgressAt = Date.now();
                let progressTicks = 0;

                playbackWatchdogTimer = setInterval(() => {
                    if (myToken !== playToken) {
                        clearInterval(playbackWatchdogTimer);
                        playbackWatchdogTimer = null;
                        return;
                    }
                    if (!(isElementVisible(container) || isPipActive())) return;
                    if (!videoElement || videoElement.paused || videoElement.ended) return;

                    const nowCurrentTime = videoElement.currentTime;
                    if (nowCurrentTime !== lastCurrentTime) {
                        lastCurrentTime = nowCurrentTime;
                        lastProgressAt = Date.now();
                        progressTicks += 1;
                        if (progressTicks >= 3) { // 안정적으로 다시 나오고 있음
                            recoveryCount = 0;
                            troubleSince = 0;
                        }
                        return;
                    }
                    progressTicks = 0;

                    const stalledFor = Date.now() - lastProgressAt;
                    if (stalledFor >= STALL_THRESHOLD_MS) {
                        console.warn(`[ALIVE] 워치독: 에러 없이 ${Math.round(stalledFor / 1000)}초간 재생 진행 없음, 강제 복구 시도...`);
                        lastProgressAt = Date.now(); // 매 체크마다 반복 트리거되지 않도록 기준 시각 갱신

                        // 화면이 한 번도 안 나왔고 다른 경로가 남아 있으면, hls.js 내부 복구로는
                        // 못 푸는 CORS성 무음 정지일 가능성이 높으니 바로 넘어간다.
                        if (!hasPlayed && pendingRoutes.length > 0) {
                            startNextRoute('재생 진행 없음');
                            return;
                        }

                        recoverOrMoveOn('재생 진행 없음', () => {
                            if (hls) {
                                try {
                                    hls.recoverMediaError();
                                } catch (e) {}
                                hls.startLoad();
                            } else {
                                startHlsPlayback(streamUrl);
                            }
                        });
                    }
                }, CHECK_INTERVAL_MS);
            }

            function startHlsPlayback(streamUrl) {
                manifestParsed = false;
                fragLoaded = false;
                fragFailCount = 0;

                if (window.Hls && Hls.isSupported()) {
                    stopPlayback();

                    const playbackMode = localStorage.getItem(LS.playbackMode) || 'smooth';
                    const hlsConfig = getHlsConfig(playbackMode);
                    // 다른 경로가 남아 있거나 바깥에서 재연결을 되풀이하는 중이면 막힌 서버를
                    // 오래 붙잡지 않는다. 무응답은 한 번에 12초씩 걸리므로 재시도를 더 줄인다.
                    const quickGiveUp = pendingRoutes.length > 0 || hasPlayed;
                    hlsConfig.manifestLoadPolicy = {
                        default: {
                            maxTimeToFirstByteMs: 12000,
                            maxLoadTimeMs: 12000,
                            timeoutRetry: { maxNumRetry: quickGiveUp ? 0 : 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
                            errorRetry: { maxNumRetry: quickGiveUp ? 2 : 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
                        },
                    };

                    hls = new Hls(hlsConfig);
                    hls.loadSource(streamUrl);
                    hls.attachMedia(videoElement);
                    nonFatalStallTimestamps = [];
                    startPlaybackWatchdog(streamUrl);

                    hls.on(Hls.Events.FRAG_LOADED, () => {
                        fragLoaded = true;
                        fragFailCount = 0;
                    });

                    hls.on(Hls.Events.MANIFEST_PARSED, () => {
                        manifestParsed = true;
                        if (isElementVisible(container) || isPipActive()) {
                            videoElement.play().catch(() => {});
                        } else {
                            stopPlayback();
                        }
                    });

                    hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
                        if (myToken !== playToken) return;
                        const level = hls.levels && hls.levels[data.level];
                        updateResolutionBadge(level ? level.height : null);
                    });

                    hls.on(Hls.Events.ERROR, (event, data) => {
                        if (myToken !== playToken) return;
                        if (!(isElementVisible(container) || isPipActive())) return;

                        if (!data.fatal) {
                            // 버그1 수정: 예전엔 여기서 그냥 무시했다. hls.js는 버퍼 스톨을 처음엔
                            // fatal:false로 알리고 스스로 복구를 시도하는데, 그 내부 복구가 실패하면
                            // 아무 로그도 없이 멈춘 채로 남는다. 최소한 로그를 남기고, 짧은 시간 안에
                            // 반복되면(내부 복구가 안 먹히고 있다는 뜻) 명시적으로 복구를 강제한다.
                            console.warn('[ALIVE] non-fatal 오류 감지:', data.type, data.details);

                            // 조각을 하나도 못 받은 채 실패만 이어지면 이 경로는 막힌 것이다
                            // (티빙 등 다단계 CDN에서 흔함). 받던 중의 일시적 실패는 라이브
                            // 윈도우 밖으로 밀려난 경우도 있으니 hls.js 복구와 워치독에 맡긴다.
                            // 마지막 경로에서는 성급히 포기하지 않도록 더 지켜본다.
                            if (isFragOrKeyError(data.details) && !fragLoaded) {
                                fragFailCount += 1;
                                if (fragFailCount >= (pendingRoutes.length > 0 ? 3 : 10)) {
                                    startNextRoute(data.details);
                                    return;
                                }
                            }

                            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                                const now = Date.now();
                                nonFatalStallTimestamps.push(now);
                                nonFatalStallTimestamps = nonFatalStallTimestamps.filter((t) => now - t <= 20000);
                                if (nonFatalStallTimestamps.length >= 3) {
                                    console.warn('[ALIVE] 짧은 시간 내 버퍼 스톨 반복 발생, 미디어 복구 강제 실행...');
                                    nonFatalStallTimestamps = [];
                                    try {
                                        hls.recoverMediaError();
                                    } catch (e) {}
                                }
                            }
                            return;
                        }

                        if (!manifestParsed) {
                            if (hasPlayed && pendingRoutes.length === 0) {
                                // 보던 방송을 마지막 경로로 다시 여는 중이면 서버가 돌아올 시간을 준다.
                                recoverOrMoveOn(data.details, () => startHlsPlayback(streamUrl));
                            } else {
                                startNextRoute(data.details);
                            }
                            return;
                        }

                        // 화면이 나오기 전의 레벨(플레이리스트) 실패는 접속이 막혔다는 강한
                        // 신호다. 조각·키는 하나도 못 받았을 때만 막힌 것으로 본다.
                        const isLevelError = data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR ||
                            data.details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT;
                        const isBlockedFrag = isFragOrKeyError(data.details) && !fragLoaded;
                        if (!hasPlayed && (isLevelError || isBlockedFrag) && pendingRoutes.length > 0) {
                            startNextRoute(data.details);
                            return;
                        }

                        switch (data.type) {
                            case Hls.ErrorTypes.NETWORK_ERROR:
                                console.warn('[ALIVE] 네트워크 지연 감지, 스트림 재연결...');
                                recoverOrMoveOn(data.details, () => hls.startLoad());
                                break;
                            case Hls.ErrorTypes.MEDIA_ERROR:
                                console.warn('[ALIVE] 미디어 버퍼 스톨 복구 시도...');
                                recoverOrMoveOn(data.details, () => hls.recoverMediaError());
                                break;
                            default:
                                startNextRoute(data.details);
                                break;
                        }
                    });
                } else if (videoElement.canPlayType('application/vnd.apple.mpegurl')) {
                    // 네이티브(Safari) 경로는 hls.js의 ERROR 이벤트가 없어서, 이전엔 원본이
                    // 막혀도 워치독(최소 15초)이 감지할 때까지 기다려야 했다. video 엘리먼트
                    // 자체의 'error' 이벤트로 즉시 반응해서, hls.js 경로와 동일하게 첫 실패
                    // 시 바로 프록시로 전환하도록 한다. (이전 채널의 리스너가 남지 않도록
                    // startHlsPlayback 진입 시 및 stopPlayback()에서 항상 먼저 정리한다.)
                    if (nativeVideoErrorHandler) {
                        videoElement.removeEventListener('error', nativeVideoErrorHandler);
                        nativeVideoErrorHandler = null;
                    }

                    nativeVideoErrorHandler = () => {
                        if (myToken !== playToken) return;
                        if (!(isElementVisible(container) || isPipActive())) return;
                        console.warn('[ALIVE] 네이티브 재생 오류 감지:', videoElement.error);

                        if (hasPlayed) {
                            recoverOrMoveOn('네이티브 재생 오류', () => {
                                showReconnecting();
                                startHlsPlayback(streamUrl);
                            });
                        } else {
                            startNextRoute('네이티브 재생 오류');
                        }
                    };
                    videoElement.addEventListener('error', nativeVideoErrorHandler);

                    videoElement.src = streamUrl;
                    startPlaybackWatchdog(streamUrl);
                    videoElement.addEventListener('loadedmetadata', () => {
                        if (myToken !== playToken) return;
                        if (isElementVisible(container) || isPipActive()) {
                            videoElement.play().catch(() => {});
                        } else {
                            stopPlayback();
                        }
                        updateResolutionBadge(videoElement.videoHeight);
                    }, { once: true });
                } else {
                    failPlayback('HLS를 지원하지 않는 브라우저');
                }
            }

            updateResolutionBadge(null);

            startNextRoute();
        }

        function moveToAdjacentChannel(direction) {
            if (!currentChannel || filteredChannels.length === 0) return;
            const curIndex = filteredChannels.findIndex(c => c.url === currentChannel.url);
            if (curIndex === -1) return;
            const nextIndex = (curIndex + direction + filteredChannels.length) % filteredChannels.length;
            playChannel(filteredChannels[nextIndex]);
        }

        if (btnPrevChannel) {
            btnPrevChannel.onclick = () => moveToAdjacentChannel(-1);
        }
        if (btnNextChannel) {
            btnNextChannel.onclick = () => moveToAdjacentChannel(1);
        }

        // VLC/Kodi/TiviMate 등 외부 플레이어는 브라우저 CORS 규칙을 안 타므로,
        // 우리 프록시를 거칠 필요 없이 진짜 원본 스트림 URL을 그대로 넣어주면 된다.
        // (이미 프록시로 감싸진 링크라면 unwrapProxyUrl로 진짜 원본만 뽑아낸다.)
        //
        // 앱마다 다른 딥링크(vlc://, intent:// 등)를 직접 만드는 대신, 아주 작은
        // .m3u8 재생목록 파일을 그 자리에서 만들어 다운로드시킨다. .m3u8/.m3u
        // 파일을 열 때 "연결 프로그램 선택"(+ 항상 이 앱으로 열기) 창을 띄우는
        // 것은 OS/브라우저가 이미 기본 제공하는 기능이라, 우리는 파일만 만들면
        // 그 다음은 전부 OS가 처리한다. VLC/Kodi는 물론, TiviMate 등 M3U를
        // 받아들이는 대부분의 플레이어가 이 방식으로 선택지에 뜰 가능성이 높다.
        if (btnOpenExternal) {
            btnOpenExternal.onclick = () => {
                if (!currentChannel) return;
                const realUrl = unwrapProxyUrl(currentChannel.url);
                const playlistText = `#EXTM3U\n#EXTINF:-1,${currentChannel.name}\n${realUrl}\n`;
                const blob = new Blob([playlistText], { type: 'application/vnd.apple.mpegurl' });
                const blobUrl = URL.createObjectURL(blob);

                const safeFileName = (currentChannel.name || 'channel')
                    .replace(/[\\/:*?"<>|]/g, '_')
                    .slice(0, 60);

                const a = document.createElement('a');
                a.href = blobUrl;
                a.download = `${safeFileName}.m3u8`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);

                // 다운로드가 비동기로 처리되는 브라우저를 고려해 약간의 지연 후 해제
                setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
            };
        }

        groupSelect.onchange = applyFilter;
        if (sourceSelect) {
            sourceSelect.onchange = () => {
                if (groupSelect) groupSelect.value = 'ALL';
                updateFilterSelects();
                applyFilter();
            };
        }
        searchInput.oninput = applyFilter;

        function showLoading(isLoading) {
            if (loadingSpinner) loadingSpinner.style.display = isLoading ? 'inline' : 'none';
        }

        function applyServerConfigToLocalStorage(config) {
            if (Array.isArray(config.sources)) {
                localStorage.setItem(LS.sources, JSON.stringify(config.sources));
            }
            if (typeof config.epgUrl1 === 'string') localStorage.setItem(LS.epgUrl1, config.epgUrl1);
            if (typeof config.epgUrl2 === 'string') localStorage.setItem(LS.epgUrl2, config.epgUrl2);
            if (config.epgInterval !== undefined && config.epgInterval !== null) {
                localStorage.setItem(LS.epgInterval, String(config.epgInterval));
            }
            if (typeof config.playbackMode === 'string') localStorage.setItem(LS.playbackMode, config.playbackMode);
            if (typeof config.autoResume === 'boolean') {
                localStorage.setItem(LS.autoResume, config.autoResume ? 'true' : 'false');
            }
            if (config.streamProxyMode === 'auto' || config.streamProxyMode === 'always' || config.streamProxyMode === 'off') {
                localStorage.setItem(LS.streamProxyMode, config.streamProxyMode);
            }
        }

        (async () => {
            const serverConfig = await loadConfigFromServer();
            if (serverConfig) {
                applyServerConfigToLocalStorage(serverConfig);
            }
            loadFavorites();
            refreshAllSources(false);
        })();
        detectAdminAccess(); // 결과가 오는 대로 비동기로 버튼 상태를 갱신 (초기 로딩을 막지 않음)
    }

    ensureHlsLoaded(initM3UPlayer);
})();