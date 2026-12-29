(function () {
    'use strict';

    const ROLE_ORDER = {
      '회장': 1,
      '부회장': 2,
      '총무': 3,
      '회계': 4,
      '서기': 5,
      '임원': 6,
      '일반회원': 99,
    };

    const state = {
      meta: null,
      members: [],
      memberSnapshots: [],
      selectedSnapshotId: 'CURRENT',
      meetings: [],
      attendance: [],
      plans: [],
      budgets: [],
      currentTab: 'home',
      planViewMode: 'list',
      calYear: 2027,
      calMonth: 1, // 1..12
      photoCache: {}, // fileId -> { dataUrl, driveUrl, name }
      // Active modal draft states
      activeMeetingPhotos: [],
      activeAttendanceMap: {}, // memberId -> '출석' | '결석'
      activeBudgetPhotos: [],
      snowOn: true,
      ocrRows: [],
      ocrRawText: '',
      ocrMode: 'add', // 'add' | 'replace'
      ocrSettings: { hasGeminiKey: false, hasDriveService: true },
      // AI meeting audio draft state (supports multiple clips/files)
      meetingAudios: [], // [{ id, base64Data, mimeType, name, byteSize, objectUrl }]
      mediaRecorder: null,
      recordingChunks: [],
      recordingTimerId: null,
      recordingSeconds: 0,
      lastAiMentionedIds: [],
      lastAiBudgetNotes: [],
      planOcrRows: [],
      planOcrRawText: '',
      activePrintPayload: null,
      attBookSort: 'asc', // 'asc' | 'desc'
      attBookMemberSort: 'age', // 'age' | 'role' | 'name'
      devRequests: [],
      devCategory: '화면·글씨',
      dirtyModals: {},
      lastDeleted: null, // { type: 'member'|'meeting'|'plan'|'budget', label, data, attendance }
      kakaoPasteMode: 'attendance', // 'attendance' | 'members'
      notice: null,
    };
    const attBookSaveTimers = {};
    const PREF_KEYS = {
      FONT: 'hanna_2027_font_size',
      THEME: 'hanna_2027_theme',
      MEETING_DRAFT: 'hanna_2027_meeting_draft',
      TODO_DONE: 'hanna_2027_todo_done',
      READ_NOTICE_ID: 'hanna_2027_read_notice_id',
      DATA_CACHE: 'hanna_2027_data_cache',
    };

    function $(id) {
      return document.getElementById(id);
    }

    function esc(str) {
      return String(str === null || str === undefined ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbxFnudk38wRe_n4puxHJYIVgNDZYOf8h1mCj0oRPGmU6oiVcLrMEd4E-1XIN2tbAFlA/exec';

    const STORAGE_KEYS = {
      API_URL: 'hanna_2027_api_url',
      TOKEN: 'hanna_2027_session_token',
    };

    let deferredInstallPrompt = null;

    function isGasEnv() {
      return typeof google !== 'undefined' && Boolean(google.script && google.script.run);
    }

    function getApiUrl() {
      try {
        return localStorage.getItem(STORAGE_KEYS.API_URL) || DEFAULT_API_URL || '';
      } catch (e) {
        return DEFAULT_API_URL || '';
      }
    }

    function setApiUrl(url) {
      try {
        if (url) localStorage.setItem(STORAGE_KEYS.API_URL, url.trim());
        else localStorage.removeItem(STORAGE_KEYS.API_URL);
      } catch (e) {}
    }

    function getSessionToken() {
      try { return localStorage.getItem(STORAGE_KEYS.TOKEN) || ''; } catch (e) { return ''; }
    }

    function setSessionToken(tok) {
      try {
        if (tok) localStorage.setItem(STORAGE_KEYS.TOKEN, tok);
        else localStorage.removeItem(STORAGE_KEYS.TOKEN);
      } catch (e) {}
    }

    function captureApiParamFromUrl() {
      if (isGasEnv()) return;
      try {
        const params = new URLSearchParams(window.location.search);
        const apiParam = (params.get('api') || '').trim();
        if (apiParam && /^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec/.test(apiParam)) {
          setApiUrl(apiParam);
          params.delete('api');
          const nextSearch = params.toString();
          const cleanUrl = window.location.pathname + (nextSearch ? '?' + nextSearch : '') + window.location.hash;
          window.history.replaceState({}, document.title, cleanUrl);
        }
      } catch (e) {}
    }

    function rawRpc(action, args, token) {
      return new Promise(function (resolve, reject) {
        if (isGasEnv()) {
          google.script.run
            .withSuccessHandler(function (resp) {
              if (resp && resp.ok === false) {
                const err = new Error(resp.error || '요청을 처리하지 못했습니다.');
                err.code = resp.code || '';
                reject(err);
              } else {
                resolve(resp && Object.prototype.hasOwnProperty.call(resp, 'result') ? resp.result : resp);
              }
            })
            .withFailureHandler(function (err) {
              reject(err instanceof Error ? err : new Error(String(err && err.message ? err.message : err)));
            })
            .rpc(action, args || [], token || '');
          return;
        }

        const apiUrl = getApiUrl();
        if (!apiUrl) {
          const err = new Error('구글 스크립트 연결 주소가 필요합니다.');
          err.code = 'NO_API_URL';
          reject(err);
          return;
        }

        const LONG_ACTIONS = {
          generateMeetingMinutes: true,
          extractMembersFromPhoto: true,
          extractPlansFromPhoto: true,
          exportDocumentPdf: true,
          polishDevPrompt: true,
          backupAllDataToDrive: true,
        };
        const timeoutMs = LONG_ACTIONS[action] ? 95000 : 28000;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timerId = controller
          ? setTimeout(function () { controller.abort(); }, timeoutMs)
          : null;

        fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: action, args: args || [], token: token || '' }),
          redirect: 'follow',
          signal: controller ? controller.signal : undefined,
        })
          .then(function (r) { return r.json(); })
          .then(function (resp) {
            if (!resp || resp.ok === false) {
              const err = new Error((resp && resp.error) || '서버 요청에 실패했습니다.');
              err.code = (resp && resp.code) || '';
              reject(err);
              return;
            }
            resolve(resp.result);
          })
          .catch(function (fetchErr) {
            if (fetchErr && fetchErr.name === 'AbortError') {
              const tErr = new Error('응답이 지연되고 있어요. 인터넷 상태를 확인 후 다시 눌러주세요.');
              tErr.code = 'TIMEOUT';
              reject(tErr);
              return;
            }
            const netErr = new Error('서버 연결을 확인해 주세요. (' + (fetchErr.message || fetchErr) + ')');
            netErr.code = 'NETWORK';
            reject(netErr);
          })
          .finally(function () {
            if (timerId) clearTimeout(timerId);
          });
      });
    }

    function gasCall(fnName) {
      const args = Array.prototype.slice.call(arguments, 1);
      return rawRpc(fnName, args, getSessionToken()).catch(function (err) {
        if (err && (err.code === 'AUTH_REQUIRED' || err.code === 'AUTH_NOT_SET')) {
          setSessionToken('');
          try { localStorage.removeItem(PREF_KEYS.DATA_CACHE); } catch (e) {}
          showAuthScreen(err.code === 'AUTH_NOT_SET' ? 'setup' : 'login', err.message);
        }
        throw err;
      });
    }

    function isInAppBrowser() {
      return /KAKAOTALK|NAVER|Instagram|FBAN|FBAV|Line\//i.test(navigator.userAgent || '');
    }

    function showAuthScreen(mode, errMsg) {
      const overlay = $('authOverlay');
      const sub = $('authSubtitle');
      const errBox = $('authErrorMsg');
      $('authApiSection').style.display = mode === 'api' ? 'block' : 'none';
      $('authSetupSection').style.display = mode === 'setup' ? 'block' : 'none';
      $('authLoginSection').style.display = mode === 'login' ? 'block' : 'none';
      $('authResetApiBtn').style.display = !isGasEnv() && mode !== 'api' ? 'inline-flex' : 'none';

      if (mode === 'api') {
        sub.textContent = '구글 스크립트 웹앱 주소를 한 번만 연결해 주세요.';
        $('authApiUrlInput').value = getApiUrl();
      } else if (mode === 'setup') {
        sub.textContent = '처음 시작하시네요! 앞으로 사용할 앱 비밀번호를 만들어 주세요.';
        $('authNewPassInput').value = '';
        $('authNewPassConfirm').value = '';
      } else {
        sub.textContent = isInAppBrowser()
          ? '카톡 안에서는 아이콘 설치가 안 돼요. ⋮ 메뉴 → 「다른 브라우저로 열기」 후 설치해 주세요!'
          : '안전한 보관을 위해 비밀번호로 잠겨 있습니다.';
        $('authLoginPassInput').value = '';
      }

      if (errMsg) {
        errBox.textContent = errMsg;
        errBox.style.display = 'block';
      } else {
        errBox.style.display = 'none';
      }
      setLoading(false);
      overlay.style.display = 'flex';
    }

    function hideAuthScreen() {
      $('authOverlay').style.display = 'none';
      $('authErrorMsg').style.display = 'none';
    }

    async function bootstrapApp() {
      captureApiParamFromUrl();

      if (!isGasEnv() && !getApiUrl()) {
        showAuthScreen('api', '');
        return;
      }

      setLoading(true, '연결 상태를 확인하고 있습니다...');
      try {
        const tok = getSessionToken();
        const status = await rawRpc('ping', [], tok);
        if (!status || !status.hasPasscode) {
          showAuthScreen('setup', '');
          return;
        }
        if (!status.validSession) {
          setSessionToken('');
          showAuthScreen('login', '');
          return;
        }
        hideAuthScreen();
        await loadAllData();
      } catch (err) {
        const cached = readDataCache_();
        if (cached && cached.data && getSessionToken()) {
          hideAuthScreen();
          applyAppDataSnapshot_(cached.data);
          updateSyncStatusUI_('offline', cached.savedAt);
          maybeShowIncomingNotice();
          showToast('인터넷이 약해 저장된 기록을 먼저 보여드려요.');
          return;
        }
        if (!isGasEnv()) {
          showAuthScreen('api', err.message || '연결을 확인해 주세요.');
        } else {
          showAuthScreen('login', err.message || '연결을 확인해 주세요.');
        }
      }
    }

    async function handleSaveApiUrl() {
      const url = ($('authApiUrlInput').value || '').trim();
      if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec/.test(url)) {
        showAuthScreen('api', '올바른 Google Apps Script 웹앱(/exec) 주소를 입력해 주세요.');
        return;
      }
      setApiUrl(url);
      setSessionToken('');
      await bootstrapApp();
    }

    async function handleSetupPasscode() {
      const p1 = ($('authNewPassInput').value || '').trim();
      const p2 = ($('authNewPassConfirm').value || '').trim();
      if (p1.length < 4) {
        showAuthScreen('setup', '비밀번호는 4자리 이상 입력해 주세요.');
        return;
      }
      if (p1 !== p2) {
        showAuthScreen('setup', '비밀번호 확인이 일치하지 않습니다.');
        return;
      }
      setLoading(true, '비밀번호를 안전하게 설정 중입니다...');
      try {
        const res = await rawRpc('setupPasscode', [p1], '');
        if (res && res.token) {
          setSessionToken(res.token);
          hideAuthScreen();
          showToast('비밀번호 설정이 완료되었어요!');
          await loadAllData();
        }
      } catch (err) {
        showAuthScreen('setup', err.message);
      }
    }

    async function handleLoginPasscode() {
      const pass = ($('authLoginPassInput').value || '').trim();
      if (!pass) {
        showAuthScreen('login', '비밀번호를 입력해 주세요.');
        return;
      }
      setLoading(true, '잠금을 해제하고 있습니다...');
      try {
        const res = await rawRpc('login', [pass], '');
        if (res && res.token) {
          setSessionToken(res.token);
          hideAuthScreen();
          await loadAllData();
        }
      } catch (err) {
        showAuthScreen('login', err.message || '비밀번호가 일치하지 않습니다.');
      }
    }

    async function handleLockApp() {
      if (!(await askConfirm('앱을 잠그고 로그아웃할까요?', { icon: '🔒', okText: '잠그기' }))) return;
      const tok = getSessionToken();
      setSessionToken('');
      try { localStorage.removeItem(PREF_KEYS.DATA_CACHE); } catch (e) {}
      try { if (tok) await rawRpc('logout', [], tok); } catch (e) {}
      showAuthScreen('login', '');
    }

    function initPwaSupport() {
      if (isGasEnv()) return;
      const installBtn = $('installAppBtn');
      const isStandalone =
        window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true;

      if (!isStandalone) {
        installBtn.style.display = 'inline-flex';
      }

      window.addEventListener('beforeinstallprompt', function (e) {
        e.preventDefault();
        deferredInstallPrompt = e;
        if (!isStandalone) installBtn.style.display = 'inline-flex';
      });

      window.addEventListener('appinstalled', function () {
        deferredInstallPrompt = null;
        installBtn.style.display = 'none';
        showToast('홈 화면에 앱이 설치되었어요!');
      });

      if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
        navigator.serviceWorker.register('./sw.js').then(function (reg) {
          reg.addEventListener('updatefound', function () {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', function () {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                showToast('새 버전이 준비됐어요! 앱을 다시 열면 최신 화면으로 바뀝니다.');
              }
            });
          });
        }).catch(function () {});
      }

      // Support long-press app icon shortcuts (?tab=meetings etc.)
      try {
        const params = new URLSearchParams(window.location.search);
        const startTab = params.get('tab');
        if (['home', 'meetings', 'attendance', 'members', 'plans', 'budgets', 'selfdev'].indexOf(startTab) !== -1) {
          state.currentTab = startTab;
          switchTab(startTab);
        }
      } catch (e) {}
    }

    function todayStr() {
      const now = new Date();
      const y = now.getFullYear();
      const m = ('0' + (now.getMonth() + 1)).slice(-2);
      const d = ('0' + now.getDate()).slice(-2);
      return y + '-' + m + '-' + d;
    }

    function formatDateKr(dateStr) {
      if (!dateStr) return '';
      const parts = dateStr.split('-');
      if (parts.length !== 3) return dateStr;
      return parts[0] + '.' + parts[1] + '.' + parts[2];
    }

    function normalizeBirthDateClient(raw) {
      if (!raw) return '';
      const s = String(raw).trim();
      if (!s) return '';
      const fullM = s.match(/^(19\d{2}|20\d{2})[-./년\s]+(\d{1,2})[-./월\s]+(\d{1,2})일?$/);
      if (fullM && Number(fullM[2]) >= 1 && Number(fullM[2]) <= 12 && Number(fullM[3]) >= 1 && Number(fullM[3]) <= 31) {
        return fullM[1] + '-' + ('0' + fullM[2]).slice(-2) + '-' + ('0' + fullM[3]).slice(-2);
      }
      const ymM = s.match(/^(19\d{2}|20\d{2})[-./년\s]+(\d{1,2})월?$/);
      if (ymM && Number(ymM[2]) >= 1 && Number(ymM[2]) <= 12) {
        return ymM[1] + '-' + ('0' + ymM[2]).slice(-2);
      }
      const y4M = s.match(/^(19\d{2}|20\d{2})(?:년생|년)?$/);
      if (y4M) return y4M[1];
      const y2M = s.match(/^(?:'|’)?(\d{2})(?:년생|년)?$/);
      if (y2M) {
        const yy = Number(y2M[1]);
        return String(yy >= 25 ? 1900 + yy : 2000 + yy);
      }
      const digits = s.replace(/[^0-9]/g, '');
      if (digits.length === 8 && /^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(digits)) {
        return digits.slice(0, 4) + '-' + digits.slice(4, 6) + '-' + digits.slice(6, 8);
      }
      if (digits.length === 6 && /^(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(digits.slice(2))) {
        const yy6 = Number(digits.slice(0, 2));
        return (yy6 >= 25 ? 1900 + yy6 : 2000 + yy6) + '-' + digits.slice(2, 4) + '-' + digits.slice(4, 6);
      }
      if (digits.length === 4 && /^(19|20)\d{2}$/.test(digits)) return digits;
      return s;
    }

    function formatBirthDateKr(val) {
      if (!val) return '';
      const s = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.replace(/-/g, '.');
      if (/^\d{4}-\d{2}$/.test(s)) return s.replace('-', '.') + '월';
      if (/^\d{4}$/.test(s)) return s + '년생';
      return s;
    }

    function isExecutive(role) {
      return role && role !== '일반회원';
    }

    function sortMembers(list) {
      return list.slice().sort(function (a, b) {
        const ra = ROLE_ORDER[a.role] || 50;
        const rb = ROLE_ORDER[b.role] || 50;
        if (ra !== rb) return ra - rb;
        return (a.name || '').localeCompare(b.name || '', 'ko');
      });
    }

    function ageSortKey(birthDate) {
      const n = normalizeBirthDateClient(birthDate || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(n)) return n;
      if (/^\d{4}-\d{2}$/.test(n)) return n + '-99';
      if (/^\d{4}$/.test(n)) return n + '-99-99';
      return '9999-99-99';
    }

    function sortMembersByAge(list) {
      return list.slice().sort(function (a, b) {
        const ka = ageSortKey(a.birthDate);
        const kb = ageSortKey(b.birthDate);
        if (ka !== kb) return ka.localeCompare(kb);
        return (a.name || '').localeCompare(b.name || '', 'ko');
      });
    }

    function sortMembersForAttendance(list) {
      if (state.attBookMemberSort === 'role') return sortMembers(list);
      if (state.attBookMemberSort === 'name') {
        return list.slice().sort(function (a, b) {
          return (a.name || '').localeCompare(b.name || '', 'ko');
        });
      }
      return sortMembersByAge(list);
    }

    function showToast(msg) {
      const el = $('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(showToast._t);
      showToast._t = setTimeout(function () {
        el.classList.remove('show');
      }, 2400);
    }

    function showSuccessCheck(msg) {
      const overlay = $('successOverlay');
      if (!overlay) {
        showToast(msg);
        return;
      }
      $('successOverlayText').textContent = msg || '저장되었습니다!';
      overlay.classList.add('show');
      clearTimeout(showSuccessCheck._t);
      showSuccessCheck._t = setTimeout(function () {
        overlay.classList.remove('show');
      }, 1350);
    }

    /* ==================== Preferences: Font Size & Seasonal Theme ==================== */
    const THEME_EYEBROWS = {
      christmas: '🎄 2027 · Merry Christmas & Grace',
      newyear: '🌅 2027 · 복된 새해 · 은혜의 한 해',
      spring: '🌿 2027 · 따뜻한 봄날의 한나여전도회',
      classic: '✦ 2027 · 신창제일교회 한나여전도회',
    };
    const FONT_LABELS = { normal: '보통', large: '크게', xlarge: '왕크게' };

    function applyFontSize(size) {
      const val = size === 'large' || size === 'xlarge' ? size : 'normal';
      document.documentElement.setAttribute('data-font', val);
      try { localStorage.setItem(PREF_KEYS.FONT, val); } catch (e) {}
      if ($('fontSizeLabel')) $('fontSizeLabel').textContent = FONT_LABELS[val];
      document.querySelectorAll('.font-opt').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.font === val);
      });
    }

    function applyTheme(theme) {
      const val = THEME_EYEBROWS[theme] ? theme : 'christmas';
      document.body.setAttribute('data-theme', val);
      try { localStorage.setItem(PREF_KEYS.THEME, val); } catch (e) {}
      if ($('heroEyebrow')) $('heroEyebrow').textContent = THEME_EYEBROWS[val];
      document.querySelectorAll('.theme-chip').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.theme === val);
      });
    }

    function initPreferences() {
      let savedFont = 'normal';
      let savedTheme = 'christmas';
      try {
        savedFont = localStorage.getItem(PREF_KEYS.FONT) || 'normal';
        savedTheme = localStorage.getItem(PREF_KEYS.THEME) || 'christmas';
      } catch (e) {}
      applyFontSize(savedFont);
      applyTheme(savedTheme);
    }

    /* ==================== Undo Delete Safety Net ==================== */
    function recordDeletedItem(item) {
      state.lastDeleted = item;
      const bar = $('undoBar');
      if (bar) {
        $('undoBarText').textContent = '"' + (item.label || '항목') + '" 삭제됨';
        bar.style.display = 'flex';
        clearTimeout(recordDeletedItem._t);
        recordDeletedItem._t = setTimeout(function () {
          bar.style.display = 'none';
        }, 9000);
      }
      renderUndoTrashBox();
    }

    function renderUndoTrashBox() {
      const box = $('undoTrashBox');
      if (!box) return;
      if (!state.lastDeleted) {
        box.innerHTML = '삭제된 항목이 없습니다.';
        return;
      }
      const d = state.lastDeleted;
      const typeLabel = { member: '회원', meeting: '회의록', plan: '사업계획', budget: '예산기록' }[d.type] || '항목';
      box.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
          '<span><b>[' + typeLabel + ']</b> ' + esc(d.label || '') + '</span>' +
          '<button type="button" class="btn btn-gold btn-sm" id="settingsUndoRestoreBtn">되돌리기</button>' +
        '</div>';
      const btn = $('settingsUndoRestoreBtn');
      if (btn) btn.addEventListener('click', handleUndoDelete);
    }

    async function handleUndoDelete() {
      const d = state.lastDeleted;
      if (!d) return;
      setLoading(true, '방금 삭제한 항목을 되돌리고 있습니다...');
      try {
        if (d.type === 'member') {
          const saved = await gasCall('saveMember', d.data);
          state.members.push(saved);
        } else if (d.type === 'meeting') {
          const res = await gasCall('saveMeeting', d.data, d.attendance || []);
          if (res && res.meeting) state.meetings.push(res.meeting);
          if (res && Array.isArray(res.attendance)) state.attendance = state.attendance.concat(res.attendance);
          state.meetings.sort(function (a, b) {
            return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
          });
        } else if (d.type === 'plan') {
          const saved = await gasCall('savePlan', d.data);
          state.plans.push(saved);
          state.plans.sort(function (a, b) {
            const ymCmp = (a.yearMonth || '').localeCompare(b.yearMonth || '');
            if (ymCmp !== 0) return ymCmp;
            return (a.date || '9999-99-99').localeCompare(b.date || '9999-99-99');
          });
        } else if (d.type === 'budget') {
          const saved = await gasCall('saveBudget', d.data);
          state.budgets.push(saved);
          state.budgets.sort(function (a, b) {
            return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
          });
        }
        state.lastDeleted = null;
        if ($('undoBar')) $('undoBar').style.display = 'none';
        renderUndoTrashBox();
        renderAll();
        showSuccessCheck('되돌렸습니다!');
      } catch (err) {
        showToast('되돌리기 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== Meeting Draft Autosave ==================== */
    function saveMeetingDraftLocal() {
      if ($('mtgId').value) return; // 새 회의록 작성 중일 때만 임시저장
      const draft = {
        date: $('mtgDate').value,
        title: $('mtgTitle').value,
        agenda: $('mtgAgenda').value,
        content: $('mtgContent').value,
        decisions: $('mtgDecisions').value,
        attendanceMap: state.activeAttendanceMap,
        savedAt: new Date().getTime(),
      };
      const hasContent = Boolean(draft.title || draft.agenda || draft.content || draft.decisions || Object.keys(draft.attendanceMap || {}).length);
      try {
        if (hasContent) localStorage.setItem(PREF_KEYS.MEETING_DRAFT, JSON.stringify(draft));
        else localStorage.removeItem(PREF_KEYS.MEETING_DRAFT);
      } catch (e) {}
    }

    function clearMeetingDraftLocal() {
      try { localStorage.removeItem(PREF_KEYS.MEETING_DRAFT); } catch (e) {}
    }

    function readMeetingDraftLocal() {
      try {
        const raw = localStorage.getItem(PREF_KEYS.MEETING_DRAFT);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
      } catch (e) {
        return null;
      }
    }

    /* ==================== 2027 Annual Record Booklet PDF ==================== */
    function openAnnualReportPreview() {
      const members = sortMembersByAge(state.members);
      const meetings = state.meetings.slice().sort(function (a, b) {
        return (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || '');
      });
      const plans = state.plans.slice();
      const lookup = buildAttendanceLookup();

      let totalPresent = 0;
      meetings.forEach(function (mtg) {
        const mMap = lookup[mtg.id] || {};
        members.forEach(function (mem) { if (mMap[mem.id] === '출석') totalPresent++; });
      });
      const avgRate = (meetings.length > 0 && members.length > 0)
        ? Math.round((totalPresent / (meetings.length * members.length)) * 100)
        : 0;
      const donePlans = plans.filter(function (p) { return p.status === '완료'; }).length;

      const meetingRows = meetings.map(function (mtg) {
        const mMap = lookup[mtg.id] || {};
        let cnt = 0;
        members.forEach(function (mem) { if (mMap[mem.id] === '출석') cnt++; });
        return [formatDateKr(mtg.date) || '-', mtg.title || '-', cnt + '명 출석', mtg.decisions || mtg.agenda || '-'];
      });

      const attRows = members.map(function (mem, idx) {
        let p = 0;
        meetings.forEach(function (mtg) {
          if (lookup[mtg.id] && lookup[mtg.id][mem.id] === '출석') p++;
        });
        const rate = meetings.length > 0 ? Math.round((p / meetings.length) * 100) : 0;
        return [String(idx + 1), mem.name || '', mem.role || '일반회원', p + ' / ' + meetings.length + '회', rate + '%'];
      });

      state.activePrintPayload = {
        fileName: '신창제일교회_한나여전도회_2027_한해기록책',
        title: '2027년 신창제일교회 한나여전도회 한 해 기록책',
        subtitle: '재적 ' + members.length + '명 · 총 회의 ' + meetings.length + '회 · 평균 출석률 ' + avgRate + '% · 사업 완료 ' + donePlans + '/' + plans.length + '건',
        tableHeader: ['날짜', '회의 제목', '출석', '주요 결정사항 / 안건'],
        rows: meetingRows.length ? meetingRows : [['-', '등록된 회의록이 없습니다.', '-', '-']],
        photoFileIds: [],
        appendix: members.length > 0 ? {
          title: '[별첨] 2027년 회원별 출석 통계',
          subtitle: '재적 ' + members.length + '명 · 총 회의 ' + meetings.length + '회 · 평균 출석률 ' + avgRate + '%',
          tableHeader: ['번호', '이름', '직책', '출석 횟수', '출석률'],
          rows: attRows,
          summary: '한 해 동안 수고하신 모든 회원님과 임원님들께 감사드립니다.',
        } : null,
      };

      const mtgHtml = meetingRows.map(function (r) {
        return '<tr><td>' + esc(r[0]) + '</td><td style="font-weight:700;">' + esc(r[1]) + '</td><td style="text-align:center;">' + esc(r[2]) + '</td><td>' + esc(r[3]) + '</td></tr>';
      }).join('');
      const attHtml = attRows.map(function (r) {
        return '<tr><td style="text-align:center;">' + esc(r[0]) + '</td><td style="font-weight:700;">' + esc(r[1]) + '</td><td>' + esc(r[2]) + '</td><td style="text-align:center;">' + esc(r[3]) + '</td><td style="text-align:center;font-weight:700;color:#1E4331;">' + esc(r[4]) + '</td></tr>';
      }).join('');

      closeModal('settingsModal');
      $('printModalTitle').textContent = '2027 한 해 기록책 미리보기';
      $('printDoc').innerHTML =
        '<h1 class="serif">2027년 신창제일교회 한나여전도회 한 해 기록책</h1>' +
        '<div class="print-sub">재적 ' + members.length + '명 · 총 회의 ' + meetings.length + '회 · 평균 출석률 ' + avgRate + '% · 사업 완료 ' + donePlans + '/' + plans.length + '건</div>' +
        '<table class="print-table"><thead><tr><th>날짜</th><th>회의 제목</th><th style="text-align:center;">출석</th><th>주요 결정사항 / 안건</th></tr></thead>' +
        '<tbody>' + (mtgHtml || '<tr><td colspan="4" style="text-align:center;color:#777;">등록된 회의록이 없습니다.</td></tr>') + '</tbody></table>' +
        (members.length > 0
          ? '<div class="print-appendix"><h1 class="serif" style="font-size:18px;">[별첨] 2027년 회원별 출석 통계</h1>' +
              '<div class="print-sub">평균 출석률 ' + avgRate + '%</div>' +
              '<table class="print-table"><thead><tr><th style="width:44px;text-align:center;">번호</th><th>이름</th><th>직책</th><th style="text-align:center;">출석 횟수</th><th style="text-align:center;">출석률</th></tr></thead>' +
              '<tbody>' + attHtml + '</tbody></table></div>'
          : '');
      openModal('printModal');
    }

    /* ==================== Kakao Text Paste (Attendance / Members) ==================== */
    function openKakaoPasteModal(mode) {
      state.kakaoPasteMode = mode;
      $('kakaoPasteInput').value = '';
      $('kakaoPasteResult').style.display = 'none';
      if (mode === 'attendance') {
        $('kakaoPasteTitle').textContent = '📋 카톡으로 참석자 자동 체크';
        $('kakaoPasteHint').textContent = '카톡에서 받은 참석자 글을 붙여넣으면, 등록된 회원 이름을 찾아 자동으로 「출석」 체크해 드려요!';
        $('kakaoPasteInput').placeholder = '예: 내일 월례회 김한나, 이마리아, 박은혜 참석합니다!';
        $('kakaoPasteApplyBtn').textContent = '참석자 찾아 체크하기';
      } else {
        $('kakaoPasteTitle').textContent = '📋 카톡 글로 명단 추가';
        $('kakaoPasteHint').textContent = '카톡으로 받은 명단 글을 붙여넣으면 이름·연락처·생년월일·직책을 자동으로 정리해 드려요!';
        $('kakaoPasteInput').placeholder = '예:\n김한나 권사 010-1234-5678 1972\n이마리아 집사 010-9876-5432 78년생';
        $('kakaoPasteApplyBtn').textContent = '명단 정리해서 확인하기';
      }
      openModal('kakaoPasteModal');
    }

    function parseKakaoMembersLocal(text) {
      const lines = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      const out = [];
      lines.forEach(function (line) {
        let work = line.replace(/[|│｜\t,]+/g, ' ').replace(/\s+/g, ' ').trim();
        let phone = '';
        const pm = work.match(/(01[016789])[-.\s]?(\d{3,4})[-.\s]?(\d{4})/);
        if (pm) { phone = pm[1] + '-' + pm[2] + '-' + pm[3]; work = work.replace(pm[0], ' '); }
        let birthDate = '';
        const fm = work.match(/(19\d{2}|20\d{2})[-./년\s](\d{1,2})[-./월\s](\d{1,2})일?/);
        if (fm) { birthDate = fm[1] + '-' + ('0' + fm[2]).slice(-2) + '-' + ('0' + fm[3]).slice(-2); work = work.replace(fm[0], ' '); }
        else {
          const ym = work.match(/(?:^|[^\d])((?:19\d{2}|20[0-2]\d))(?:년생|년)?(?=$|[^\d])/);
          if (ym) { birthDate = ym[1]; work = work.replace(ym[1], ' '); }
          else {
            const y2 = work.match(/(?:^|[\s(|/,])(?:'|’)?(\d{2})(?:년생|년)(?=$|[\s)|/,])/);
            if (y2) {
              const n = Number(y2[1]);
              birthDate = String(n >= 25 ? 1900 + n : 2000 + n);
              work = work.replace(y2[0], ' ');
            }
          }
        }
        let role = '일반회원';
        const rm = work.match(/(부회장|회장|총무|회계|서기|임원|일반회원)/);
        if (rm) { role = rm[1]; work = work.replace(rm[0], ' '); }
        const titles = [];
        work = work.replace(/(권사|집사|장로|전도사|목사|사모|성도)/g, function (t) { titles.push(t); return ' '; });
        const nameMatch = work.replace(/^\s*\d{1,3}[\s.)\]:-]*/, '').match(/[가-힣]{2,4}/);
        if (!nameMatch) return;
        out.push({
          checked: true,
          name: nameMatch[0],
          role: role,
          phone: phone,
          birthDate: birthDate,
          note: titles.join(' '),
        });
      });
      return out;
    }

    function handleKakaoPasteApply() {
      const text = ($('kakaoPasteInput').value || '').trim();
      if (!text) {
        showToast('카톡에서 복사한 글을 먼저 붙여넣어 주세요.');
        return;
      }

      if (state.kakaoPasteMode === 'attendance') {
        const matched = [];
        state.members.forEach(function (mem) {
          const nm = (mem.name || '').trim();
          if (nm && text.indexOf(nm) !== -1) {
            state.activeAttendanceMap[mem.id] = '출석';
            matched.push(nm);
          }
        });
        renderAttendanceChecklist();
        saveMeetingDraftLocal();
        closeModal('kakaoPasteModal');
        if (matched.length > 0) {
          showSuccessCheck(matched.length + '명 출석 체크 완료!');
        } else {
          showToast('명단과 일치하는 이름을 찾지 못했어요.');
        }
        return;
      }

      const parsed = parseKakaoMembersLocal(text);
      if (parsed.length === 0) {
        showToast('정리할 수 있는 회원 이름을 찾지 못했어요.');
        return;
      }
      state.ocrRows = parsed;
      state.ocrRawText = text;
      setOcrMode('add');
      closeModal('kakaoPasteModal');
      openMemberImportModal();
      showToast(parsed.length + '명을 정리했어요! 확인 후 등록해 주세요.');
    }

    function setLoading(show, msg) {
      const el = $('loadingOverlay');
      if (msg) {
        const label = el.querySelector('.serif');
        if (label) label.textContent = msg;
      }
      if (show) el.classList.remove('hidden');
      else el.classList.add('hidden');
    }

    /* ==================== Warm Korean Confirm Modal ==================== */
    function askConfirm(message, opts) {
      const options = opts || {};
      return new Promise(function (resolve) {
        const modal = $('confirmModal');
        const okBtn = $('confirmOkBtn');
        const cancelBtn = $('confirmCancelBtn');
        $('confirmModalIcon').textContent = options.icon || (options.danger ? '🗑' : '💬');
        $('confirmModalMessage').textContent = message || '진행할까요?';
        okBtn.textContent = options.okText || (options.danger ? '네, 삭제할게요' : '네, 진행할게요');
        cancelBtn.textContent = options.cancelText || '취소';
        okBtn.className = 'btn ' + (options.danger ? 'btn-danger' : 'btn-primary');
        okBtn.style.cssText = 'flex:1;height:46px;font-size:15px;';
        cancelBtn.style.cssText = 'flex:1;height:46px;font-size:15px;';

        function cleanup(result) {
          okBtn.removeEventListener('click', onOk);
          cancelBtn.removeEventListener('click', onCancel);
          modal.classList.remove('open');
          if (!document.querySelector('.modal-backdrop.open')) {
            document.body.style.overflow = '';
          }
          resolve(result);
        }
        function onOk() { cleanup(true); }
        function onCancel() { cleanup(false); }
        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
        modal.classList.add('open');
        document.body.style.overflow = 'hidden';
      });
    }

    function markModalDirty(modalId, isDirty) {
      state.dirtyModals[modalId] = Boolean(isDirty);
    }

    function switchMeetingStep(stepNum) {
      const step = String(stepNum || '1');
      document.querySelectorAll('.mtg-step-tab').forEach(function (t) {
        t.classList.toggle('active', t.dataset.mtgStep === step);
      });
      document.querySelectorAll('.mtg-step-panel').forEach(function (p) {
        p.classList.toggle('active', p.dataset.mtgPanel === step);
      });
      const body = document.querySelector('#meetingModal .modal-body');
      if (body) body.scrollTop = 0;
    }

    function openModal(id) {
      state.dirtyModals[id] = false;
      $(id).classList.add('open');
      document.body.style.overflow = 'hidden';
    }

    async function closeModal(id, force) {
      const guarded = ['meetingModal', 'memberModal', 'planModal', 'budgetModal'];
      if (!force && guarded.indexOf(id) !== -1 && state.dirtyModals[id]) {
        const leave = await askConfirm('저장하지 않은 내용이 있어요.\n이대로 닫을까요?', {
          icon: '⚠️',
          okText: '저장 안 하고 닫기',
          cancelText: '계속 쓰기',
          danger: true,
        });
        if (!leave) return;
      }
      state.dirtyModals[id] = false;
      if (id === 'meetingModal') {
        stopRecordingIfActive_();
      }
      $(id).classList.remove('open');
      if (!document.querySelector('.modal-backdrop.open')) {
        document.body.style.overflow = '';
      }
    }

    /* ==================== Snowfall Toggle (ON by default) ==================== */
    function initSnow() {
      const layer = $('snowLayer');
      const glyphs = ['❄', '❅', '✦', '•', '✧'];
      const tones = ['white', 'gold', 'white', 'silver', 'white'];
      let html = '';
      for (let i = 0; i < 28; i++) {
        const left = Math.round((i * 11.7 + 2) % 97);
        const dur = (9.5 + (i % 6) * 2.1).toFixed(1);
        const delay = (-(i * 0.9)).toFixed(1);
        const size = 9 + (i % 5) * 3;
        const tone = tones[i % tones.length];
        html +=
          '<span class="snowflake ' +
          tone +
          '" style="left:' +
          left +
          '%;animation-duration:' +
          dur +
          's;animation-delay:' +
          delay +
          's;font-size:' +
          size +
          'px;">' +
          glyphs[i % glyphs.length] +
          '</span>';
      }
      layer.innerHTML = html;
      state.snowOn = true;
      layer.classList.add('active');
      $('snowToggleBtn').textContent = '❄ 눈송이 켜짐';

      $('snowToggleBtn').addEventListener('click', function () {
        state.snowOn = !state.snowOn;
        layer.classList.toggle('active', state.snowOn);
        $('snowToggleBtn').textContent = state.snowOn ? '❄ 눈송이 켜짐' : '❄ 눈송이 꺼짐';
      });
    }

    /* ==================== Navigation ==================== */
    function switchTab(tab) {
      state.currentTab = tab;
      if (!document.querySelector('.modal-backdrop.open')) {
        document.body.style.overflow = '';
      }
      const inMore = tab === 'plans' || tab === 'budgets' || tab === 'selfdev';
      document.querySelectorAll('.nav-tab').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.tab === tab);
      });
      document.querySelectorAll('.mobile-nav-btn').forEach(function (btn) {
        if (btn.dataset.tab === 'more') btn.classList.toggle('active', inMore);
        else btn.classList.toggle('active', btn.dataset.tab === tab);
      });
      document.querySelectorAll('.view-section').forEach(function (sec) {
        sec.classList.toggle('active', sec.id === 'view-' + tab);
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
      renderAll();
    }

    /* ==================== Initial Load & Offline Cache ==================== */
    function saveDataCache_(data) {
      try {
        localStorage.setItem(
          PREF_KEYS.DATA_CACHE,
          JSON.stringify({ savedAt: new Date().toISOString(), data: data })
        );
      } catch (e) {}
    }

    function readDataCache_() {
      try {
        const raw = localStorage.getItem(PREF_KEYS.DATA_CACHE);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && parsed.data ? parsed : null;
      } catch (e) {
        return null;
      }
    }

    function formatTimeHm_(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }

    function updateSyncStatusUI_(mode, isoTs) {
      const bar = $('homeSyncBar');
      const txt = $('homeSyncStatusText');
      if (!bar || !txt) return;
      bar.classList.remove('offline', 'syncing');
      const hm = formatTimeHm_(isoTs);
      if (mode === 'offline') {
        bar.classList.add('offline');
        txt.textContent = '⚠ 오프라인 보기 중' + (hm ? ' · ' + hm + ' 저장본' : '');
      } else if (mode === 'syncing') {
        bar.classList.add('syncing');
        txt.textContent = '최신 기록 확인 중...';
      } else {
        txt.textContent = '✓ 최신 기록 연결됨' + (hm ? ' (' + hm + ')' : '');
      }
    }

    function applyAppDataSnapshot_(data) {
      state.meta = data.meta || null;
      state.members = Array.isArray(data.members) ? data.members : [];
      state.memberSnapshots = Array.isArray(data.memberSnapshots) ? data.memberSnapshots : [];
      if (
        state.selectedSnapshotId !== 'CURRENT' &&
        !state.memberSnapshots.some(function (s) { return s.id === state.selectedSnapshotId; })
      ) {
        state.selectedSnapshotId = 'CURRENT';
      }
      state.meetings = Array.isArray(data.meetings) ? data.meetings : [];
      state.attendance = Array.isArray(data.attendance) ? data.attendance : [];
      state.plans = Array.isArray(data.plans) ? data.plans : [];
      state.budgets = Array.isArray(data.budgets) ? data.budgets : [];
      state.devRequests = Array.isArray(data.devRequests) ? data.devRequests : [];
      state.notice = data.notice || null;

      if (state.meta && state.meta.spreadsheetUrl) {
        const sBtn = $('sheetLinkBtn');
        sBtn.href = state.meta.spreadsheetUrl;
        sBtn.style.display = 'inline-flex';
      }
      if (state.meta && state.meta.driveRootUrl) {
        const dBtn = $('driveLinkBtn');
        dBtn.href = state.meta.driveRootUrl;
        dBtn.style.display = 'inline-flex';
      }

      renderAll();
    }

    async function loadAllData(forceToast) {
      const cached = readDataCache_();
      const hasCached = Boolean(cached && cached.data);
      if (hasCached) {
        applyAppDataSnapshot_(cached.data);
        updateSyncStatusUI_('syncing', cached.savedAt);
      } else {
        setLoading(true, '기록 수첩을 불러오는 중입니다...');
      }

      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const data = await gasCall('getAppData');
          saveDataCache_(data);
          applyAppDataSnapshot_(data);
          updateSyncStatusUI_('synced', new Date().toISOString());
          maybeShowIncomingNotice();
          if (forceToast) showToast('최신 기록으로 새로고침했어요!');
          setLoading(false);
          return;
        } catch (err) {
          lastErr = err;
          if (err && (err.code === 'AUTH_REQUIRED' || err.code === 'AUTH_NOT_SET')) break;
          if (attempt === 0) {
            await new Promise(function (res) { setTimeout(res, 700); });
          }
        }
      }

      setLoading(false);
      if (hasCached && lastErr && lastErr.code !== 'AUTH_REQUIRED' && lastErr.code !== 'AUTH_NOT_SET') {
        updateSyncStatusUI_('offline', cached.savedAt);
        showToast('연결이 약해 저장된 기록을 보여드리고 있어요.');
      } else if (lastErr) {
        updateSyncStatusUI_('offline', hasCached ? cached.savedAt : '');
        showToast('불러오기 오류: ' + lastErr.message);
      }
    }

    async function handleBackupToDrive() {
      setLoading(true, '구글 드라이브에 안전 백업 중입니다...');
      try {
        const res = await gasCall('backupAllDataToDrive');
        if ($('backupStatusHint')) {
          $('backupStatusHint').textContent =
            '최근 백업: ' + (res.fileName || '완료') +
            ' (회원 ' + (res.counts ? res.counts.members : 0) +
            '명 · 회의 ' + (res.counts ? res.counts.meetings : 0) + '건)';
        }
        showSuccessCheck('드라이브 백업 완료!');
      } catch (err) {
        showToast('백업 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function renderAll() {
      renderHome();
      renderMeetings();
      renderAttendanceBook();
      renderMembers();
      renderPlans();
      renderBudgets();
      renderDevRequests();
      renderProfileTodos();
    }

    /* ==================== Google-style Profile & Messenger Todos ==================== */
    function readManualTodoDone() {
      try {
        const raw = localStorage.getItem(PREF_KEYS.TODO_DONE);
        const obj = raw ? JSON.parse(raw) : {};
        return obj && typeof obj === 'object' ? obj : {};
      } catch (e) {
        return {};
      }
    }

    function writeManualTodoDone(obj) {
      try { localStorage.setItem(PREF_KEYS.TODO_DONE, JSON.stringify(obj || {})); } catch (e) {}
    }

    function buildSecretaryTodoItems() {
      const doneMap = readManualTodoDone();
      const items = [];

      // 1. 전도회 명단 올리기
      items.push({
        id: 'todo_members',
        title: '① 전도회 명단 올려보기',
        desc: state.members.length > 0
          ? '좋아요! 현재 ' + state.members.length + '명이 등록되어 있어요.'
          : '사진을 찍거나 카톡 글을 붙여넣으면 금방 올라가요.',
        actionLabel: '명단 열기',
        actionType: 'tab',
        actionTarget: 'members',
        done: Boolean(doneMap.todo_members || state.members.length > 0),
      });

      // 2. 사업계획 넣기
      items.push({
        id: 'todo_plans',
        title: '② 2027 사업계획 넣기',
        desc: state.plans.length > 0
          ? '잘하셨어요! 현재 ' + state.plans.length + '건이 정리되어 있어요.'
          : '계획표 사진을 올리면 목록과 달력에 자동 정리돼요.',
        actionLabel: '사업계획 열기',
        actionType: 'tab',
        actionTarget: 'plans',
        done: Boolean(doneMap.todo_plans || state.plans.length > 0),
      });

      // 3. 첫 회의록 작성 테스트
      items.push({
        id: 'todo_meeting',
        title: '③ 회의록 써보기 (녹음·사진 테스트)',
        desc: state.meetings.length > 0
          ? '멋져요! ' + state.meetings.length + '건의 회의록이 저장되어 있어요.'
          : '① 날짜·출석 → ② 녹음·사진 → ③ 내용·저장 순서대로 눌러보세요.',
        actionLabel: '회의록 작성',
        actionType: 'newMeeting',
        done: Boolean(doneMap.todo_meeting || state.meetings.length > 0),
      });

      // 4. 미체크 출석이 있는 회의 안내
      if (state.meetings.length > 0 && state.members.length > 0) {
        const lookup = buildAttendanceLookup();
        let missingMeetings = 0;
        state.meetings.forEach(function (mtg) {
          const mMap = lookup[mtg.id] || {};
          const checkedCount = state.members.filter(function (mem) {
            return mMap[mem.id] === '출석' || mMap[mem.id] === '결석';
          }).length;
          if (checkedCount < state.members.length) missingMeetings++;
        });
        if (missingMeetings > 0) {
          items.push({
            id: 'todo_att_check',
            title: '④ 출석부 빈칸 확인 (' + missingMeetings + '건)',
            desc: '출석 체크가 아직 안 끝난 회의가 있어요. 눌러서 채워주세요!',
            actionLabel: '출석부 열기',
            actionType: 'tab',
            actionTarget: 'attendance',
            done: Boolean(doneMap.todo_att_check),
          });
        }
      }

      // 5. 이번 달 생일 축하 인사
      const currentMonth = ('0' + (new Date().getMonth() + 1)).slice(-2);
      const bdays = state.members.filter(function (m) {
        if (!m.birthDate) return false;
        const parts = m.birthDate.split('-');
        return parts.length === 3 && parts[1] === currentMonth;
      });
      if (bdays.length > 0) {
        const bNames = bdays.map(function (m) { return m.name; }).slice(0, 3).join(', ');
        items.push({
          id: 'todo_birthday_' + currentMonth,
          title: '🎂 ' + Number(currentMonth) + '월 생일 축하 인사 보내기',
          desc: bNames + (bdays.length > 3 ? ' 외 ' + (bdays.length - 3) + '명' : '') + ' 축하 문구를 카톡으로 복사해 보내보세요!',
          actionLabel: '축하 문구 복사',
          actionType: 'copyBirthday',
          done: Boolean(doneMap['todo_birthday_' + currentMonth]),
        });
      }

      // 6. 테스트 후 의견 남기기 (자체개발 탭)
      items.push({
        id: 'todo_feedback',
        title: '💡 불편한 점 「자체개발」에 남기기',
        desc: '글씨 크기나 버튼이 불편하시면 편하게 적어주세요. 바로 고쳐드릴게요!',
        actionLabel: '자체개발 열기',
        actionType: 'tab',
        actionTarget: 'selfdev',
        done: Boolean(doneMap.todo_feedback || state.devRequests.length > 0),
      });

      return items;
    }

    function readLastNoticeId() {
      try { return localStorage.getItem(PREF_KEYS.READ_NOTICE_ID) || ''; } catch (e) { return ''; }
    }

    function markNoticeRead(noticeId) {
      if (!noticeId) return;
      try { localStorage.setItem(PREF_KEYS.READ_NOTICE_ID, String(noticeId)); } catch (e) {}
      renderProfileTodos();
    }

    function hasUnreadNotice() {
      return Boolean(state.notice && state.notice.id && state.notice.id !== readLastNoticeId());
    }

    function renderIncomingNoticeContent() {
      const n = state.notice;
      if (!n) return;
      if ($('incomingNoticeSender')) $('incomingNoticeSender').textContent = n.sender || '한나서기 안내';
      if ($('incomingNoticeDate')) $('incomingNoticeDate').textContent = n.sentAt ? formatDateKr(n.sentAt) + ' 도착' : '방금 도착';
      if ($('incomingNoticeTitle')) $('incomingNoticeTitle').textContent = n.title || '💌 새 메시지가 도착했어요';
      if ($('incomingNoticeBody')) $('incomingNoticeBody').textContent = n.body || '';
    }

    function maybeShowIncomingNotice() {
      if (!hasUnreadNotice()) return;
      const auth = $('authOverlay');
      if (auth && auth.style.display !== 'none') return;
      renderIncomingNoticeContent();
      setTimeout(function () {
        if (!document.querySelector('.modal-backdrop.open')) {
          openModal('incomingNoticeModal');
        }
      }, 280);
    }

    function updateNoticeSettingsBox() {
      const hint = $('noticeStatusHint');
      if (!hint) return;
      const n = state.notice;
      if (n && n.body) {
        hint.textContent =
          '현재 표시 중인 메시지: ' + (n.title || '안내') +
          (n.sentAt ? ' (' + formatDateKr(n.sentAt) + ')' : '') +
          (n.isDefault ? ' · 기본 안내' : ' · 직접 발송');
      } else {
        hint.textContent = '아직 보낸 메시지가 없어요.';
      }
    }

    async function handleSendNotice() {
      const title = ($('noticeTitleInput').value || '').trim();
      const body = ($('noticeBodyInput').value || '').trim();
      if (!body) {
        showToast('어머님께 전할 메시지 내용을 적어주세요.');
        $('noticeBodyInput').focus();
        return;
      }
      setLoading(true, '앱으로 메시지를 보내는 중입니다...');
      try {
        const saved = await gasCall('saveSecretaryNotice', { title: title, body: body });
        state.notice = saved;
        $('noticeTitleInput').value = '';
        $('noticeBodyInput').value = '';
        updateNoticeSettingsBox();
        renderProfileTodos();
        showSuccessCheck('메시지를 보냈어요!');
        setTimeout(function () {
          closeModal('settingsModal');
          renderIncomingNoticeContent();
          openModal('incomingNoticeModal');
        }, 650);
      } catch (err) {
        showToast('전송 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function renderProfileTodos() {
      const items = buildSecretaryTodoItems();
      const pending = items.filter(function (t) { return !t.done; });
      const doneCount = items.length - pending.length;
      const unread = hasUnreadNotice();

      const avatarBtn = $('openProfileTodoBtn');
      if (avatarBtn) avatarBtn.classList.toggle('has-unread', unread);

      const badge = $('profileTodoBadge');
      if (badge) {
        const badgeCount = pending.length + (unread ? 1 : 0);
        if (badgeCount > 0) {
          badge.style.display = 'inline-grid';
          badge.textContent = badgeCount;
        } else {
          badge.style.display = 'none';
        }
      }

      const stripText = $('homeTodoStripText');
      const stripCount = $('homeTodoStripCount');
      if (stripText && stripCount) {
        if (unread && state.notice) {
          stripText.textContent = '💌 ' + (state.notice.title || '새 안내 메시지가 도착했어요!');
          stripCount.textContent = '열어보기 →';
        } else if (pending.length > 0) {
          stripText.textContent = pending[0].title;
          stripCount.textContent = pending.length + '건 남음 →';
        } else {
          stripText.textContent = '오늘 하실 일을 모두 완료하셨어요! 🎉';
          stripCount.textContent = '완료 보기 →';
        }
      }

      const noticeBubble = $('profileNoticeBubble');
      if (noticeBubble && state.notice) {
        noticeBubble.innerHTML =
          '<b>' + esc(state.notice.title || '반갑습니다, 어머님!') + '</b><br/>' +
          '<span style="white-space:pre-line;">' + esc(state.notice.body || '') + '</span>';
      }

      const prog = $('profileTodoProgress');
      if (prog) {
        prog.textContent = pending.length > 0
          ? '진행 현황: ' + doneCount + ' / ' + items.length + ' 완료 · ' + pending.length + '건 남음'
          : '🎉 ' + items.length + ' / ' + items.length + ' 모두 완료하셨어요!';
      }

      const listEl = $('profileTodoList');
      if (!listEl) return;
      listEl.innerHTML = items.map(function (t) {
        return (
          '<div class="msg-todo-card' + (t.done ? ' done' : '') + '">' +
            '<button type="button" class="msg-todo-check" data-todo-toggle="' + esc(t.id) + '" aria-label="완료 체크">' +
              (t.done ? '✓' : '') +
            '</button>' +
            '<div class="msg-todo-body">' +
              '<div class="msg-todo-title">' + esc(t.title) + '</div>' +
              '<div class="msg-todo-desc">' + esc(t.desc) + '</div>' +
              (t.actionLabel
                ? '<div class="msg-todo-action">' +
                    '<button type="button" class="btn ' + (t.done ? 'btn-outline' : 'btn-gold') + ' btn-sm" ' +
                      'data-todo-act="' + esc(t.actionType) + '" data-todo-target="' + esc(t.actionTarget || '') + '">' +
                      esc(t.actionLabel) + ' →</button>' +
                  '</div>'
                : '') +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    /* ==================== Home View ==================== */
    function getMeetingAttSummary(meetingId) {
      const rows = state.attendance.filter(function (a) { return a.meetingId === meetingId; });
      const present = rows.filter(function (a) { return a.status === '출석'; }).length;
      const absent = rows.filter(function (a) { return a.status === '결석'; }).length;
      return { present: present, absent: absent, total: present + absent, rows: rows };
    }

    function renderHome() {
      $('statMembers').textContent = state.members.length;
      $('statMeetings').textContent = state.meetings.length;
      $('statPlans').textContent = state.plans.length;
      $('statBudgets').textContent = state.budgets.length;

      // Recent meetings
      const recentWrap = $('homeRecentMeetings');
      const recent = state.meetings.slice(0, 3);
      if (recent.length === 0) {
        recentWrap.innerHTML = '<div class="empty-state"><div class="emoji">✦</div>아직 기록된 회의록이 없습니다.</div>';
      } else {
        recentWrap.innerHTML = recent.map(function (m) {
          const att = getMeetingAttSummary(m.id);
          return (
            '<div class="record-card" data-open-meeting="' + esc(m.id) + '">' +
              '<div class="record-top">' +
                '<div>' +
                  '<div class="record-date">' + esc(formatDateKr(m.date)) + '</div>' +
                  '<h4 class="record-title">' + esc(m.title) + '</h4>' +
                '</div>' +
                '<span class="badge badge-pine">출석 ' + att.present + '</span>' +
              '</div>' +
              (m.agenda ? '<p class="record-desc">' + esc(m.agenda) + '</p>' : '') +
            '</div>'
          );
        }).join('');
      }

      // Upcoming / in-progress plans
      const upcomingWrap = $('homeUpcomingPlans');
      const upcoming = state.plans
        .filter(function (p) { return p.status !== '완료'; })
        .slice(0, 3);
      if (upcoming.length === 0) {
        upcomingWrap.innerHTML = '<div class="empty-state"><div class="emoji">✦</div>예정·진행 중인 사업계획이 없습니다.</div>';
      } else {
        upcomingWrap.innerHTML = upcoming.map(function (p) {
          const badgeClass = p.status === '진행' ? 'badge-gold' : 'badge-pine';
          return (
            '<div class="record-card" data-open-plan="' + esc(p.id) + '">' +
              '<div class="record-top">' +
                '<div>' +
                  '<div class="record-date">' + esc(p.date ? formatDateKr(p.date) : (p.yearMonth || '').replace('-', '년 ') + '월') + '</div>' +
                  '<h4 class="record-title">' + esc(p.title) + '</h4>' +
                '</div>' +
                '<span class="badge ' + badgeClass + '">' + esc(p.status || '예정') + '</span>' +
              '</div>' +
              (p.description ? '<p class="record-desc">' + esc(p.description) + '</p>' : '') +
            '</div>'
          );
        }).join('');
      }

      // Birthdays this month (생년월일이 정확히 있는 회원만 표시)
      const currentMonth = ('0' + (new Date().getMonth() + 1)).slice(-2);
      const bdays = state.members.filter(function (m) {
        if (!m.birthDate) return false;
        const parts = m.birthDate.split('-');
        return parts.length === 3 && parts[1] === currentMonth;
      });
      const bCard = $('homeBirthdayCard');
      if (bdays.length > 0) {
        bCard.style.display = 'block';
        $('homeBirthdayList').innerHTML = bdays.map(function (m) {
          const day = (m.birthDate.split('-')[2] || '').replace(/^0/, '');
          return '<span class="badge badge-gold">' + esc(m.name) + ' · ' + Number(currentMonth) + '월 ' + esc(day) + '일</span>';
        }).join('');
      } else {
        bCard.style.display = 'none';
      }
    }

    /* ==================== Members View & Date Versions ==================== */
    function getActiveSnapshot() {
      if (state.selectedSnapshotId === 'CURRENT') return null;
      return state.memberSnapshots.find(function (s) { return s.id === state.selectedSnapshotId; }) || null;
    }

    function renderMemberVersionSelector() {
      const sel = $('memberVersionSelect');
      let html = '<option value="CURRENT">현재 명단 (최신 · ' + state.members.length + '명)</option>';
      state.memberSnapshots.forEach(function (s) {
        const srcTag = s.sourceType === 'photo' ? '📷 ' : '';
        html +=
          '<option value="' +
          esc(s.id) +
          '">' +
          esc(formatDateKr(s.effectiveDate)) +
          ' · ' +
          srcTag +
          esc(s.title || '저장된 명단') +
          ' (' +
          (s.memberCount || (s.members ? s.members.length : 0)) +
          '명)</option>';
      });
      sel.innerHTML = html;
      sel.value = state.selectedSnapshotId;

      const activeSnap = getActiveSnapshot();
      const notice = $('snapshotNoticeBar');
      if (activeSnap) {
        notice.style.display = 'flex';
        $('snapshotNoticeText').textContent =
          '📅 ' +
          formatDateKr(activeSnap.effectiveDate) +
          ' 기준 명단 (' +
          (activeSnap.title || '') +
          ' · ' +
          (activeSnap.members ? activeSnap.members.length : 0) +
          '명)을 보고 있습니다. (읽기 전용)';
      } else {
        notice.style.display = 'none';
      }
    }

    function renderMembers() {
      renderMemberVersionSelector();
      const activeSnap = getActiveSnapshot();
      const sourceMembers = activeSnap ? (activeSnap.members || []) : state.members;
      const q = ($('memberSearch').value || '').trim().toLowerCase();
      const roleFilter = $('memberRoleFilter').value;

      const filtered = sortMembers(sourceMembers).filter(function (m) {
        if (roleFilter === 'EXEC' && !isExecutive(m.role)) return false;
        if (roleFilter === '일반회원' && m.role !== '일반회원') return false;
        if (!q) return true;
        return (
          (m.name || '').toLowerCase().includes(q) ||
          (m.phone || '').toLowerCase().includes(q) ||
          (m.role || '').toLowerCase().includes(q)
        );
      });

      const wrap = $('membersList');
      if (filtered.length === 0) {
        wrap.innerHTML =
          '<div class="empty-state" style="grid-column:1/-1;">' +
          '<div class="emoji">✦</div>등록된 회원이 없거나 검색 결과가 없습니다.<br/>오른쪽 위 <b>+ 회원 추가</b> 또는 <b>📷 사진으로 추가·업데이트</b> 버튼으로 명단을 입력해 보세요.</div>';
        return;
      }

      wrap.innerHTML = filtered.map(function (m) {
        const exec = isExecutive(m.role);
        const initial = (m.name || '?').slice(0, 1);
        const digits = m.phone ? m.phone.replace(/[^0-9+]/g, '') : '';
        const callHref = digits ? 'tel:' + digits : '';
        const smsHref = digits ? 'sms:' + digits : '';
        return (
          '<div class="member-card" data-open-member="' + esc(m.id || '') + '"' + (activeSnap ? ' data-readonly="1"' : '') + '>' +
            '<div class="member-avatar ' + (exec ? 'exec' : '') + '">' + esc(initial) + '</div>' +
            '<div class="member-info">' +
              '<div class="member-name-row">' +
                '<span class="member-name">' + esc(m.name) + '</span>' +
                '<span class="badge ' + (exec ? 'badge-gold' : 'badge-gray') + '">' + esc(m.role || '일반회원') + '</span>' +
              '</div>' +
              '<div class="member-detail">' +
                (m.phone ? esc(m.phone) : '연락처 미등록') +
                (m.birthDate ? ' · ' + esc(formatBirthDateKr(m.birthDate)) : '') +
              '</div>' +
            '</div>' +
            (callHref
              ? '<div class="member-actions">' +
                  '<a class="call-chip" href="' + esc(callHref) + '" onclick="event.stopPropagation();" title="전화 걸기">📞</a>' +
                  '<a class="call-chip sms-chip" href="' + esc(smsHref) + '" onclick="event.stopPropagation();" title="문자 보내기">💬</a>' +
                '</div>'
              : '') +
          '</div>'
        );
      }).join('');
    }

    function openSnapshotModal() {
      const t = todayStr();
      $('snapDate').value = t;
      $('snapTitle').value = t.slice(0, 4) + '년 ' + Number(t.slice(5, 7)) + '월 정기 명단';
      $('snapNote').value = '';
      $('snapPreviewHint').textContent = '현재 등록된 회원 ' + state.members.length + '명이 이 날짜 기준으로 기록에 남습니다.';
      openModal('memberSnapshotModal');
    }

    async function handleSaveManualSnapshot() {
      const effectiveDate = $('snapDate').value || todayStr();
      const title = $('snapTitle').value.trim() || (formatDateKr(effectiveDate) + ' 기준 명단');
      const note = $('snapNote').value.trim();
      setLoading(true, '현재 명단을 날짜별로 기록하고 있습니다...');
      try {
        const res = await gasCall('saveCurrentMembersSnapshot', {
          effectiveDate: effectiveDate,
          title: title,
          note: note,
        });
        if (res && res.snapshot) {
          state.memberSnapshots.unshift(res.snapshot);
          state.memberSnapshots.sort(function (a, b) {
            return (b.effectiveDate || '').localeCompare(a.effectiveDate || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
          });
        }
        closeModal('memberSnapshotModal');
        renderMembers();
        showToast('기준 날짜 명단을 저장했어요!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleRestoreSnapshot() {
      const snap = getActiveSnapshot();
      if (!snap) return;
      if (!(await askConfirm(formatDateKr(snap.effectiveDate) + ' 기준 명단(' + (snap.members ? snap.members.length : 0) + '명)으로 현재 명단을 복원할까요?\n(기존 출석 기록은 그대로 유지됩니다.)', { icon: '📅', okText: '복원하기' }))) return;
      setLoading(true, '명단을 복원하고 있습니다...');
      try {
        const t = todayStr();
        const res = await gasCall('replaceMembersWithSnapshot', {
          effectiveDate: t,
          title: formatDateKr(snap.effectiveDate) + ' 명단에서 복원',
          sourceType: 'restore',
          note: snap.title || '',
          members: snap.members || [],
        });
        if (res && Array.isArray(res.members)) state.members = res.members;
        if (res && res.snapshot) {
          state.memberSnapshots.unshift(res.snapshot);
          state.memberSnapshots.sort(function (a, b) {
            return (b.effectiveDate || '').localeCompare(a.effectiveDate || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
          });
        }
        state.selectedSnapshotId = 'CURRENT';
        renderAll();
        showToast('선택한 날짜의 명단으로 복원했어요!');
      } catch (err) {
        showToast('복원 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeleteSnapshot() {
      const snap = getActiveSnapshot();
      if (!snap) return;
      if (!(await askConfirm('이 날짜의 저장 이력(' + formatDateKr(snap.effectiveDate) + ' · ' + (snap.title || '') + ')을 삭제할까요?\n(현재 명단은 바뀌지 않습니다.)', { danger: true }))) return;
      setLoading(true, '이력을 삭제하고 있습니다...');
      try {
        await gasCall('deleteMemberSnapshot', snap.id);
        state.memberSnapshots = state.memberSnapshots.filter(function (s) { return s.id !== snap.id; });
        state.selectedSnapshotId = 'CURRENT';
        renderMembers();
        showToast('저장 이력을 삭제했어요.');
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function openMembersPrint() {
      const snap = getActiveSnapshot();
      const list = sortMembers(snap ? (snap.members || []) : state.members);
      const subLabel = snap
        ? formatDateKr(snap.effectiveDate) + ' 기준 · ' + (snap.title || '') + ' (총 ' + list.length + '명)'
        : '현재 명단 기준 (총 ' + list.length + '명)';
      const rowsHtml = list.map(function (m, idx) {
        return (
          '<tr>' +
            '<td style="width:48px;text-align:center;">' + (idx + 1) + '</td>' +
            '<td style="width:100px;font-weight:700;">' + esc(m.name) + '</td>' +
            '<td style="width:90px;">' + esc(m.role || '일반회원') + '</td>' +
            '<td style="width:140px;">' + esc(m.phone || '-') + '</td>' +
            '<td style="width:110px;">' + esc(m.birthDate ? formatBirthDateKr(m.birthDate) : '-') + '</td>' +
            '<td>' + esc(m.note || '') + '</td>' +
          '</tr>'
        );
      }).join('');
      $('printModalTitle').textContent = '명단 인쇄 / PDF 미리보기';
      state.activePrintPayload = {
        fileName: '한나여전도회_명단_' + (snap ? snap.effectiveDate : todayStr()),
        title: '신창제일교회 한나여전도회 명단',
        subtitle: subLabel,
        tableHeader: ['번호', '이름', '직책', '연락처', '생년월일', '비고'],
        rows: list.map(function (m, idx) {
          return [
            String(idx + 1),
            m.name || '',
            m.role || '일반회원',
            m.phone || '-',
            m.birthDate ? formatBirthDateKr(m.birthDate) : '-',
            m.note || '',
          ];
        }),
        photoFileIds: [],
      };
      $('printDoc').innerHTML =
        '<h1 class="serif">신창제일교회 한나여전도회 명단</h1>' +
        '<div class="print-sub">' + esc(subLabel) + '</div>' +
        '<table class="print-table">' +
          '<thead><tr><th style="width:48px;text-align:center;">번호</th><th>이름</th><th>직책</th><th>연락처</th><th>생년월일</th><th>비고</th></tr></thead>' +
          '<tbody>' + (rowsHtml || '<tr><td colspan="6" style="text-align:center;color:#777;">등록된 회원이 없습니다.</td></tr>') + '</tbody>' +
        '</table>';
      openModal('printModal');
    }

    function openMemberModal(memberId) {
      const m = memberId ? state.members.find(function (x) { return x.id === memberId; }) : null;
      $('memberModalTitle').textContent = m ? '회원 정보 수정' : '회원 추가';
      $('memId').value = m ? m.id : '';
      $('memName').value = m ? (m.name || '') : '';
      $('memRole').value = m ? (m.role || '일반회원') : '일반회원';
      $('memPhone').value = m ? (m.phone || '') : '';
      $('memBirthDate').value = m ? (m.birthDate || '') : '';
      $('memNote').value = m ? (m.note || '') : '';
      $('deleteMemberBtn').style.display = m ? 'inline-flex' : 'none';
      openModal('memberModal');
    }

    async function handleSaveMember() {
      const id = $('memId').value;
      const existing = id ? state.members.find(function (x) { return x.id === id; }) : null;
      const payload = {
        id: id,
        name: $('memName').value.trim(),
        role: $('memRole').value,
        phone: $('memPhone').value.trim(),
        birthDate: normalizeBirthDateClient($('memBirthDate').value),
        note: $('memNote').value.trim(),
        createdAt: existing ? existing.createdAt : '',
      };
      if (!payload.name) {
        showToast('이름을 입력해 주세요.');
        return;
      }
      setLoading(true, '회원 정보를 저장하고 있습니다...');
      try {
        const saved = await gasCall('saveMember', payload);
        const idx = state.members.findIndex(function (x) { return x.id === saved.id; });
        if (idx >= 0) state.members[idx] = saved;
        else state.members.push(saved);
        closeModal('memberModal', true);
        renderAll();
        showSuccessCheck('저장되었습니다!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeleteMember() {
      const id = $('memId').value;
      if (!id) return;
      const backup = state.members.find(function (x) { return x.id === id; });
      if (!(await askConfirm('이 회원을 명단에서 삭제할까요?\n(방금 삭제한 항목은 되돌릴 수 있어요)', { danger: true }))) return;
      setLoading(true, '삭제하는 중입니다...');
      try {
        await gasCall('deleteMember', id);
        state.members = state.members.filter(function (x) { return x.id !== id; });
        state.attendance = state.attendance.filter(function (a) { return a.memberId !== id; });
        closeModal('memberModal', true);
        renderAll();
        if (backup) recordDeletedItem({ type: 'member', label: backup.name, data: backup });
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== Member Photo Import (OCR) ==================== */
    function normalizeDigits(str) {
      return String(str || '').replace(/[^0-9]/g, '');
    }

    function detectDuplicateStatus(row, rowIndex) {
      const name = (row.name || '').trim();
      const digits = normalizeDigits(row.phone);
      if (!name && !digits) return '';

      for (let i = 0; i < state.members.length; i++) {
        const m = state.members[i];
        const mName = (m.name || '').trim();
        const mDigits = normalizeDigits(m.phone);
        if (name && digits && mName === name && mDigits === digits) return 'exact';
      }
      for (let i = 0; i < state.members.length; i++) {
        const m = state.members[i];
        const mName = (m.name || '').trim();
        const mDigits = normalizeDigits(m.phone);
        if ((name && mName === name) || (digits && mDigits && mDigits === digits)) return 'partial';
      }
      // 같은 배치 안 중복 확인
      for (let j = 0; j < rowIndex; j++) {
        const other = state.ocrRows[j];
        if (!other) continue;
        const oName = (other.name || '').trim();
        const oDigits = normalizeDigits(other.phone);
        if (name && digits && oName === name && oDigits === digits) return 'exact';
        if (name && oName === name) return 'partial';
      }
      return '';
    }

    function updateOcrEngineUI() {
      const badge = $('ocrEngineBadge');
      if (!badge) return;
      if (state.ocrSettings.hasGeminiKey) {
        badge.className = 'badge badge-gold';
        badge.textContent = '✨ 손글씨 정밀 읽기 사용 중';
      } else if (state.ocrSettings.hasDriveService) {
        badge.className = 'badge badge-pine';
        badge.textContent = '기본 사진 글자 읽기 (무료)';
      } else {
        badge.className = 'badge badge-berry';
        badge.textContent = '사진 읽기 설정이 필요해요';
      }
    }

    function setOcrMode(mode) {
      state.ocrMode = mode === 'replace' ? 'replace' : 'add';
      $('ocrModeAddBtn').classList.toggle('active', state.ocrMode === 'add');
      $('ocrModeReplaceBtn').classList.toggle('active', state.ocrMode === 'replace');
      $('ocrReplaceMeta').style.display = state.ocrMode === 'replace' ? 'block' : 'none';
      $('ocrUncheckDupBtn').style.display = state.ocrMode === 'replace' ? 'none' : 'inline-flex';
      if (state.ocrMode === 'replace' && !$('ocrEffectiveDate').value) {
        const t = todayStr();
        $('ocrEffectiveDate').value = t;
        if (!$('ocrSnapshotTitle').value) {
          $('ocrSnapshotTitle').value = t.slice(0, 4) + '년 ' + Number(t.slice(5, 7)) + '월 정기 명단';
        }
      }
      renderOcrPreview();
    }

    function computeRosterDiffClient(selectedRows) {
      const usedIds = {};
      const byNamePhone = {};
      const byNameList = {};

      state.members.forEach(function (em) {
        const n = (em.name || '').trim();
        const p = normalizeDigits(em.phone);
        if (n && p) byNamePhone[n + '|' + p] = em;
        if (n) {
          if (!byNameList[n]) byNameList[n] = [];
          byNameList[n].push(em);
        }
      });

      let added = 0;
      let updated = 0;
      let kept = 0;

      selectedRows.forEach(function (inc) {
        const name = (inc.name || '').trim();
        if (!name) return;
        const phone = (inc.phone || '').trim();
        const pDigits = normalizeDigits(phone);
        const birthDate = normalizeBirthDateClient(inc.birthDate || '');
        const role = inc.role || '일반회원';

        let matched = null;
        if (pDigits && byNamePhone[name + '|' + pDigits] && !usedIds[byNamePhone[name + '|' + pDigits].id]) {
          matched = byNamePhone[name + '|' + pDigits];
        } else if (byNameList[name]) {
          const avail = byNameList[name].filter(function (c) { return !usedIds[c.id]; });
          if (avail.length === 1) matched = avail[0];
        }

        if (matched) {
          usedIds[matched.id] = true;
          const changed =
            normalizeDigits(matched.phone) !== pDigits ||
            normalizeBirthDateClient(matched.birthDate || '') !== birthDate ||
            (matched.role || '일반회원') !== role;
          if (changed) updated++;
          else kept++;
        } else {
          added++;
        }
      });

      const removedMembers = state.members.filter(function (em) { return !usedIds[em.id]; });
      return { added: added, updated: updated, kept: kept, removedMembers: removedMembers };
    }

    function updateOcrDiffBanner() {
      const box = $('ocrDiffSummary');
      if (state.ocrMode !== 'replace') {
        box.style.display = 'none';
        return;
      }
      const selected = state.ocrRows.filter(function (r) { return r.checked && (r.name || '').trim(); });
      const diff = computeRosterDiffClient(selected);
      const removedNames = diff.removedMembers.map(function (m) { return m.name; });
      box.style.display = 'flex';
      box.innerHTML =
        '<strong style="color:var(--pine-deep);margin-right:4px;">반영 예상:</strong>' +
        '<span class="badge badge-pine">신규 ' + diff.added + '</span>' +
        '<span class="badge badge-gold">수정 ' + diff.updated + '</span>' +
        '<span class="badge badge-gray">유지 ' + diff.kept + '</span>' +
        '<span class="badge badge-berry">제외 ' + diff.removedMembers.length + '</span>' +
        (removedNames.length > 0
          ? '<div class="ocr-diff-removed">제외 예정 회원: ' + esc(removedNames.join(', ')) + ' (이력에는 보관되며 출석 기록도 유지됩니다)</div>'
          : '');
    }

    async function openMemberImportModal() {
      $('ocrWarningBox').style.display = 'none';
      $('ocrRawBox').style.display = 'none';
      const t = todayStr();
      if (!$('ocrEffectiveDate').value) $('ocrEffectiveDate').value = t;
      if (!$('ocrSnapshotTitle').value) {
        $('ocrSnapshotTitle').value = t.slice(0, 4) + '년 ' + Number(t.slice(5, 7)) + '월 정기 명단';
      }
      setOcrMode(state.ocrMode);
      openModal('memberImportModal');
      try {
        const settings = await gasCall('getOcrSettings');
        state.ocrSettings = settings || state.ocrSettings;
        updateOcrEngineUI();
      } catch (err) {
        // older deployment without getOcrSettings
      }
    }

    async function handleMemberImportPhotos(fileList) {
      const files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;

      $('ocrWarningBox').style.display = 'none';
      const warnings = [];
      const newRows = [];
      const rawChunks = [];

      setLoading(true, '사진에서 명단을 읽어오는 중입니다...');
      try {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          setLoading(true, '사진 ' + (i + 1) + '/' + files.length + '장 인식 중...');
          const compressed = await compressImageToBase64(f, 1800, 0.86);
          const res = await gasCall('extractMembersFromPhoto', {
            mimeType: compressed.mimeType,
            base64Data: compressed.base64Data,
          });
          if (res && res.warning) warnings.push(res.warning);
          if (res && res.rawText) {
            rawChunks.push('[' + (f.name || '사진 ' + (i + 1)) + ']\n' + res.rawText);
          }
          const extracted = res && Array.isArray(res.members) ? res.members : [];
          extracted.forEach(function (m) {
            newRows.push({
              checked: true,
              name: m.name || '',
              role: m.role || '일반회원',
              phone: m.phone || '',
              birthDate: m.birthDate || '',
              note: m.note || '',
              lowConfidence: Boolean(m.lowConfidence),
              uncertainNote: m.uncertainNote || '',
            });
          });
        }

        const startLen = state.ocrRows.length;
        state.ocrRows = state.ocrRows.concat(newRows);
        // '기존 명단에 추가' 모드에서만 정확히 중복되는 행을 자동 체크 해제
        if (state.ocrMode === 'add') {
          for (let idx = startLen; idx < state.ocrRows.length; idx++) {
            if (detectDuplicateStatus(state.ocrRows[idx], idx) === 'exact') {
              state.ocrRows[idx].checked = false;
            }
          }
        }
        if (rawChunks.length > 0) {
          state.ocrRawText = (state.ocrRawText ? state.ocrRawText + '\n\n' : '') + rawChunks.join('\n\n');
        }

        if (warnings.length > 0) {
          $('ocrWarningBox').textContent = warnings.join(' / ');
          $('ocrWarningBox').style.display = 'block';
        }

        renderOcrPreview();

        if (newRows.length === 0) {
          $('ocrWarningBox').textContent =
            '자동으로 분리된 회원이 없습니다. [원본 텍스트]를 눌러 인식된 글자를 확인하거나, [+ 행 추가]로 입력해 보세요.';
          $('ocrWarningBox').style.display = 'block';
          $('ocrResultWrap').style.display = 'block';
          $('ocrRawBox').style.display = 'block';
          showToast('인식된 명단이 없어요. 원본 텍스트를 확인해 주세요.');
        } else {
          showToast(newRows.length + '명을 읽어왔어요! 확인 후 일괄 등록해 주세요.');
        }
      } catch (err) {
        $('ocrWarningBox').textContent = err.message;
        $('ocrWarningBox').style.display = 'block';
        showToast('인식 실패: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function renderOcrPreview() {
      const hasRows = state.ocrRows.length > 0 || Boolean(state.ocrRawText);
      $('ocrResultWrap').style.display = hasRows ? 'block' : 'none';
      $('ocrClearBtn').style.display = hasRows ? 'inline-flex' : 'none';
      $('ocrRawBox').textContent = state.ocrRawText || '(원본 텍스트 없음)';

      const roleOpts = ['일반회원', '회장', '부회장', '총무', '회계', '서기', '임원'];
      let selectedCount = 0;
      const listHtml = state.ocrRows.map(function (row, idx) {
        const dup = detectDuplicateStatus(row, idx);
        if (row.checked && (row.name || '').trim()) selectedCount++;
        const showDupWarn = state.ocrMode === 'add';
        const cardCls =
          'ocr-row-card' +
          (!row.checked ? ' unchecked' : '') +
          (row.lowConfidence ? ' low-conf' : '') +
          (showDupWarn && dup === 'exact' ? ' dup-exact' : showDupWarn && dup === 'partial' ? ' dup-partial' : '');
        const confBadge = row.lowConfidence
          ? '<span class="badge badge-gold">⚠ 확인 필요</span>'
          : '';
        const dupBadge =
          state.ocrMode === 'replace'
            ? (dup === 'exact'
                ? '<span class="badge badge-gray">유지·갱신</span>'
                : dup === 'partial'
                ? '<span class="badge badge-gold">정보 수정</span>'
                : '<span class="badge badge-pine">신규</span>')
            : (dup === 'exact'
                ? '<span class="badge badge-berry">이미 등록됨</span>'
                : dup === 'partial'
                ? '<span class="badge badge-gold">중복 확인</span>'
                : '');
        const optionsHtml = roleOpts.map(function (r) {
          return '<option value="' + r + '"' + (row.role === r ? ' selected' : '') + '>' + r + '</option>';
        }).join('');

        return (
          '<div class="' + cardCls + '" data-ocr-idx="' + idx + '">' +
            '<div class="ocr-row-head">' +
              '<label class="ocr-check-label">' +
                '<input type="checkbox" class="ocr-chk" data-ocr-idx="' + idx + '"' + (row.checked ? ' checked' : '') + ' />' +
                '<span>' + (idx + 1) + '번 회원</span>' +
                confBadge +
                dupBadge +
              '</label>' +
              '<button type="button" class="ocr-row-del" data-ocr-del="' + idx + '" title="행 삭제">×</button>' +
            '</div>' +
            '<div class="ocr-row-fields">' +
              '<input class="text-input ocr-field" data-ocr-idx="' + idx + '" data-ocr-key="name" type="text" placeholder="이름 *" value="' + esc(row.name) + '" />' +
              '<select class="select-input ocr-field" data-ocr-idx="' + idx + '" data-ocr-key="role">' + optionsHtml + '</select>' +
              '<input class="text-input ocr-field" data-ocr-idx="' + idx + '" data-ocr-key="phone" type="tel" placeholder="010-0000-0000" value="' + esc(row.phone) + '" />' +
              '<input class="text-input ocr-field" data-ocr-idx="' + idx + '" data-ocr-key="birthDate" type="text" placeholder="생년(1972) 또는 1972-03-15" value="' + esc(row.birthDate) + '" />' +
            '</div>' +
            (row.lowConfidence
              ? '<div class="ocr-conf-note">⚠ ' + esc(row.uncertainNote || '글씨가 조금 흐려요. 이름과 번호를 한 번 더 확인해 주세요.') + '</div>'
              : '') +
          '</div>'
        );
      }).join('');

      $('ocrRowsList').innerHTML = listHtml;
      updateOcrSummaryOnly();
      updateOcrDiffBanner();
    }

    function updateOcrSummaryOnly() {
      let selectedCount = 0;
      state.ocrRows.forEach(function (row) {
        if (row.checked && (row.name || '').trim()) selectedCount++;
      });
      $('ocrSummary').textContent = '총 ' + state.ocrRows.length + '명 인식 · ' + selectedCount + '명 선택됨';
      const commitBtn = $('ocrCommitBtn');
      commitBtn.disabled = selectedCount === 0;
      if (state.ocrMode === 'replace') {
        commitBtn.textContent = selectedCount > 0 ? selectedCount + '명으로 전체 업데이트' : '전체 업데이트';
      } else {
        commitBtn.textContent = selectedCount > 0 ? '선택한 ' + selectedCount + '명 명단에 등록' : '명단에 일괄 등록';
      }
      updateOcrDiffBanner();
    }

    async function handleCommitOcrMembers() {
      const toSave = state.ocrRows
        .filter(function (row) { return row.checked && (row.name || '').trim(); })
        .map(function (row) {
          return {
            name: (row.name || '').trim(),
            role: row.role || '일반회원',
            phone: (row.phone || '').trim(),
            birthDate: normalizeBirthDateClient(row.birthDate || ''),
            note: (row.note || '').trim(),
          };
        });

      if (toSave.length === 0) {
        showToast('등록할 회원을 선택해 주세요.');
        return;
      }

      if (state.ocrMode === 'replace') {
        const effectiveDate = $('ocrEffectiveDate').value || todayStr();
        const title = $('ocrSnapshotTitle').value.trim() || (formatDateKr(effectiveDate) + ' 기준 명단');
        const diff = computeRosterDiffClient(toSave);
        const warnMsg =
          formatDateKr(effectiveDate) +
          ' 기준 "' +
          title +
          '" 명단(' +
          toSave.length +
          '명)으로 전체 업데이트할까요?\n' +
          '신규 ' +
          diff.added +
          ' / 수정 ' +
          diff.updated +
          ' / 유지 ' +
          diff.kept +
          ' / 제외 ' +
          diff.removedMembers.length;
        if (!(await askConfirm(warnMsg, { icon: '📋', okText: '업데이트하기' }))) return;

        setLoading(true, '날짜별 명단으로 전체 업데이트 중입니다...');
        try {
          const res = await gasCall('replaceMembersWithSnapshot', {
            effectiveDate: effectiveDate,
            title: title,
            sourceType: 'photo',
            members: toSave,
          });
          if (res && Array.isArray(res.members)) state.members = res.members;
          if (res && res.snapshot) {
            state.memberSnapshots.unshift(res.snapshot);
            state.memberSnapshots.sort(function (a, b) {
              return (b.effectiveDate || '').localeCompare(a.effectiveDate || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
            });
          }
          state.selectedSnapshotId = 'CURRENT';
          state.ocrRows = [];
          state.ocrRawText = '';
          closeModal('memberImportModal');
          renderAll();
          showToast(formatDateKr(effectiveDate) + ' 기준 ' + toSave.length + '명으로 업데이트했어요!');
        } catch (err) {
          showToast('업데이트 오류: ' + err.message);
        } finally {
          setLoading(false);
        }
        return;
      }

      setLoading(true, toSave.length + '명을 명단에 등록하고 있습니다...');
      try {
        const res = await gasCall('saveMembersBulk', toSave);
        if (res && Array.isArray(res.members)) {
          state.members = state.members.concat(res.members);
        }
        state.ocrRows = [];
        state.ocrRawText = '';
        closeModal('memberImportModal');
        renderAll();
        showToast((res && res.count ? res.count : toSave.length) + '명을 명단에 등록했어요!');
      } catch (err) {
        showToast('일괄 등록 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== Meetings & Attendance ==================== */
    function renderMeetings() {
      const q = ($('meetingSearch').value || '').trim().toLowerCase();
      const filtered = state.meetings.filter(function (m) {
        if (!q) return true;
        return (
          (m.title || '').toLowerCase().includes(q) ||
          (m.agenda || '').toLowerCase().includes(q) ||
          (m.content || '').toLowerCase().includes(q) ||
          (m.decisions || '').toLowerCase().includes(q) ||
          (m.date || '').includes(q)
        );
      });

      const wrap = $('meetingsList');
      if (filtered.length === 0) {
        wrap.innerHTML =
          '<div class="empty-state"><div class="emoji">✦</div>기록된 회의록이 없습니다.<br/>오른쪽 위 <b>+ 새 회의록 작성</b> 버튼으로 첫 기록을 남겨보세요.</div>';
        return;
      }

      wrap.innerHTML = filtered.map(function (m) {
        const att = getMeetingAttSummary(m.id);
        const photoCount = Array.isArray(m.photos) ? m.photos.length : 0;
        return (
          '<div class="record-card" data-open-meeting="' + esc(m.id) + '">' +
            '<div class="record-top">' +
              '<div>' +
                '<div class="record-date">' + esc(formatDateKr(m.date)) + '</div>' +
                '<h4 class="record-title">' + esc(m.title) + '</h4>' +
              '</div>' +
              '<div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;">' +
                '<span class="badge badge-pine">출석 ' + att.present + '</span>' +
                '<span class="badge badge-berry">결석 ' + att.absent + '</span>' +
              '</div>' +
            '</div>' +
            (m.agenda || m.content ? '<p class="record-desc">' + esc(m.agenda || m.content) + '</p>' : '') +
            '<div class="record-meta">' +
              (photoCount > 0 ? '<span>📷 사진 ' + photoCount + '장</span>' : '') +
              (m.decisions ? '<span>✓ 결정사항 기록됨</span>' : '') +
            '</div>' +
            '<div class="record-actions">' +
              '<button class="btn btn-gold btn-sm" type="button" data-copy-meeting="' + esc(m.id) + '">카톡 복사</button>' +
              '<button class="btn btn-outline btn-sm" type="button" data-print-meeting="' + esc(m.id) + '">인쇄·PDF</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    async function openMeetingModal(meetingId) {
      const m = meetingId ? state.meetings.find(function (x) { return x.id === meetingId; }) : null;
      $('meetingModalTitle').textContent = m ? '회의록 · 출석 수정' : '새 회의록 작성';
      $('mtgId').value = m ? m.id : '';
      $('mtgDate').value = m ? (m.date || todayStr()) : todayStr();
      $('mtgTitle').value = m ? (m.title || '') : '';
      $('mtgAgenda').value = m ? (m.agenda || '') : '';
      $('mtgContent').value = m ? (m.content || '') : '';
      $('mtgDecisions').value = m ? (m.decisions || '') : '';
      $('deleteMeetingBtn').style.display = m ? 'inline-flex' : 'none';

      state.activeMeetingPhotos = m && Array.isArray(m.photos) ? m.photos.slice() : [];
      state.activeAttendanceMap = {};
      if (m) {
        state.attendance
          .filter(function (a) { return a.meetingId === m.id; })
          .forEach(function (a) { state.activeAttendanceMap[a.memberId] = a.status; });
      } else {
        // 작성 중이던 임시저장 회의록 복구 여부 확인
        const savedDraft = readMeetingDraftLocal();
        if (savedDraft) {
          const keep = await askConfirm('작성 중이던 회의록 임시본이 있어요.\n이어서 쓰시겠어요?', {
            icon: '📝',
            okText: '이어서 쓰기',
            cancelText: '새로 쓰기',
          });
          if (keep) {
            $('mtgDate').value = savedDraft.date || todayStr();
            $('mtgTitle').value = savedDraft.title || '';
            $('mtgAgenda').value = savedDraft.agenda || '';
            $('mtgContent').value = savedDraft.content || '';
            $('mtgDecisions').value = savedDraft.decisions || '';
            state.activeAttendanceMap = savedDraft.attendanceMap || {};
          } else {
            clearMeetingDraftLocal();
          }
        }
      }

      // Reset AI audio draft UI for fresh meeting editing
      clearMeetingAudio();
      if ($('attMemberSearch')) $('attMemberSearch').value = '';
      $('mtgAiHintInput').value = '';
      $('mtgAiTranscriptWrap').style.display = 'none';
      $('mtgAiTranscriptBox').style.display = 'none';
      $('mtgAiTranscriptBox').textContent = '';
      $('mtgApplyMentionedBtn').style.display = 'none';
      state.lastAiMentionedIds = [];
      state.lastAiBudgetNotes = [];
      if ($('mtgAutoBudgetChk')) $('mtgAutoBudgetChk').checked = true;

      renderAttendanceChecklist();
      renderPhotoGrid('mtgPhotoGrid', state.activeMeetingPhotos, 'meeting');
      switchMeetingStep(m ? '3' : '1');
      openModal('meetingModal');

      gasCall('getOcrSettings').then(function (settings) {
        if (settings) {
          state.ocrSettings = settings;
          updateMeetingAiKeyStatus();
          updateOcrEngineUI();
        }
      }).catch(function () {});
    }

    /* ==================== AI Meeting Minutes (Audio + Photo) ==================== */
    function updateMeetingAiKeyStatus() {
      const el = $('mtgGeminiKeyStatus');
      if (!el) return;
      el.textContent = state.ocrSettings.hasGeminiKey
        ? '✓ 현재 Gemini API 키가 저장되어 있어 바로 AI 회의록을 작성할 수 있어요.'
        : '무료 Gemini API 키를 입력해 저장하면 음성·사진 자동 회의록이 켜집니다.';
    }

    async function handleSaveMtgGeminiKey() {
      const key = ($('mtgGeminiKeyInput').value || '').trim();
      setLoading(true, 'AI 키 설정을 저장하고 있습니다...');
      try {
        const res = await gasCall('saveGeminiApiKey', key);
        state.ocrSettings.hasGeminiKey = Boolean(res && res.hasGeminiKey);
        $('mtgGeminiKeyInput').value = '';
        updateMeetingAiKeyStatus();
        updateOcrEngineUI();
        showToast(res.hasGeminiKey ? 'AI 키를 저장했어요! 이제 회의록 자동 작성을 쓸 수 있어요.' : 'AI 키를 해제했어요.');
      } catch (err) {
        showToast('설정 저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function formatTimer(sec) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
    }

    function stopRecordingIfActive_() {
      if (state.recordingTimerId) {
        clearInterval(state.recordingTimerId);
        state.recordingTimerId = null;
      }
      const btn = $('mtgRecordBtn');
      const label = $('mtgRecordLabel');
      const timerEl = $('mtgRecordTimer');
      if (btn) btn.classList.remove('recording');
      if (label) label.textContent = '① 녹음 추가';
      if (timerEl) timerEl.style.display = 'none';

      if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
        try { state.mediaRecorder.stop(); } catch (e) {}
      }
    }

    function blobToBase64(blob) {
      return new Promise(function (resolve, reject) {
        const reader = new FileReader();
        reader.onerror = function () { reject(new Error('음성 데이터를 읽지 못했습니다.')); };
        reader.onloadend = function () {
          const res = String(reader.result || '');
          const comma = res.indexOf(',');
          resolve(comma >= 0 ? res.slice(comma + 1) : res);
        };
        reader.readAsDataURL(blob);
      });
    }

    function updateAiSourceSummary() {
      const el = $('mtgAiSourceSummary');
      if (!el) return;
      const audCount = state.meetingAudios.length;
      const photoCount = state.activeMeetingPhotos.length;
      const hasHint = Boolean(($('mtgAiHintInput') && $('mtgAiHintInput').value.trim()) || $('mtgAgenda').value.trim() || $('mtgContent').value.trim() || $('mtgDecisions').value.trim());
      el.textContent =
        '현재 반영 자료: 음성 ' + audCount + '개 · 사진 ' + photoCount + '장 · 메모 ' + (hasHint ? '있음' : '없음');
    }

    function renderMeetingAudioList() {
      const wrap = $('mtgAudioListWrap');
      if (!wrap) return;
      if (state.meetingAudios.length === 0) {
        wrap.style.display = 'none';
        wrap.innerHTML = '';
        updateAiSourceSummary();
        return;
      }
      wrap.style.display = 'flex';
      wrap.innerHTML = state.meetingAudios.map(function (aud, idx) {
        const kb = Math.round((aud.byteSize || 0) / 1024);
        const sizeLabel = kb >= 1024 ? (kb / 1024).toFixed(1) + 'MB' : kb + 'KB';
        return (
          '<div class="ai-audio-item">' +
            '<div class="ai-audio-meta" style="margin-top:0;">' +
              '<span class="ai-audio-name"><strong>#' + (idx + 1) + '</strong> ' + esc(aud.name || '음성 파일') + ' (' + sizeLabel + ')</span>' +
              '<button type="button" class="ocr-row-del" data-del-audio="' + esc(aud.id) + '" title="음성 삭제">×</button>' +
            '</div>' +
            '<audio controls preload="metadata" src="' + esc(aud.objectUrl) + '"></audio>' +
          '</div>'
        );
      }).join('');
      updateAiSourceSummary();
    }

    function getTotalAudioBytes() {
      return state.meetingAudios.reduce(function (sum, a) { return sum + (a.byteSize || 0); }, 0);
    }

    function addMeetingAudio(audioObj) {
      audioObj.id = 'aud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
      state.meetingAudios.push(audioObj);
      renderMeetingAudioList();
    }

    function removeMeetingAudio(audId) {
      const idx = state.meetingAudios.findIndex(function (a) { return a.id === audId; });
      if (idx === -1) return;
      const item = state.meetingAudios[idx];
      if (item && item.objectUrl) {
        try { URL.revokeObjectURL(item.objectUrl); } catch (e) {}
      }
      state.meetingAudios.splice(idx, 1);
      renderMeetingAudioList();
    }

    function clearMeetingAudio() {
      stopRecordingIfActive_();
      state.meetingAudios.forEach(function (item) {
        if (item && item.objectUrl) {
          try { URL.revokeObjectURL(item.objectUrl); } catch (e) {}
        }
      });
      state.meetingAudios = [];
      renderMeetingAudioList();
    }

    async function handleToggleMeetingRecording() {
      if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
        stopRecordingIfActive_();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast('이 브라우저에서는 마이크 녹음을 지원하지 않아요. [음성 파일 첨부]를 이용해 주세요.');
        return;
      }
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        showToast('마이크 권한을 허용해 주세요. (' + (err.message || err) + ')');
        return;
      }

      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
      let chosenMime = '';
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported) {
        for (let i = 0; i < candidates.length; i++) {
          if (MediaRecorder.isTypeSupported(candidates[i])) {
            chosenMime = candidates[i];
            break;
          }
        }
      }

      state.recordingChunks = [];
      let recorder;
      try {
        recorder = chosenMime
          ? new MediaRecorder(stream, { mimeType: chosenMime, audioBitsPerSecond: 32000 })
          : new MediaRecorder(stream);
      } catch (e) {
        recorder = new MediaRecorder(stream);
      }
      state.mediaRecorder = recorder;

      recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) state.recordingChunks.push(ev.data);
      };
      recorder.onstop = async function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        const mimeType = (recorder.mimeType || chosenMime || 'audio/webm').split(';')[0];
        const blob = new Blob(state.recordingChunks, { type: mimeType });
        state.recordingChunks = [];
        if (blob.size < 200) {
          showToast('녹음된 내용이 너무 짧습니다.');
          return;
        }
        if (getTotalAudioBytes() + blob.size > 14 * 1024 * 1024) {
          showToast('전체 음성 용량이 14MB를 넘었어요. 필요 없는 음성을 지우고 다시 추가해 주세요.');
          return;
        }
        try {
          const b64 = await blobToBase64(blob);
          const url = URL.createObjectURL(blob);
          addMeetingAudio({
            base64Data: b64,
            mimeType: mimeType,
            name: '회의 녹음 ' + (state.meetingAudios.length + 1) + ' (' + formatTimer(state.recordingSeconds) + ')',
            byteSize: blob.size,
            objectUrl: url,
          });
          showToast('녹음 ' + state.meetingAudios.length + '번 추가 완료! 더 녹음하거나 ③ 작성하기를 눌러 주세요.');
        } catch (err) {
          showToast('녹음 처리 오류: ' + err.message);
        }
      };

      recorder.start(500);
      state.recordingSeconds = 0;
      $('mtgRecordBtn').classList.add('recording');
      $('mtgRecordLabel').textContent = '녹음 중지';
      $('mtgRecordTimer').style.display = 'inline-block';
      $('mtgRecordTimer').textContent = '00:00';
      state.recordingTimerId = setInterval(function () {
        state.recordingSeconds += 1;
        $('mtgRecordTimer').textContent = formatTimer(state.recordingSeconds);
      }, 1000);
    }

    async function handleMeetingAudioFile(fileList) {
      const files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      setLoading(true, '음성 파일을 준비하는 중입니다...');
      let added = 0;
      try {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (state.meetingAudios.length >= 6) {
            showToast('음성 파일은 한 회의록에 최대 6개까지 추가할 수 있어요.');
            break;
          }
          if (getTotalAudioBytes() + f.size > 14 * 1024 * 1024) {
            showToast('"' + (f.name || '음성') + '" 포함 시 전체 14MB를 넘어 건너뛰었어요.');
            continue;
          }
          const b64 = await blobToBase64(f);
          const url = URL.createObjectURL(f);
          addMeetingAudio({
            base64Data: b64,
            mimeType: f.type || 'audio/mp4',
            name: f.name || ('첨부 음성 ' + (state.meetingAudios.length + 1)),
            byteSize: f.size,
            objectUrl: url,
          });
          added++;
        }
        if (added > 0) {
          showToast('음성 파일 ' + added + '개 추가 완료! ③ 작성하기를 눌러 주세요.');
        }
      } catch (err) {
        showToast('음성 파일 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleGenerateMeetingMinutes() {
      stopRecordingIfActive_();
      const hintText = ($('mtgAiHintInput').value || '').trim();
      const existingDraft = [
        $('mtgAgenda').value.trim() ? '[안건] ' + $('mtgAgenda').value.trim() : '',
        $('mtgContent').value.trim() ? '[내용] ' + $('mtgContent').value.trim() : '',
        $('mtgDecisions').value.trim() ? '[결정사항] ' + $('mtgDecisions').value.trim() : '',
      ].filter(Boolean).join('\n');
      const audiosPayload = state.meetingAudios.slice(0, 6).map(function (a) {
        return { base64Data: a.base64Data, mimeType: a.mimeType, name: a.name };
      });
      const photoIds = state.activeMeetingPhotos.slice(0, 6);

      if (audiosPayload.length === 0 && photoIds.length === 0 && !hintText && !existingDraft) {
        showToast('음성 녹음, 음성 파일, 첨부 사진, 또는 메모 중 하나 이상을 넣어 주세요.');
        return;
      }

      if (!state.ocrSettings.hasGeminiKey) {
        openModal('settingsModal');
        updateMeetingAiKeyStatus();
        showToast('먼저 [설정 → AI 키 설정]에 Gemini API 키를 입력해 주세요.');
        return;
      }

      // 캐시에 있는 사진은 inline 전송(더 빠름), 없는 사진은 Drive fileId로 전달
      const inlinePhotos = [];
      const drivePhotoIds = [];
      photoIds.forEach(function (fid) {
        const cached = state.photoCache[fid];
        if (cached && cached.dataUrl && cached.dataUrl.indexOf(',') >= 0) {
          const split = cached.dataUrl.split(',');
          const mimeM = split[0].match(/data:([^;]+);/);
          inlinePhotos.push({
            mimeType: mimeM ? mimeM[1] : 'image/jpeg',
            base64Data: split[1],
          });
        } else {
          drivePhotoIds.push(fid);
        }
      });

      setLoading(
        true,
        '음성 ' + audiosPayload.length + '개 · 사진 ' + photoIds.length + '장 · 메모를 종합해 회의록 작성 중...'
      );
      try {
        const res = await gasCall('generateMeetingMinutes', {
          audios: audiosPayload,
          inlinePhotos: inlinePhotos,
          photoFileIds: drivePhotoIds,
          currentTitle: $('mtgTitle').value.trim(),
          currentDate: $('mtgDate').value,
          hintText: hintText,
          existingDraft: existingDraft,
          memberNames: state.members.map(function (m) { return m.name; }).filter(Boolean),
          memberDirectory: state.members.map(function (m) {
            return { name: m.name || '', role: m.role || '', note: m.note || '' };
          }).filter(function (m) { return Boolean(m.name); }),
        });

        if (res.title && !$('mtgTitle').value.trim()) $('mtgTitle').value = res.title;
        if (res.agenda) $('mtgAgenda').value = res.agenda;
        if (res.content) $('mtgContent').value = res.content;
        if (res.decisions) $('mtgDecisions').value = res.decisions;
        state.lastAiBudgetNotes = Array.isArray(res.budgetNotes) ? res.budgetNotes : [];
        saveMeetingDraftLocal();

        // Transcript & mentioned attendees
        const wrap = $('mtgAiTranscriptWrap');
        const hasTranscript = Boolean(res.transcript);
        const mentionedIds = [];
        if (Array.isArray(res.attendeesMentioned)) {
          res.attendeesMentioned.forEach(function (nm) {
            const found = state.members.find(function (m) { return (m.name || '').trim() === String(nm).trim(); });
            if (found && mentionedIds.indexOf(found.id) === -1) mentionedIds.push(found.id);
          });
        }
        state.lastAiMentionedIds = mentionedIds;

        if (hasTranscript || mentionedIds.length > 0) {
          wrap.style.display = 'block';
          $('mtgAiTranscriptBox').textContent = res.transcript || '(추출된 원문 요약 없음)';
          $('mtgAiTranscriptBox').style.display = 'none';
          $('mtgAiTranscriptToggleBtn').textContent = '▸ 인식 원문 / 녹취 요약 보기';
          const applyBtn = $('mtgApplyMentionedBtn');
          if (mentionedIds.length > 0) {
            applyBtn.style.display = 'inline-flex';
            applyBtn.textContent = '언급된 ' + mentionedIds.length + '명 출석 반영';
          } else {
            applyBtn.style.display = 'none';
          }
        }

        showSuccessCheck('회의록 자동 작성 완료!');
        switchMeetingStep('3');
      } catch (err) {
        showToast('AI 작성 실패: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function renderAttendanceChecklist() {
      const sorted = sortMembersForAttendance(state.members);
      const q = ($('attMemberSearch') ? $('attMemberSearch').value : '').trim().toLowerCase();
      const grid = $('attGrid');
      if (sorted.length === 0) {
        grid.innerHTML = '<div style="grid-column:1/-1;font-size:13px;color:var(--text-muted);padding:8px;">먼저 [명단] 탭에서 회원을 등록하면 여기서 출석/결석을 체크할 수 있어요.</div>';
        $('attSummary').textContent = '출석 0 / 결석 0';
        return;
      }

      let present = 0;
      let absent = 0;
      sorted.forEach(function (mem) {
        const st = state.activeAttendanceMap[mem.id];
        if (st === '출석') present++;
        if (st === '결석') absent++;
      });
      const unchecked = sorted.length - present - absent;
      $('attSummary').textContent =
        '출석 ' + present + '명 · 결석 ' + absent + '명' + (unchecked > 0 ? ' · 미체크 ' + unchecked + '명' : ' (전체 완료)');

      const visible = q
        ? sorted.filter(function (mem) {
            return (mem.name || '').toLowerCase().includes(q) || (mem.role || '').toLowerCase().includes(q);
          })
        : sorted;

      if (visible.length === 0) {
        grid.innerHTML = '<div style="grid-column:1/-1;font-size:13px;color:var(--text-muted);padding:8px;">검색된 회원이 없습니다.</div>';
        return;
      }

      grid.innerHTML = visible.map(function (mem) {
        const st = state.activeAttendanceMap[mem.id] || '';
        const itemCls = st === '출석' ? 'is-present' : st === '결석' ? 'is-absent' : '';
        return (
          '<div class="att-item ' + itemCls + '" data-att-row="' + esc(mem.id) + '">' +
            '<span class="att-name">' + esc(mem.name) + (isExecutive(mem.role) ? ' <span style="font-size:11px;color:var(--gold);">(' + esc(mem.role) + ')</span>' : '') + '</span>' +
            '<div class="att-toggle">' +
              '<button type="button" class="att-btn present ' + (st === '출석' ? 'active' : '') + '" data-att-member="' + esc(mem.id) + '" data-att-status="출석">출석</button>' +
              '<button type="button" class="att-btn absent ' + (st === '결석' ? 'active' : '') + '" data-att-member="' + esc(mem.id) + '" data-att-status="결석">결석</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    /* ==================== Full Attendance Book (Two-way Synced) ==================== */
    function getSortedMeetingsForBook() {
      return state.meetings.slice().sort(function (a, b) {
        const cmp = (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || '');
        return state.attBookSort === 'desc' ? -cmp : cmp;
      });
    }

    function buildAttendanceLookup() {
      const map = {}; // meetingId -> { memberId: status }
      state.attendance.forEach(function (a) {
        if (!a || !a.meetingId || !a.memberId) return;
        if (!map[a.meetingId]) map[a.meetingId] = {};
        map[a.meetingId][a.memberId] = a.status;
      });
      return map;
    }

    function formatShortDate(dateStr) {
      if (!dateStr) return '-';
      const parts = dateStr.split('-');
      if (parts.length !== 3) return dateStr;
      return Number(parts[1]) + '/' + Number(parts[2]);
    }

    function renderAttendanceBook() {
      const wrap = $('attBookScroll');
      if (!wrap) return;

      $('attSortAscBtn').classList.toggle('active', state.attBookSort === 'asc');
      $('attSortDescBtn').classList.toggle('active', state.attBookSort === 'desc');
      if ($('attBookMemberSort')) $('attBookMemberSort').value = state.attBookMemberSort;

      const allMembers = sortMembersForAttendance(state.members);
      const allMeetingsChrono = state.meetings.slice().sort(function (a, b) {
        return (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || '');
      });
      const meetings = getSortedMeetingsForBook();
      const lookup = buildAttendanceLookup();

      // Summary stats (always across all members & meetings)
      $('attStatMeetings').textContent = allMeetingsChrono.length;
      if (allMeetingsChrono.length > 0 && allMembers.length > 0) {
        let totalPresentAll = 0;
        allMeetingsChrono.forEach(function (mtg) {
          const mMap = lookup[mtg.id] || {};
          allMembers.forEach(function (mem) {
            if (mMap[mem.id] === '출석') totalPresentAll++;
          });
        });
        const avgRate = Math.round((totalPresentAll / (allMeetingsChrono.length * allMembers.length)) * 100);
        $('attStatRate').textContent = avgRate;

        const latestMtg = allMeetingsChrono[allMeetingsChrono.length - 1];
        const lMap = lookup[latestMtg.id] || {};
        let latestPresent = 0;
        allMembers.forEach(function (mem) {
          if (lMap[mem.id] === '출석') latestPresent++;
        });
        $('attStatLatest').textContent = latestPresent;
      } else {
        $('attStatRate').textContent = '0';
        $('attStatLatest').textContent = '0';
      }

      if (allMembers.length === 0) {
        wrap.innerHTML = '<div class="empty-state" style="border:none;border-radius:0;"><div class="emoji">✦</div>먼저 <b>[명단]</b> 탭에서 회원을 등록해 주세요.</div>';
        return;
      }
      if (meetings.length === 0) {
        wrap.innerHTML = '<div class="empty-state" style="border:none;border-radius:0;"><div class="emoji">✦</div>아직 등록된 회의가 없습니다.<br/><b>[회의록]</b> 탭에서 회의를 추가하면 출석부가 자동으로 만들어집니다.</div>';
        return;
      }

      const q = ($('attBookSearch').value || '').trim().toLowerCase();
      const roleFilter = $('attBookRoleFilter').value;
      const filteredMembers = allMembers.filter(function (m) {
        if (roleFilter === 'EXEC' && !isExecutive(m.role)) return false;
        if (roleFilter === '일반회원' && m.role !== '일반회원') return false;
        if (!q) return true;
        return (m.name || '').toLowerCase().includes(q) || (m.role || '').toLowerCase().includes(q);
      });

      if (filteredMembers.length === 0) {
        wrap.innerHTML = '<div class="empty-state" style="border:none;border-radius:0;"><div class="emoji">✦</div>검색된 회원이 없습니다.</div>';
        return;
      }

      const headCols = meetings.map(function (mtg) {
        return (
          '<th class="att-mtg-head" data-open-meeting="' + esc(mtg.id) + '" title="' + esc(formatDateKr(mtg.date) + ' · ' + (mtg.title || '') + ' (클릭하면 회의록 열기)') + '">' +
            '<span class="att-mtg-date">' + esc(formatShortDate(mtg.date)) + '</span>' +
            '<span class="att-mtg-title">' + esc(mtg.title || '회의') + '</span>' +
          '</th>'
        );
      }).join('');

      const sumCols = meetings.map(function (mtg) {
        const mMap = lookup[mtg.id] || {};
        let cnt = 0;
        filteredMembers.forEach(function (mem) {
          if (mMap[mem.id] === '출석') cnt++;
        });
        return '<td>' + cnt + '/' + filteredMembers.length + '</td>';
      }).join('');

      const bodyRows = filteredMembers.map(function (mem) {
        let memPresent = 0;
        const cells = meetings.map(function (mtg) {
          const st = (lookup[mtg.id] && lookup[mtg.id][mem.id]) || '';
          if (st === '출석') memPresent++;
          const cls = st === '출석' ? 'present' : st === '결석' ? 'absent' : '';
          const glyph = st === '출석' ? '○' : st === '결석' ? '✕' : '·';
          return (
            '<td>' +
              '<button type="button" class="att-cell-btn ' + cls + '" ' +
                'data-book-meeting="' + esc(mtg.id) + '" data-book-member="' + esc(mem.id) + '" ' +
                'title="' + esc(mem.name + ' · ' + formatDateKr(mtg.date) + ' (' + (st || '미체크') + ')') + '">' +
                glyph +
              '</button>' +
            '</td>'
          );
        }).join('');
        const rate = Math.round((memPresent / meetings.length) * 100);
        return (
          '<tr>' +
            '<td class="att-col-name">' +
              '<strong>' + esc(mem.name) + '</strong>' +
              (isExecutive(mem.role) ? '<span class="att-role-tag">' + esc(mem.role) + '</span>' : '') +
            '</td>' +
            cells +
            '<td class="att-col-rate">' + rate + '%<span class="att-rate-sub">' + memPresent + '/' + meetings.length + '회</span></td>' +
          '</tr>'
        );
      }).join('');

      wrap.innerHTML =
        '<table class="att-matrix">' +
          '<thead><tr>' +
            '<th class="att-col-name">이름 (' + filteredMembers.length + '명)</th>' +
            headCols +
            '<th class="att-col-rate">출석률</th>' +
          '</tr></thead>' +
          '<tbody>' +
            '<tr class="att-sum-row">' +
              '<td class="att-col-name">출석 합계</td>' +
              sumCols +
              '<td class="att-col-rate">' + esc($('attStatRate').textContent) + '%</td>' +
            '</tr>' +
            bodyRows +
          '</tbody>' +
        '</table>';
    }

    function handleToggleBookCell(meetingId, memberId) {
      if (!meetingId || !memberId) return;
      const idx = state.attendance.findIndex(function (a) {
        return a.meetingId === meetingId && a.memberId === memberId;
      });
      const current = idx >= 0 ? state.attendance[idx].status : '';
      // 미체크 -> 출석 -> 결석 -> 미체크 순환
      const next = current === '' ? '출석' : current === '출석' ? '결석' : '';

      if (next === '') {
        if (idx >= 0) state.attendance.splice(idx, 1);
      } else if (idx >= 0) {
        state.attendance[idx].status = next;
      } else {
        state.attendance.push({ meetingId: meetingId, memberId: memberId, status: next });
      }

      // 즉시 UI 반영 (회의록 카드 배지 + 출석부 + 홈 요약 동시 연동!)
      renderAttendanceBook();
      renderMeetings();
      renderHome();

      const statusEl = $('attSyncStatus');
      if (statusEl) {
        statusEl.textContent = '저장 중...';
        statusEl.classList.add('saving');
      }

      // 같은 회의 칸을 연달아 눌러도 한 번의 요청으로 깔끔하게 저장
      if (attBookSaveTimers[meetingId]) clearTimeout(attBookSaveTimers[meetingId]);
      attBookSaveTimers[meetingId] = setTimeout(async function () {
        delete attBookSaveTimers[meetingId];
        const listForMeeting = state.attendance
          .filter(function (a) { return a.meetingId === meetingId && (a.status === '출석' || a.status === '결석'); })
          .map(function (a) { return { memberId: a.memberId, status: a.status }; });
        try {
          const res = await gasCall('saveAttendance', meetingId, listForMeeting);
          if (res && Array.isArray(res.attendance)) {
            state.attendance = state.attendance.filter(function (a) { return a.meetingId !== meetingId; }).concat(res.attendance);
          }
          if ($('attSyncStatus')) {
            $('attSyncStatus').textContent = '✓ 회의록과 연동 저장됨';
            $('attSyncStatus').classList.remove('saving');
          }
        } catch (err) {
          if ($('attSyncStatus')) {
            $('attSyncStatus').textContent = '⚠ 저장 오류';
            $('attSyncStatus').classList.remove('saving');
          }
          showToast('출석 저장 오류: ' + err.message);
        }
      }, 450);
    }

    function openAttendanceBookPrint() {
      const members = sortMembersForAttendance(state.members);
      const meetings = state.meetings.slice().sort(function (a, b) {
        return (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || '');
      });
      if (members.length === 0 || meetings.length === 0) {
        showToast('출력할 출석 데이터가 없습니다.');
        return;
      }
      const lookup = buildAttendanceLookup();
      const header = ['이름', '직책'].concat(meetings.map(function (m) { return formatShortDate(m.date); })).concat(['출석률']);
      const rows = members.map(function (mem) {
        let p = 0;
        const marks = meetings.map(function (mtg) {
          const st = (lookup[mtg.id] && lookup[mtg.id][mem.id]) || '';
          if (st === '출석') { p++; return '○'; }
          if (st === '결석') return '✕';
          return '-';
        });
        const rate = Math.round((p / meetings.length) * 100) + '%';
        return [mem.name || '', mem.role || '일반회원'].concat(marks).concat([rate + ' (' + p + '/' + meetings.length + ')']);
      });

      state.activePrintPayload = {
        fileName: '한나여전도회_2027_전체출석부_' + todayStr(),
        title: '2027년 신창제일교회 한나여전도회 전체 출석부',
        subtitle: '재적 ' + members.length + '명 · 총 회의 ' + meetings.length + '회 (○ 출석 / ✕ 결석 / - 미체크)',
        tableHeader: header,
        rows: rows,
        photoFileIds: [],
      };

      const thHtml = header.map(function (h) { return '<th style="width:auto;text-align:center;">' + esc(h) + '</th>'; }).join('');
      const tbHtml = rows.map(function (r) {
        return '<tr>' + r.map(function (cell, idx) {
          const cls = cell === '○' ? 'print-att-present' : cell === '✕' ? 'print-att-absent' : '';
          return '<td style="text-align:' + (idx < 2 ? 'left' : 'center') + ';" class="' + cls + '">' + esc(cell) + '</td>';
        }).join('') + '</tr>';
      }).join('');

      $('printModalTitle').textContent = '전체 출석부 인쇄 / PDF 미리보기';
      $('printDoc').innerHTML =
        '<h1 class="serif">2027년 신창제일교회 한나여전도회 전체 출석부</h1>' +
        '<div class="print-sub">재적 ' + members.length + '명 · 총 회의 ' + meetings.length + '회 (○ 출석 / ✕ 결석 / - 미체크)</div>' +
        '<table class="print-table" style="font-size:11.5px;"><thead><tr>' + thHtml + '</tr></thead><tbody>' + tbHtml + '</tbody></table>';
      openModal('printModal');
    }

    function getDraftMeetingObject() {
      const attList = Object.keys(state.activeAttendanceMap).map(function (memberId) {
        return { memberId: memberId, status: state.activeAttendanceMap[memberId] };
      });
      return {
        id: $('mtgId').value,
        date: $('mtgDate').value,
        title: $('mtgTitle').value.trim(),
        agenda: $('mtgAgenda').value.trim(),
        content: $('mtgContent').value.trim(),
        decisions: $('mtgDecisions').value.trim(),
        photos: state.activeMeetingPhotos.slice(),
        _attList: attList,
      };
    }

    function extractBudgetMemoFromMeeting(meetingObj) {
      const lines = [];
      // 1순위: AI가 음성·사진에서 뽑아준 예산 항목
      if (Array.isArray(state.lastAiBudgetNotes) && state.lastAiBudgetNotes.length > 0) {
        state.lastAiBudgetNotes.forEach(function (b) {
          const t = (b.title || '').trim();
          const m = (b.memo || '').trim();
          if (t || m) lines.push('• ' + (t ? t + (m ? ': ' + m : '') : m));
        });
      }
      // 2순위: 회의록 본문에서 예산·금액 관련 문장 자동 추출
      const budgetKeyword = /(예산|회비|헌금|결산|지출|수입|잔액|비용|금액|후원|찬조|장보기|식비|다과비|버스비|지원금|만원|천원|\d[\d,]*\s*원)/;
      const combined = [meetingObj.agenda || '', meetingObj.content || '', meetingObj.decisions || ''].join('\n');
      combined.split(/\r?\n/).forEach(function (rawLine) {
        const line = rawLine.trim();
        if (!line || !budgetKeyword.test(line)) return;
        const already = lines.some(function (l) { return l.indexOf(line) !== -1; });
        if (!already) lines.push('• ' + line);
      });
      return lines.join('\n');
    }

    async function handleSaveMeeting() {
      const draft = getDraftMeetingObject();
      if (!draft.date) { showToast('회의 날짜를 선택해 주세요.'); return; }
      if (!draft.title) { showToast('회의 제목을 입력해 주세요.'); return; }
      const existing = draft.id ? state.meetings.find(function (x) { return x.id === draft.id; }) : null;
      const attList = draft._attList;
      delete draft._attList;
      draft.createdAt = existing ? existing.createdAt : '';

      const autoBudgetEnabled = Boolean($('mtgAutoBudgetChk') && $('mtgAutoBudgetChk').checked);
      const autoBudgetMemo = autoBudgetEnabled ? extractBudgetMemoFromMeeting(draft) : '';

      setLoading(true, '회의록과 출석을 저장하고 있습니다...');
      try {
        const res = await gasCall('saveMeeting', draft, attList);
        const saved = res.meeting;
        const idx = state.meetings.findIndex(function (x) { return x.id === saved.id; });
        if (idx >= 0) state.meetings[idx] = saved;
        else state.meetings.push(saved);
        state.meetings.sort(function (a, b) {
          return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
        });

        state.attendance = state.attendance.filter(function (a) { return a.meetingId !== saved.id; });
        if (Array.isArray(res.attendance)) {
          state.attendance = state.attendance.concat(res.attendance);
        }

        // 회의록 속 예산 내용이 있으면 [예산기록] 탭에 자동 메모(동일 회의 재저장 시 중복 없이 갱신)
        let savedAutoBudget = false;
        if (autoBudgetEnabled && autoBudgetMemo) {
          try {
            const budgetTag = '[회의록연동:' + saved.id + ']';
            const existingBudget = state.budgets.find(function (b) {
              return (b.memo || '').indexOf(budgetTag) !== -1;
            });
            const budgetPayload = {
              id: existingBudget ? existingBudget.id : '',
              date: saved.date,
              title: '[회의록] ' + saved.title + ' 예산 메모',
              memo: autoBudgetMemo + '\n\n' + budgetTag,
              photos: existingBudget && Array.isArray(existingBudget.photos) ? existingBudget.photos : [],
              createdAt: existingBudget ? existingBudget.createdAt : '',
            };
            const savedB = await gasCall('saveBudget', budgetPayload);
            const bIdx = state.budgets.findIndex(function (b) { return b.id === savedB.id; });
            if (bIdx >= 0) state.budgets[bIdx] = savedB;
            else state.budgets.push(savedB);
            state.budgets.sort(function (a, b) {
              return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
            });
            savedAutoBudget = true;
          } catch (budgetErr) {
            // 회의록 저장 자체는 성공했으므로 조용히 안내만
          }
        }

        clearMeetingDraftLocal();
        state.lastAiBudgetNotes = [];
        closeModal('meetingModal', true);
        renderAll();
        showSuccessCheck(savedAutoBudget ? '회의록 + 예산 메모 저장 완료!' : '회의록 저장 완료!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeleteMeeting() {
      const id = $('mtgId').value;
      if (!id) return;
      const backupMtg = state.meetings.find(function (x) { return x.id === id; });
      const backupAtt = state.attendance.filter(function (a) { return a.meetingId === id; });
      if (!(await askConfirm('이 회의록과 출석 기록을 삭제할까요?\n(방금 삭제한 항목은 되돌릴 수 있어요)', { danger: true }))) return;
      setLoading(true, '회의록을 삭제하고 있습니다...');
      try {
        await gasCall('deleteMeeting', id);
        state.meetings = state.meetings.filter(function (x) { return x.id !== id; });
        state.attendance = state.attendance.filter(function (a) { return a.meetingId !== id; });
        closeModal('meetingModal', true);
        renderAll();
        if (backupMtg) recordDeletedItem({ type: 'meeting', label: backupMtg.title, data: backupMtg, attendance: backupAtt });
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function buildMeetingShareText(m, attRows) {
      const presentNames = [];
      const absentNames = [];
      attRows.forEach(function (a) {
        const mem = state.members.find(function (x) { return x.id === a.memberId; });
        if (!mem) return;
        if (a.status === '출석') presentNames.push(mem.name);
        if (a.status === '결석') absentNames.push(mem.name);
      });

      const lines = [
        '[신창제일교회 한나여전도회 회의록]',
        '• 날짜: ' + (m.date ? formatDateKr(m.date) : '-'),
        '• 제목: ' + (m.title || '-'),
        '• 출석: ' + presentNames.length + '명' + (presentNames.length ? ' (' + presentNames.join(', ') + ')' : ''),
        '• 결석: ' + absentNames.length + '명' + (absentNames.length ? ' (' + absentNames.join(', ') + ')' : ''),
      ];
      if (m.agenda) lines.push('\n[안건]\n' + m.agenda);
      if (m.content) lines.push('\n[회의 내용]\n' + m.content);
      if (m.decisions) lines.push('\n[결정사항]\n' + m.decisions);
      return lines.join('\n');
    }

    async function copyTextSafe(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          showToast('카톡 공유용으로 복사했어요!');
          return;
        } catch (e) {
          // fallback below
        }
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast('카톡 공유용으로 복사했어요!');
      } catch (e) {
        prompt('아래 내용을 길게 눌러 복사해 주세요.', text);
      }
      document.body.removeChild(ta);
    }

    function openMeetingPrint(m, attRows) {
      const attMap = {};
      attRows.forEach(function (a) {
        if (a && a.memberId && a.status) attMap[a.memberId] = a.status;
      });

      const presentNames = [];
      const absentNames = [];
      attRows.forEach(function (a) {
        const mem = state.members.find(function (x) { return x.id === a.memberId; });
        if (!mem) return;
        if (a.status === '출석') presentNames.push(mem.name);
        if (a.status === '결석') absentNames.push(mem.name);
      });
      const attText =
        '출석 ' + presentNames.length + '명' + (presentNames.length ? ' (' + presentNames.join(', ') + ')' : '') +
        ' / 결석 ' + absentNames.length + '명' + (absentNames.length ? ' (' + absentNames.join(', ') + ')' : '');
      const photoIds = Array.isArray(m.photos) ? m.photos.filter(Boolean) : [];

      // [별첨] 참석자 명단 (기본 나이순: 연장자 먼저)
      const sortedMembers = sortMembersForAttendance(state.members);
      const rosterSummary =
        '재적 ' + sortedMembers.length + '명 · 출석 ' + presentNames.length + '명 · 결석 ' + absentNames.length + '명';
      const appendixRows = sortedMembers.map(function (mem, idx) {
        const st = attMap[mem.id] || '미체크';
        return [
          String(idx + 1),
          mem.name || '',
          mem.role || '일반회원',
          mem.phone || '-',
          st,
          mem.note || '',
        ];
      });

      state.activePrintPayload = {
        fileName: '회의록_' + (m.date || todayStr()) + '_' + (m.title || '기록'),
        title: '신창제일교회 한나여전도회 회의록',
        subtitle: '2027년 서기 공식 기록 · ' + (formatDateKr(m.date) || ''),
        rows: [
          ['회의 날짜', formatDateKr(m.date) || '-'],
          ['회의 제목', m.title || '-'],
          ['출석 현황', attText],
          ['안건', m.agenda || '-'],
          ['회의 내용', m.content || '-'],
          ['결정사항', m.decisions || '-'],
        ],
        photoFileIds: photoIds,
        appendix: sortedMembers.length > 0
          ? {
              title: '[별첨] 참석자 명단',
              subtitle: (formatDateKr(m.date) || '-') + ' · ' + (m.title || '회의'),
              tableHeader: ['번호', '이름', '직책', '연락처', '출석 여부', '비고'],
              rows: appendixRows,
              summary: rosterSummary,
            }
          : null,
      };

      const photosHtml = photoIds.length
        ? '<div style="margin-top:16px;"><div style="font-size:13px;font-weight:700;color:#1E4331;margin-bottom:8px;">첨부 사진 (' + photoIds.length + '장)</div>' +
            photoIds.map(function (fid) {
              const cached = state.photoCache[fid];
              return cached
                ? '<div style="margin-bottom:10px;text-align:center;"><img src="' + cached.dataUrl + '" style="max-width:100%;max-height:360px;border:1px solid #DDD;border-radius:6px;" /></div>'
                : '<div style="font-size:12px;color:#777;margin-bottom:6px;">(미리보기 사진 로딩 중 · <b>PDF 파일 저장</b> 시 구글 드라이브에서 자동 포함됩니다)</div>';
            }).join('') +
          '</div>'
        : '';

      const appendixHtml = sortedMembers.length > 0
        ? '<div class="print-appendix">' +
            '<h1 class="serif" style="font-size:18px;">[별첨] 참석자 명단</h1>' +
            '<div class="print-sub">' + esc(formatDateKr(m.date) || '-') + ' · ' + esc(m.title || '회의') + '</div>' +
            '<table class="print-table">' +
              '<thead><tr>' +
                '<th style="width:44px;text-align:center;">번호</th>' +
                '<th style="width:88px;">이름</th>' +
                '<th style="width:82px;">직책</th>' +
                '<th style="width:130px;">연락처</th>' +
                '<th style="width:74px;text-align:center;">출석</th>' +
                '<th>비고</th>' +
              '</tr></thead>' +
              '<tbody>' +
                sortedMembers.map(function (mem, idx) {
                  const st = attMap[mem.id] || '미체크';
                  const stCls = st === '출석' ? 'print-att-present' : st === '결석' ? 'print-att-absent' : 'print-att-none';
                  return (
                    '<tr>' +
                      '<td style="text-align:center;">' + (idx + 1) + '</td>' +
                      '<td style="font-weight:700;">' + esc(mem.name || '') + '</td>' +
                      '<td>' + esc(mem.role || '일반회원') + '</td>' +
                      '<td>' + esc(mem.phone || '-') + '</td>' +
                      '<td style="text-align:center;" class="' + stCls + '">' + esc(st) + '</td>' +
                      '<td>' + esc(mem.note || '') + '</td>' +
                    '</tr>'
                  );
                }).join('') +
              '</tbody>' +
            '</table>' +
            '<div class="print-appendix-summary">' + esc(rosterSummary) + '</div>' +
          '</div>'
        : '';

      $('printModalTitle').textContent = '회의록 인쇄 / PDF 미리보기';
      $('printDoc').innerHTML =
        '<h1 class="serif">신창제일교회 한나여전도회 회의록</h1>' +
        '<div class="print-sub">2027년 서기 공식 기록</div>' +
        '<table class="print-table">' +
          '<tr><th>회의 날짜</th><td>' + esc(formatDateKr(m.date) || '-') + '</td></tr>' +
          '<tr><th>회의 제목</th><td>' + esc(m.title || '-') + '</td></tr>' +
          '<tr><th>출석 현황</th><td>' + esc(attText) + '</td></tr>' +
          '<tr><th>안건</th><td><p class="print-section-text">' + esc(m.agenda || '-') + '</p></td></tr>' +
          '<tr><th>회의 내용</th><td><p class="print-section-text">' + esc(m.content || '-') + '</p></td></tr>' +
          '<tr><th>결정사항</th><td><p class="print-section-text">' + esc(m.decisions || '-') + '</p></td></tr>' +
        '</table>' +
        photosHtml +
        appendixHtml;
      openModal('printModal');
    }

    /* ==================== Business Plans (List + Calendar) ==================== */
    function populatePlanMonthFilter() {
      const sel = $('planMonthFilter');
      const cur = sel.value || 'ALL';
      let opts = '<option value="ALL">전체 월</option>';
      for (let m = 1; m <= 12; m++) {
        const ym = '2027-' + ('0' + m).slice(-2);
        opts += '<option value="' + ym + '">2027년 ' + m + '월</option>';
      }
      sel.innerHTML = opts;
      sel.value = cur;
    }

    function renderPlans() {
      populatePlanMonthFilter();
      const isList = state.planViewMode === 'list';
      $('planListModeBtn').classList.toggle('active', isList);
      $('planCalModeBtn').classList.toggle('active', !isList);
      $('plansListWrap').style.display = isList ? 'block' : 'none';
      $('plansCalendarWrap').style.display = isList ? 'none' : 'block';

      if (isList) renderPlansList();
      else renderPlansCalendar();
    }

    function renderPlansList() {
      const mf = $('planMonthFilter').value;
      const sf = $('planStatusFilter').value;
      const filtered = state.plans.filter(function (p) {
        if (mf !== 'ALL' && p.yearMonth !== mf) return false;
        if (sf !== 'ALL' && p.status !== sf) return false;
        return true;
      });
      const wrap = $('plansList');
      if (filtered.length === 0) {
        wrap.innerHTML = '<div class="empty-state"><div class="emoji">✦</div>등록된 사업계획이 없습니다.<br/>오른쪽 위 <b>+ 사업계획 추가</b> 버튼으로 2027년 계획을 기록해 보세요.</div>';
        return;
      }
      wrap.innerHTML = filtered.map(function (p) {
        const badgeCls = p.status === '완료' ? 'badge-gray' : p.status === '진행' ? 'badge-gold' : 'badge-pine';
        const periodLabel = p.date
          ? formatDateKr(p.date)
          : (p.yearMonth ? p.yearMonth.replace('-', '년 ') + '월 (날짜 미정)' : '시기 미정');
        return (
          '<div class="record-card" data-open-plan="' + esc(p.id) + '">' +
            '<div class="record-top">' +
              '<div>' +
                '<div class="record-date">' + esc(periodLabel) + '</div>' +
                '<h4 class="record-title">' + esc(p.title) + '</h4>' +
              '</div>' +
              '<span class="badge ' + badgeCls + '">' + esc(p.status || '예정') + '</span>' +
            '</div>' +
            (p.description ? '<p class="record-desc">' + esc(p.description) + '</p>' : '') +
          '</div>'
        );
      }).join('');
    }

    function renderPlansCalendar() {
      const y = state.calYear;
      const m = state.calMonth;
      const ym = y + '-' + ('0' + m).slice(-2);
      $('calMonthLabel').textContent = y + '년 ' + m + '월';

      // Undated plans for this month
      const undated = state.plans.filter(function (p) { return p.yearMonth === ym && !p.date; });
      const undatedBox = $('calUndatedBox');
      if (undated.length > 0) {
        undatedBox.style.display = 'block';
        $('calUndatedChips').innerHTML = undated.map(function (p) {
          return '<button type="button" class="cal-chip" data-open-plan="' + esc(p.id) + '">' + esc(p.title) + ' (' + esc(p.status || '예정') + ')</button>';
        }).join('');
      } else {
        undatedBox.style.display = 'none';
      }

      const firstDow = new Date(y, m - 1, 1).getDay();
      const daysInMonth = new Date(y, m, 0).getDate();
      const today = todayStr();

      const dows = ['일', '월', '화', '수', '목', '금', '토'];
      let html = dows.map(function (d, idx) {
        const cls = idx === 0 ? 'sun' : idx === 6 ? 'sat' : '';
        return '<div class="cal-dow ' + cls + '">' + d + '</div>';
      }).join('');

      for (let i = 0; i < firstDow; i++) {
        html += '<div class="cal-cell empty"></div>';
      }
      for (let day = 1; day <= daysInMonth; day++) {
        const ds = ym + '-' + ('0' + day).slice(-2);
        const dayEvents = state.plans.filter(function (p) { return p.date === ds; });
        const eventsHtml = dayEvents.map(function (p) {
          const evCls = p.status === '완료' ? 'done' : p.status === '진행' ? 'doing' : '';
          return '<button type="button" class="cal-event ' + evCls + '" data-open-plan="' + esc(p.id) + '" title="' + esc(p.title) + '">' + esc(p.title) + '</button>';
        }).join('');
        html +=
          '<div class="cal-cell ' + (ds === today ? 'today' : '') + '">' +
            '<div class="cal-day-num">' + day + '</div>' +
            eventsHtml +
          '</div>';
      }
      const totalCells = firstDow + daysInMonth;
      const tail = (7 - (totalCells % 7)) % 7;
      for (let k = 0; k < tail; k++) {
        html += '<div class="cal-cell empty"></div>';
      }

      $('calGrid').innerHTML = html;
    }

    /* ==================== Plan Photo Import (OCR / AI) ==================== */
    function openPlanImportModal() {
      $('planOcrWarningBox').style.display = 'none';
      $('planOcrRawBox').style.display = 'none';
      renderPlanOcrPreview();
      openModal('planImportModal');
    }

    async function handlePlanImportPhotos(fileList) {
      const files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      $('planOcrWarningBox').style.display = 'none';
      const warnings = [];
      const newRows = [];
      const rawChunks = [];

      setLoading(true, '사진에서 사업계획을 읽어오는 중입니다...');
      try {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          setLoading(true, '사진 ' + (i + 1) + '/' + files.length + '장 인식 중...');
          const compressed = await compressImageToBase64(f, 1800, 0.86);
          const res = await gasCall('extractPlansFromPhoto', {
            mimeType: compressed.mimeType,
            base64Data: compressed.base64Data,
            defaultYear: '2027',
          });
          if (res && res.warning) warnings.push(res.warning);
          if (res && res.rawText) rawChunks.push('[' + (f.name || '사진 ' + (i + 1)) + ']\n' + res.rawText);
          (res && Array.isArray(res.plans) ? res.plans : []).forEach(function (p) {
            newRows.push({
              checked: true,
              yearMonth: p.yearMonth || '2027-01',
              date: p.date || '',
              title: p.title || '',
              description: p.description || '',
              status: p.status || '예정',
            });
          });
        }
        state.planOcrRows = state.planOcrRows.concat(newRows);
        if (rawChunks.length > 0) {
          state.planOcrRawText = (state.planOcrRawText ? state.planOcrRawText + '\n\n' : '') + rawChunks.join('\n\n');
        }
        if (warnings.length > 0) {
          $('planOcrWarningBox').textContent = warnings.join(' / ');
          $('planOcrWarningBox').style.display = 'block';
        }
        renderPlanOcrPreview();
        if (newRows.length === 0) {
          $('planOcrWarningBox').textContent = '자동으로 분리된 사업계획이 없습니다. [원본 텍스트]를 확인하거나 [+ 행 추가]로 입력해 주세요.';
          $('planOcrWarningBox').style.display = 'block';
          $('planOcrResultWrap').style.display = 'block';
          $('planOcrRawBox').style.display = 'block';
        } else {
          showToast(newRows.length + '건의 사업계획을 읽어왔어요! 확인 후 등록해 주세요.');
        }
      } catch (err) {
        $('planOcrWarningBox').textContent = err.message;
        $('planOcrWarningBox').style.display = 'block';
        showToast('인식 실패: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function updatePlanOcrSummary() {
      const cnt = state.planOcrRows.filter(function (r) { return r.checked && (r.title || '').trim(); }).length;
      $('planOcrSummary').textContent = '총 ' + state.planOcrRows.length + '건 인식 · ' + cnt + '건 선택됨';
      const btn = $('planOcrCommitBtn');
      btn.disabled = cnt === 0;
      btn.textContent = cnt > 0 ? '선택한 ' + cnt + '건 사업계획에 등록' : '사업계획에 일괄 등록';
    }

    function renderPlanOcrPreview() {
      const hasRows = state.planOcrRows.length > 0 || Boolean(state.planOcrRawText);
      $('planOcrResultWrap').style.display = hasRows ? 'block' : 'none';
      $('planOcrClearBtn').style.display = hasRows ? 'inline-flex' : 'none';
      $('planOcrRawBox').textContent = state.planOcrRawText || '(원본 텍스트 없음)';

      $('planOcrRowsList').innerHTML = state.planOcrRows.map(function (row, idx) {
        const statusOpts = ['예정', '진행', '완료'].map(function (s) {
          return '<option value="' + s + '"' + (row.status === s ? ' selected' : '') + '>' + s + '</option>';
        }).join('');
        return (
          '<div class="ocr-row-card' + (!row.checked ? ' unchecked' : '') + '">' +
            '<div class="ocr-row-head">' +
              '<label class="ocr-check-label">' +
                '<input type="checkbox" class="plan-ocr-chk" data-plan-ocr-idx="' + idx + '"' + (row.checked ? ' checked' : '') + ' />' +
                '<span>' + (idx + 1) + '번 계획</span>' +
              '</label>' +
              '<button type="button" class="ocr-row-del" data-plan-ocr-del="' + idx + '" title="삭제">×</button>' +
            '</div>' +
            '<div class="ocr-row-fields" style="grid-template-columns:1fr 1fr 1fr;">' +
              '<input class="text-input plan-ocr-field" data-plan-ocr-idx="' + idx + '" data-plan-ocr-key="yearMonth" type="month" value="' + esc(row.yearMonth) + '" />' +
              '<input class="text-input plan-ocr-field" data-plan-ocr-idx="' + idx + '" data-plan-ocr-key="date" type="date" value="' + esc(row.date) + '" />' +
              '<select class="select-input plan-ocr-field" data-plan-ocr-idx="' + idx + '" data-plan-ocr-key="status">' + statusOpts + '</select>' +
            '</div>' +
            '<input class="text-input plan-ocr-field" style="height:36px;margin-top:6px;font-size:13px;" data-plan-ocr-idx="' + idx + '" data-plan-ocr-key="title" type="text" placeholder="사업명 *" value="' + esc(row.title) + '" />' +
            '<input class="text-input plan-ocr-field" style="height:36px;margin-top:6px;font-size:13px;" data-plan-ocr-idx="' + idx + '" data-plan-ocr-key="description" type="text" placeholder="내용 / 장소 / 메모" value="' + esc(row.description) + '" />' +
          '</div>'
        );
      }).join('');
      updatePlanOcrSummary();
    }

    async function handleCommitPlanOcr() {
      const toSave = state.planOcrRows
        .filter(function (r) { return r.checked && (r.title || '').trim(); })
        .map(function (r) {
          return {
            yearMonth: r.date ? r.date.slice(0, 7) : (r.yearMonth || '2027-01'),
            date: r.date || '',
            title: (r.title || '').trim(),
            description: (r.description || '').trim(),
            status: r.status || '예정',
          };
        });
      if (toSave.length === 0) { showToast('등록할 사업계획을 선택해 주세요.'); return; }
      setLoading(true, toSave.length + '건을 사업계획에 등록하고 있습니다...');
      try {
        const res = await gasCall('savePlansBulk', toSave);
        if (res && Array.isArray(res.plans)) state.plans = state.plans.concat(res.plans);
        state.plans.sort(function (a, b) {
          const ymCmp = (a.yearMonth || '').localeCompare(b.yearMonth || '');
          if (ymCmp !== 0) return ymCmp;
          return (a.date || '9999-99-99').localeCompare(b.date || '9999-99-99');
        });
        state.planOcrRows = [];
        state.planOcrRawText = '';
        closeModal('planImportModal');
        renderAll();
        showSuccessCheck((res && res.count ? res.count : toSave.length) + '건 등록 완료!');
      } catch (err) {
        showToast('등록 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function openPlanModal(planId) {
      const p = planId ? state.plans.find(function (x) { return x.id === planId; }) : null;
      $('planModalTitle').textContent = p ? '사업계획 수정' : '사업계획 추가';
      $('plnId').value = p ? p.id : '';
      $('plnYearMonth').value = p ? (p.yearMonth || '2027-01') : state.calYear + '-' + ('0' + state.calMonth).slice(-2);
      $('plnDate').value = p ? (p.date || '') : '';
      $('plnTitle').value = p ? (p.title || '') : '';
      $('plnStatus').value = p ? (p.status || '예정') : '예정';
      $('plnDescription').value = p ? (p.description || '') : '';
      $('deletePlanBtn').style.display = p ? 'inline-flex' : 'none';
      openModal('planModal');
    }

    async function handleSavePlan() {
      const id = $('plnId').value;
      const existing = id ? state.plans.find(function (x) { return x.id === id; }) : null;
      const dateVal = $('plnDate').value;
      const ymVal = dateVal ? dateVal.slice(0, 7) : $('plnYearMonth').value;
      const payload = {
        id: id,
        yearMonth: ymVal,
        date: dateVal,
        title: $('plnTitle').value.trim(),
        status: $('plnStatus').value,
        description: $('plnDescription').value.trim(),
        createdAt: existing ? existing.createdAt : '',
      };
      if (!payload.title) { showToast('사업명을 입력해 주세요.'); return; }
      if (!payload.yearMonth) { showToast('시기(년-월)를 선택해 주세요.'); return; }

      setLoading(true, '사업계획을 저장하고 있습니다...');
      try {
        const saved = await gasCall('savePlan', payload);
        const idx = state.plans.findIndex(function (x) { return x.id === saved.id; });
        if (idx >= 0) state.plans[idx] = saved;
        else state.plans.push(saved);
        state.plans.sort(function (a, b) {
          const ymCmp = (a.yearMonth || '').localeCompare(b.yearMonth || '');
          if (ymCmp !== 0) return ymCmp;
          return (a.date || '9999-99-99').localeCompare(b.date || '9999-99-99');
        });
        closeModal('planModal', true);
        renderAll();
        showSuccessCheck('저장되었습니다!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeletePlan() {
      const id = $('plnId').value;
      if (!id) return;
      const backup = state.plans.find(function (x) { return x.id === id; });
      if (!(await askConfirm('이 사업계획을 삭제할까요?\n(방금 삭제한 항목은 되돌릴 수 있어요)', { danger: true }))) return;
      setLoading(true, '삭제하는 중입니다...');
      try {
        await gasCall('deletePlan', id);
        state.plans = state.plans.filter(function (x) { return x.id !== id; });
        closeModal('planModal', true);
        renderAll();
        if (backup) recordDeletedItem({ type: 'plan', label: backup.title, data: backup });
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function openPlansPrint() {
      $('printModalTitle').textContent = '2027 사업계획 인쇄 / PDF 미리보기';
      state.activePrintPayload = {
        fileName: '한나여전도회_2027_사업계획',
        title: '2027년 신창제일교회 한나여전도회 사업계획',
        subtitle: '서기 공식 기록 (총 ' + state.plans.length + '건)',
        tableHeader: ['시기 / 날짜', '사업명', '내용 / 메모', '상태'],
        rows: state.plans.map(function (p) {
          const period = p.date ? formatDateKr(p.date) : (p.yearMonth ? p.yearMonth.replace('-', '년 ') + '월' : '-');
          return [period, p.title || '', p.description || '-', p.status || '예정'];
        }),
        photoFileIds: [],
      };
      const rows = state.plans.map(function (p) {
        const period = p.date ? formatDateKr(p.date) : (p.yearMonth ? p.yearMonth.replace('-', '년 ') + '월' : '-');
        return (
          '<tr>' +
            '<td style="width:120px;font-weight:600;">' + esc(period) + '</td>' +
            '<td style="width:180px;font-weight:700;">' + esc(p.title) + '</td>' +
            '<td>' + esc(p.description || '-') + '</td>' +
            '<td style="width:72px;text-align:center;">' + esc(p.status || '예정') + '</td>' +
          '</tr>'
        );
      }).join('');
      $('printDoc').innerHTML =
        '<h1 class="serif">2027년 신창제일교회 한나여전도회 사업계획</h1>' +
        '<div class="print-sub">서기 공식 기록</div>' +
        '<table class="print-table">' +
          '<thead><tr><th>시기 / 날짜</th><th>사업명</th><th>내용 / 메모</th><th style="text-align:center;">상태</th></tr></thead>' +
          '<tbody>' + (rows || '<tr><td colspan="4" style="text-align:center;color:#777;">등록된 사업계획이 없습니다.</td></tr>') + '</tbody>' +
        '</table>';
      openModal('printModal');
    }

    /* ==================== Budget Records ==================== */
    function renderBudgets() {
      const q = ($('budgetSearch').value || '').trim().toLowerCase();
      const filtered = state.budgets.filter(function (b) {
        if (!q) return true;
        return (
          (b.title || '').toLowerCase().includes(q) ||
          (b.memo || '').toLowerCase().includes(q) ||
          (b.date || '').includes(q)
        );
      });
      const wrap = $('budgetsList');
      if (filtered.length === 0) {
        wrap.innerHTML = '<div class="empty-state"><div class="emoji">✦</div>기록된 예산 메모가 없습니다.<br/>회계님이 보내준 결산표 사진과 메모를 편하게 남겨보세요.</div>';
        return;
      }
      wrap.innerHTML = filtered.map(function (b) {
        const photoCount = Array.isArray(b.photos) ? b.photos.length : 0;
        return (
          '<div class="record-card" data-open-budget="' + esc(b.id) + '">' +
            '<div class="record-top">' +
              '<div>' +
                '<div class="record-date">' + esc(formatDateKr(b.date)) + '</div>' +
                '<h4 class="record-title">' + esc(b.title) + '</h4>' +
              '</div>' +
              (photoCount > 0 ? '<span class="badge badge-gold">📷 ' + photoCount + '장</span>' : '') +
            '</div>' +
            (b.memo ? '<p class="record-desc">' + esc(b.memo) + '</p>' : '') +
          '</div>'
        );
      }).join('');
    }

    function openBudgetModal(budgetId) {
      const b = budgetId ? state.budgets.find(function (x) { return x.id === budgetId; }) : null;
      $('budgetModalTitle').textContent = b ? '예산 메모 수정' : '예산 메모 추가';
      $('bdgId').value = b ? b.id : '';
      $('bdgDate').value = b ? (b.date || todayStr()) : todayStr();
      $('bdgTitle').value = b ? (b.title || '') : '';
      $('bdgMemo').value = b ? (b.memo || '') : '';
      $('deleteBudgetBtn').style.display = b ? 'inline-flex' : 'none';
      state.activeBudgetPhotos = b && Array.isArray(b.photos) ? b.photos.slice() : [];
      renderPhotoGrid('bdgPhotoGrid', state.activeBudgetPhotos, 'budget');
      openModal('budgetModal');
    }

    async function handleSaveBudget() {
      const id = $('bdgId').value;
      const existing = id ? state.budgets.find(function (x) { return x.id === id; }) : null;
      const payload = {
        id: id,
        date: $('bdgDate').value,
        title: $('bdgTitle').value.trim(),
        memo: $('bdgMemo').value.trim(),
        photos: state.activeBudgetPhotos.slice(),
        createdAt: existing ? existing.createdAt : '',
      };
      if (!payload.date) { showToast('날짜를 선택해 주세요.'); return; }
      if (!payload.title) { showToast('제목을 입력해 주세요.'); return; }

      setLoading(true, '예산 메모를 저장하고 있습니다...');
      try {
        const saved = await gasCall('saveBudget', payload);
        const idx = state.budgets.findIndex(function (x) { return x.id === saved.id; });
        if (idx >= 0) state.budgets[idx] = saved;
        else state.budgets.push(saved);
        state.budgets.sort(function (a, b) {
          return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
        });
        closeModal('budgetModal', true);
        renderAll();
        showSuccessCheck('저장되었습니다!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleDeleteBudget() {
      const id = $('bdgId').value;
      if (!id) return;
      const backup = state.budgets.find(function (x) { return x.id === id; });
      if (!(await askConfirm('이 예산 메모를 삭제할까요?\n(방금 삭제한 항목은 되돌릴 수 있어요)', { danger: true }))) return;
      setLoading(true, '삭제하는 중입니다...');
      try {
        await gasCall('deleteBudget', id);
        state.budgets = state.budgets.filter(function (x) { return x.id !== id; });
        closeModal('budgetModal', true);
        renderAll();
        if (backup) recordDeletedItem({ type: 'budget', label: backup.title, data: backup });
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    /* ==================== Photo Upload, Compression & Preview ==================== */
    function compressImageToBase64(file, maxWidth, quality) {
      return new Promise(function (resolve, reject) {
        const reader = new FileReader();
        reader.onerror = function () { reject(new Error('파일을 읽지 못했습니다.')); };
        reader.onload = function (ev) {
          const img = new Image();
          img.onerror = function () { reject(new Error('이미지를 불러오지 못했습니다.')); };
          img.onload = function () {
            let w = img.width;
            let h = img.height;
            if (w > maxWidth) {
              h = Math.round((h * maxWidth) / w);
              w = maxWidth;
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', quality);
            const base64 = dataUrl.split(',')[1];
            resolve({ dataUrl: dataUrl, base64Data: base64, mimeType: 'image/jpeg' });
          };
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      });
    }

    async function handlePhotoFiles(fileList, category) {
      const files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      const targetList = category === 'budget' ? state.activeBudgetPhotos : state.activeMeetingPhotos;
      const gridId = category === 'budget' ? 'bdgPhotoGrid' : 'mtgPhotoGrid';
      const maxWidth = category === 'budget' ? 1600 : 1280;
      const quality = category === 'budget' ? 0.84 : 0.78;

      setLoading(true, '사진을 구글 드라이브에 올리는 중입니다...');
      try {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const compressed = await compressImageToBase64(f, maxWidth, quality);
          const safeName = (f.name || 'photo.jpg').replace(/\.[^.]+$/, '') + '.jpg';
          const uploaded = await gasCall('uploadPhoto', {
            category: category,
            fileName: safeName,
            mimeType: compressed.mimeType,
            base64Data: compressed.base64Data,
          });
          targetList.push(uploaded.fileId);
          state.photoCache[uploaded.fileId] = {
            dataUrl: compressed.dataUrl,
            driveUrl: uploaded.driveUrl,
            name: uploaded.name,
          };
        }
        renderPhotoGrid(gridId, targetList, category);
        showToast('사진을 업로드했어요. 마지막으로 [저장]을 눌러주세요.');
      } catch (err) {
        showToast('사진 업로드 실패: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function renderPhotoGrid(gridId, fileIds, category) {
      const grid = $(gridId);
      if (gridId === 'mtgPhotoGrid' && typeof updateAiSourceSummary === 'function') {
        updateAiSourceSummary();
      }
      if (!fileIds || fileIds.length === 0) {
        grid.innerHTML = '';
        return;
      }
      grid.innerHTML = fileIds.map(function (fid) {
        const cached = state.photoCache[fid];
        return (
          '<div class="photo-tile" data-preview-photo="' + esc(fid) + '">' +
            (cached
              ? '<img src="' + cached.dataUrl + '" alt="첨부 사진" />'
              : '<div class="photo-tile-loading">불러오는 중...</div>') +
            '<button type="button" class="photo-del-btn" data-del-photo="' + esc(fid) + '" data-photo-cat="' + esc(category) + '" title="사진 삭제">×</button>' +
          '</div>'
        );
      }).join('');

      // Lazy load uncached photos from Google Drive
      fileIds.forEach(function (fid) {
        if (state.photoCache[fid]) return;
        gasCall('getPhotoDataUrl', fid)
          .then(function (res) {
            state.photoCache[fid] = { dataUrl: res.dataUrl, driveUrl: res.driveUrl, name: res.name };
            const tile = grid.querySelector('[data-preview-photo="' + fid + '"]');
            if (tile) {
              const delBtn = tile.querySelector('.photo-del-btn');
              tile.innerHTML = '<img src="' + res.dataUrl + '" alt="첨부 사진" />';
              if (delBtn) tile.appendChild(delBtn);
            }
          })
          .catch(function () {
            const tile = grid.querySelector('[data-preview-photo="' + fid + '"] .photo-tile-loading');
            if (tile) tile.textContent = '사진 없음';
          });
      });
    }

    async function handleRemovePhoto(fileId, category) {
      if (!(await askConfirm('이 사진을 삭제할까요?', { danger: true }))) return;
      const list = category === 'budget' ? state.activeBudgetPhotos : state.activeMeetingPhotos;
      const idx = list.indexOf(fileId);
      if (idx >= 0) list.splice(idx, 1);
      renderPhotoGrid(category === 'budget' ? 'bdgPhotoGrid' : 'mtgPhotoGrid', list, category);
      try {
        await gasCall('deletePhoto', fileId);
        delete state.photoCache[fileId];
        showToast('사진을 삭제했어요. 변경 내용을 반영하려면 [저장]을 눌러주세요.');
      } catch (err) {
        showToast('삭제 알림: ' + err.message);
      }
    }

    function openLightbox(fileId) {
      const cached = state.photoCache[fileId];
      if (!cached) {
        showToast('사진을 아직 불러오는 중입니다.');
        return;
      }
      $('lightboxImg').src = cached.dataUrl;
      $('lightboxDriveLink').href = cached.driveUrl || '#';
      $('lightbox').classList.add('open');
    }

    /* ==================== Event Bindings ==================== */
    function bindEvents() {
      // Tabs
      document.querySelectorAll('.nav-tab, .mobile-nav-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (btn.dataset.tab === 'more') {
            openModal('moreMenuModal');
            return;
          }
          switchTab(btn.dataset.tab);
        });
      });

      // Mobile More menu actions
      document.querySelectorAll('[data-more-goto]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          closeModal('moreMenuModal', true);
          switchTab(btn.dataset.moreGoto);
        });
      });
      $('moreAnnualBtn').addEventListener('click', function () {
        closeModal('moreMenuModal', true);
        openAnnualReportPreview();
      });
      $('moreSettingsBtn').addEventListener('click', function () {
        closeModal('moreMenuModal', true);
        renderUndoTrashBox();
        updateMeetingAiKeyStatus();
        openModal('settingsModal');
      });

      // 3-step Meeting Modal tab navigation
      document.querySelectorAll('[data-mtg-step]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          switchMeetingStep(btn.dataset.mtgStep);
        });
      });

      // Mark editable modals dirty when user types/changes fields
      ['meetingModal', 'memberModal', 'planModal', 'budgetModal'].forEach(function (mid) {
        const el = $(mid);
        if (!el) return;
        el.addEventListener('input', function (ev) {
          if (ev.target && ev.target.id === 'attMemberSearch') return;
          if (ev.target && ev.target.id === 'mtgAiHintInput') return;
          markModalDirty(mid, true);
        });
        el.addEventListener('change', function (ev) {
          if (ev.target && ev.target.type === 'file') return;
          markModalDirty(mid, true);
        });
      });

      // Delegated clicks
      document.body.addEventListener('click', function (ev) {
        const closeBtn = ev.target.closest('[data-close]');
        if (closeBtn) {
          closeModal(closeBtn.dataset.close);
          return;
        }
        const gotoEl = ev.target.closest('[data-goto]');
        if (gotoEl) {
          switchTab(gotoEl.dataset.goto);
          return;
        }
        const delAudioBtn = ev.target.closest('[data-del-audio]');
        if (delAudioBtn) {
          removeMeetingAudio(delAudioBtn.dataset.delAudio);
          return;
        }
        const delPhotoBtn = ev.target.closest('[data-del-photo]');
        if (delPhotoBtn) {
          ev.stopPropagation();
          handleRemovePhoto(delPhotoBtn.dataset.delPhoto, delPhotoBtn.dataset.photoCat);
          return;
        }
        const previewTile = ev.target.closest('[data-preview-photo]');
        if (previewTile) {
          openLightbox(previewTile.dataset.previewPhoto);
          return;
        }
        const bookCell = ev.target.closest('[data-book-meeting]');
        if (bookCell) {
          handleToggleBookCell(bookCell.dataset.bookMeeting, bookCell.dataset.bookMember);
          return;
        }
        const attBtn = ev.target.closest('[data-att-member]');
        if (attBtn) {
          const mid = attBtn.dataset.attMember;
          const st = attBtn.dataset.attStatus;
          state.activeAttendanceMap[mid] = state.activeAttendanceMap[mid] === st ? '' : st;
          if (!state.activeAttendanceMap[mid]) delete state.activeAttendanceMap[mid];
          renderAttendanceChecklist();
          saveMeetingDraftLocal();
          return;
        }
        const attRow = ev.target.closest('[data-att-row]');
        if (attRow) {
          const mid = attRow.dataset.attRow;
          state.activeAttendanceMap[mid] = state.activeAttendanceMap[mid] === '출석' ? '' : '출석';
          if (!state.activeAttendanceMap[mid]) delete state.activeAttendanceMap[mid];
          renderAttendanceChecklist();
          saveMeetingDraftLocal();
          return;
        }
        const copyMtgBtn = ev.target.closest('[data-copy-meeting]');
        if (copyMtgBtn) {
          ev.stopPropagation();
          const m = state.meetings.find(function (x) { return x.id === copyMtgBtn.dataset.copyMeeting; });
          if (m) {
            const att = getMeetingAttSummary(m.id);
            copyTextSafe(buildMeetingShareText(m, att.rows));
          }
          return;
        }
        const printMtgBtn = ev.target.closest('[data-print-meeting]');
        if (printMtgBtn) {
          ev.stopPropagation();
          const m = state.meetings.find(function (x) { return x.id === printMtgBtn.dataset.printMeeting; });
          if (m) {
            const att = getMeetingAttSummary(m.id);
            openMeetingPrint(m, att.rows);
          }
          return;
        }
        const openMtg = ev.target.closest('[data-open-meeting]');
        if (openMtg) { openMeetingModal(openMtg.dataset.openMeeting); return; }
        const openMem = ev.target.closest('[data-open-member]');
        if (openMem) {
          if (openMem.dataset.readonly === '1') {
            showToast('과거 날짜 명단은 읽기 전용이에요. 수정하려면 [현재 명단]으로 전환하거나 복원해 주세요.');
            return;
          }
          openMemberModal(openMem.dataset.openMember);
          return;
        }
        const openPln = ev.target.closest('[data-open-plan]');
        if (openPln) { openPlanModal(openPln.dataset.openPlan); return; }
        const openBdg = ev.target.closest('[data-open-budget]');
        if (openBdg) { openBudgetModal(openBdg.dataset.openBudget); return; }
      });

      // Buttons
      $('homeNewMeetingBtn').addEventListener('click', function () { openMeetingModal(null); });
      $('newMeetingBtn').addEventListener('click', function () { openMeetingModal(null); });
      $('saveMeetingBtn').addEventListener('click', handleSaveMeeting);
      $('deleteMeetingBtn').addEventListener('click', handleDeleteMeeting);
      $('attAllPresentBtn').addEventListener('click', function () {
        state.members.forEach(function (m) { state.activeAttendanceMap[m.id] = '출석'; });
        renderAttendanceChecklist();
      });
      $('attAllAbsentBtn').addEventListener('click', function () {
        state.members.forEach(function (m) { state.activeAttendanceMap[m.id] = '결석'; });
        renderAttendanceChecklist();
      });
      $('attClearAllBtn').addEventListener('click', function () {
        state.activeAttendanceMap = {};
        renderAttendanceChecklist();
      });
      $('attMemberSearch').addEventListener('input', renderAttendanceChecklist);

      // Attendance book controls
      $('attSortAscBtn').addEventListener('click', function () { state.attBookSort = 'asc'; renderAttendanceBook(); });
      $('attSortDescBtn').addEventListener('click', function () { state.attBookSort = 'desc'; renderAttendanceBook(); });
      $('attBookMemberSort').addEventListener('change', function () {
        state.attBookMemberSort = $('attBookMemberSort').value || 'age';
        renderAttendanceBook();
        renderAttendanceChecklist();
      });
      $('attBookSearch').addEventListener('input', renderAttendanceBook);
      $('attBookRoleFilter').addEventListener('change', renderAttendanceBook);
      $('printAttBookBtn').addEventListener('click', openAttendanceBookPrint);
      $('copyMeetingBtn').addEventListener('click', function () {
        const draft = getDraftMeetingObject();
        copyTextSafe(buildMeetingShareText(draft, draft._attList));
      });
      $('printMeetingBtn').addEventListener('click', function () {
        const draft = getDraftMeetingObject();
        openMeetingPrint(draft, draft._attList);
      });
      $('mtgSaveGeminiKeyBtn').addEventListener('click', handleSaveMtgGeminiKey);
      $('mtgRecordBtn').addEventListener('click', handleToggleMeetingRecording);

      // Self-dev / Vibe Coding request controls
      $('devCatChips').addEventListener('click', function (ev) {
        const chip = ev.target.closest('[data-dev-cat]');
        if (!chip) return;
        state.devCategory = chip.dataset.devCat;
        document.querySelectorAll('.dev-cat-chip').forEach(function (c) {
          c.classList.toggle('active', c.dataset.devCat === state.devCategory);
        });
      });
      $('devVoiceBtn').addEventListener('click', handleDevVoiceInput);
      $('devPolishBtn').addEventListener('click', handlePolishDevPrompt);
      $('devSaveBtn').addEventListener('click', handleSaveDevRequest);
      $('devRequestsList').addEventListener('click', function (ev) {
        const copyBtn = ev.target.closest('[data-dev-copy]');
        if (copyBtn) {
          const item = state.devRequests.find(function (x) { return x.id === copyBtn.dataset.devCopy; });
          if (item) copyTextSafe(item.aiPrompt || buildDefaultVibePrompt(item.category, item.requestText));
          return;
        }
        const stBtn = ev.target.closest('[data-dev-status]');
        if (stBtn) {
          handleCycleDevStatus(stBtn.dataset.devStatus);
          return;
        }
        const delBtn = ev.target.closest('[data-dev-del]');
        if (delBtn) {
          handleDeleteDevRequest(delBtn.dataset.devDel);
        }
      });

      // Meeting draft autosave & live source summary on typing
      ['mtgDate', 'mtgTitle', 'mtgAgenda', 'mtgContent', 'mtgDecisions'].forEach(function (fid) {
        $(fid).addEventListener('input', function () {
          saveMeetingDraftLocal();
          updateAiSourceSummary();
        });
        $(fid).addEventListener('change', saveMeetingDraftLocal);
      });
      $('mtgAiHintInput').addEventListener('input', updateAiSourceSummary);

      // Mother-in-law friendly UI controls
      $('fontSizeCycleBtn').addEventListener('click', function () {
        const cur = document.documentElement.getAttribute('data-font') || 'normal';
        const next = cur === 'normal' ? 'large' : cur === 'large' ? 'xlarge' : 'normal';
        applyFontSize(next);
        showToast('글씨 크기: ' + FONT_LABELS[next]);
      });
      $('openSettingsBtn').addEventListener('click', function () {
        renderUndoTrashBox();
        updateMeetingAiKeyStatus();
        updateNoticeSettingsBox();
        openModal('settingsModal');
      });
      $('openProfileTodoBtn').addEventListener('click', function () {
        if (state.notice && state.notice.id) markNoticeRead(state.notice.id);
        renderProfileTodos();
        openModal('profileTodoModal');
      });
      $('homeTodoStrip').addEventListener('click', function () {
        if (state.notice && state.notice.id) markNoticeRead(state.notice.id);
        renderProfileTodos();
        openModal('profileTodoModal');
      });
      $('incomingNoticeReadBtn').addEventListener('click', function () {
        if (state.notice && state.notice.id) markNoticeRead(state.notice.id);
        closeModal('incomingNoticeModal');
      });
      $('incomingNoticeOpenTodoBtn').addEventListener('click', function () {
        if (state.notice && state.notice.id) markNoticeRead(state.notice.id);
        closeModal('incomingNoticeModal');
        renderProfileTodos();
        openModal('profileTodoModal');
      });
      $('sendNoticeBtn').addEventListener('click', handleSendNotice);
      $('settingsBackupBtn').addEventListener('click', handleBackupToDrive);
      $('homeRefreshBtn').addEventListener('click', function () { loadAllData(true); });
      window.addEventListener('online', function () {
        if (getSessionToken()) loadAllData(false);
      });
      window.addEventListener('offline', function () {
        const cached = readDataCache_();
        updateSyncStatusUI_('offline', cached ? cached.savedAt : '');
      });
      $('profileFontBtn').addEventListener('click', function () {
        const cur = document.documentElement.getAttribute('data-font') || 'normal';
        const next = cur === 'normal' ? 'large' : cur === 'large' ? 'xlarge' : 'normal';
        applyFontSize(next);
        showToast('글씨 크기: ' + FONT_LABELS[next]);
      });
      $('profileSettingsBtn').addEventListener('click', function () {
        closeModal('profileTodoModal', true);
        renderUndoTrashBox();
        updateMeetingAiKeyStatus();
        updateNoticeSettingsBox();
        openModal('settingsModal');
      });
      $('profileLockBtn').addEventListener('click', function () {
        closeModal('profileTodoModal', true);
        handleLockApp();
      });
      $('profileTodoList').addEventListener('click', function (ev) {
        const toggleBtn = ev.target.closest('[data-todo-toggle]');
        if (toggleBtn) {
          const tid = toggleBtn.dataset.todoToggle;
          const map = readManualTodoDone();
          map[tid] = !map[tid];
          writeManualTodoDone(map);
          renderProfileTodos();
          return;
        }
        const actBtn = ev.target.closest('[data-todo-act]');
        if (actBtn) {
          const act = actBtn.dataset.todoAct;
          const target = actBtn.dataset.todoTarget;
          closeModal('profileTodoModal', true);
          if (act === 'tab' && target) switchTab(target);
          else if (act === 'newMeeting') openMeetingModal(null);
          else if (act === 'copyBirthday') $('copyAllBirthdayBtn').click();
        }
      });
      document.querySelectorAll('.font-opt').forEach(function (btn) {
        btn.addEventListener('click', function () { applyFontSize(btn.dataset.font); });
      });
      document.querySelectorAll('.theme-chip').forEach(function (btn) {
        btn.addEventListener('click', function () { applyTheme(btn.dataset.theme); });
      });
      $('undoBarBtn').addEventListener('click', handleUndoDelete);
      $('openAnnualReportBtn').addEventListener('click', openAnnualReportPreview);
      $('settingsAnnualReportBtn').addEventListener('click', openAnnualReportPreview);
      $('openKakaoAttBtn').addEventListener('click', function () { openKakaoPasteModal('attendance'); });
      $('goToAttBookBtn').addEventListener('click', function () {
        saveMeetingDraftLocal();
        closeModal('meetingModal');
        switchTab('attendance');
      });
      $('openKakaoMemberImportBtn').addEventListener('click', function () { openKakaoPasteModal('members'); });
      $('kakaoPasteApplyBtn').addEventListener('click', handleKakaoPasteApply);
      $('copyAllBirthdayBtn').addEventListener('click', function () {
        const currentMonth = ('0' + (new Date().getMonth() + 1)).slice(-2);
        const bdays = state.members.filter(function (m) {
          if (!m.birthDate) return false;
          const parts = m.birthDate.split('-');
          return parts.length === 3 && parts[1] === currentMonth;
        });
        if (bdays.length === 0) { showToast('이번 달 생일 회원이 없습니다.'); return; }
        const names = bdays.map(function (m) {
          const day = (m.birthDate.split('-')[2] || '').replace(/^0/, '');
          return m.name + '님(' + Number(currentMonth) + '/' + day + ')';
        }).join(', ');
        const msg =
          '🎂 [신창제일교회 한나여전도회 ' + Number(currentMonth) + '월 생일 축하]\n\n' +
          names + '의 생일을 진심으로 축하드립니다! 💐\n' +
          '올 한 해도 주님의 사랑과 평강 속에서 늘 건강하고 기쁜 날들 가득하시길 기도합니다. 축복합니다! 🙏';
        copyTextSafe(msg);
      });

      // Numeric keypad on login screen
      $('authKeypad').addEventListener('click', function (ev) {
        const btn = ev.target.closest('[data-kp]');
        if (!btn) return;
        const inp = $('authLoginPassInput');
        const val = btn.dataset.kp;
        if (val === 'clear') inp.value = '';
        else if (val === 'back') inp.value = inp.value.slice(0, -1);
        else inp.value += val;
      });
      $('authToggleKeypadBtn').addEventListener('click', function () {
        const kp = $('authKeypad');
        const inp = $('authLoginPassInput');
        const hiding = kp.style.display !== 'none';
        kp.style.display = hiding ? 'none' : 'grid';
        inp.setAttribute('inputmode', hiding ? 'text' : 'numeric');
        $('authToggleKeypadBtn').textContent = hiding ? '큰 숫자 키패드로 입력하기' : '키보드로 직접 입력하기';
        if (hiding) inp.focus();
      });
      $('mtgAudioInput').addEventListener('change', function (e) {
        handleMeetingAudioFile(e.target.files);
        e.target.value = '';
      });
      $('mtgAiGenerateBtn').addEventListener('click', handleGenerateMeetingMinutes);
      $('mtgAiTranscriptToggleBtn').addEventListener('click', function () {
        const box = $('mtgAiTranscriptBox');
        const opening = box.style.display === 'none';
        box.style.display = opening ? 'block' : 'none';
        $('mtgAiTranscriptToggleBtn').textContent = opening ? '▾ 인식 원문 / 녹취 요약 접기' : '▸ 인식 원문 / 녹취 요약 보기';
      });
      $('mtgApplyMentionedBtn').addEventListener('click', function () {
        if (!state.lastAiMentionedIds.length) return;
        state.lastAiMentionedIds.forEach(function (id) { state.activeAttendanceMap[id] = '출석'; });
        renderAttendanceChecklist();
        showToast(state.lastAiMentionedIds.length + '명을 출석으로 체크했어요!');
      });

      $('newMemberBtn').addEventListener('click', function () {
        if (getActiveSnapshot()) {
          state.selectedSnapshotId = 'CURRENT';
          renderMembers();
        }
        openMemberModal(null);
      });
      $('printMembersBtn').addEventListener('click', openMembersPrint);
      $('memberVersionSelect').addEventListener('change', function () {
        state.selectedSnapshotId = $('memberVersionSelect').value || 'CURRENT';
        renderMembers();
      });
      $('saveSnapshotBtn').addEventListener('click', openSnapshotModal);
      $('confirmSaveSnapshotBtn').addEventListener('click', handleSaveManualSnapshot);
      $('restoreSnapshotBtn').addEventListener('click', handleRestoreSnapshot);
      $('deleteSnapshotBtn').addEventListener('click', handleDeleteSnapshot);
      $('openMemberImportBtn').addEventListener('click', openMemberImportModal);
      $('ocrModeAddBtn').addEventListener('click', function () { setOcrMode('add'); });
      $('ocrModeReplaceBtn').addEventListener('click', function () { setOcrMode('replace'); });
      $('memberImportPhotoInput').addEventListener('change', function (e) {
        handleMemberImportPhotos(e.target.files);
        e.target.value = '';
      });
      $('ocrUncheckDupBtn').addEventListener('click', function () {
        let skipped = 0;
        state.ocrRows.forEach(function (row, idx) {
          const dup = detectDuplicateStatus(row, idx);
          if (dup === 'exact' || dup === 'partial') {
            row.checked = false;
            skipped++;
          }
        });
        renderOcrPreview();
        showToast(skipped > 0 ? '중복 의심 ' + skipped + '명을 체크 해제했어요.' : '중복된 회원이 없어요.');
      });
      $('ocrAddBlankRowBtn').addEventListener('click', function () {
        state.ocrRows.push({ checked: true, name: '', role: '일반회원', phone: '', birthDate: '', note: '' });
        renderOcrPreview();
      });
      $('ocrToggleRawBtn').addEventListener('click', function () {
        const box = $('ocrRawBox');
        box.style.display = box.style.display === 'none' ? 'block' : 'none';
      });
      $('ocrClearBtn').addEventListener('click', async function () {
        if (!(await askConfirm('인식된 명단 목록을 비울까요?', { danger: true, okText: '비우기' }))) return;
        state.ocrRows = [];
        state.ocrRawText = '';
        $('ocrWarningBox').style.display = 'none';
        renderOcrPreview();
      });
      $('ocrCommitBtn').addEventListener('click', handleCommitOcrMembers);
      $('ocrRowsList').addEventListener('change', function (ev) {
        const chk = ev.target.closest('.ocr-chk');
        if (chk) {
          const idx = Number(chk.dataset.ocrIdx);
          if (state.ocrRows[idx]) {
            state.ocrRows[idx].checked = chk.checked;
            const card = chk.closest('.ocr-row-card');
            if (card) card.classList.toggle('unchecked', !chk.checked);
            updateOcrSummaryOnly();
          }
          return;
        }
        const field = ev.target.closest('.ocr-field');
        if (field) {
          const idx = Number(field.dataset.ocrIdx);
          if (state.ocrRows[idx]) {
            state.ocrRows[idx][field.dataset.ocrKey] = field.value;
            updateOcrSummaryOnly();
          }
        }
      });
      $('ocrRowsList').addEventListener('input', function (ev) {
        const field = ev.target.closest('.ocr-field');
        if (field && field.dataset.ocrKey === 'name') {
          const idx = Number(field.dataset.ocrIdx);
          if (state.ocrRows[idx]) {
            state.ocrRows[idx].name = field.value;
            updateOcrSummaryOnly();
          }
        }
      });
      $('ocrRowsList').addEventListener('click', function (ev) {
        const del = ev.target.closest('[data-ocr-del]');
        if (del) {
          const idx = Number(del.dataset.ocrDel);
          state.ocrRows.splice(idx, 1);
          renderOcrPreview();
        }
      });
      $('saveMemberBtn').addEventListener('click', handleSaveMember);
      $('deleteMemberBtn').addEventListener('click', handleDeleteMember);

      $('newPlanBtn').addEventListener('click', function () { openPlanModal(null); });
      $('openPlanImportBtn').addEventListener('click', openPlanImportModal);
      $('planImportPhotoInput').addEventListener('change', function (e) {
        handlePlanImportPhotos(e.target.files);
        e.target.value = '';
      });
      $('planOcrAddBlankBtn').addEventListener('click', function () {
        state.planOcrRows.push({ checked: true, yearMonth: '2027-01', date: '', title: '', description: '', status: '예정' });
        renderPlanOcrPreview();
      });
      $('planOcrToggleRawBtn').addEventListener('click', function () {
        const box = $('planOcrRawBox');
        box.style.display = box.style.display === 'none' ? 'block' : 'none';
      });
      $('planOcrClearBtn').addEventListener('click', async function () {
        if (!(await askConfirm('인식된 사업계획 목록을 비울까요?', { danger: true, okText: '비우기' }))) return;
        state.planOcrRows = [];
        state.planOcrRawText = '';
        $('planOcrWarningBox').style.display = 'none';
        renderPlanOcrPreview();
      });
      $('planOcrCommitBtn').addEventListener('click', handleCommitPlanOcr);
      $('planOcrRowsList').addEventListener('change', function (ev) {
        const chk = ev.target.closest('.plan-ocr-chk');
        if (chk) {
          const i = Number(chk.dataset.planOcrIdx);
          if (state.planOcrRows[i]) {
            state.planOcrRows[i].checked = chk.checked;
            const c = chk.closest('.ocr-row-card');
            if (c) c.classList.toggle('unchecked', !chk.checked);
            updatePlanOcrSummary();
          }
          return;
        }
        const fld = ev.target.closest('.plan-ocr-field');
        if (fld) {
          const i = Number(fld.dataset.planOcrIdx);
          if (state.planOcrRows[i]) {
            state.planOcrRows[i][fld.dataset.planOcrKey] = fld.value;
            if (fld.dataset.planOcrKey === 'date' && fld.value) {
              state.planOcrRows[i].yearMonth = fld.value.slice(0, 7);
            }
            updatePlanOcrSummary();
          }
        }
      });
      $('planOcrRowsList').addEventListener('input', function (ev) {
        const fld = ev.target.closest('.plan-ocr-field');
        if (fld && fld.dataset.planOcrKey === 'title') {
          const i = Number(fld.dataset.planOcrIdx);
          if (state.planOcrRows[i]) {
            state.planOcrRows[i].title = fld.value;
            updatePlanOcrSummary();
          }
        }
      });
      $('planOcrRowsList').addEventListener('click', function (ev) {
        const del = ev.target.closest('[data-plan-ocr-del]');
        if (del) {
          state.planOcrRows.splice(Number(del.dataset.planOcrDel), 1);
          renderPlanOcrPreview();
        }
      });
      $('savePlanBtn').addEventListener('click', handleSavePlan);
      $('deletePlanBtn').addEventListener('click', handleDeletePlan);
      $('printPlansBtn').addEventListener('click', openPlansPrint);
      $('planListModeBtn').addEventListener('click', function () { state.planViewMode = 'list'; renderPlans(); });
      $('planCalModeBtn').addEventListener('click', function () { state.planViewMode = 'calendar'; renderPlans(); });
      $('calPrevBtn').addEventListener('click', function () {
        state.calMonth -= 1;
        if (state.calMonth < 1) { state.calMonth = 12; state.calYear -= 1; }
        renderPlansCalendar();
      });
      $('calNextBtn').addEventListener('click', function () {
        state.calMonth += 1;
        if (state.calMonth > 12) { state.calMonth = 1; state.calYear += 1; }
        renderPlansCalendar();
      });
      $('plnDate').addEventListener('change', function () {
        if ($('plnDate').value) {
          $('plnYearMonth').value = $('plnDate').value.slice(0, 7);
        }
      });

      $('newBudgetBtn').addEventListener('click', function () { openBudgetModal(null); });
      $('saveBudgetBtn').addEventListener('click', handleSaveBudget);
      $('deleteBudgetBtn').addEventListener('click', handleDeleteBudget);

      // Search & Filters
      $('meetingSearch').addEventListener('input', renderMeetings);
      $('memberSearch').addEventListener('input', renderMembers);
      $('memberRoleFilter').addEventListener('change', renderMembers);
      $('planMonthFilter').addEventListener('change', renderPlansList);
      $('planStatusFilter').addEventListener('change', renderPlansList);
      $('budgetSearch').addEventListener('input', renderBudgets);

      // Photos
      $('mtgPhotoInput').addEventListener('change', function (e) {
        handlePhotoFiles(e.target.files, 'meeting');
        e.target.value = '';
      });
      $('bdgPhotoInput').addEventListener('change', function (e) {
        handlePhotoFiles(e.target.files, 'budget');
        e.target.value = '';
      });

      // Lightbox & Print
      $('lightboxCloseBtn').addEventListener('click', function () { $('lightbox').classList.remove('open'); });
      $('lightbox').addEventListener('click', function (e) {
        if (e.target === $('lightbox')) $('lightbox').classList.remove('open');
      });
      $('downloadPdfBtn').addEventListener('click', handleDownloadPdf);
      $('doPrintBtn').addEventListener('click', handleDoPrint);

      // Auth & PWA controls
      $('authSaveApiBtn').addEventListener('click', handleSaveApiUrl);
      $('authSetupSubmitBtn').addEventListener('click', handleSetupPasscode);
      $('authLoginSubmitBtn').addEventListener('click', handleLoginPasscode);
      $('authLoginPassInput').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') handleLoginPasscode();
      });
      $('authNewPassConfirm').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') handleSetupPasscode();
      });
      $('authResetApiBtn').addEventListener('click', function () {
        setSessionToken('');
        showAuthScreen('api', '');
      });
      $('lockAppBtn').addEventListener('click', handleLockApp);
      $('installAppBtn').addEventListener('click', async function () {
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          try { await deferredInstallPrompt.userChoice; } catch (e) {}
          deferredInstallPrompt = null;
        } else {
          openModal('installGuideModal');
        }
      });
    }

    /* ==================== Real PDF Download & Safe Print ==================== */
    function base64ToBlob_(base64, mimeType) {
      const binStr = atob(base64);
      const len = binStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
      return new Blob([bytes], { type: mimeType || 'application/pdf' });
    }

    async function handleDownloadPdf() {
      if (!state.activePrintPayload) {
        showToast('저장할 문서가 없습니다.');
        return;
      }
      setLoading(true, '공식 A4 PDF 파일을 생성하고 있습니다...');
      try {
        const res = await gasCall('exportDocumentPdf', state.activePrintPayload);
        if (!res || !res.base64Pdf) throw new Error('PDF 데이터가 비어 있습니다.');
        const fileName = res.fileName || '한나여전도회_기록.pdf';
        const blob = base64ToBlob_(res.base64Pdf, res.mimeType || 'application/pdf');

        // 모바일 공유 시트(아이폰 등) 지원 시 우선 공유/파일 저장 선택 가능
        if (
          /iPhone|iPad|iPod/i.test(navigator.userAgent) &&
          navigator.canShare &&
          typeof File !== 'undefined'
        ) {
          const pdfFile = new File([blob], fileName, { type: 'application/pdf' });
          if (navigator.canShare({ files: [pdfFile] })) {
            setLoading(false);
            await navigator.share({ files: [pdfFile], title: fileName });
            showToast('PDF 파일을 공유/저장 창으로 열었어요!');
            return;
          }
        }

        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = fileName;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 10000);
        showToast('PDF 파일 저장 완료! (' + fileName + ')');
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        showToast('PDF 저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    function handleDoPrint() {
      const printHtml = $('printDoc').innerHTML;
      // Google Apps Script iframe 안에서는 window.print()가 막히거나 잘릴 수 있어 새 창으로 안전하게 인쇄
      if (isGasEnv()) {
        const w = window.open('', '_blank');
        if (w) {
          w.document.open();
          w.document.write(
            '<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>' +
              esc($('printModalTitle').textContent || '인쇄') +
              '</title><style>' +
              'body{font-family:"Noto Sans KR","Malgun Gothic",sans-serif;padding:24px;color:#1a1a1a;line-height:1.65;}' +
              'h1{font-size:20px;color:#1E4331;text-align:center;margin:0 0 4px;}' +
              '.print-sub{text-align:center;font-size:12px;color:#5c544b;margin-bottom:16px;padding-bottom:10px;border-bottom:2px solid #1E4331;}' +
              '.print-table{width:100%;border-collapse:collapse;font-size:13px;}' +
              '.print-table th,.print-table td{border:1px solid #c8bfb0;padding:8px 10px;text-align:left;vertical-align:top;}' +
              '.print-table th{background:#f4efe6;color:#1E4331;font-weight:700;width:110px;}' +
              '.print-section-text{white-space:pre-wrap;margin:0;}' +
              '.print-appendix{page-break-before:always;break-before:page;}' +
              '.print-appendix-summary{text-align:right;font-size:13px;font-weight:700;color:#1E4331;margin-top:10px;}' +
              '.print-att-present{color:#1E4331;font-weight:700;}' +
              '.print-att-absent{color:#8C2F39;font-weight:700;}' +
              '.print-att-none{color:#888;}' +
              'tr{break-inside:avoid;page-break-inside:avoid;}' +
              '@page{size:A4;margin:14mm;}' +
              '</style></head><body>' +
              printHtml +
              '<script>window.onload=function(){setTimeout(function(){window.print();},250);};<\/script></body></html>'
          );
          w.document.close();
          return;
        }
      }
      // 임시로 body overflow 해제 후 깔끔하게 인쇄
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'visible';
      window.print();
      setTimeout(function () {
        document.body.style.overflow = prevOverflow;
      }, 400);
    }

    /* ==================== Self-Dev / Vibe Coding Request Tab ==================== */
    function buildDefaultVibePrompt(category, requestText) {
      return [
        '[2027 신창제일교회 한나여전도회 서기 수첩 개선 요청]',
        '- 분류: ' + (category || '버튼·기능'),
        '- 어머님 요청: ' + (requestText || '').trim(),
        '- 반영 기준: 모바일/PWA(장모님 친화 큰 글씨·단순 UI) 기준으로 Code.gs, index.html, styles.html, scripts.html을 수정한 뒤 build-pwa.js 실행, 두 GitHub 저장소 푸시 및 Apps Script 자동 배포까지 완료해 주세요.',
      ].join('\n');
    }

    function renderDevRequests() {
      const wrap = $('devRequestsList');
      const countEl = $('devReqCount');
      if (!wrap) return;
      if (countEl) countEl.textContent = state.devRequests.length + '건';

      if (state.devRequests.length === 0) {
        wrap.innerHTML =
          '<div class="empty-state"><div class="emoji">💡</div>아직 남겨 주신 요청이 없어요.<br/>불편한 점이나 바라는 기능을 편하게 적어주세요!</div>';
        return;
      }

      wrap.innerHTML = state.devRequests.map(function (r) {
        const badgeCls = r.status === '완료' ? 'badge-pine' : r.status === '개발중' ? 'badge-gold' : 'badge-gray';
        const promptPreview = r.aiPrompt || buildDefaultVibePrompt(r.category, r.requestText);
        return (
          '<div class="record-card" style="cursor:default;">' +
            '<div class="record-top">' +
              '<div>' +
                '<div class="record-date">' + esc(formatDateKr(r.date)) + ' · ' + esc(r.category || '버튼·기능') + '</div>' +
                '<div style="font-size:15px;font-weight:700;color:var(--pine-deep);margin-top:3px;white-space:pre-line;">' + esc(r.requestText) + '</div>' +
              '</div>' +
              '<button type="button" class="badge ' + badgeCls + ' dev-status-btn" data-dev-status="' + esc(r.id) + '" title="눌러서 상태 변경">' + esc(r.status || '요청됨') + '</button>' +
            '</div>' +
            '<div class="dev-prompt-box">' + esc(promptPreview) + '</div>' +
            '<div class="record-actions">' +
              '<button type="button" class="btn btn-gold btn-sm" data-dev-copy="' + esc(r.id) + '">📋 수정 요청 복사</button>' +
              '<button type="button" class="btn btn-danger btn-sm" data-dev-del="' + esc(r.id) + '">삭제</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    function handleDevVoiceInput() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        showToast('이 기기에서는 키보드 아래 🎤 마이크 버튼을 눌러 말로 입력해 주세요!');
        return;
      }
      const btn = $('devVoiceBtn');
      const rec = new SR();
      rec.lang = 'ko-KR';
      rec.interimResults = false;
      btn.textContent = '🔴 말씀해 주세요...';
      rec.onresult = function (ev) {
        const transcript = ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : '';
        if (transcript) {
          const inp = $('devRequestInput');
          inp.value = (inp.value ? inp.value + ' ' : '') + transcript;
          showToast('말씀하신 내용을 입력했어요!');
        }
      };
      rec.onerror = function () {
        showToast('음성 인식을 시작하지 못했어요. 키보드 마이크를 이용해 주세요.');
      };
      rec.onend = function () {
        btn.textContent = '🎤 말로 입력';
      };
      rec.start();
    }

    async function handlePolishDevPrompt() {
      const requestText = ($('devRequestInput').value || '').trim();
      if (!requestText) { showToast('먼저 요청 내용을 입력해 주세요.'); return; }
      if (!state.ocrSettings.hasGeminiKey) {
        showToast('AI 키가 없으면 기본 바이브코딩 문구로 바로 만들어 드려요!');
        return;
      }
      setLoading(true, 'AI가 개발 지시문으로 다듬는 중입니다...');
      try {
        const res = await gasCall('polishDevPrompt', {
          category: state.devCategory,
          requestText: requestText,
        });
        const aiPrompt = (res && res.aiPrompt) || buildDefaultVibePrompt(state.devCategory, requestText);
        const saved = await gasCall('saveDevRequest', {
          date: todayStr(),
          category: state.devCategory,
          requestText: requestText,
          aiPrompt: aiPrompt,
          status: '요청됨',
        });
        state.devRequests.unshift(saved);
        $('devRequestInput').value = '';
        renderDevRequests();
        showSuccessCheck('코딩 문구 저장 완료!');
      } catch (err) {
        showToast('다듬기 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleSaveDevRequest() {
      const requestText = ($('devRequestInput').value || '').trim();
      if (!requestText) { showToast('원하시는 기능이나 불편한 점을 적어주세요.'); return; }
      const aiPrompt = buildDefaultVibePrompt(state.devCategory, requestText);
      setLoading(true, '개선 요청을 저장하고 있습니다...');
      try {
        const saved = await gasCall('saveDevRequest', {
          date: todayStr(),
          category: state.devCategory,
          requestText: requestText,
          aiPrompt: aiPrompt,
          status: '요청됨',
        });
        state.devRequests.unshift(saved);
        $('devRequestInput').value = '';
        renderDevRequests();
        showSuccessCheck('요청이 저장됐어요!');
      } catch (err) {
        showToast('저장 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    async function handleCycleDevStatus(reqId) {
      const item = state.devRequests.find(function (x) { return x.id === reqId; });
      if (!item) return;
      const next = item.status === '요청됨' ? '개발중' : item.status === '개발중' ? '완료' : '요청됨';
      try {
        const saved = await gasCall('saveDevRequest', Object.assign({}, item, { status: next }));
        const idx = state.devRequests.findIndex(function (x) { return x.id === reqId; });
        if (idx >= 0) state.devRequests[idx] = saved;
        renderDevRequests();
        showToast('상태 변경: ' + next);
      } catch (err) {
        showToast('상태 변경 오류: ' + err.message);
      }
    }

    async function handleDeleteDevRequest(reqId) {
      if (!(await askConfirm('이 요청을 삭제할까요?', { danger: true }))) return;
      setLoading(true, '삭제하는 중입니다...');
      try {
        await gasCall('deleteDevRequest', reqId);
        state.devRequests = state.devRequests.filter(function (x) { return x.id !== reqId; });
        renderDevRequests();
        showToast('요청을 삭제했어요.');
      } catch (err) {
        showToast('삭제 오류: ' + err.message);
      } finally {
        setLoading(false);
      }
    }

    document.addEventListener('DOMContentLoaded', function () {
      initPreferences();
      initSnow();
      initPwaSupport();
      bindEvents();
      bootstrapApp();
    });
  })();
