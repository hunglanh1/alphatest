let currentUser = null;
let accounts = [];
const accountsById = new Map();
const domCardCache = new Map();
const domRowCache = new Map();
let settings = null;
let allLogs = [];

function rebuildAccountsIndex() {
  accountsById.clear();
  for (const a of accounts) accountsById.set(a.id, a);
}
const selectedIds = new Set();
const dumpSelectedIds = new Set();
const missionSelectedIds = new Set();
const missionOverrides = { "13": "auto", "14": "auto", "15": "auto" };
let accountStatusFilter = "all";
let uiMode = localStorage.getItem("luckyvn_ui_mode") || "cards"; // "cards" (Ảnh 2) | "compact" (Ảnh 1)
const pinnedIds = new Set();
let ws = null;
let mapSelectBusy = false;
let pendingAccountsRender = false;

function getPinnedStorageKey() {
  return currentUser && currentUser.id
    ? `luckyvn_pinned_ids_${currentUser.id}`
    : "luckyvn_pinned_ids_guest";
}

function loadPinnedIdsForCurrentUser() {
  pinnedIds.clear();
  try {
    const arr = JSON.parse(localStorage.getItem(getPinnedStorageKey()) || "[]");
    if (Array.isArray(arr)) {
      for (const id of arr) pinnedIds.add(id);
    }
  } catch {}
}

function syncPinnedToServer() {
  const ids = Array.from(pinnedIds);
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify({ type: "setPinned", ids })); } catch {}
  } else if (currentUser && getAuthToken()) {
    api("/api/pinned", "POST", { ids }, { skipAuthRedirect: true }).catch(() => {});
  }
}

function savePinnedIds() {
  try { localStorage.setItem(getPinnedStorageKey(), JSON.stringify(Array.from(pinnedIds))); } catch {}
  syncPinnedToServer();
}

function togglePinAccount(id) {
  if (pinnedIds.has(id)) pinnedIds.delete(id);
  else pinnedIds.add(id);
  savePinnedIds();
  renderStats();
  renderAccounts();
  renderConsole();
}

function applyUiMode(mode) {
  const prevMode = uiMode;
  uiMode = mode === "compact" ? "compact" : "cards";
  try { localStorage.setItem("luckyvn_ui_mode", uiMode); } catch {}
  document.body.classList.toggle("ui-compact", uiMode === "compact");

  const ico = document.getElementById("ui-mode-icon");
  const lbl = document.getElementById("ui-mode-label");
  if (ico && lbl) {
    if (uiMode === "compact") {
      ico.textContent = "⊞";
      lbl.textContent = "Chế độ Thẻ";
    } else {
      ico.textContent = "☰";
      lbl.textContent = "Chế độ Bảng";
    }
  }
  document.getElementById("btn-view-cards")?.classList.toggle("active", uiMode === "cards");
  document.getElementById("btn-view-compact")?.classList.toggle("active", uiMode === "compact");

  if (prevMode !== uiMode && accounts.length > 0) {
    renderAccounts(true);
  }
}
let currentInvAccountId = null;
let currentInvData = null;
let currentPvData = null;
let selectedInvSlot = null;
let selectedInvSource = "inv"; // "inv" | "pv"
let pvActionBusy = false;
let craftCatalog = null;
const selectedReforges = new Set();
const selectedReforgeTiers = new Set(["legendary", "mythical", "divine", "secret"]);

// ==================== WEB ACCOUNT AUTH + LOCAL SERVER + BROWSER BACKUP VAULT ====================
function setPersistCookie(name, value, days = 365) {
  try {
    const exp = days > 0 ? `; expires=${new Date(Date.now() + days * 864e5).toUTCString()}` : "; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    document.cookie = `${name}=${encodeURIComponent(value || "")}${exp}; path=/; SameSite=Lax`;
  } catch {}
}

function getPersistCookie(name) {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}

// --- Máy chủ chạy Bot: "current" (server đang mở) hoặc "local" (Máy chủ Local PC) ---
function normalizeServerUrl(raw) {
  let u = String(raw || "").trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) {
    u = /^(localhost|127\.|192\.168\.|10\.|172\.)/i.test(u) ? `http://${u}` : `https://${u}`;
  }
  return u.replace(/\/+$/, "");
}

function getServerMode() {
  try {
    return localStorage.getItem("luckyvn_server_mode") === "local" ? "local" : "current";
  } catch {
    return "current";
  }
}

function getLocalServerUrl() {
  try {
    return normalizeServerUrl(localStorage.getItem("luckyvn_local_url") || "http://localhost:3456") || "http://localhost:3456";
  } catch {
    return "http://localhost:3456";
  }
}

function getLocalServerDisplayInput() {
  try {
    return String(localStorage.getItem("luckyvn_local_display") || localStorage.getItem("luckyvn_local_url") || "http://localhost:3456").trim();
  } catch {
    return "http://localhost:3456";
  }
}

function saveServerConfig(mode, resolvedUrl, displayInput = null) {
  const cleanMode = mode === "local" ? "local" : "current";
  const cleanUrl = normalizeServerUrl(resolvedUrl || "http://localhost:3456") || "http://localhost:3456";
  try {
    localStorage.setItem("luckyvn_server_mode", cleanMode);
    localStorage.setItem("luckyvn_local_url", cleanUrl);
    if (displayInput != null) {
      localStorage.setItem("luckyvn_local_display", String(displayInput).trim() || cleanUrl);
    }
  } catch {}
}

function looksLikePrivateIpOrAlias(raw) {
  const s = String(raw || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!s) return false;
  if (/^localhost(?::\d+)?$/i.test(s) || /^127\.0\.0\.1(?::\d+)?$/i.test(s)) return false;
  if (/\.trycloudflare\.com$/i.test(s) || /\.onrender\.com$/i.test(s)) return false;
  // IP LAN (192.168.x.x, 10.x.x.x, 172.16-31.x.x) hoặc tên máy PC không chứa dấu chấm domain public
  return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(s) || !s.includes(".");
}

function isBrowserOnRemoteHttps() {
  const h = location.hostname;
  return !(h === "localhost" || h === "127.0.0.1" || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(h));
}

async function resolveLocalServerAddress(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    // Nếu để trống trên web Render -> thử lấy máy chủ Local PC online mới nhất tự động!
    if (isBrowserOnRemoteHttps()) {
      const r = await fetch("/api/local-host/resolve");
      const d = await r.json();
      if (r.ok && d.ok && d.host && d.host.publicUrl) {
        return { url: d.host.publicUrl, display: d.host.lanIp || d.host.hostName || d.host.publicUrl, host: d.host };
      }
      throw new Error(d.error || "Chưa có máy chủ Local PC nào đang bật!");
    }
    return { url: "http://localhost:3456", display: "http://localhost:3456", host: null };
  }

  // Nếu đang mở web Render (kể cả điện thoại dùng 4G/5G khác Wi-Fi) mà nhập IP Local (vd 192.168.1.10) hoặc tên PC -> tự dịch qua Render sang link Tunnel!
  if (isBrowserOnRemoteHttps() && looksLikePrivateIpOrAlias(trimmed)) {
    const r = await fetch(`/api/local-host/resolve?q=${encodeURIComponent(trimmed)}`);
    const d = await r.json();
    if (!r.ok || !d.ok || !d.host || !d.host.publicUrl) {
      throw new Error(d.error || `Không tìm thấy máy chủ Local "${trimmed}". Hãy chạy install-autostart.bat trên PC!`);
    }
    return { url: d.host.publicUrl, display: d.host.lanIp || trimmed, host: d.host };
  }

  return { url: normalizeServerUrl(trimmed), display: trimmed, host: null };
}

function getApiBaseUrl() {
  return getServerMode() === "local" ? getLocalServerUrl() : "";
}

function isRunningOnLocalServer() {
  if (getServerMode() === "local") return true;
  const h = location.hostname;
  return h === "localhost" || h === "127.0.0.1" || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

// --- Lưu sẵn danh sách tên tài khoản Web (vào lại chỉ cần nhập mật khẩu) ---
function getSavedUsernames() {
  try {
    const raw = JSON.parse(localStorage.getItem("luckyvn_saved_usernames") || "[]");
    const list = Array.isArray(raw) ? raw.map(s => String(s || "").trim()).filter(Boolean) : [];
    const lastCookie = getPersistCookie("lvn_last_user");
    if (lastCookie && !list.some(u => u.toLowerCase() === lastCookie.toLowerCase())) {
      list.unshift(lastCookie);
    }
    return list.slice(0, 8);
  } catch {
    return [];
  }
}

function addSavedUsername(username) {
  const clean = String(username || "").trim();
  if (!clean) return;
  try {
    const list = getSavedUsernames().filter(u => u.toLowerCase() !== clean.toLowerCase());
    list.unshift(clean);
    localStorage.setItem("luckyvn_saved_usernames", JSON.stringify(list.slice(0, 8)));
    localStorage.setItem("luckyvn_last_username", clean);
    setPersistCookie("lvn_last_user", clean, 365);
  } catch {}
}

function removeSavedUsername(username) {
  const target = String(username || "").trim().toLowerCase();
  try {
    const list = getSavedUsernames().filter(u => u.toLowerCase() !== target);
    localStorage.setItem("luckyvn_saved_usernames", JSON.stringify(list));
    if ((localStorage.getItem("luckyvn_last_username") || "").toLowerCase() === target) {
      if (list[0]) {
        localStorage.setItem("luckyvn_last_username", list[0]);
        setPersistCookie("lvn_last_user", list[0], 365);
      } else {
        localStorage.removeItem("luckyvn_last_username");
        setPersistCookie("lvn_last_user", "", -1);
      }
    }
  } catch {}
}

function getLastSavedUsername() {
  try {
    return String(
      localStorage.getItem("luckyvn_last_username") ||
      getPersistCookie("lvn_last_user") ||
      getSavedUsernames()[0] ||
      ""
    ).trim();
  } catch {
    return "";
  }
}

// --- Kho sao lưu tự động theo từng tài khoản Web trên trình duyệt (chống mất dữ liệu khi Render ngủ / restart!) ---
function getVaultStorageKey(username) {
  return `luckyvn_vault_${String(username || "").trim().toLowerCase()}`;
}

function getUserVaultBackup(username) {
  const clean = String(username || "").trim();
  if (!clean) return null;
  try {
    const raw = localStorage.getItem(getVaultStorageKey(clean));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function saveUserVaultBackup(username, backup) {
  const clean = String(username || "").trim();
  if (!clean || !backup || typeof backup !== "object") return;
  try {
    const prev = getUserVaultBackup(clean);
    const prevTs = Number(prev?.savedAt || 0);
    const nextTs = Number(backup.savedAt || 0);
    const prevCount = Array.isArray(prev?.accounts) ? prev.accounts.length : 0;
    const nextCount = Array.isArray(backup.accounts) ? backup.accounts.length : 0;
    // Chỉ ghi đè kho trình duyệt nếu bản mới có mốc thời gian >= bản cũ, hoặc bản cũ đang rỗng
    if (nextTs >= prevTs || (prevTs === 0 && prevCount === 0 && nextCount > 0)) {
      localStorage.setItem(getVaultStorageKey(clean), JSON.stringify(backup));
    }
  } catch {}
}

let vaultSyncTimer = null;
function scheduleVaultBackupSync() {
  if (!currentUser || !currentUser.username || !getAuthToken()) return;
  if (vaultSyncTimer) clearTimeout(vaultSyncTimer);
  vaultSyncTimer = setTimeout(async () => {
    vaultSyncTimer = null;
    if (!currentUser || !currentUser.username || !getAuthToken()) return;
    try {
      const res = await api("/api/backup", "GET", null, { skipAuthRedirect: true });
      if (res && res.backup) {
        saveUserVaultBackup(currentUser.username, res.backup);
      }
    } catch {}
  }, 700);
}

function saveAuthSession(token, user, remember = false) {
  const cleanTok = String(token || "").trim();
  const userJson = user ? JSON.stringify({ id: user.id, username: user.username }) : "";
  if (user && user.username) addSavedUsername(user.username);
  try {
    sessionStorage.setItem("luckyvn_auth_token", cleanTok);
    sessionStorage.setItem("luckyvn_auth_user", userJson);
    localStorage.setItem("luckyvn_auth_remember", remember ? "1" : "0");
    if (remember) {
      localStorage.setItem("luckyvn_auth_token", cleanTok);
      localStorage.setItem("luckyvn_auth_user", userJson);
      setPersistCookie("lvn_auth_tok", cleanTok, 90);
    } else {
      localStorage.removeItem("luckyvn_auth_token");
      localStorage.removeItem("luckyvn_auth_user");
      setPersistCookie("lvn_auth_tok", "", -1);
    }
  } catch {}
}

function clearAuthSession() {
  try {
    sessionStorage.removeItem("luckyvn_auth_token");
    sessionStorage.removeItem("luckyvn_auth_user");
    localStorage.removeItem("luckyvn_auth_token");
    localStorage.removeItem("luckyvn_auth_user");
    setPersistCookie("lvn_auth_tok", "", -1);
  } catch {}
}

function getAuthToken() {
  try {
    return String(
      sessionStorage.getItem("luckyvn_auth_token") ||
      localStorage.getItem("luckyvn_auth_token") ||
      getPersistCookie("lvn_auth_tok") ||
      ""
    ).trim();
  } catch {
    return "";
  }
}

function isAuthRememberEnabled() {
  try {
    return localStorage.getItem("luckyvn_auth_remember") === "1";
  } catch {
    return false;
  }
}

let wsReconnectTimer = null;

function disconnectWS() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {}
    ws = null;
  }
}

function resetClientWorkspace() {
  disconnectWS();
  accounts = [];
  accountsById.clear();
  domCardCache.clear();
  domRowCache.clear();
  settings = null;
  allLogs = [];
  selectedIds.clear();
  dumpSelectedIds.clear();
  missionSelectedIds.clear();
  pinnedIds.clear();
  currentInvAccountId = null;
  currentInvData = null;
  currentPvData = null;
  renderAll();
}

// ==================== API HELPER (HỖ TRỢ CẢ SERVER HIỆN TẠI & MÁY CHỦ LOCAL PC) ====================
async function api(url, method = "GET", body = null, optsExtra = {}) {
  const baseUrl = getApiBaseUrl();
  const fullUrl = /^https?:\/\//i.test(url) ? url : `${baseUrl}${url}`;
  const headers = {
    "Content-Type": "application/json"
  };
  const token = getAuthToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const opts = { method, headers };
  if (body !== null) opts.body = JSON.stringify(body);
  const timeoutMs = Number(optsExtra.timeoutMs) > 0 ? Number(optsExtra.timeoutMs) : 15000;
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer = null;
  if (ac) {
    opts.signal = ac.signal;
    timer = setTimeout(() => ac.abort(), timeoutMs);
  }
  let res;
  try {
    res = await fetch(fullUrl, opts);
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Hết thời gian kết nối tới ${baseUrl || "máy chủ"} (quá ${Math.round(timeoutMs / 1000)}s).`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const rawText = await res.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch (e) {
    throw new Error(`Không kết nối được tới ${baseUrl || "máy chủ"} (HTTP ${res.status}). Hãy đảm bảo đã chạy start-local.bat nếu đang dùng Máy chủ Local.`);
  }
  if (res.status === 401 && !optsExtra.skipAuthRedirect) {
    currentUser = null;
    clearAuthSession();
    resetClientWorkspace();
    setWsPill(false);
    openAuthModal("login", "🔒 Phiên đăng nhập đã hết hạn — hãy nhập lại mật khẩu!");
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function toast(msg, type = "info") {
  const box = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatAfkCountdown(afkCycleStartAt) {
  if (!afkCycleStartAt) return null;
  const CYCLE_MS = 10 * 60 * 1000;
  const elapsed = Math.max(0, Date.now() - afkCycleStartAt);
  const remMs = CYCLE_MS - (elapsed % CYCLE_MS);
  const totalSec = Math.max(0, Math.ceil(remMs / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function formatAfkElapsed(afkStartedAt) {
  if (!afkStartedAt) return "00:00:00";
  const totalSec = Math.max(0, Math.floor((Date.now() - afkStartedAt) / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function formatUptime(startedAt) {
  if (!startedAt) return "--";
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// ==================== WEBSOCKET (SERVER HIỆN TẠI HOẶC MÁY CHỦ LOCAL PC) ====================
function buildWsUrl() {
  const baseUrl = getApiBaseUrl();
  const token = getAuthToken();
  let wsBase = "";
  if (baseUrl) {
    wsBase = baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  } else {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    wsBase = `${proto}//${location.host}`;
  }
  return `${wsBase}?token=${encodeURIComponent(token)}`;
}

const pendingStatePatches = new Map();
let pendingLogBatch = [];
let rafFlushId = null;
let consoleDirty = false;
let drawerLogDirty = false;

function scheduleRealtimeFlush() {
  if (rafFlushId !== null) return;
  rafFlushId = requestAnimationFrame(() => {
    rafFlushId = null;
    flushRealtimeUI();
  });
}

function flushRealtimeUI() {
  if (pendingStatePatches.size > 0) {
    const dirtyAccs = Array.from(pendingStatePatches.values());
    pendingStatePatches.clear();

    const accountsTabActive = document.getElementById("tab-accounts")?.classList.contains("active");
    const statsTabActive = document.getElementById("tab-stats")?.classList.contains("active");
    const missionsTabActive = document.getElementById("tab-missions")?.classList.contains("active");
    const dumpModalOpen = document.getElementById("modal-dump")?.classList.contains("open");
    const masteryModalOpen = document.getElementById("modal-mastery")?.classList.contains("open");

    for (const acc of dirtyAccs) {
      if (accountsTabActive) patchAccountDOM(acc);
      if (statsTabActive) patchStatsRowDOM(acc);
      if (masteryModalOpen && currentMasteryAccountId === acc.id && !masteryActionBusy) {
        renderMasteryModal();
      }
    }
    if (missionsTabActive) {
      renderCraftLiveBars();
      renderMissionPanel();
    }
    if (dumpModalOpen) {
      renderDumpAccountList();
    }
    renderStats();
  }

  if (pendingLogBatch.length > 0) {
    const batch = pendingLogBatch;
    pendingLogBatch = [];
    flushLogBatch(batch);
  }
}

function connectWS() {
  disconnectWS();

  const token = getAuthToken();
  if (!token || !currentUser) {
    setWsPill(false);
    return;
  }

  let socket;
  try {
    socket = new WebSocket(buildWsUrl());
  } catch (e) {
    setWsPill(false, "Lỗi khởi tạo WebSocket");
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    setWsPill(true);
    syncPinnedToServer();
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    setWsPill(false);
    if (currentUser && getAuthToken()) {
      wsReconnectTimer = setTimeout(connectWS, 2500);
    }
  };

  socket.onmessage = (ev) => {
    try {
      const { type, payload } = JSON.parse(ev.data);
      if (type === "init") {
        if (payload.user) {
          currentUser = payload.user;
          loadPinnedIdsForCurrentUser();
          setWsPill(true);
        }
        accounts = payload.accounts || [];
        rebuildAccountsIndex();
        settings = payload.settings || null;
        allLogs = (payload.logs || []).slice(-250);
        pendingStatePatches.clear();
        pendingLogBatch = [];
        renderAll();
        scheduleVaultBackupSync();
      } else if (type === "batch") {
        const states = Array.isArray(payload?.states) ? payload.states : [];
        const logs = Array.isArray(payload?.logs) ? payload.logs : [];
        for (const st of states) {
          const acc = accountsById.get(st.id);
          if (acc) {
            acc.state = st;
            pendingStatePatches.set(acc.id, acc);
          }
        }
        if (logs.length > 0) {
          for (const entry of logs) {
            allLogs.push(entry);
            pendingLogBatch.push(entry);
          }
          if (allLogs.length > 250) {
            allLogs.splice(0, allLogs.length - 250);
          }
        }
        if (states.length > 0 || logs.length > 0) {
          scheduleRealtimeFlush();
        }
      } else if (type === "accountsUpdated") {
        accounts = payload || [];
        rebuildAccountsIndex();
        syncSelectedSet();
        renderAccounts();
        if (document.getElementById("tab-stats")?.classList.contains("active")) {
          renderStatsTable();
        }
        renderDropdowns();
        renderStats();
        if (document.getElementById("modal-mastery")?.classList.contains("open") && !masteryActionBusy) {
          renderMasteryModal();
        }
        scheduleVaultBackupSync();
      } else if (type === "settingsUpdated") {
        settings = payload;
        renderSettings();
        renderMaps();
        renderAccounts();
        if (document.getElementById("tab-stats")?.classList.contains("active")) {
          renderStatsTable();
        }
        renderDropdowns();
        scheduleVaultBackupSync();
      } else if (type === "botState") {
        const acc = accountsById.get(payload.id);
        if (acc) {
          acc.state = payload;
          pendingStatePatches.set(acc.id, acc);
          scheduleRealtimeFlush();
        }
      } else if (type === "log") {
        allLogs.push(payload);
        if (allLogs.length > 250) allLogs.shift();
        pendingLogBatch.push(payload);
        scheduleRealtimeFlush();
      }
    } catch (e) {
      console.error("WS parse error:", e);
    }
  };
}

function setWsPill(connected, customText = "") {
  const el = document.getElementById("ws-status");
  const banner = document.getElementById("auth-banner");
  const isMobile = window.innerWidth <= 920;

  if (banner) {
    banner.style.display = currentUser ? "none" : "flex";
  }

  if (!el) return;
  let label = customText;
  if (!label) {
    const srvTag = isRunningOnLocalServer() ? "💻 Local" : "🌐 Web";
    if (currentUser) {
      if (connected) {
        label = isMobile ? `👤 ${currentUser.username}` : `👤 ${currentUser.username} • ${srvTag}`;
      } else {
        label = isMobile ? `👤 ${currentUser.username}` : `👤 ${currentUser.username} (Đang nối lại...)`;
      }
    } else {
      label = isMobile ? "🔑 Đăng nhập" : `🔑 Đăng nhập • ${srvTag}`;
    }
  }
  el.innerHTML = (connected && currentUser)
    ? `<span class="dot online"></span><span>${escapeHtml(label)}</span>`
    : `<span class="dot offline"></span><span>${escapeHtml(label)}</span>`;
}

function syncSelectedSet() {
  const valid = new Set(accounts.map(a => a.id));
  for (const id of Array.from(selectedIds)) {
    if (!valid.has(id)) selectedIds.delete(id);
  }
}

// ==================== RENDER ALL ====================
function renderAll() {
  renderStats();
  renderDropdowns();
  renderAccounts();
  renderStatsTable();
  renderConsole();
  renderMaps();
  renderSettings();
}

function renderStats() {
  const total = accounts.length;
  let running = 0, mining = 0, combat = 0, connecting = 0, afk = 0, errors = 0, pinned = 0;

  for (const acc of accounts) {
    const st = acc.state?.status || "stopped";
    if (pinnedIds.has(acc.id)) pinned++;
    if (acc.state?.running) running++;
    if (acc.state?.afkActive) afk++;
    if (st === "error") errors++;
    if (st === "mining" || acc.state?.afkActive) mining++;
    else if (st === "combat") combat++;
    else if (["connecting", "logging_in", "warping", "moving", "reconnecting"].includes(st)) connecting++;
  }
  const stopped = total - running;

  document.getElementById("stat-total").textContent = total;
  document.getElementById("stat-running").textContent = running;
  document.getElementById("stat-mining").textContent = mining;
  document.getElementById("stat-combat").textContent = combat;
  document.getElementById("stat-connecting").textContent = connecting;
  document.getElementById("nav-running-badge").textContent = running;

  const topRun = document.getElementById("topbar-running");
  const topTot = document.getElementById("topbar-total");
  if (topRun) topRun.textContent = running;
  if (topTot) topTot.textContent = total;

  // Compact hero stats & thin online progress bar (Image 1)
  const cmpOnline = document.getElementById("compact-online-text");
  if (cmpOnline) cmpOnline.textContent = `${running}/${total} online`;
  const progFill = document.getElementById("online-progress-fill");
  const progErr = document.getElementById("online-progress-err");
  if (progFill && progErr) {
    const onPct = total > 0 ? Math.round((running / total) * 100) : 0;
    const errPct = total > 0 ? Math.min(100 - onPct, Math.round((errors / total) * 100)) : 0;
    progFill.style.width = `${onPct}%`;
    progErr.style.width = `${errPct}%`;
  }

  // Live filter pill counts
  const setCnt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  setCnt("cnt-all", total);
  setCnt("cnt-pinned", pinned);
  setCnt("cnt-running", running);
  setCnt("cnt-afk", afk);
  setCnt("cnt-combat", combat);
  setCnt("cnt-stopped", stopped);

  if (settings?.server) {
    const srv = `${settings.server.host}:${settings.server.port}`;
    document.getElementById("sidebar-server").textContent = srv;
    const cmpSrv = document.getElementById("compact-server-label");
    if (cmpSrv) cmpSrv.textContent = srv;
  }
}

function formatMoneyShort(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return "--";
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  if (abs >= 1e15) return `${sign}$${(abs / 1e15).toFixed(2)}Q`;
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function formatMoneyFull(val, raw) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return `$${val.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  }
  return raw ? `$${raw}` : "--";
}

function getMapOptionsHtml(selectedMapId) {
  const maps = settings?.maps || {};
  return Object.values(maps).map(m => {
    const icon = m.mode === "combat" ? "⚔" : (m.mode === "idle" ? "🧪" : (m.mode === "afk" ? "💤" : "⛏"));
    const sel = m.id === selectedMapId ? "selected" : "";
    return `<option value="${escapeHtml(m.id)}" ${sel}>${icon} ${escapeHtml(m.name)}</option>`;
  }).join("");
}

function renderDropdowns() {
  const filterAcc = document.getElementById("log-filter-account");
  const curFilter = filterAcc.value || "pinned";
  filterAcc.innerHTML = `<option value="pinned">📌 Chỉ acc đã ghim</option><option value="all">Tất cả (chỉ chat ghim)</option>` +
    accounts.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.username)}</option>`).join("");
  filterAcc.value = (curFilter === "pinned" || curFilter === "all" || accounts.some(a => a.id === curFilter)) ? curFilter : "pinned";

  const cmdTarget = document.getElementById("cmd-target");
  const curTarget = cmdTarget.value || "all";
  cmdTarget.innerHTML = `<option value="all">📢 Gửi tất cả acc đang chạy</option>` +
    accounts.map(a => `<option value="${escapeHtml(a.id)}">👤 ${escapeHtml(a.username)}</option>`).join("");
  cmdTarget.value = accounts.some(a => a.id === curTarget) ? curTarget : "all";

  document.getElementById("acc-mapId").innerHTML = getMapOptionsHtml("3");
  document.getElementById("bulk-mapId").innerHTML = getMapOptionsHtml("3");

  const invSel = document.getElementById("inv-account-select");
  if (invSel) {
    const prevInv = currentInvAccountId || invSel.value;
    invSel.innerHTML = accounts.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.username)}</option>`).join("");
    if (prevInv && accounts.some(a => a.id === prevInv)) invSel.value = prevInv;
  }

  for (const selId of ["enc-account", "rf-account", "mis-account"]) {
    const sel = document.getElementById(selId);
    if (!sel) continue;
    const prev = sel.value;
    sel.innerHTML = accounts.map(a => {
      const online = a.state?.running ? "🟢" : "⚪";
      return `<option value="${escapeHtml(a.id)}">${online} ${escapeHtml(a.username)}</option>`;
    }).join("");
    if (prev && accounts.some(a => a.id === prev)) sel.value = prev;
  }

  // Dropdown chọn map đào & map đánh quái mặc định trong tab Nhiệm vụ
  const misMineSel = document.getElementById("mis-mine-map");
  const misCombatSel = document.getElementById("mis-combat-map");
  const mapsList = Object.values(settings?.maps || {});
  if (misMineSel) {
    const prevM = misMineSel.value || "3";
    const mineMaps = mapsList.filter(m => m.mode === "mine");
    misMineSel.innerHTML = (mineMaps.length ? mineMaps : mapsList)
      .map(m => `<option value="${escapeHtml(m.id)}">⛏ ${escapeHtml(m.name)}</option>`).join("");
    if (mapsList.some(m => m.id === prevM)) misMineSel.value = prevM;
  }
  if (misCombatSel) {
    const prevC = misCombatSel.value || "map1_halloween";
    const cbMaps = mapsList.filter(m => m.mode === "combat");
    misCombatSel.innerHTML = (cbMaps.length ? cbMaps : mapsList)
      .map(m => `<option value="${escapeHtml(m.id)}">⚔ ${escapeHtml(m.name)}</option>`).join("");
    if (mapsList.some(m => m.id === prevC)) misCombatSel.value = prevC;
  }

  renderCraftLiveBars();
  renderMissionPanel();
}

function updateSelectionUI() {
  const count = selectedIds.size;
  document.getElementById("selected-count").textContent = count;
  document.getElementById("btn-start-selected").disabled = count === 0;
  document.getElementById("btn-stop-selected").disabled = count === 0;
  const delBtn = document.getElementById("btn-delete-selected");
  if (delBtn) delBtn.disabled = count === 0;
  const chkAll = document.getElementById("chk-select-all");
  chkAll.checked = accounts.length > 0 && count === accounts.length;
}

function matchesAccountFilter(acc) {
  const q = (document.getElementById("search-account")?.value || "").trim().toLowerCase();
  const st = acc.state || {};
  if (accountStatusFilter === "pinned" && !pinnedIds.has(acc.id)) return false;
  if (accountStatusFilter === "running" && !st.running) return false;
  if (accountStatusFilter === "afk" && !st.afkActive) return false;
  if (accountStatusFilter === "combat" && st.status !== "combat") return false;
  if (accountStatusFilter === "stopped" && st.running) return false;

  if (!q) return true;
  const mapName = settings?.maps?.[acc.mapId]?.name || acc.mapId;
  return (
    acc.username.toLowerCase().includes(q) ||
    mapName.toLowerCase().includes(q) ||
    (acc.note || "").toLowerCase().includes(q)
  );
}

function getCardActionsHtml(acc, isRunning, isPinned, st) {
  return `${isRunning
    ? `<button class="btn btn-sm btn-danger acc-main-btn" data-action="stop" data-id="${escapeHtml(acc.id)}">⏹ Dừng</button>
       <button class="ct-icon-btn" title="Warp lại" data-action="rewarp" data-id="${escapeHtml(acc.id)}">🔄</button>
       ${st.mode === "combat" ? `<button class="ct-icon-btn" title="Quét quái & tên xung quanh (12m)" data-action="scan" data-id="${escapeHtml(acc.id)}">🔍</button>` : ""}`
    : `<button class="btn btn-sm btn-success acc-main-btn" data-action="start" data-id="${escapeHtml(acc.id)}">▶ Chạy</button>`
  }
  <button class="ct-icon-btn ${isPinned ? "pinned" : ""}" title="${isPinned ? "Bỏ ghim" : "Ghim lên đầu"}" data-action="pin" data-id="${escapeHtml(acc.id)}">📌</button>
  <button class="ct-icon-btn" title="Xem kho đồ & /pv" data-action="inventory" data-id="${escapeHtml(acc.id)}">🎒</button>
  <button class="ct-icon-btn" title="Mastery (/mastery) & Auto-Prestige" data-action="mastery" data-id="${escapeHtml(acc.id)}">🌟</button>
  <button class="ct-icon-btn" title="Xem log tài khoản này" data-action="logs" data-id="${escapeHtml(acc.id)}">📜</button>
  <button class="ct-icon-btn" title="Chỉnh sửa" data-action="edit" data-id="${escapeHtml(acc.id)}">✏</button>
  <button class="ct-icon-btn del" title="Xóa tài khoản" data-action="delete" data-id="${escapeHtml(acc.id)}">🗑</button>`;
}

function getTableActionsHtml(acc, isRunning, isPinned, st) {
  return `${isRunning
    ? `<button class="ct-icon-btn stop" title="Dừng bot" data-action="stop" data-id="${escapeHtml(acc.id)}">⏹</button>
       <button class="ct-icon-btn" title="Warp lại" data-action="rewarp" data-id="${escapeHtml(acc.id)}">🔄</button>
       ${st.mode === "combat" ? `<button class="ct-icon-btn" title="Quét quái 12m" data-action="scan" data-id="${escapeHtml(acc.id)}">🔍</button>` : ""}`
    : `<button class="ct-icon-btn play" title="Chạy bot" data-action="start" data-id="${escapeHtml(acc.id)}">▶</button>`
  }
  <button class="ct-icon-btn ${isPinned ? "pinned" : ""}" title="${isPinned ? "Bỏ ghim" : "Ghim lên đầu"}" data-action="pin" data-id="${escapeHtml(acc.id)}">📌</button>
  <button class="ct-icon-btn" title="Kho đồ & /pv" data-action="inventory" data-id="${escapeHtml(acc.id)}">🎒</button>
  <button class="ct-icon-btn" title="Mastery (/mastery) & Auto-Prestige" data-action="mastery" data-id="${escapeHtml(acc.id)}">🌟</button>
  <button class="ct-icon-btn" title="Xem log" data-action="logs" data-id="${escapeHtml(acc.id)}">📜</button>
  <button class="ct-icon-btn" title="Chỉnh sửa" data-action="edit" data-id="${escapeHtml(acc.id)}">✏</button>
  <button class="ct-icon-btn del" title="Xóa tài khoản" data-action="delete" data-id="${escapeHtml(acc.id)}">🗑</button>`;
}

function setTextIfDiff(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function getPingBadgeClass(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "ping-none";
  if (ms <= 80) return "ping-good";
  if (ms <= 180) return "ping-warn";
  return "ping-bad";
}

function formatPingLabel(ms) {
  return typeof ms === "number" && Number.isFinite(ms) ? `📶 ${Math.round(ms)}ms` : "📶 --";
}

function formatPingTitle(st) {
  const ecoTag = st?.lowCpuActive ? " • ⚡ Eco Low-CPU" : "";
  if (typeof st?.pingMs === "number") {
    const src = st.pingSource === "ingame" ? "In-game Tablist" : "TCP RTT";
    return `Ping: ${st.pingMs}ms (${src}${ecoTag}) — Bấm để đo lại ngay`;
  }
  return `Bấm để kiểm tra Ping / độ trễ (ms) ngay${ecoTag}`;
}

function getCachedRefs(cacheMap, rootEl, id, isCompact) {
  let cached = cacheMap.get(id);
  if (cached && cached.root && cached.root.isConnected) return cached;
  const escId = CSS.escape(id);
  const el = rootEl.querySelector(isCompact ? `tr[data-id="${escId}"]` : `.account-card[data-id="${escId}"]`);
  if (!el) {
    cacheMap.delete(id);
    return null;
  }
  cached = {
    root: el,
    dot: el.querySelector('[data-f="dot"]'),
    status: el.querySelector('[data-f="status"]'),
    xp: el.querySelector('[data-f="xp"]'),
    ping: el.querySelector('[data-f="ping"]'),
    money: el.querySelector('[data-f="money"]'),
    pres: el.querySelector('[data-f="pres"]'),
    asc: el.querySelector('[data-f="asc"]'),
    afkGift: el.querySelector('[data-f="afk-gift"]'),
    afkElapsed: el.querySelector('[data-f="afk-elapsed"]'),
    afkTimer: el.querySelector('[data-f="afk-timer"]'),
    pos: el.querySelector('[data-f="pos"]'),
    tool: el.querySelector('[data-f="tool"]'),
    error: el.querySelector('[data-f="error"]'),
    actions: el.querySelector('[data-f="actions"]')
  };
  cacheMap.set(id, cached);
  return cached;
}

/**
 * Cập nhật TẠI CHỖ 1 tài khoản (cache sẵn DOM refs -> 0 querySelector lặp lại, siêu mượt kể cả 20–50 acc!)
 */
function patchAccountDOM(acc) {
  const isCompact = uiMode === "compact";
  const grid = !isCompact ? document.getElementById("accounts-grid") : null;
  const tbody = isCompact ? document.getElementById("accounts-table-body") : null;
  if (!grid && !tbody) return;

  const cardRef = grid ? getCachedRefs(domCardCache, grid, acc.id, false) : null;
  const rowRef = tbody ? getCachedRefs(domRowCache, tbody, acc.id, true) : null;
  const shouldShow = matchesAccountFilter(acc);

  // Chỉ render lại toàn bộ khi danh sách lọc thay đổi (xuất hiện/ẩn mất 1 dòng)
  if (shouldShow && ((!isCompact && !cardRef) || (isCompact && !rowRef))) {
    renderAccounts();
    return;
  }
  if (!shouldShow && (cardRef || rowRef)) {
    renderAccounts();
    return;
  }
  if (!shouldShow) return;

  const st = acc.state || { status: "stopped", statusText: "Đã dừng", running: false, stats: {} };
  const prog = st.stats || {};
  const isRunning = Boolean(st.running);
  const isPinned = pinnedIds.has(acc.id);
  const posStr = st.position ? `${st.position.x}, ${st.position.y}, ${st.position.z}` : "--";
  const toolStr = st.heldItem ? st.heldItem.name : "--";
  const dotCls = st.status === "error" ? "error" : (isRunning ? "online" : "");
  const stCls = st.status === "error" ? "is-err"
    : (st.status === "combat" ? "is-combat"
    : (["connecting", "logging_in", "warping", "moving", "reconnecting"].includes(st.status) ? "is-wait"
    : (isRunning ? "is-on" : "is-off")));
  const moneyShort = formatMoneyShort(prog.money);
  const moneyFull = formatMoneyFull(prog.money, prog.moneyRaw);
  const pingCls = getPingBadgeClass(st.pingMs);
  const pingTxt = formatPingLabel(st.pingMs);
  const pingTitle = formatPingTitle(st);
  const afkElapsedTxt = `💤 ${st.afkActive && st.afkStartedAt ? formatAfkElapsed(st.afkStartedAt) : "00:00:00"}`;
  const hasAfkCd = Boolean(st.afkActive && st.afkCycleStartAt);
  const afkCdTxt = hasAfkCd ? `⏱ ${formatAfkCountdown(st.afkCycleStartAt)}` : "";
  const runKey = `${isRunning ? 1 : 0}_${st.mode || ""}_${isPinned ? 1 : 0}`;
  const toolKey = st.heldItem ? `${st.heldItem.name || ""}` : "";

  if (cardRef) {
    const card = cardRef.root;
    card.classList.toggle("is-error", st.status === "error");
    card.classList.toggle("is-running", isRunning && st.status !== "error");
    card.classList.toggle("is-pinned", isPinned);

    if (cardRef.dot) cardRef.dot.className = `ct-avatar-dot ${dotCls}`;
    if (cardRef.status) {
      cardRef.status.className = `status-badge st-${st.status}`;
      setTextIfDiff(cardRef.status, st.statusText || "");
      cardRef.status.title = st.statusText || "";
    }

    setTextIfDiff(cardRef.xp, `XP Lv.${prog.xpLevel != null ? prog.xpLevel : "--"}`);
    if (cardRef.ping) {
      cardRef.ping.className = `mini-pill ping ${pingCls}`;
      setTextIfDiff(cardRef.ping, pingTxt);
      cardRef.ping.title = pingTitle;
    }
    if (cardRef.money) {
      setTextIfDiff(cardRef.money, `💵 ${moneyShort}`);
      cardRef.money.title = `Money: ${moneyFull}`;
    }
    const autoPresOn = acc.autoPrestige !== false;
    setTextIfDiff(cardRef.pres, `★ P:${prog.prestige != null ? prog.prestige : "--"}`);
    if (cardRef.pres) {
      cardRef.pres.classList.toggle("auto-off", !autoPresOn);
      cardRef.pres.title = autoPresOn
        ? "Prestige (/ascension) • Auto-Prestige: ĐANG BẬT"
        : "Prestige (/ascension) • Auto-Prestige: ĐÃ TẮT (bấm 🌟 để bật lại)";
    }
    setTextIfDiff(cardRef.asc, `✦ A:${prog.ascension != null ? prog.ascension : "--"}`);
    setTextIfDiff(cardRef.afkGift, `🎁 ${Number(prog.afkGiftPoints) || 0} điểm`);
    setTextIfDiff(cardRef.afkElapsed, afkElapsedTxt);
    if (cardRef.afkTimer) {
      cardRef.afkTimer.style.display = hasAfkCd ? "" : "none";
      if (hasAfkCd) setTextIfDiff(cardRef.afkTimer, afkCdTxt);
    }
    if (cardRef.pos) {
      setTextIfDiff(cardRef.pos, posStr);
      cardRef.pos.title = posStr;
    }
    if (cardRef.tool && cardRef.tool.dataset.toolKey !== toolKey) {
      cardRef.tool.dataset.toolKey = toolKey;
      cardRef.tool.title = toolStr;
      cardRef.tool.innerHTML = `${st.heldItem ? getItemIcon(st.heldItem, "mc-item-xs") : ""}<span>${escapeHtml(toolStr)}</span>`;
    }
    if (cardRef.error) {
      if (st.lastError) {
        cardRef.error.style.display = "";
        setTextIfDiff(cardRef.error, `⚠ ${st.lastError}`);
      } else {
        cardRef.error.style.display = "none";
      }
    }
    if (cardRef.actions && cardRef.actions.dataset.runKey !== runKey) {
      cardRef.actions.dataset.runKey = runKey;
      cardRef.actions.innerHTML = getCardActionsHtml(acc, isRunning, isPinned, st);
    }
  }

  if (rowRef) {
    const row = rowRef.root;
    row.classList.toggle("row-pinned", isPinned);
    if (rowRef.dot) rowRef.dot.className = `ct-avatar-dot ${dotCls}`;
    if (rowRef.status) {
      rowRef.status.className = `ct-status-main ${stCls}`;
      setTextIfDiff(rowRef.status, st.statusText || "");
      rowRef.status.title = st.statusText || "";
    }
    if (rowRef.error) {
      if (st.lastError) {
        rowRef.error.style.display = "";
        setTextIfDiff(rowRef.error, `⚠ ${st.lastError}`);
        rowRef.error.title = st.lastError;
      } else {
        rowRef.error.style.display = "none";
      }
    }
    setTextIfDiff(rowRef.xp, `★${prog.xpLevel != null ? prog.xpLevel : "--"}`);
    if (rowRef.ping) {
      rowRef.ping.className = `ct-stat-ping ${pingCls}`;
      setTextIfDiff(rowRef.ping, pingTxt);
      rowRef.ping.title = pingTitle;
    }
    if (rowRef.money) {
      setTextIfDiff(rowRef.money, `💵${moneyShort}`);
      rowRef.money.title = `Money: ${moneyFull}`;
    }
    const autoPresOnRow = acc.autoPrestige !== false;
    setTextIfDiff(rowRef.pres, `P:${prog.prestige != null ? prog.prestige : "--"}`);
    if (rowRef.pres) {
      rowRef.pres.classList.toggle("auto-off", !autoPresOnRow);
      rowRef.pres.title = autoPresOnRow
        ? "Prestige (/ascension) • Auto-Prestige: ĐANG BẬT"
        : "Prestige (/ascension) • Auto-Prestige: ĐÃ TẮT (bấm 🌟 để bật lại)";
    }
    setTextIfDiff(rowRef.asc, `A:${prog.ascension != null ? prog.ascension : "--"}`);
    setTextIfDiff(rowRef.afkGift, `🎁${Number(prog.afkGiftPoints) || 0}`);
    setTextIfDiff(rowRef.afkElapsed, afkElapsedTxt);
    if (rowRef.afkTimer) {
      rowRef.afkTimer.style.display = hasAfkCd ? "" : "none";
      if (hasAfkCd) setTextIfDiff(rowRef.afkTimer, afkCdTxt);
    }
    if (rowRef.pos) {
      setTextIfDiff(rowRef.pos, posStr);
      rowRef.pos.title = posStr;
    }
    if (rowRef.tool && rowRef.tool.dataset.toolKey !== toolKey) {
      rowRef.tool.dataset.toolKey = toolKey;
      rowRef.tool.title = toolStr;
      rowRef.tool.innerHTML = `${st.heldItem ? getItemIcon(st.heldItem, "mc-item-xs") : "🔧"}<span>${escapeHtml(toolStr)}</span>`;
    }
    if (rowRef.actions && rowRef.actions.dataset.runKey !== runKey) {
      rowRef.actions.dataset.runKey = runKey;
      rowRef.actions.innerHTML = getTableActionsHtml(acc, isRunning, isPinned, st);
    }
  }
}

function renderAccounts(force = false) {
  const activeEl = document.activeElement;
  const isEditingMap = !force && (mapSelectBusy || (activeEl && activeEl.dataset && activeEl.dataset.action === "change-map"));
  if (isEditingMap) {
    pendingAccountsRender = true;
    return;
  }
  pendingAccountsRender = false;

  const grid = document.getElementById("accounts-grid");
  const tbody = document.getElementById("accounts-table-body");
  domCardCache.clear();
  domRowCache.clear();
  let filtered = accounts.filter(matchesAccountFilter);

  // Đưa các tài khoản đã ghim lên đầu danh sách
  filtered = [...filtered].sort((a, b) => {
    const pa = pinnedIds.has(a.id) ? 0 : 1;
    const pb = pinnedIds.has(b.id) ? 0 : 1;
    return pa - pb;
  });

  if (filtered.length === 0) {
    const emptyMsg = accounts.length === 0
      ? `<h3>Chưa có tài khoản nào</h3><p style="margin-top:6px">Bấm <strong>"Thêm tài khoản"</strong> hoặc <strong>"Nhập nhiều acc"</strong> ở góc trên để bắt đầu.</p>`
      : `<h3>Không tìm thấy tài khoản phù hợp</h3><p style="margin-top:6px">Hãy thử đổi bộ lọc trạng thái hoặc từ khóa tìm kiếm.</p>`;
    grid.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:34px;color:var(--text-muted)">${accounts.length === 0 ? "Chưa có tài khoản nào. Bấm \"+ Thêm Acc\" ở góc trên." : "Không tìm thấy tài khoản phù hợp với bộ lọc."}</td></tr>`;
    }
    updateSelectionUI();
    return;
  }

  // 1. Render CHỈ 1 chế độ đang hiển thị (Thẻ Pro HOẶC Bảng Pro) để giảm 50% số lượng DOM!
  if (uiMode !== "compact") {
    if (tbody && tbody.childElementCount > 0) tbody.innerHTML = "";
    grid.innerHTML = filtered.map(acc => {
    const st = acc.state || { status: "stopped", statusText: "Đã dừng", running: false, stats: {} };
    const prog = st.stats || {};
    const isRunning = Boolean(st.running);
    const isPinned = pinnedIds.has(acc.id);
    const checked = selectedIds.has(acc.id) ? "checked" : "";
    const posStr = st.position ? `${st.position.x}, ${st.position.y}, ${st.position.z}` : "--";
    const toolStr = st.heldItem ? st.heldItem.name : "--";
    const toolKey = st.heldItem ? `${st.heldItem.name || ""}` : "";
    const runKey = `${isRunning ? 1 : 0}_${st.mode || ""}_${isPinned ? 1 : 0}`;
    const dotCls = st.status === "error" ? "error" : (isRunning ? "online" : "");
    const hasAfkCd = Boolean(st.afkActive && st.afkCycleStartAt);
    const cardClasses = ["account-card"];
    if (st.status === "error") cardClasses.push("is-error");
    else if (isRunning) cardClasses.push("is-running");
    if (isPinned) cardClasses.push("is-pinned");

    return `
      <div class="${cardClasses.join(" ")}" data-id="${escapeHtml(acc.id)}">
        <div class="acc-top">
          <div class="acc-identity">
            <input type="checkbox" class="acc-checkbox" data-id="${escapeHtml(acc.id)}" ${checked} />
            <div class="acc-avatar">
              ${escapeHtml(acc.username.slice(0, 2).toUpperCase())}
              <span class="ct-avatar-dot ${dotCls}" data-f="dot"></span>
            </div>
            <div class="acc-identity-text">
              <div class="acc-name">
                <span class="acc-name-text" title="${escapeHtml(acc.username)}">${escapeHtml(acc.username)}</span>
                ${isPinned ? `<span class="ct-pin-badge" title="Đã ghim lên đầu">📌</span>` : ""}
                ${acc.proxy ? `<span title="Có SOCKS5 Proxy" style="font-size:11px;color:#38bdf8;flex-shrink:0">🌐</span>` : ""}
              </div>
              ${acc.note ? `<div class="acc-note" title="${escapeHtml(acc.note)}">${escapeHtml(acc.note)}</div>` : (!acc.hasPassword ? `<div class="acc-note">⚠ Chưa có mật khẩu</div>` : "")}
            </div>
          </div>
          <span class="status-badge st-${escapeHtml(st.status)}" data-f="status" title="${escapeHtml(st.statusText)}">${escapeHtml(st.statusText)}</span>
        </div>

        <select class="acc-map-select" data-action="change-map" data-id="${escapeHtml(acc.id)}">
          ${getMapOptionsHtml(acc.mapId)}
        </select>

        <div class="acc-prog-row">
          <span class="mini-pill ping ${getPingBadgeClass(st.pingMs)}" data-f="ping" data-action="check-ping" data-id="${escapeHtml(acc.id)}" title="${escapeHtml(formatPingTitle(st))}">${escapeHtml(formatPingLabel(st.pingMs))}</span>
          <span class="mini-pill xp" data-f="xp">XP Lv.${prog.xpLevel != null ? escapeHtml(prog.xpLevel) : "--"}</span>
          <span class="mini-pill money" data-f="money" title="Money: ${escapeHtml(formatMoneyFull(prog.money, prog.moneyRaw))}">💵 ${escapeHtml(formatMoneyShort(prog.money))}</span>
          <span class="mini-pill pres ${acc.autoPrestige === false ? "auto-off" : ""}" data-f="pres" title="${acc.autoPrestige === false ? "Prestige (/ascension) • Auto-Prestige: ĐÃ TẮT (bấm 🌟 để bật lại)" : "Prestige (/ascension) • Auto-Prestige: ĐANG BẬT"}">★ P:${prog.prestige != null ? escapeHtml(prog.prestige) : "--"}</span>
          <span class="mini-pill asc" data-f="asc" title="Đọc tự động từ /ascension">✦ A:${prog.ascension != null ? escapeHtml(prog.ascension) : "--"}</span>
          <span class="mini-pill afk-gift" data-f="afk-gift">🎁 ${Number(prog.afkGiftPoints) || 0} điểm</span>
          <span class="mini-pill afk-elapsed" data-f="afk-elapsed" data-afk-elapsed="${escapeHtml(acc.id)}" title="Thời gian đã AFK liên tục">💤 ${st.afkActive && st.afkStartedAt ? formatAfkElapsed(st.afkStartedAt) : "00:00:00"}</span>
          <span class="mini-pill afk-timer" data-f="afk-timer" data-afk-timer="${escapeHtml(acc.id)}" title="Đếm ngược 10 phút nhận +1 điểm quà" style="${hasAfkCd ? "" : "display:none"}">${hasAfkCd ? `⏱ ${formatAfkCountdown(st.afkCycleStartAt)}` : ""}</span>
        </div>

        <div class="acc-meta">
          <div class="meta-item">
            <span>Tọa độ</span>
            <strong data-f="pos" title="${escapeHtml(posStr)}">${escapeHtml(posStr)}</strong>
          </div>
          <div class="meta-item">
            <span>Đang cầm</span>
            <strong class="tool-val tool-with-icon" data-f="tool" data-tool-key="${escapeHtml(toolKey)}" title="${escapeHtml(toolStr)}">${st.heldItem ? getItemIcon(st.heldItem, "mc-item-xs") : ""}<span>${escapeHtml(toolStr)}</span></strong>
          </div>
        </div>

        <div class="acc-error" data-f="error" style="${st.lastError ? "" : "display:none"}">${st.lastError ? `⚠ ${escapeHtml(st.lastError)}` : ""}</div>

        <div class="acc-actions" data-f="actions" data-run-key="${escapeHtml(runKey)}">
          ${getCardActionsHtml(acc, isRunning, isPinned, st)}
        </div>
      </div>
    `;
    }).join("");
  } else if (tbody) {
    if (grid.childElementCount > 0) grid.innerHTML = "";
    tbody.innerHTML = filtered.map(acc => {
      const st = acc.state || { status: "stopped", statusText: "Đã dừng", running: false, stats: {} };
      const prog = st.stats || {};
      const isRunning = Boolean(st.running);
      const isPinned = pinnedIds.has(acc.id);
      const checked = selectedIds.has(acc.id) ? "checked" : "";
      const posStr = st.position ? `${st.position.x}, ${st.position.y}, ${st.position.z}` : "--";
      const toolStr = st.heldItem ? st.heldItem.name : "--";
      const toolKey = st.heldItem ? `${st.heldItem.name || ""}` : "";
      const runKey = `${isRunning ? 1 : 0}_${st.mode || ""}_${isPinned ? 1 : 0}`;
      const dotCls = st.status === "error" ? "error" : (isRunning ? "online" : "");
      const hasAfkCd = Boolean(st.afkActive && st.afkCycleStartAt);
      const stCls = st.status === "error" ? "is-err"
        : (st.status === "combat" ? "is-combat"
        : (["connecting", "logging_in", "warping", "moving", "reconnecting"].includes(st.status) ? "is-wait"
        : (isRunning ? "is-on" : "is-off")));

      return `
        <tr class="${isPinned ? "row-pinned" : ""}" data-id="${escapeHtml(acc.id)}">
          <td>
            <div class="ct-bot-cell">
              <input type="checkbox" class="acc-checkbox" data-id="${escapeHtml(acc.id)}" ${checked} />
              <div class="ct-avatar">
                ${escapeHtml(acc.username.slice(0, 2).toUpperCase())}
                <span class="ct-avatar-dot ${dotCls}" data-f="dot"></span>
              </div>
              <div class="ct-user-info">
                <div class="ct-user-name">
                  <span class="ct-user-name-txt" title="${escapeHtml(acc.username)}">${escapeHtml(acc.username)}</span>
                  ${isPinned ? `<span class="ct-pin-badge" title="Đã ghim">📌</span>` : ""}
                  ${acc.proxy ? `<span title="Có SOCKS5 Proxy" style="font-size:11px;color:#38bdf8;flex-shrink:0">🌐</span>` : ""}
                </div>
                ${acc.note ? `<div class="ct-user-sub" title="${escapeHtml(acc.note)}">${escapeHtml(acc.note)}</div>` : (!acc.hasPassword ? `<div class="ct-user-sub">⚠ Chưa có mật khẩu</div>` : "")}
              </div>
            </div>
          </td>
          <td>
            <div class="ct-status-main ${stCls}" data-f="status" title="${escapeHtml(st.statusText)}">${escapeHtml(st.statusText)}</div>
            <div class="ct-user-sub" data-f="error" style="color:#f87171;${st.lastError ? "" : "display:none"}" title="${escapeHtml(st.lastError || "")}">${st.lastError ? `⚠ ${escapeHtml(st.lastError)}` : ""}</div>
          </td>
          <td>
            <select class="ct-map-select" data-action="change-map" data-id="${escapeHtml(acc.id)}">
              ${getMapOptionsHtml(acc.mapId)}
            </select>
          </td>
          <td>
            <div class="ct-stats-inline">
              <span class="ct-stat-ping ${getPingBadgeClass(st.pingMs)}" data-f="ping" data-action="check-ping" data-id="${escapeHtml(acc.id)}" title="${escapeHtml(formatPingTitle(st))}">${escapeHtml(formatPingLabel(st.pingMs))}</span>
              <span class="ct-stat-xp" data-f="xp" title="Level XP">★${prog.xpLevel != null ? escapeHtml(prog.xpLevel) : "--"}</span>
              <span class="ct-stat-money" data-f="money" title="Money: ${escapeHtml(formatMoneyFull(prog.money, prog.moneyRaw))}">💵${escapeHtml(formatMoneyShort(prog.money))}</span>
              <span class="ct-stat-pres ${acc.autoPrestige === false ? "auto-off" : ""}" data-f="pres" title="${acc.autoPrestige === false ? "Prestige (/ascension) • Auto-Prestige: ĐÃ TẮT (bấm 🌟 để bật lại)" : "Prestige (/ascension) • Auto-Prestige: ĐANG BẬT"}">P:${prog.prestige != null ? escapeHtml(prog.prestige) : "--"}</span>
              <span class="ct-stat-asc" data-f="asc" title="Ascension (/ascension)">A:${prog.ascension != null ? escapeHtml(prog.ascension) : "--"}</span>
              <span class="ct-stat-afk" data-f="afk-gift" title="Điểm quà AFK">🎁${Number(prog.afkGiftPoints) || 0}</span>
              <span class="ct-stat-time" data-f="afk-elapsed" data-afk-elapsed="${escapeHtml(acc.id)}" title="Thời gian AFK">💤 ${st.afkActive && st.afkStartedAt ? formatAfkElapsed(st.afkStartedAt) : "00:00:00"}</span>
              <span class="ct-stat-cd" data-f="afk-timer" data-afk-timer="${escapeHtml(acc.id)}" title="Đếm ngược +1 quà" style="${hasAfkCd ? "" : "display:none"}">${hasAfkCd ? `⏱ ${formatAfkCountdown(st.afkCycleStartAt)}` : ""}</span>
            </div>
          </td>
          <td>
            <div class="ct-coord-tool">
              <span class="ct-coord" data-f="pos" title="${escapeHtml(posStr)}">${escapeHtml(posStr)}</span>
              <span class="ct-tool tool-with-icon" data-f="tool" data-tool-key="${escapeHtml(toolKey)}" title="${escapeHtml(toolStr)}">${st.heldItem ? getItemIcon(st.heldItem, "mc-item-xs") : "🔧"}<span>${escapeHtml(toolStr)}</span></span>
            </div>
          </td>
          <td>
            <div class="ct-actions" data-f="actions" data-run-key="${escapeHtml(runKey)}">
              ${getTableActionsHtml(acc, isRunning, isPinned, st)}
            </div>
          </td>
        </tr>
      `;
    }).join("");
  }

  updateSelectionUI();
}

// ==================== CONSOLE (CHỈ HIỂN THỊ CHAT CỦA ACC ĐÃ GHIM) ====================
function matchesLogFilter(entry) {
  if (!entry) return false;
  // Luôn chỉ hiển thị CHAT của tài khoản đã ghim
  if (entry.level === "chat" && !pinnedIds.has(entry.accountId)) return false;

  const accFilter = document.getElementById("log-filter-account")?.value || "pinned";
  const lvlFilter = document.getElementById("log-filter-level")?.value || "all";
  if (accFilter === "pinned") {
    if (!pinnedIds.has(entry.accountId)) return false;
  } else if (accFilter !== "all" && entry.accountId !== accFilter) {
    return false;
  }
  if (lvlFilter !== "all" && entry.level !== lvlFilter) return false;
  return true;
}

function createLogElement(entry) {
  const div = document.createElement("div");
  div.className = `log-line lvl-${entry.level || "info"}`;
  div.innerHTML = `<span class="log-time">[${escapeHtml(entry.time)}]</span><span class="log-user">[${escapeHtml(entry.username)}]</span><span class="log-msg">${escapeHtml(entry.message)}</span>`;
  return div;
}

function updateBottomLogBar(latestEntry = null) {
  const preview = document.getElementById("bottom-log-preview");
  const drawerBody = document.getElementById("bottom-log-drawer-body");
  const dockOpen = document.getElementById("bottom-log-dock")?.classList.contains("open");
  const pinnedLogs = allLogs.filter(e => pinnedIds.has(e.accountId));
  const entry = (latestEntry && pinnedIds.has(latestEntry.accountId))
    ? latestEntry
    : pinnedLogs[pinnedLogs.length - 1];
  if (preview) {
    setTextIfDiff(
      preview,
      entry
        ? `[${entry.username}] ${entry.message}`
        : (pinnedIds.size === 0 ? "Ghim (📌) tài khoản để xem chat..." : "Chưa có log mới...")
    );
  }
  if (!drawerBody) return;
  if (latestEntry) {
    if (!pinnedIds.has(latestEntry.accountId)) return;
    if (!dockOpen) {
      drawerLogDirty = true;
      return;
    }
    drawerBody.appendChild(createLogElement(latestEntry));
    while (drawerBody.children.length > 50) drawerBody.removeChild(drawerBody.firstChild);
    drawerBody.scrollTop = drawerBody.scrollHeight;
  } else {
    drawerLogDirty = false;
    drawerBody.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const item of pinnedLogs.slice(-40)) {
      frag.appendChild(createLogElement(item));
    }
    drawerBody.appendChild(frag);
    if (dockOpen) drawerBody.scrollTop = drawerBody.scrollHeight;
  }
}

function renderConsole() {
  consoleDirty = false;
  const box = document.getElementById("console-output");
  if (!box) return;
  box.innerHTML = "";
  const accFilter = document.getElementById("log-filter-account")?.value || "pinned";
  if (accFilter === "pinned" && pinnedIds.size === 0) {
    box.innerHTML = `<div class="log-line lvl-info">📌 Hãy bấm nút Ghim (📌) trên tài khoản muốn theo dõi để xem Chat &amp; Log tại đây.</div>`;
    updateBottomLogBar(null);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const entry of allLogs.slice(-180)) {
    if (matchesLogFilter(entry)) {
      frag.appendChild(createLogElement(entry));
    }
  }
  box.appendChild(frag);
  if (document.getElementById("chk-autoscroll")?.checked) {
    box.scrollTop = box.scrollHeight;
  }
  updateBottomLogBar(null);
}

function flushLogBatch(batch) {
  if (!batch || batch.length === 0) return;
  const pinnedBatch = batch.filter(e => pinnedIds.has(e.accountId));
  const lastPinned = pinnedBatch[pinnedBatch.length - 1];
  const preview = document.getElementById("bottom-log-preview");
  if (preview && lastPinned) {
    setTextIfDiff(preview, `[${lastPinned.username}] ${lastPinned.message}`);
  }

  const dockOpen = document.getElementById("bottom-log-dock")?.classList.contains("open");
  if (dockOpen && pinnedBatch.length > 0) {
    const drawerBody = document.getElementById("bottom-log-drawer-body");
    if (drawerBody) {
      const dFrag = document.createDocumentFragment();
      for (const entry of pinnedBatch.slice(-30)) dFrag.appendChild(createLogElement(entry));
      drawerBody.appendChild(dFrag);
      while (drawerBody.children.length > 50) drawerBody.removeChild(drawerBody.firstChild);
      drawerBody.scrollTop = drawerBody.scrollHeight;
    }
  } else if (pinnedBatch.length > 0) {
    drawerLogDirty = true;
  }

  const consoleActive = document.getElementById("tab-console")?.classList.contains("active");
  if (!consoleActive) {
    consoleDirty = true;
    return;
  }

  const box = document.getElementById("console-output");
  if (!box) return;
  const frag = document.createDocumentFragment();
  let added = 0;
  for (const entry of batch) {
    if (matchesLogFilter(entry)) {
      frag.appendChild(createLogElement(entry));
      added++;
    }
  }
  if (added > 0) {
    box.appendChild(frag);
    while (box.children.length > 180) {
      box.removeChild(box.firstChild);
    }
    if (document.getElementById("chk-autoscroll")?.checked) {
      box.scrollTop = box.scrollHeight;
    }
  }
}

// ==================== MAPS ====================
function renderMaps() {
  const grid = document.getElementById("maps-grid");
  const maps = Object.values(settings?.maps || {});
  if (maps.length === 0) {
    const needLogin = !currentUser;
    grid.innerHTML = `
      <div class="empty-state" style="grid-column:1/-1">
        <h3>${needLogin ? "Chưa đăng nhập tài khoản Web" : "Chưa có bản đồ nào"}</h3>
        <p style="margin-top:6px">${needLogin
          ? "Hãy bấm nút <strong>Đăng nhập / Đăng ký</strong> để tải toàn bộ danh sách Map riêng của tài khoản bạn."
          : "Bấm <strong>\"+ Thêm Map mới\"</strong> để tạo bản đồ mới."}</p>
        ${needLogin ? `<div style="margin-top:12px"><button type="button" class="btn btn-primary" onclick="openAuthModal('login')">🔑 Đăng nhập / Đăng ký</button></div>` : ""}
      </div>
    `;
    return;
  }
  grid.innerHTML = maps.map(m => {
    const isCombat = m.mode === "combat";
    const isIdle = m.mode === "idle";
    const isAfk = m.mode === "afk";
    const icon = isCombat ? "⚔" : (isIdle ? "🧪" : (isAfk ? "💤" : "⛏"));
    const badgeCls = isCombat ? "st-combat" : (isIdle ? "st-warping" : (isAfk ? "st-mining" : "st-mining"));
    const badgeLbl = isCombat ? "COMBAT" : (isIdle ? "SẢNH TEST" : (isAfk ? "KHU AFK" : "MINE"));
    return `
      <div class="map-card">
        <div class="acc-top">
          <div>
            <div class="acc-name">${icon} ${escapeHtml(m.name)}</div>
            <div class="acc-note">ID: <code>${escapeHtml(m.id)}</code> • Slot /warps: <strong>${m.warpSlot}</strong></div>
          </div>
          <span class="status-badge ${badgeCls}">${badgeLbl}</span>
        </div>
        <div class="acc-meta">
          <div class="meta-item"><span>Tọa độ đích:</span><strong>${m.minePosition.x}, ${m.minePosition.y}, ${m.minePosition.z}</strong></div>
          <div class="meta-item"><span>Waypoints:</span><strong>${(m.waypoints || []).length} mốc</strong></div>
        </div>
        <div class="acc-actions">
          <button class="btn btn-sm btn-secondary" data-map-action="edit" data-id="${escapeHtml(m.id)}">✏ Chỉnh sửa</button>
          <button class="btn btn-sm btn-danger-outline" data-map-action="delete" data-id="${escapeHtml(m.id)}">🗑 Xóa</button>
        </div>
      </div>
    `;
  }).join("");
}

// ==================== SETTINGS ====================
function renderSettings() {
  if (!settings) return;
  const s = settings.server || {};
  const at = settings.autoTool || {};
  const cb = settings.combat || {};

  document.getElementById("set-host").value = s.host || "";
  document.getElementById("set-port").value = s.port || 25565;
  document.getElementById("set-version").value = s.version || "";
  document.getElementById("set-auth").value = s.auth || "offline";
  document.getElementById("set-lobbyCmd").value = s.lobbyCommand || "/boxmining";
  document.getElementById("set-warpCmd").value = s.warpCommand || "/warps";
  document.getElementById("set-autoclickCmd").value = s.autoclickCommand || "/autoclick";
  document.getElementById("set-staggerDelay").value = s.staggerDelayMs ?? 2500;
  document.getElementById("set-reconnectDelay").value = s.reconnectDelayMs ?? 6000;
  document.getElementById("set-autoAscensionMins").value = s.autoAscensionMinutes ?? 5;

  document.getElementById("set-at-enabled").checked = Boolean(at.enabled);
  document.getElementById("set-at-check").value = at.checkIntervalMs ?? 200;
  document.getElementById("set-at-cooldown").value = at.switchCooldownMs ?? 250;
  document.getElementById("set-at-minDur").value = at.minDurabilityLeft ?? 5;
  document.getElementById("set-at-hotbarOnly").checked = Boolean(at.hotbarOnly);
  document.getElementById("set-at-avoidLowDur").checked = Boolean(at.avoidLowDurability);
  document.getElementById("set-at-custom").value = JSON.stringify(at.customBlockTools || {}, null, 2);

  document.getElementById("set-cb-tag").value = cb.targetTag || "";
  document.getElementById("set-cb-weaponSlot").value = cb.weaponSlot ?? 0;
  document.getElementById("set-cb-weaponKw").value = cb.weaponKeyword || "";
  document.getElementById("set-cb-range").value = cb.attackRange ?? 4.2;
  document.getElementById("set-cb-interval").value = cb.attackIntervalMs ?? 500;
  document.getElementById("set-cb-maxTargets").value = cb.maxTargetsPerHit ?? 6;
  document.getElementById("set-cb-multiDelay").value = cb.multiHitDelayMs ?? 15;
  document.getElementById("set-cb-chaseRange").value = cb.chaseRange ?? 10;
  document.getElementById("set-cb-drift").value = cb.maxDriftDistance ?? 4;
  document.getElementById("set-cb-rewarp").value = cb.rewarpDistance ?? 25;
  document.getElementById("set-cb-sweep").checked = cb.sweepAttack !== false;
  document.getElementById("set-cb-sweepRadius").value = cb.sweepRadius ?? 3.5;
  document.getElementById("set-cb-sweepCooldown").value = cb.sweepCooldownMs ?? 625;
  document.getElementById("set-cb-sweepCluster").checked = cb.sweepClusterCenter !== false;
  document.getElementById("set-cb-multi").checked = Boolean(cb.multiTarget);
  document.getElementById("set-cb-look").checked = Boolean(cb.lookAtTarget);
  document.getElementById("set-cb-chase").checked = Boolean(cb.chaseMobs);

  const as = settings.autoStash || {};
  document.getElementById("set-as-enabled").checked = as.enabled !== false;
  document.getElementById("set-as-fromPv").value = as.fromPv ?? 1;
  document.getElementById("set-as-toPv").value = as.toPv ?? 4;
  document.getElementById("set-as-minEmpty").value = as.minEmptyMainSlots ?? 0;
  document.getElementById("set-as-checkMs").value = as.checkIntervalMs ?? 5000;
  document.getElementById("set-as-cooldownMs").value = as.cooldownMs ?? 30000;

  const nav = settings.navigation || {};
  const sprintEl = document.getElementById("set-nav-autoSprint");
  if (sprintEl) sprintEl.checked = nav.autoSprint !== false;
  const lowCpuEl = document.getElementById("set-lowCpuMode");
  if (lowCpuEl) lowCpuEl.checked = (settings.server?.lowCpuMode !== false);
}

// ==================== MODALS ====================
function openModal(id) {
  document.getElementById(id).classList.add("open");
}

function closeModal(id) {
  document.getElementById(id).classList.remove("open");
  if (id === "modal-inventory" && currentInvAccountId && currentPvData) {
    api(`/api/bots/${currentInvAccountId}/pv/close`, "POST").catch(() => {});
    currentPvData = null;
  }
  if (id === "modal-mastery") {
    currentMasteryAccountId = null;
  }
  if (id === "modal-dump-picker") {
    if (dumpPickerAccountId && dumpPickerPvOpened) {
      api(`/api/bots/${dumpPickerAccountId}/pv/close`, "POST").catch(() => {});
      dumpPickerPvOpened = false;
    }
    dumpPickerAccountId = null;
  }
}

function openAccountModal(acc = null) {
  document.getElementById("modal-account-title").textContent = acc ? `Sửa tài khoản: ${acc.username}` : "Thêm tài khoản mới";
  document.getElementById("acc-id").value = acc ? acc.id : "";
  document.getElementById("acc-username").value = acc ? acc.username : "";
  document.getElementById("acc-password").value = acc ? acc.password : "";
  document.getElementById("acc-password").type = "password";
  document.getElementById("acc-mapId").innerHTML = getMapOptionsHtml(acc ? acc.mapId : "3");
  document.getElementById("acc-auth").value = acc ? (acc.auth || "offline") : "offline";
  document.getElementById("acc-host").value = acc ? (acc.host || "") : "";
  document.getElementById("acc-port").value = acc && acc.port ? acc.port : "";
  document.getElementById("acc-version").value = acc ? (acc.version || "") : "";
  document.getElementById("acc-proxy").value = acc ? (acc.proxy || "") : "";
  document.getElementById("acc-note").value = acc ? (acc.note || "") : "";
  document.getElementById("acc-autoReconnect").checked = acc ? acc.autoReconnect !== false : true;
  const apEl = document.getElementById("acc-autoPrestige");
  if (apEl) apEl.checked = acc ? acc.autoPrestige !== false : true;
  openModal("modal-account");
}

function openMapModal(map = null) {
  document.getElementById("modal-map-title").textContent = map ? `Chỉnh sửa Map: ${map.id}` : "Thêm Map mới";
  document.getElementById("map-id").value = map ? map.id : "";
  document.getElementById("map-id").readOnly = Boolean(map);
  document.getElementById("map-mode").value = map ? (map.mode || "mine") : "mine";
  document.getElementById("map-name").value = map ? map.name : "";
  document.getElementById("map-warpSlot").value = map ? map.warpSlot : 10;
  document.getElementById("map-x").value = map ? map.minePosition.x : 0;
  document.getElementById("map-y").value = map ? map.minePosition.y : 64;
  document.getElementById("map-z").value = map ? map.minePosition.z : 0;
  document.getElementById("map-waypoints").value = JSON.stringify(map ? (map.waypoints || []) : [], null, 2);
  openModal("modal-map");
}

function switchTab(tabName) {
  document.querySelectorAll(".nav-item, .top-nav-item").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach(panel => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
  if (tabName === "accounts") {
    renderAccounts();
  } else if (tabName === "stats") {
    renderStatsTable();
  } else if (tabName === "console") {
    if (consoleDirty) renderConsole();
  } else if (tabName === "missions") {
    renderCraftLiveBars();
    renderMissionPanel();
  }
}

// ==================== EVENTS ====================
document.querySelectorAll(".nav-item, .top-nav-item").forEach(btn => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// Dual UI Mode Switchers (Chế độ 2 Thẻ Pro <-> Chế độ 1 Bảng Pro)
document.getElementById("btn-toggle-ui-mode")?.addEventListener("click", () => {
  applyUiMode(uiMode === "compact" ? "cards" : "compact");
  toast(uiMode === "compact" ? "Đã chuyển sang Chế độ 1: Bảng Gọn Pro" : "Đã chuyển sang Chế độ 2: Thẻ Pro", "info");
});
document.getElementById("btn-view-cards")?.addEventListener("click", () => applyUiMode("cards"));
document.getElementById("btn-view-compact")?.addEventListener("click", () => applyUiMode("compact"));

// Floating Bottom Chat & Log Drawer
document.getElementById("bottom-log-pill")?.addEventListener("click", () => {
  const dock = document.getElementById("bottom-log-dock");
  if (dock) {
    dock.classList.toggle("open");
    if (dock.classList.contains("open")) {
      if (drawerLogDirty) updateBottomLogBar(null);
      const body = document.getElementById("bottom-log-drawer-body");
      if (body) body.scrollTop = body.scrollHeight;
    }
  }
});
document.getElementById("btn-drawer-close")?.addEventListener("click", () => {
  document.getElementById("bottom-log-dock")?.classList.remove("open");
});
document.getElementById("btn-drawer-open-console")?.addEventListener("click", () => {
  document.getElementById("bottom-log-dock")?.classList.remove("open");
  switchTab("console");
});

document.querySelectorAll("[data-close]").forEach(btn => {
  btn.addEventListener("click", () => closeModal(btn.dataset.close));
});

document.querySelectorAll(".modal-backdrop").forEach(bd => {
  bd.addEventListener("click", (e) => {
    if (e.target === bd) closeModal(bd.id);
  });
});

document.getElementById("btn-toggle-pass").addEventListener("click", () => {
  const inp = document.getElementById("acc-password");
  inp.type = inp.type === "password" ? "text" : "password";
});

document.getElementById("btn-open-add").addEventListener("click", () => openAccountModal(null));
async function runBulkPingCheck(useSelection = false, triggerBtn = null) {
  const ids = useSelection && selectedIds.size > 0 ? Array.from(selectedIds) : null;
  if (accounts.length === 0) {
    toast("Chưa có tài khoản nào để check Ping!", "error");
    return;
  }
  if (triggerBtn) triggerBtn.disabled = true;
  toast(ids ? `Đang đo Ping/ms cho ${ids.length} tài khoản đã chọn...` : `Đang đo Ping/ms cho ${accounts.length} tài khoản...`, "info");
  try {
    const res = await api("/api/bots/bulk/ping", "POST", ids ? { ids } : {});
    if (Array.isArray(res.results)) {
      for (const r of res.results) {
        const accObj = accounts.find(a => a.id === r.id);
        if (accObj && accObj.state && typeof r.pingMs === "number") {
          accObj.state.pingMs = r.pingMs;
          accObj.state.pingSource = r.source || "tcp";
          patchAccountDOM(accObj);
          if (document.getElementById("tab-stats")?.classList.contains("active")) patchStatsRowDOM(accObj);
        }
      }
    }
    const valid = (res.results || []).filter(r => typeof r.pingMs === "number");
    const avg = valid.length > 0 ? Math.round(valid.reduce((s, r) => s + r.pingMs, 0) / valid.length) : null;
    toast(
      avg != null
        ? `Đã check Ping ${res.count}/${res.total} tài khoản (Trung bình: ${avg}ms)!`
        : `Không đo được Ping cho tài khoản nào (${res.total} acc).`,
      valid.length > 0 ? "success" : "error"
    );
  } catch (err) {
    toast(err.message, "error");
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

document.getElementById("btn-check-ping-all")?.addEventListener("click", (e) => {
  runBulkPingCheck(true, e.currentTarget);
});
document.getElementById("btn-stats-check-ping")?.addEventListener("click", (e) => {
  runBulkPingCheck(false, e.currentTarget);
});
document.getElementById("btn-open-bulk").addEventListener("click", () => {
  document.getElementById("bulk-lines").value = "";
  openModal("modal-bulk");
});
document.getElementById("btn-open-add-map").addEventListener("click", () => openMapModal(null));

let searchAccountDebounce = null;
document.getElementById("search-account").addEventListener("input", () => {
  if (searchAccountDebounce) clearTimeout(searchAccountDebounce);
  searchAccountDebounce = setTimeout(() => renderAccounts(), 120);
});

document.getElementById("account-filter-pills")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".filter-pill[data-filter]");
  if (!btn) return;
  accountStatusFilter = btn.dataset.filter || "all";
  document.querySelectorAll("#account-filter-pills .filter-pill").forEach(p => {
    p.classList.toggle("active", p === btn);
  });
  renderAccounts();
});

document.getElementById("chk-select-all").addEventListener("change", (e) => {
  if (e.target.checked) {
    accounts.forEach(a => selectedIds.add(a.id));
  } else {
    selectedIds.clear();
  }
  renderAccounts();
});

// Account Card & Compact Table shared delegated events
async function handleAccountChange(e) {
  if (e.target.classList.contains("acc-checkbox")) {
    const id = e.target.dataset.id;
    if (e.target.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    // Sync checkboxes between Card Grid and Compact Table
    document.querySelectorAll(`.acc-checkbox[data-id="${CSS.escape(id)}"]`).forEach(cb => {
      cb.checked = e.target.checked;
    });
    updateSelectionUI();
    return;
  }

  if (e.target.dataset.action === "change-map") {
    const id = e.target.dataset.id;
    const mapId = e.target.value;
    const acc = accounts.find(a => a.id === id);
    const wasRunning = Boolean(acc && acc.state && acc.state.running);
    if (acc) acc.mapId = mapId;
    document.querySelectorAll(`select[data-action="change-map"][data-id="${CSS.escape(id)}"]`).forEach(sel => {
      if (sel !== e.target) sel.value = mapId;
    });
    mapSelectBusy = false;
    try { e.target.blur(); } catch {}
    try {
      await api(`/api/accounts/${id}`, "PUT", { mapId });
      toast(
        wasRunning
          ? "Đã đổi map — bot đang tự động warp sang map mới!"
          : "Đã đổi map cho tài khoản!",
        "success"
      );
    } catch (err) {
      toast(err.message, "error");
    } finally {
      if (pendingAccountsRender) {
        renderAccounts(true);
      }
    }
  }
}

async function handleAccountClick(e) {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  try {
    if (action === "start") {
      await api(`/api/bots/${id}/start`, "POST");
      toast("Đã khởi chạy bot!", "success");
    } else if (action === "stop") {
      await api(`/api/bots/${id}/stop`, "POST");
      toast("Đã dừng bot.", "info");
    } else if (action === "rewarp") {
      await api(`/api/bots/${id}/rewarp`, "POST");
      toast("Đang thực hiện warp lại...", "info");
    } else if (action === "scan") {
      const res = await api(`/api/bots/${id}/scan`, "POST", { radius: 12 });
      toast(`Quét 12m: thấy ${res.count} quái/hologram (xem chi tiết ở tab Console).`, "info");
    } else if (action === "pin") {
      togglePinAccount(id);
      toast(pinnedIds.has(id) ? "Đã ghim tài khoản lên đầu." : "Đã bỏ ghim tài khoản.", "info");
    } else if (action === "check-ping") {
      try {
        const res = await api(`/api/bots/${id}/ping`, "POST");
        const accObj = accounts.find(a => a.id === id);
        if (accObj && accObj.state) {
          accObj.state.pingMs = res.pingMs;
          accObj.state.pingSource = res.source;
          patchAccountDOM(accObj);
          if (document.getElementById("tab-stats")?.classList.contains("active")) patchStatsRowDOM(accObj);
        }
        const detail = res.ingamePing != null && res.tcpPingMs != null
          ? `In-game: ${res.ingamePing}ms | TCP: ${res.tcpPingMs}ms`
          : `${res.pingMs}ms (${res.source === "ingame" ? "In-game" : "TCP"})`;
        toast(`[${res.username}] Ping: ${detail}`, res.pingMs <= 150 ? "success" : "info");
      } catch (err) {
        toast(`Lỗi check Ping: ${err.message}`, "error");
      }
    } else if (action === "check-ascension") {
      toast("Đang gửi lệnh /ascension để check Prestige & Ascension...", "info");
      const res = await api(`/api/bots/${id}/ascension/check`, "POST");
      toast(`Kết quả /ascension → Prestige: ${res.prestige ?? "?"} | Ascension: ${res.ascension ?? "?"}`, "success");
    } else if (action === "inventory") {
      openInventoryModal(id);
    } else if (action === "mastery") {
      openMasteryModal(id);
    } else if (action === "logs") {
      document.getElementById("log-filter-account").value = id;
      document.getElementById("cmd-target").value = id;
      renderConsole();
      switchTab("console");
    } else if (action === "edit") {
      const acc = accounts.find(a => a.id === id);
      if (acc) openAccountModal(acc);
    } else if (action === "delete") {
      const acc = accounts.find(a => a.id === id);
      if (confirm(`Xác nhận xóa tài khoản "${acc?.username}"?`)) {
        await api(`/api/accounts/${id}`, "DELETE");
        pinnedIds.delete(id);
        savePinnedIds();
        toast("Đã xóa tài khoản.", "info");
      }
    }
  } catch (err) {
    toast(err.message, "error");
  }
}

function bindMapSelectGuard(container) {
  if (!container) return;
  const lock = (e) => {
    if (e.target && e.target.dataset && e.target.dataset.action === "change-map") {
      mapSelectBusy = true;
    }
  };
  const unlock = (e) => {
    if (e.target && e.target.dataset && e.target.dataset.action === "change-map") {
      setTimeout(() => {
        const ae = document.activeElement;
        if (!ae || !ae.dataset || ae.dataset.action !== "change-map") {
          mapSelectBusy = false;
          if (pendingAccountsRender) renderAccounts(true);
        }
      }, 80);
    }
  };
  container.addEventListener("pointerdown", lock, true);
  container.addEventListener("focusin", lock, true);
  container.addEventListener("focusout", unlock, true);
}

const accountsGridEl = document.getElementById("accounts-grid");
const accountsTbodyEl = document.getElementById("accounts-table-body");
accountsGridEl.addEventListener("change", handleAccountChange);
accountsGridEl.addEventListener("click", handleAccountClick);
bindMapSelectGuard(accountsGridEl);
accountsTbodyEl?.addEventListener("change", handleAccountChange);
accountsTbodyEl?.addEventListener("click", handleAccountClick);
bindMapSelectGuard(accountsTbodyEl);

// Bulk Actions
async function startAllBots() {
  try {
    await api("/api/bots/bulk/start", "POST", {});
    toast("Đang khởi chạy tất cả tài khoản...", "success");
  } catch (err) { toast(err.message, "error"); }
}

async function stopAllBots() {
  try {
    const res = await api("/api/bots/bulk/stop", "POST", {});
    toast(res.message || `Đang dừng lần lượt ${res.count} tài khoản...`, "info");
  } catch (err) { toast(err.message, "error"); }
}

document.getElementById("btn-top-start-all")?.addEventListener("click", startAllBots);
document.getElementById("btn-top-stop-all")?.addEventListener("click", stopAllBots);
document.getElementById("btn-mobile-start-all")?.addEventListener("click", startAllBots);
document.getElementById("btn-mobile-stop-all")?.addEventListener("click", stopAllBots);

document.getElementById("btn-start-selected").addEventListener("click", async () => {
  try {
    await api("/api/bots/bulk/start", "POST", { ids: Array.from(selectedIds) });
    toast(`Đang khởi chạy ${selectedIds.size} tài khoản đã chọn...`, "success");
  } catch (err) { toast(err.message, "error"); }
});

document.getElementById("btn-stop-selected").addEventListener("click", async () => {
  try {
    const res = await api("/api/bots/bulk/stop", "POST", { ids: Array.from(selectedIds) });
    toast(res.message || `Đang dừng lần lượt ${res.count} tài khoản...`, "info");
  } catch (err) { toast(err.message, "error"); }
});

document.getElementById("btn-delete-selected")?.addEventListener("click", async () => {
  const ids = Array.from(selectedIds);
  if (ids.length === 0) return;
  if (!confirm(`Bạn có chắc muốn XÓA VĨNH VIỄN ${ids.length} tài khoản đã chọn?\n(Các bot đang chạy sẽ bị dừng ngay lập tức)`)) return;
  try {
    const res = await api("/api/accounts/bulk/delete", "POST", { ids });
    selectedIds.clear();
    updateSelectionUI();
    toast(`Đã xóa thành công ${res.count} tài khoản!`, "success");
  } catch (err) { toast(err.message, "error"); }
});

// Form Add/Edit Account
document.getElementById("form-account").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("acc-id").value;
  const payload = {
    username: document.getElementById("acc-username").value.trim(),
    password: document.getElementById("acc-password").value,
    mapId: document.getElementById("acc-mapId").value,
    auth: document.getElementById("acc-auth").value,
    host: document.getElementById("acc-host").value.trim(),
    port: document.getElementById("acc-port").value ? Number(document.getElementById("acc-port").value) : null,
    version: document.getElementById("acc-version").value.trim(),
    proxy: document.getElementById("acc-proxy").value.trim(),
    note: document.getElementById("acc-note").value.trim(),
    autoReconnect: document.getElementById("acc-autoReconnect").checked,
    autoPrestige: document.getElementById("acc-autoPrestige") ? document.getElementById("acc-autoPrestige").checked : true
  };

  try {
    if (id) {
      await api(`/api/accounts/${id}`, "PUT", payload);
      toast("Đã cập nhật tài khoản!", "success");
    } else {
      await api("/api/accounts", "POST", payload);
      toast(`Đã thêm tài khoản ${payload.username}!`, "success");
    }
    closeModal("modal-account");
  } catch (err) {
    toast(err.message, "error");
  }
});

// Form Bulk Import
document.getElementById("form-bulk").addEventListener("submit", async (e) => {
  e.preventDefault();
  const lines = document.getElementById("bulk-lines").value;
  const defaultMapId = document.getElementById("bulk-mapId").value;
  try {
    const res = await api("/api/accounts/bulk", "POST", { lines, defaultMapId });
    toast(`Đã nhập thành công ${res.count} tài khoản!`, "success");
    closeModal("modal-bulk");
  } catch (err) {
    toast(err.message, "error");
  }
});

// Maps events
document.getElementById("maps-grid").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-map-action]");
  if (!btn) return;
  const id = btn.dataset.id;
  const action = btn.dataset.mapAction;

  if (action === "edit") {
    const m = settings?.maps?.[id];
    if (m) openMapModal(m);
  } else if (action === "delete") {
    if (confirm(`Xác nhận xóa Map "${id}"?`)) {
      try {
        await api(`/api/maps/${encodeURIComponent(id)}`, "DELETE");
        toast("Đã xóa map.", "info");
      } catch (err) { toast(err.message, "error"); }
    }
  }
});

document.getElementById("form-map").addEventListener("submit", async (e) => {
  e.preventDefault();
  let waypoints = [];
  try {
    waypoints = JSON.parse(document.getElementById("map-waypoints").value || "[]");
    if (!Array.isArray(waypoints)) throw new Error();
  } catch {
    toast("Waypoints phải là JSON mảng hợp lệ (vd: [])", "error");
    return;
  }

  const payload = {
    id: document.getElementById("map-id").value.trim(),
    name: document.getElementById("map-name").value.trim(),
    mode: document.getElementById("map-mode").value,
    warpSlot: Number(document.getElementById("map-warpSlot").value),
    minePosition: {
      x: Number(document.getElementById("map-x").value),
      y: Number(document.getElementById("map-y").value),
      z: Number(document.getElementById("map-z").value)
    },
    waypoints
  };

  try {
    await api("/api/maps", "POST", payload);
    toast("Đã lưu cấu hình Map!", "success");
    closeModal("modal-map");
  } catch (err) {
    toast(err.message, "error");
  }
});

// Console & Command events
document.getElementById("log-filter-account").addEventListener("change", renderConsole);
document.getElementById("log-filter-level").addEventListener("change", renderConsole);
document.getElementById("btn-clear-logs").addEventListener("click", async () => {
  const accId = document.getElementById("log-filter-account").value;
  await api(`/api/logs?accountId=${encodeURIComponent(accId)}`, "DELETE");
  if (accId === "all") allLogs = [];
  else allLogs = allLogs.filter(l => l.accountId !== accId);
  renderConsole();
});

async function sendCommandFromUI(customMsg = null) {
  const inp = document.getElementById("cmd-input");
  const msg = (customMsg ?? inp.value).trim();
  if (!msg) return;
  const target = document.getElementById("cmd-target").value;

  try {
    if (target === "all") {
      const res = await api("/api/bots/bulk/chat", "POST", { message: msg });
      toast(`Đã gửi "${msg}" tới ${res.count} acc đang chạy.`, "success");
    } else {
      const res = await api(`/api/bots/${target}/chat`, "POST", { message: msg });
      if (res.ok) toast(`Đã gửi "${msg}".`, "success");
      else toast("Tài khoản chưa online để gửi lệnh.", "error");
    }
    if (customMsg === null) inp.value = "";
  } catch (err) {
    toast(err.message, "error");
  }
}

document.getElementById("btn-send-cmd").addEventListener("click", () => sendCommandFromUI(null));
document.getElementById("cmd-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendCommandFromUI(null);
});
document.querySelectorAll(".chip[data-cmd]").forEach(btn => {
  btn.addEventListener("click", () => sendCommandFromUI(btn.dataset.cmd));
});

// Save Settings
document.getElementById("btn-save-settings").addEventListener("click", async () => {
  let customBlockTools = {};
  try {
    customBlockTools = JSON.parse(document.getElementById("set-at-custom").value || "{}");
  } catch {
    toast("Custom Block Tools phải là JSON object hợp lệ!", "error");
    return;
  }

  const payload = {
    server: {
      host: document.getElementById("set-host").value.trim(),
      port: Number(document.getElementById("set-port").value) || 25565,
      version: document.getElementById("set-version").value.trim(),
      auth: document.getElementById("set-auth").value,
      lobbyCommand: document.getElementById("set-lobbyCmd").value.trim(),
      warpCommand: document.getElementById("set-warpCmd").value.trim(),
      autoclickCommand: document.getElementById("set-autoclickCmd").value.trim(),
      staggerDelayMs: Math.max(0, Number(document.getElementById("set-staggerDelay").value) || 0),
      reconnectDelayMs: Number(document.getElementById("set-reconnectDelay").value) || 6000,
      autoAscensionMinutes: Math.max(0, Number(document.getElementById("set-autoAscensionMins").value) || 0),
      lowCpuMode: document.getElementById("set-lowCpuMode") ? document.getElementById("set-lowCpuMode").checked : true
    },
    autoTool: {
      enabled: document.getElementById("set-at-enabled").checked,
      checkIntervalMs: Number(document.getElementById("set-at-check").value) || 200,
      switchCooldownMs: Number(document.getElementById("set-at-cooldown").value) || 250,
      minDurabilityLeft: Number(document.getElementById("set-at-minDur").value) || 5,
      hotbarOnly: document.getElementById("set-at-hotbarOnly").checked,
      avoidLowDurability: document.getElementById("set-at-avoidLowDur").checked,
      customBlockTools
    },
    combat: {
      enabled: true,
      targetTag: document.getElementById("set-cb-tag").value.trim(),
      weaponSlot: Math.min(9, Math.max(0, Number(document.getElementById("set-cb-weaponSlot").value) || 0)),
      weaponKeyword: document.getElementById("set-cb-weaponKw").value.trim(),
      attackRange: Number(document.getElementById("set-cb-range").value) || 4.2,
      attackIntervalMs: Number(document.getElementById("set-cb-interval").value) || 500,
      maxTargetsPerHit: Math.max(0, Number(document.getElementById("set-cb-maxTargets").value) || 0),
      multiHitDelayMs: Math.max(0, Number(document.getElementById("set-cb-multiDelay").value) || 0),
      chaseRange: Number(document.getElementById("set-cb-chaseRange").value) || 10,
      maxDriftDistance: Number(document.getElementById("set-cb-drift").value) || 4,
      rewarpDistance: Number(document.getElementById("set-cb-rewarp").value) || 25,
      sweepAttack: document.getElementById("set-cb-sweep").checked,
      sweepRadius: Math.max(1.5, Number(document.getElementById("set-cb-sweepRadius").value) || 3.5),
      sweepCooldownMs: Math.max(200, Number(document.getElementById("set-cb-sweepCooldown").value) || 625),
      sweepClusterCenter: document.getElementById("set-cb-sweepCluster").checked,
      multiTarget: document.getElementById("set-cb-multi").checked,
      lookAtTarget: document.getElementById("set-cb-look").checked,
      chaseMobs: document.getElementById("set-cb-chase").checked
    },
    autoStash: {
      enabled: document.getElementById("set-as-enabled").checked,
      fromPv: Math.max(1, Number(document.getElementById("set-as-fromPv").value) || 1),
      toPv: Math.max(1, Number(document.getElementById("set-as-toPv").value) || 4),
      minEmptyMainSlots: Math.max(0, Math.min(26, Number(document.getElementById("set-as-minEmpty").value) || 0)),
      checkIntervalMs: Math.max(2000, Number(document.getElementById("set-as-checkMs").value) || 5000),
      cooldownMs: Math.max(5000, Number(document.getElementById("set-as-cooldownMs").value) || 30000)
    },
    navigation: {
      preferPaths: false,
      avoidTallObstacles: false,
      autoSprint: document.getElementById("set-nav-autoSprint") ? document.getElementById("set-nav-autoSprint").checked : true
    }
  };

  try {
    await api("/api/settings", "PUT", payload);
    toast("Đã lưu toàn bộ cài đặt LUCKYVN MANAGER!", "success");
  } catch (err) {
    toast(err.message, "error");
  }
});

// ==================== BẢNG CHECK LEVEL (XP / PRESTIGE / ASCENSION) ====================
function parseRankNumber(val) {
  if (val == null || val === "") return -1;
  const s = String(val).trim().toUpperCase().replace(/,/g, "");
  const romanMap = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  if (/^[IVXLCDM]+$/.test(s)) {
    let total = 0;
    for (let i = 0; i < s.length; i++) {
      const cur = romanMap[s[i]];
      const nxt = romanMap[s[i + 1]] || 0;
      total += cur < nxt ? -cur : cur;
    }
    return total;
  }
  const m = s.match(/^([0-9.]+)([KMB]?)$/);
  if (!m) return parseFloat(s) || -1;
  let n = parseFloat(m[1]);
  if (m[2] === "K") n *= 1e3;
  else if (m[2] === "M") n *= 1e6;
  else if (m[2] === "B") n *= 1e9;
  return n;
}

function formatTimeAgo(ts) {
  if (!ts) return "Chưa có dữ liệu";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return "Vừa xong";
  if (sec < 60) return `${sec}s trước`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} phút trước`;
  return new Date(ts).toLocaleTimeString("vi-VN", { hour12: false });
}

function updateStatsSummaryCards() {
  let sumXp = 0;
  let sumMoney = 0;
  let sumAfkPoints = 0;
  let afkRunningCount = 0;

  for (const acc of accounts) {
    const st = acc.state || {};
    const p = st.stats || {};
    if (typeof p.xpLevel === "number") sumXp += p.xpLevel;
    if (typeof p.money === "number" && Number.isFinite(p.money)) sumMoney += p.money;
    sumAfkPoints += Number(p.afkGiftPoints) || 0;
    if (st.afkActive) afkRunningCount++;
  }

  const totalEl = document.getElementById("lvl-stat-total");
  if (totalEl) setTextIfDiff(totalEl, String(accounts.length));
  const sumMoneyEl = document.getElementById("lvl-stat-sum-money");
  if (sumMoneyEl) {
    setTextIfDiff(sumMoneyEl, formatMoneyShort(sumMoney));
    sumMoneyEl.title = formatMoneyFull(sumMoney);
  }
  setTextIfDiff(document.getElementById("lvl-stat-sum-xp"), sumXp.toLocaleString("vi-VN"));
  setTextIfDiff(document.getElementById("lvl-stat-sum-afk"), sumAfkPoints.toLocaleString("vi-VN"));
  setTextIfDiff(document.getElementById("lvl-stat-afk-count"), String(afkRunningCount));
}

function patchStatsRowDOM(acc) {
  updateStatsSummaryCards();
  const tbody = document.getElementById("stats-table-body");
  if (!tbody) return;
  const row = tbody.querySelector(`tr[data-stats-id="${CSS.escape(acc.id)}"]`);
  if (!row) {
    renderStatsTable();
    return;
  }
  const st = acc.state || { status: "stopped", statusText: "Đã dừng", mapName: acc.mapId, stats: {} };
  const p = st.stats || {};
  const xpLvl = p.xpLevel != null ? p.xpLevel : null;
  const xpPct = p.xpProgress != null ? p.xpProgress : 0;
  const afkPts = Number(p.afkGiftPoints) || 0;
  const hasMoney = typeof p.money === "number" && Number.isFinite(p.money);

  setTextIfDiff(row.querySelector('[data-sf="map"]'), st.mapName || acc.mapId);
  const stEl = row.querySelector('[data-sf="status"]');
  if (stEl) {
    stEl.className = `status-badge st-${st.status}`;
    setTextIfDiff(stEl, st.statusText || "");
  }
  const pingEl = row.querySelector('[data-sf="ping"]');
  if (pingEl) {
    pingEl.className = `mini-pill ping ${getPingBadgeClass(st.pingMs)}`;
    setTextIfDiff(pingEl, formatPingLabel(st.pingMs));
    pingEl.title = formatPingTitle(st);
  }
  const moneyShortEl = row.querySelector('[data-sf="money-short"]');
  const moneyFullEl = row.querySelector('[data-sf="money-full"]');
  if (moneyShortEl) {
    moneyShortEl.className = hasMoney ? "lvl-pill money" : "lvl-pill empty";
    setTextIfDiff(moneyShortEl, hasMoney ? `💵 ${formatMoneyShort(p.money)}` : "--");
  }
  if (moneyFullEl) {
    moneyFullEl.style.display = hasMoney ? "" : "none";
    if (hasMoney) setTextIfDiff(moneyFullEl, formatMoneyFull(p.money, p.moneyRaw));
  }
  setTextIfDiff(row.querySelector('[data-sf="xp-lvl"]'), xpLvl != null ? `Lv. ${xpLvl}` : "--");
  setTextIfDiff(row.querySelector('[data-sf="xp-pct"]'), xpLvl != null ? `${xpPct}%` : "");
  const bar = row.querySelector('[data-sf="xp-bar"]');
  if (bar) bar.style.width = `${xpLvl != null ? xpPct : 0}%`;
  const presEl = row.querySelector('[data-sf="pres"]');
  if (presEl) {
    presEl.className = p.prestige != null ? "lvl-pill prestige" : "lvl-pill empty";
    setTextIfDiff(presEl, p.prestige != null ? `★ ${p.prestige}` : "--");
  }
  const ascEl = row.querySelector('[data-sf="asc"]');
  if (ascEl) {
    ascEl.className = p.ascension != null ? "lvl-pill ascension" : "lvl-pill empty";
    setTextIfDiff(ascEl, p.ascension != null ? `✦ ${p.ascension}` : "--");
  }
  setTextIfDiff(row.querySelector('[data-sf="afk-gift"]'), `🎁 ${afkPts} điểm`);
}

function renderStatsTable() {
  const tbody = document.getElementById("stats-table-body");
  if (!tbody) return;

  const q = (document.getElementById("search-stats")?.value || "").trim().toLowerCase();
  const sortBy = document.getElementById("sort-stats")?.value || "default";

  updateStatsSummaryCards();

  let list = accounts.filter(a => !q || a.username.toLowerCase().includes(q));
  if (sortBy === "ping_asc") {
    list = [...list].sort((a, b) => (a.state?.pingMs ?? 999999) - (b.state?.pingMs ?? 999999));
  } else if (sortBy === "money_desc") {
    list = [...list].sort((a, b) => (b.state?.stats?.money ?? -1) - (a.state?.stats?.money ?? -1));
  } else if (sortBy === "xp_desc") {
    list = [...list].sort((a, b) => (b.state?.stats?.xpLevel ?? -1) - (a.state?.stats?.xpLevel ?? -1));
  } else if (sortBy === "prestige_desc") {
    list = [...list].sort((a, b) => parseRankNumber(b.state?.stats?.prestige) - parseRankNumber(a.state?.stats?.prestige));
  } else if (sortBy === "ascension_desc") {
    list = [...list].sort((a, b) => parseRankNumber(b.state?.stats?.ascension) - parseRankNumber(a.state?.stats?.ascension));
  } else if (sortBy === "afk_desc") {
    list = [...list].sort((a, b) => (Number(b.state?.stats?.afkGiftPoints) || 0) - (Number(a.state?.stats?.afkGiftPoints) || 0));
  } else if (sortBy === "name_asc") {
    list = [...list].sort((a, b) => a.username.localeCompare(b.username));
  }

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:28px;color:var(--text-muted)">Không có tài khoản nào.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((acc, idx) => {
    const st = acc.state || { status: "stopped", statusText: "Đã dừng", mapName: acc.mapId, stats: {} };
    const p = st.stats || {};
    const xpLvl = p.xpLevel != null ? p.xpLevel : null;
    const xpPct = p.xpProgress != null ? p.xpProgress : 0;
    const srvLvlNote = p.serverLevel && String(p.serverLevel) !== String(xpLvl)
      ? `<span class="muted" style="font-size:11px">Server Lv: ${escapeHtml(p.serverLevel)}</span>`
      : "";
    const afkPts = Number(p.afkGiftPoints) || 0;
    const cd = st.afkActive && st.afkCycleStartAt ? formatAfkCountdown(st.afkCycleStartAt) : null;
    const hasMoney = typeof p.money === "number" && Number.isFinite(p.money);

    return `
      <tr data-stats-id="${escapeHtml(acc.id)}">
        <td class="muted">${idx + 1}</td>
        <td>
          <div style="font-weight:700">${escapeHtml(acc.username)}</div>
          <div class="muted" data-sf="map" style="font-size:11px">${escapeHtml(st.mapName || acc.mapId)}</div>
        </td>
        <td>
          <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">
            <span class="status-badge st-${escapeHtml(st.status)}" data-sf="status">${escapeHtml(st.statusText)}</span>
            <span class="mini-pill ping ${getPingBadgeClass(st.pingMs)}" data-sf="ping" data-stats-action="check-ping" data-id="${escapeHtml(acc.id)}" title="${escapeHtml(formatPingTitle(st))}">${escapeHtml(formatPingLabel(st.pingMs))}</span>
          </div>
        </td>
        <td>
          <div style="display:flex;flex-direction:column;gap:2px">
            <span class="${hasMoney ? "lvl-pill money" : "lvl-pill empty"}" data-sf="money-short" style="width:fit-content">${hasMoney ? `💵 ${escapeHtml(formatMoneyShort(p.money))}` : "--"}</span>
            <span class="muted" data-sf="money-full" style="font-size:10.5px;font-family:var(--font-mono);${hasMoney ? "" : "display:none"}">${hasMoney ? escapeHtml(formatMoneyFull(p.money, p.moneyRaw)) : ""}</span>
          </div>
        </td>
        <td>
          <div class="xp-cell">
            <div class="xp-top">
              <span data-sf="xp-lvl">${xpLvl != null ? `Lv. ${escapeHtml(xpLvl)}` : "--"}</span>
              <span class="muted" data-sf="xp-pct" style="font-size:11px">${xpLvl != null ? `${xpPct}%` : ""}</span>
            </div>
            <div class="xp-bar"><div class="xp-bar-fill" data-sf="xp-bar" style="width:${xpLvl != null ? xpPct : 0}%"></div></div>
            ${srvLvlNote}
          </div>
        </td>
        <td>
          <span class="${p.prestige != null ? "lvl-pill prestige" : "lvl-pill empty"}" data-sf="pres">${p.prestige != null ? `★ ${escapeHtml(p.prestige)}` : "--"}</span>
        </td>
        <td>
          <span class="${p.ascension != null ? "lvl-pill ascension" : "lvl-pill empty"}" data-sf="asc">${p.ascension != null ? `✦ ${escapeHtml(p.ascension)}` : "--"}</span>
        </td>
        <td>
          <div style="display:flex;flex-direction:column;gap:4px">
            <span class="mini-pill afk-gift" data-sf="afk-gift" style="width:fit-content">🎁 ${afkPts} điểm</span>
            <span class="muted" style="font-size:11px">
              <span data-afk-elapsed="${escapeHtml(acc.id)}">💤 ${st.afkActive && st.afkStartedAt ? formatAfkElapsed(st.afkStartedAt) : "00:00:00"}</span>
              ${cd ? ` • <span data-afk-timer="${escapeHtml(acc.id)}" style="color:#22d3ee">⏱ ${cd}</span>` : ""}
            </span>
          </div>
        </td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn btn-sm btn-secondary" title="Kiểm tra Ping / ms" data-stats-action="check-ping" data-id="${escapeHtml(acc.id)}">📶</button>
          <button class="btn btn-sm btn-secondary" title="Kiểm tra Money (Scoreboard / /money)" data-stats-action="check-money" data-id="${escapeHtml(acc.id)}">💵</button>
          <button class="btn btn-sm btn-secondary" title="Xem Scoreboard trực tiếp" data-stats-action="scoreboard" data-id="${escapeHtml(acc.id)}">📋</button>
          <button class="btn btn-sm btn-primary" data-stats-action="inventory" data-id="${escapeHtml(acc.id)}">🎒 Kho đồ</button>
          <button class="btn btn-sm btn-danger-outline" title="Reset điểm quà AFK về 0" data-stats-action="reset-afk" data-id="${escapeHtml(acc.id)}">↺</button>
        </td>
      </tr>
    `;
  }).join("");
}

async function openScoreboardModal(accountId) {
  const acc = accountsById.get(accountId) || accounts.find(a => a.id === accountId);
  if (!acc) return;
  document.getElementById("modal-sb-title").textContent = `📋 Bảng điểm (Scoreboard) — ${acc.username}`;
  const body = document.getElementById("modal-sb-body");
  body.innerHTML = `<div class="muted">Đang tải Scoreboard trực tiếp...</div>`;
  openModal("modal-scoreboard");

  try {
    const res = await api(`/api/bots/${accountId}/scoreboard`);
    const lines = Array.isArray(res.scoreboardLines) ? res.scoreboardLines : [];
    let html = "";
    if (lines.length > 0) {
      html += lines.map(l => `<div>${escapeHtml(l)}</div>`).join("");
    } else {
      html += `<div class="muted">Chưa nhận được dòng Scoreboard nào. Hãy chạy tài khoản và vào cụm /boxmining để hệ thống tự đọc bảng điểm.</div>`;
    }
    if (res.actionBarText) {
      html += `<div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);color:#fbbf24"><strong>ActionBar:</strong> ${escapeHtml(res.actionBarText)}</div>`;
    }
    body.innerHTML = html;
  } catch (err) {
    body.innerHTML = `<div style="color:#f87171">Không tải được Scoreboard: ${escapeHtml(err.message)}</div>`;
  }
}

// ==================== WEB INVENTORY VIEWER (KHO ĐỒ — ICON CHUẨN MINECRAFTSEARCH.COM) ====================
const MC_SEARCH_SPECIAL_ASSETS = {
  enchanted_book: "enchanted-book.webp",
  enchanted_golden_apple: "enchanted-golden-apple.webp",
  nether_star: "nether-star.webp",
  experience_bottle: "bottle-o-enchanting.webp",
  compass: "compass.webp",
  clock: "clock.webp",
  recovery_compass: "recovery-compass.webp",
  writable_book: "book-and-quill.png",
  diamond_block: "block-of-diamond.png",
  iron_block: "block-of-iron.png",
  gold_block: "block-of-gold.png",
  emerald_block: "block-of-emerald.png",
  coal_block: "block-of-coal.png",
  redstone_block: "block-of-redstone.png",
  netherite_block: "block-of-netherite.png",
  quartz_block: "block-of-quartz.png",
  lapis_block: "block-of-lapis-lazuli.png",
  copper_block: "block-of-copper.png",
  amethyst_block: "block-of-amethyst.png",
  raw_iron_block: "block-of-raw-iron.png",
  raw_gold_block: "block-of-raw-gold.png",
  raw_copper_block: "block-of-raw-copper.png",
  dried_kelp_block: "dried-kelp-block.png",
  slime_block: "slime-block.png",
  honey_block: "honey-block.png",
  bone_block: "bone-block.png",
  hay_block: "hay-bale.png",
  cooked_beef: "steak.png",
  porkchop: "raw-porkchop.png",
  beef: "raw-beef.png",
  chicken: "raw-chicken.png",
  mutton: "raw-mutton.png",
  rabbit: "raw-rabbit.png",
  cod: "raw-cod.png",
  salmon: "raw-salmon.png",
  gunpowder: "gunpowder.png",
  redstone: "redstone-dust.png",
  lapis_lazuli: "lapis-lazuli.png",
  flint_and_steel: "flint-and-steel.png",
  ender_pearl: "ender-pearl.png",
  ender_eye: "eye-of-ender.png",
  blaze_rod: "blaze-rod.png",
  blaze_powder: "blaze-powder.png",
  magma_cream: "magma-cream.png",
  ghast_tear: "ghast-tear.png",
  spider_eye: "spider-eye.png",
  totem_of_undying: "totem-of-undying.png",
  firework_rocket: "firework-rocket.png"
};

function getItemEmojiFallback(item) {
  if (!item || !item.name) return "";
  const n = item.name.toLowerCase();
  if (n.endsWith("_pickaxe")) return "⛏";
  if (n.endsWith("_sword")) return "⚔";
  if (n.endsWith("_axe")) return "🪓";
  if (n.endsWith("_shovel")) return "🪏";
  if (n.endsWith("_hoe")) return "🌾";
  if (n === "shears") return "✂";
  if (n.includes("bow") || n.includes("crossbow")) return "🏹";
  if (n.includes("trident")) return "🔱";
  if (n.includes("mace")) return "🔨";
  if (n.endsWith("_helmet")) return "🪖";
  if (n.endsWith("_chestplate") || n === "elytra") return "🦺";
  if (n.endsWith("_leggings")) return "👖";
  if (n.endsWith("_boots")) return "🥾";
  if (n.includes("shield")) return "🛡";
  if (n.includes("apple") || n.includes("beef") || n.includes("porkchop") || n.includes("bread") || n.includes("carrot") || n.includes("steak") || n.includes("chicken")) return "🍖";
  if (n.includes("potion")) return "🧪";
  if (n.includes("book")) return "📖";
  if (n.includes("diamond")) return "💎";
  if (n.includes("emerald")) return "🟢";
  if (n.includes("gold") || n.includes("nugget")) return "🪙";
  if (n.includes("iron") || n.includes("netherite")) return "🧱";
  if (n.includes("coal") || n.includes("ore")) return "🪨";
  if (n.includes("ender") || n.includes("pearl")) return "🟣";
  if (n.includes("chest") || n.includes("shulker") || n.includes("bundle")) return "📦";
  if (n.includes("torch") || n.includes("lantern") || n.includes("blaze")) return "🔥";
  if (n.includes("key") || n.includes("tripwire_hook")) return "🔑";
  return "🧊";
}

function buildMinecraftIconUrls(rawName) {
  const id = String(rawName || "").toLowerCase().replace(/^minecraft:/, "").trim();
  if (!id) return [];
  const hyphen = id.replace(/_/g, "-");
  const urls = [];
  const pushUnique = (u) => { if (u && !urls.includes(u)) urls.push(u); };

  // 1. Ưu tiên ảnh trực tiếp từ https://minecraftsearch.com/images/
  const special = MC_SEARCH_SPECIAL_ASSETS[id];
  if (special) {
    pushUnique(`https://minecraftsearch.com/images/${special}`);
  }
  pushUnique(`https://minecraftsearch.com/images/${hyphen}.png`);
  pushUnique(`https://minecraftsearch.com/images/${hyphen}.webp`);

  // Nếu là dạng *_block (vd: prismarine_block, raw_*_block) -> thử block-of-* trên minecraftsearch.com
  if (id.endsWith("_block")) {
    const baseMineral = id.slice(0, -6).replace(/_/g, "-");
    pushUnique(`https://minecraftsearch.com/images/block-of-${baseMineral}.png`);
  }

  // 2. Fallback dự phòng ảnh vanilla Minecraft chính hãng nếu minecraftsearch không có block/vật phẩm hiếm
  pushUnique(`https://raw.githubusercontent.com/InventivetalentDev/minecraft-assets/1.21.4/assets/minecraft/textures/item/${id}.png`);
  pushUnique(`https://raw.githubusercontent.com/InventivetalentDev/minecraft-assets/1.21.4/assets/minecraft/textures/block/${id}.png`);
  return urls;
}

window.handleMcIconError = function handleMcIconError(img) {
  try {
    const list = (img.dataset.fallbacks || "").split("|").filter(Boolean);
    if (list.length > 0) {
      const next = list.shift();
      img.dataset.fallbacks = list.join("|");
      img.src = next;
      return;
    }
    const span = document.createElement("span");
    span.className = "mc-item-emoji-fallback";
    span.textContent = img.dataset.fallbackEmoji || "🧊";
    img.replaceWith(span);
  } catch (e) {}
};

function getItemIcon(item, sizeClass = "") {
  if (!item || !item.name) return "";
  // Trên thẻ / bảng tài khoản (mc-item-xs): dùng icon chữ siêu nhẹ để chạy 20+ acc không lag
  if (sizeClass === "mc-item-xs") {
    return `<span class="mc-item-emoji mc-item-xs">${getItemEmojiFallback(item)}</span>`;
  }
  // Trong Kho đồ & /pv: giữ nguyên hình ảnh icon chuẩn từ minecraftsearch.com
  const urls = buildMinecraftIconUrls(item.name);
  const emoji = getItemEmojiFallback(item);
  if (urls.length === 0) return emoji;
  const primary = urls[0];
  const rest = urls.slice(1).join("|");
  const cls = ["mc-item-img", sizeClass].filter(Boolean).join(" ");
  return `<img class="${cls}" src="${escapeHtml(primary)}" data-fallbacks="${escapeHtml(rest)}" data-fallback-emoji="${escapeHtml(emoji)}" alt="${escapeHtml(item.name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handleMcIconError(this)" />`;
}

function renderSlotHtml(item, slotNum, labelPrefix = "", isHeld = false, source = "inv") {
  if (!item) {
    return `<div class="inv-slot empty ${source === "pv" ? "pv-slot" : ""}" data-source="${source}" data-slot="${slotNum}">
      <span class="inv-slot-idx">${escapeHtml(labelPrefix)}</span>
    </div>`;
  }
  const hasEnch = Array.isArray(item.enchants) && item.enchants.length > 0;
  const isSel = selectedInvSlot === slotNum && selectedInvSource === source;
  const classes = ["inv-slot"];
  if (source === "pv") classes.push("pv-slot");
  if (hasEnch) classes.push("enchanted");
  if (isHeld) classes.push("held");
  if (isSel) classes.push("selected");

  let durHtml = "";
  if (item.unbreakable) {
    durHtml = `<div class="inv-dur-bar"><div class="inv-dur-fill" style="width:100%;background:#a855f7"></div></div>`;
  } else if (item.maxDurability && item.durabilityLeft != null) {
    const pct = Math.max(0, Math.min(100, Math.round((item.durabilityLeft / item.maxDurability) * 100)));
    const color = pct > 50 ? "#22c55e" : (pct > 20 ? "#f59e0b" : "#ef4444");
    durHtml = `<div class="inv-dur-bar"><div class="inv-dur-fill" style="width:${pct}%;background:${color}"></div></div>`;
  }

  return `<div class="${classes.join(" ")}" data-source="${source}" data-slot="${slotNum}" title="${escapeHtml(item.displayName)} (${escapeHtml(item.name)})">
    <span class="inv-slot-idx">${escapeHtml(labelPrefix)}</span>
    <span class="inv-slot-icon">${getItemIcon(item)}</span>
    <span class="inv-slot-label">${escapeHtml(item.displayName)}</span>
    ${item.count > 1 ? `<span class="inv-slot-count">${item.count}</span>` : ""}
    ${durHtml}
  </div>`;
}

function findItemInInv(inv, slotNum) {
  if (!inv) return null;
  if (slotNum === 5) return inv.armor?.head || null;
  if (slotNum === 6) return inv.armor?.torso || null;
  if (slotNum === 7) return inv.armor?.legs || null;
  if (slotNum === 8) return inv.armor?.feet || null;
  if (slotNum === 45) return inv.offhand || null;
  if (slotNum >= 9 && slotNum <= 35) return inv.main?.[slotNum - 9] || null;
  if (slotNum >= 36 && slotNum <= 44) return inv.hotbar?.[slotNum - 36] || null;
  return null;
}

function renderInventoryDetail() {
  const panel = document.getElementById("inv-detail-panel");
  const item = selectedInvSlot != null
    ? (selectedInvSource === "pv" ? (currentPvData?.slots?.[selectedInvSlot] || null) : findItemInInv(currentInvData, selectedInvSlot))
    : null;

  if (!item) {
    panel.innerHTML = `<span class="muted">Nhấp vào một ô vật phẩm bất kỳ (trong Kho đồ hoặc trong /pv) để xem chi tiết Tên, Độ bền, Enchant, Lore, chọn cầm hoặc chuyển nhanh.</span>`;
    return;
  }

  const durStr = item.unbreakable
    ? `<span style="color:#c084fc">♾ Không vỡ (Unbreakable)</span>`
    : (item.maxDurability ? `${item.durabilityLeft} / ${item.maxDurability}` : "Không có độ bền");

  const enchHtml = item.enchants && item.enchants.length > 0
    ? `<div class="ench-list">${item.enchants.map(e => `<span class="ench-tag">✨ ${escapeHtml(e.name)} ${escapeHtml(e.lvl)}</span>`).join("")}</div>`
    : "";

  const loreHtml = item.lore && item.lore.length > 0
    ? `<div class="lore-box">${item.lore.map(l => `<div>${escapeHtml(l)}</div>`).join("")}</div>`
    : "";

  const canEquip = currentInvData?.online && !currentPvData && selectedInvSource === "inv" && item.slot >= 9 && item.slot <= 44;
  const canShiftPv = currentInvData?.online && currentPvData && (
    selectedInvSource === "pv" ||
    (selectedInvSource === "inv" && item.windowSlot != null && item.slot >= 9 && item.slot <= 35)
  );
  const shiftTargetSlot = selectedInvSource === "pv" ? selectedInvSlot : item.windowSlot;

  panel.innerHTML = `
    <div class="inv-detail-head">
      <div>
        <div class="inv-detail-title">${getItemIcon(item, "mc-item-md")} ${escapeHtml(item.displayName)} ${item.count > 1 ? `<span class="muted">×${item.count}</span>` : ""}</div>
        <div class="inv-detail-id">ID: ${escapeHtml(item.name)} • ${selectedInvSource === "pv" ? `PV ${currentPvData?.pvNumber} ô #${selectedInvSlot + 1}` : `Slot #${item.slot}${item.slot >= 36 && item.slot <= 44 ? ` (Hotbar ${item.slot - 35})` : ""}`} • Độ bền: ${durStr}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${canShiftPv ? `<button class="btn btn-sm btn-primary" id="btn-pv-shift" data-win-slot="${shiftTargetSlot}">${selectedInvSource === "pv" ? "📤 Lấy về túi" : "📥 Cất ô này vào PV"}</button>` : ""}
        ${canEquip ? `<button class="btn btn-sm btn-success" id="btn-inv-equip" data-slot="${item.slot}">✋ Cầm vật phẩm này</button>` : ""}
      </div>
    </div>
    ${enchHtml}
    ${loreHtml}
  `;
}

function renderInventoryModal() {
  const inv = currentInvData;
  if (!inv) return;

  const badge = document.getElementById("inv-online-badge");
  badge.className = `status-badge ${inv.online ? "st-mining" : "st-stopped"}`;
  badge.textContent = inv.online ? "Đang Online" : "Offline (Dữ liệu gần nhất)";

  document.getElementById("inv-summary").innerHTML = `
    <span>Tài khoản: <strong>${escapeHtml(inv.username)}</strong></span>
    <span>Số ô đã dùng: <strong>${inv.usedSlots} / 36</strong></span>
    <span>Tổng vật phẩm: <strong>${inv.totalItems}</strong></span>
    <span>Hotbar đang cầm: <strong>Ô ${(inv.heldHotbarIndex ?? 0) + 1}</strong></span>
    <span>Cập nhật: <strong>${escapeHtml(formatTimeAgo(inv.updatedAt))}</strong></span>
  `;

  // Cập nhật thanh PV 1-4 & lưới PV
  document.querySelectorAll(".pv-open-btn").forEach(btn => {
    const pvNum = Number(btn.dataset.pv);
    btn.classList.toggle("active", Boolean(currentPvData && currentPvData.pvNumber === pvNum));
    btn.disabled = !inv.online || pvActionBusy;
  });
  document.getElementById("btn-pv-stash").disabled = !inv.online || pvActionBusy;
  document.getElementById("btn-pv-stash-all").disabled = !inv.online || pvActionBusy;
  document.getElementById("btn-pv-close").style.display = currentPvData ? "inline-flex" : "none";

  const pvBox = document.getElementById("pv-container");
  if (currentPvData) {
    pvBox.style.display = "flex";
    document.getElementById("pv-title").textContent = `📦 ${currentPvData.title} (/pv ${currentPvData.pvNumber})`;
    document.getElementById("pv-stats").textContent = `Đã dùng: ${currentPvData.usedSlots}/${currentPvData.slotCount} ô • Trống: ${currentPvData.freeSlots} ô`;
    document.getElementById("inv-pv-grid").innerHTML = (currentPvData.slots || [])
      .map((it, idx) => renderSlotHtml(it, idx, String(idx + 1), false, "pv"))
      .join("");
  } else {
    pvBox.style.display = "none";
  }

  document.getElementById("inv-armor-grid").innerHTML =
    renderSlotHtml(inv.armor?.head, 5, "Mũ", false, "inv") +
    renderSlotHtml(inv.armor?.torso, 6, "Áo", false, "inv") +
    renderSlotHtml(inv.armor?.legs, 7, "Quần", false, "inv") +
    renderSlotHtml(inv.armor?.feet, 8, "Giày", false, "inv") +
    renderSlotHtml(inv.offhand, 45, "Phụ", false, "inv");

  document.getElementById("inv-main-grid").innerHTML =
    (inv.main || new Array(27).fill(null)).map((it, i) => renderSlotHtml(it, 9 + i, "", false, "inv")).join("");

  document.getElementById("inv-hotbar-grid").innerHTML =
    (inv.hotbar || new Array(9).fill(null)).map((it, i) => renderSlotHtml(it, 36 + i, String(i + 1), i === inv.heldHotbarIndex, "inv")).join("");

  renderInventoryDetail();
}

async function refreshInventory(silent = false) {
  if (!currentInvAccountId || pvActionBusy) return;
  try {
    const res = await api(`/api/bots/${currentInvAccountId}/pv`, "GET");
    currentInvData = res.inventory;
    currentPvData = res.pv || null;
    renderInventoryModal();
  } catch (err) {
    if (!silent) toast(err.message, "error");
  }
}

function openInventoryModal(accountId) {
  if (currentInvAccountId && currentInvAccountId !== accountId && currentPvData) {
    api(`/api/bots/${currentInvAccountId}/pv/close`, "POST").catch(() => {});
  }
  currentInvAccountId = accountId;
  currentPvData = null;
  selectedInvSlot = null;
  selectedInvSource = "inv";
  const sel = document.getElementById("inv-account-select");
  if (sel) sel.value = accountId;
  openModal("modal-inventory");
  refreshInventory(false);
}

// Events for Stats Table & Inventory Modal
document.getElementById("search-stats").addEventListener("input", renderStatsTable);
document.getElementById("sort-stats").addEventListener("change", renderStatsTable);

document.getElementById("stats-table-body").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-stats-action]");
  if (!btn) return;
  const id = btn.dataset.id;
  if (btn.dataset.statsAction === "scoreboard") openScoreboardModal(id);
  else if (btn.dataset.statsAction === "inventory") openInventoryModal(id);
  else if (btn.dataset.statsAction === "check-ping") {
    try {
      const res = await api(`/api/bots/${id}/ping`, "POST");
      const accObj = accounts.find(a => a.id === id);
      if (accObj && accObj.state) {
        accObj.state.pingMs = res.pingMs;
        accObj.state.pingSource = res.source;
        patchAccountDOM(accObj);
        patchStatsRowDOM(accObj);
      }
      const detail = res.ingamePing != null && res.tcpPingMs != null
        ? `In-game: ${res.ingamePing}ms | TCP: ${res.tcpPingMs}ms`
        : `${res.pingMs}ms (${res.source === "ingame" ? "In-game" : "TCP"})`;
      toast(`[${res.username}] Ping: ${detail}`, res.pingMs <= 150 ? "success" : "info");
    } catch (err) { toast(`Lỗi check Ping: ${err.message}`, "error"); }
  } else if (btn.dataset.statsAction === "check-money") {
    try {
      const res = await api(`/api/bots/${id}/money/check`, "POST");
      if (typeof res.money === "number") {
        toast(`Money: ${formatMoneyFull(res.money, res.moneyRaw)}`, "success");
      } else {
        toast("Đã gửi yêu cầu kiểm tra Money (kiểm tra lại sau 1–2s).", "info");
      }
    } catch (err) { toast(err.message, "error"); }
  } else if (btn.dataset.statsAction === "reset-afk") {
    if (confirm("Reset điểm quà AFK của tài khoản này về 0?")) {
      try {
        await api(`/api/bots/${id}/afk-points/reset`, "POST");
        toast("Đã reset điểm quà AFK về 0.", "info");
      } catch (err) { toast(err.message, "error"); }
    }
  }
});

document.getElementById("inv-account-select").addEventListener("change", (e) => {
  if (currentInvAccountId && currentPvData) {
    api(`/api/bots/${currentInvAccountId}/pv/close`, "POST").catch(() => {});
  }
  currentInvAccountId = e.target.value;
  currentPvData = null;
  selectedInvSlot = null;
  selectedInvSource = "inv";
  refreshInventory(false);
});

document.getElementById("btn-inv-refresh").addEventListener("click", () => refreshInventory(false));

document.getElementById("modal-inventory").addEventListener("click", async (e) => {
  // Mở /pv 1 - 4
  const pvBtn = e.target.closest(".pv-open-btn");
  if (pvBtn && currentInvAccountId && !pvActionBusy) {
    const pvNum = Number(pvBtn.dataset.pv);
    pvActionBusy = true;
    renderInventoryModal();
    try {
      toast(`Đang mở kho dự bị /pv ${pvNum}...`, "info");
      const res = await api(`/api/bots/${currentInvAccountId}/pv/open`, "POST", { pvNumber: pvNum });
      currentPvData = res.pv;
      currentInvData = res.inventory;
      selectedInvSlot = null;
      toast(`Đã mở /pv ${pvNum} (${res.pv?.usedSlots ?? 0}/${res.pv?.slotCount ?? 0} ô).`, "success");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      pvActionBusy = false;
      renderInventoryModal();
    }
    return;
  }

  // Đóng PV
  if (e.target.closest("#btn-pv-close") && currentInvAccountId && !pvActionBusy) {
    try {
      const res = await api(`/api/bots/${currentInvAccountId}/pv/close`, "POST");
      currentPvData = null;
      currentInvData = res.inventory;
      selectedInvSlot = null;
      renderInventoryModal();
      toast("Đã đóng kho dự bị /pv.", "info");
    } catch (err) {
      toast(err.message, "error");
    }
    return;
  }

  // Cất toàn bộ 27 ô túi đồ chính vào PV đang mở (trừ Hotbar)
  if (e.target.closest("#btn-pv-stash") && currentInvAccountId && !pvActionBusy) {
    const targetPv = currentPvData ? currentPvData.pvNumber : 1;
    pvActionBusy = true;
    renderInventoryModal();
    try {
      toast(`Đang cất toàn bộ túi đồ (trừ Hotbar) vào /pv ${targetPv}...`, "info");
      const res = await api(`/api/bots/${currentInvAccountId}/pv/stash`, "POST", { pvNumber: targetPv, autoClose: false });
      currentPvData = res.pv;
      currentInvData = res.inventory;
      selectedInvSlot = null;
      if (res.vaultFull) {
        toast(`Đã cất ${res.movedSlots} ô vào /pv ${res.pvNumber} — Kho đã đầy, còn ${res.remainingSlots} ô!`, "error");
      } else {
        toast(`Đã cất xong ${res.movedSlots} ô vào /pv ${res.pvNumber} (giữ nguyên Hotbar)!`, "success");
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      pvActionBusy = false;
      renderInventoryModal();
    }
    return;
  }

  // Tự động cất lần lượt PV 1 -> 4 (trừ Hotbar)
  if (e.target.closest("#btn-pv-stash-all") && currentInvAccountId && !pvActionBusy) {
    pvActionBusy = true;
    renderInventoryModal();
    try {
      toast("Đang tự động mở /pv 1 → 4 để cất toàn bộ túi đồ (trừ Hotbar)...", "info");
      const res = await api(`/api/bots/${currentInvAccountId}/pv/stash-all`, "POST", { from: 1, to: 4 });
      currentPvData = null;
      currentInvData = res.inventory;
      selectedInvSlot = null;
      if (res.remainingSlots > 0) {
        toast(`Đã cất ${res.totalMoved} ô vào PV 1–4. Còn ${res.remainingSlots} ô do tất cả PV 1–4 đã đầy!`, "error");
      } else {
        toast(`Đã cất sạch ${res.totalMoved} ô vào kho dự bị PV 1–4 (giữ nguyên Hotbar)!`, "success");
      }
    } catch (err) {
      toast(err.message, "error");
    } finally {
      pvActionBusy = false;
      renderInventoryModal();
    }
    return;
  }

  // Shift-click 1 ô giữa PV <-> Túi
  const shiftBtn = e.target.closest("#btn-pv-shift");
  if (shiftBtn && currentInvAccountId && !pvActionBusy) {
    pvActionBusy = true;
    renderInventoryModal();
    try {
      const winSlot = Number(shiftBtn.dataset.winSlot);
      const res = await api(`/api/bots/${currentInvAccountId}/pv/shift-click`, "POST", { slot: winSlot });
      currentPvData = res.pv;
      currentInvData = res.inventory;
      selectedInvSlot = null;
      toast("Đã chuyển vật phẩm!", "success");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      pvActionBusy = false;
      renderInventoryModal();
    }
    return;
  }

  const slotEl = e.target.closest(".inv-slot[data-slot]");
  if (slotEl && !slotEl.classList.contains("empty")) {
    selectedInvSlot = Number(slotEl.dataset.slot);
    selectedInvSource = slotEl.dataset.source || "inv";
    renderInventoryModal();
    return;
  }

  const equipBtn = e.target.closest("#btn-inv-equip");
  if (equipBtn && currentInvAccountId) {
    try {
      const slot = Number(equipBtn.dataset.slot);
      const res = await api(`/api/bots/${currentInvAccountId}/inventory/equip`, "POST", { slot });
      currentInvData = res.inventory;
      renderInventoryModal();
      toast("Đã chuyển vật phẩm lên tay nhân vật!", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }
});

// Cập nhật đếm ngược 10 phút quà AFK & tổng thời gian đã AFK mượt mỗi 1 giây (bỏ qua ngay khi tab ẩn hoặc không có acc AFK)
setInterval(() => {
  if (document.hidden || accounts.length === 0) return;
  let hasAnyAfk = false;
  const byId = new Map();
  for (const a of accounts) {
    byId.set(a.id, a);
    if (a.state?.afkActive) hasAnyAfk = true;
  }
  if (!hasAnyAfk) return;

  document.querySelectorAll("[data-afk-timer]").forEach(el => {
    const acc = byId.get(el.dataset.afkTimer);
    const startAt = acc?.state?.afkActive ? acc?.state?.afkCycleStartAt : null;
    if (startAt) {
      setTextIfDiff(el, `⏱ ${formatAfkCountdown(startAt)}`);
    }
  });
  document.querySelectorAll("[data-afk-elapsed]").forEach(el => {
    const acc = byId.get(el.dataset.afkElapsed);
    const afkStart = acc?.state?.afkActive ? acc?.state?.afkStartedAt : null;
    setTextIfDiff(el, `💤 ${afkStart ? formatAfkElapsed(afkStart) : "00:00:00"}`);
  });
}, 1000);

// Chỉ tự làm mới Kho đồ khi người dùng đang mở modal Kho đồ (KHÔNG render lại toàn bộ trang mỗi 3 giây!)
setInterval(() => {
  if (document.hidden) return;
  if (document.getElementById("modal-inventory")?.classList.contains("open") && currentInvAccountId) {
    refreshInventory(true);
  }
}, 4000);

// ==================== ENCHANT & REFORGE UI ====================
const FALLBACK_CRAFT_CATALOG = {
  categories: [
    { id: "Sword", label: "Sword (Kiếm)" },
    { id: "Bow", label: "Bow (Cung)" },
    { id: "WAND", label: "WAND (Gậy phép)" },
    { id: "Armor", label: "Armor (Giáp)" },
    { id: "Offhand", label: "Offhand (Tay phụ)" },
    { id: "Tool", label: "Tool (Cúp / Dụng cụ)" },
    { id: "Axe", label: "Axe (Rìu)" },
    { id: "Hoe", label: "Hoe (Cuốc)" },
    { id: "Shovel", label: "Shovel (Xẻng)" }
  ],
  romanLevels: ["I", "II", "III", "IV", "V", "VI"],
  enchants: [
    { id: "fire_aspect", name: "Fire Aspect", maxLevel: 6, categories: ["Sword"] },
    { id: "shockwave", name: "Shockwave", maxLevel: 3, categories: ["Sword"] },
    { id: "greedy", name: "Greedy", maxLevel: 3, categories: ["Sword"] },
    { id: "multi_shot", name: "Multi Shot", maxLevel: 2, categories: ["Bow"] },
    { id: "flame", name: "Flame", maxLevel: 6, categories: ["Bow"] },
    { id: "mystic_balance", name: "Mystic Balance", maxLevel: 3, categories: ["WAND"] },
    { id: "spell_haste", name: "Spell Haste", maxLevel: 5, categories: ["WAND"] },
    { id: "mana_leech", name: "Mana Leech", maxLevel: 4, categories: ["WAND"] },
    { id: "protection", name: "Protection", maxLevel: 4, categories: ["Armor"] },
    { id: "thorns", name: "Thorns", maxLevel: 3, categories: ["Armor"] },
    { id: "soul_tether", name: "Soul Tether", maxLevel: 3, categories: ["Offhand"] },
    { id: "wealthy", name: "Wealthy", maxLevel: 6, categories: ["Tool", "Axe", "Hoe", "Shovel"] }
  ],
  reforges: [
    { id: "ferocious", name: "Ferocious", categories: ["Sword"] },
    { id: "savage", name: "Savage", categories: ["Sword"] },
    { id: "precise", name: "Precise", categories: ["Sword"] },
    { id: "clean", name: "Clean", categories: ["Sword"] },
    { id: "keen", name: "Keen", categories: ["Sword"] },
    { id: "brutal", name: "Brutal", categories: ["Sword"] },
    { id: "accurate", name: "Accurate", categories: ["Bow"] },
    { id: "reckless", name: "Reckless", categories: ["Bow"] },
    { id: "focused", name: "Focused", categories: ["Bow"] },
    { id: "fine", name: "Fine", categories: ["Bow"] },
    { id: "firm", name: "Firm", categories: ["Bow"] },
    { id: "reinforced", name: "Reinforced", categories: ["Armor", "Offhand"] },
    { id: "wise", name: "Wise", categories: ["Armor", "Offhand"] },
    { id: "glass", name: "Glass", categories: ["Armor", "Offhand"] },
    { id: "blessed", name: "Blessed", categories: ["Armor", "Offhand"] },
    { id: "lucky", name: "Lucky", categories: ["Armor", "Offhand"] },
    { id: "forceful", name: "Forceful", categories: ["Armor", "Offhand"] },
    { id: "exposed", name: "Exposed", categories: ["Armor", "Offhand"] },
    { id: "wet", name: "Wet", categories: ["Armor", "Offhand"] },
    { id: "burning", name: "Burning", categories: ["Armor", "Offhand"] },
    { id: "static", name: "Static", categories: ["Armor", "Offhand"] },
    { id: "grounded", name: "Grounded", categories: ["Armor", "Offhand"] },
    { id: "windy", name: "Windy", categories: ["Armor", "Offhand"] },
    { id: "bright", name: "Bright", categories: ["Armor", "Offhand"] },
    { id: "dull", name: "Dull", categories: ["Armor", "Offhand"] },
    { id: "fortunate", name: "Fortunate", categories: ["Tool", "Axe", "Hoe", "Shovel"] },
    { id: "swift", name: "Swift", categories: ["Tool", "Axe", "Hoe", "Shovel"] },
    { id: "soaked", name: "Soaked", categories: ["WAND"] },
    { id: "scorching", name: "Scorching", categories: ["WAND"] },
    { id: "charged", name: "Charged", categories: ["WAND"] },
    { id: "earthen", name: "Earthen", categories: ["WAND"] },
    { id: "gusty", name: "Gusty", categories: ["WAND"] },
    { id: "radiat", name: "Radiat", categories: ["WAND"] },
    { id: "sinister", name: "Sinister", categories: ["WAND"] }
  ],
  reforgeTiers: [
    { id: "common", name: "Common", rate: "1 in 10", rank: 1, color: "#94a3b8" },
    { id: "uncommon", name: "Uncommon", rate: "1 in 16", rank: 2, color: "#4ade80" },
    { id: "rare", name: "Rare", rate: "1 in 31", rank: 3, color: "#60a5fa" },
    { id: "epic", name: "Epic", rate: "1 in 135", rank: 4, color: "#c084fc" },
    { id: "legendary", name: "Legendary", rate: "1 in 1000", rank: 5, color: "#fbbf24" },
    { id: "mythical", name: "Mythical", rate: "1 in 9000", rank: 6, color: "#f472b6" },
    { id: "divine", name: "Divine", rate: "1 in 70000", rank: 7, color: "#22d3ee" },
    { id: "secret", name: "Secret", rate: "1 in 700000", rank: 8, color: "#f87171" }
  ]
};

function populateCraftControls() {
  if (!craftCatalog) return;
  const catOptions = craftCatalog.categories
    .map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label)}</option>`)
    .join("");
  const encCat = document.getElementById("enc-category");
  const rfCat = document.getElementById("rf-category");
  const prevEncCat = encCat.value || "Sword";
  const prevRfCat = rfCat.value || "Sword";
  encCat.innerHTML = catOptions;
  rfCat.innerHTML = catOptions;
  encCat.value = craftCatalog.categories.some(c => c.id === prevEncCat) ? prevEncCat : "Sword";
  rfCat.value = craftCatalog.categories.some(c => c.id === prevRfCat) ? prevRfCat : "Sword";

  renderEnchantList();
  renderReforgeTiers();
  renderReforgeList();
}

async function initCraftCatalog() {
  // Hiển thị ngay lập tức từ dữ liệu có sẵn để không bao giờ bị trống danh sách
  craftCatalog = FALLBACK_CRAFT_CATALOG;
  populateCraftControls();

  try {
    const serverCat = await api("/api/craft/catalog", "GET");
    if (serverCat && Array.isArray(serverCat.enchants)) {
      craftCatalog = serverCat;
      populateCraftControls();
    }
  } catch (e) {
    console.warn("Server chưa nạp bản mới (/api/craft/catalog):", e.message);
    for (const boxId of ["enc-live-box", "rf-live-box"]) {
      const box = document.getElementById(boxId);
      if (box) {
        box.className = "craft-live-bar error";
        box.innerHTML = `<strong>⚠ Server nền đang chạy bản cũ!</strong> Hãy nhấp đúp file <code>restart.bat</code> trong thư mục <code>luckyvn-bot-v3</code> rồi nhấn F5 để kích hoạt Auto Enchant / Reforge.`;
      }
    }
  }
}

function renderEnchantList() {
  if (!craftCatalog) return;
  const cat = document.getElementById("enc-category").value;
  const box = document.getElementById("enc-targets-list");
  const filtered = craftCatalog.enchants.filter(e => e.categories.includes(cat));

  if (filtered.length === 0) {
    box.innerHTML = `<div class="muted">Không có dòng Enchant nào cho loại này.</div>`;
    return;
  }

  box.innerHTML = filtered.map((enc, idx) => {
    const lvlOpts = [];
    for (let l = 1; l <= enc.maxLevel; l++) {
      const roman = craftCatalog.romanLevels[l - 1] || l;
      const sel = l === enc.maxLevel ? "selected" : "";
      lvlOpts.push(`<option value="${l}" ${sel}>Cấp ${roman} (${l})</option>`);
    }
    return `
      <div class="enc-row ${idx === 0 ? "selected" : ""}" data-enc-id="${escapeHtml(enc.id)}">
        <div class="enc-row-left">
          <input type="checkbox" class="enc-chk" data-enc-id="${escapeHtml(enc.id)}" ${idx === 0 ? "checked" : ""} />
          <div>
            <div class="enc-name">${escapeHtml(enc.name)}</div>
            <div class="enc-sub">Tối đa cấp ${craftCatalog.romanLevels[enc.maxLevel - 1]} • Dùng cho: ${escapeHtml(enc.categories.join(", "))}</div>
          </div>
        </div>
        <select class="select-input enc-lvl" data-enc-id="${escapeHtml(enc.id)}">
          ${lvlOpts.join("")}
        </select>
      </div>
    `;
  }).join("");
}

function renderReforgeTiers() {
  if (!craftCatalog) return;
  const box = document.getElementById("rf-tier-badges");
  box.innerHTML = craftCatalog.reforgeTiers.map(t => {
    const active = selectedReforgeTiers.has(t.id);
    return `
      <div class="tier-chip ${active ? "active" : ""}" data-tier-id="${escapeHtml(t.id)}">
        <span class="tier-chip-name" style="color:${t.color}">${active ? "✓ " : ""}${escapeHtml(t.name)}</span>
        <span class="tier-chip-rate">${escapeHtml(t.rate)}</span>
      </div>
    `;
  }).join("");
}

function renderReforgeList() {
  if (!craftCatalog) return;
  const cat = document.getElementById("rf-category").value;
  const box = document.getElementById("rf-targets-list");
  const filtered = craftCatalog.reforges.filter(r => r.categories.includes(cat));

  // Clear selections from other categories
  const validIds = new Set(filtered.map(r => r.id));
  for (const id of Array.from(selectedReforges)) {
    if (!validIds.has(id)) selectedReforges.delete(id);
  }
  if (selectedReforges.size === 0 && filtered.length > 0) {
    selectedReforges.add(filtered[0].id);
  }

  box.innerHTML = filtered.map(rf => `
    <div class="rf-chip ${selectedReforges.has(rf.id) ? "selected" : ""}" data-rf-id="${escapeHtml(rf.id)}">
      ${escapeHtml(rf.name)}
    </div>
  `).join("");
}

async function loadItemsIntoCraftSelect(accountSelectId, itemSelectId) {
  const accId = document.getElementById(accountSelectId).value;
  const itemSel = document.getElementById(itemSelectId);
  if (!accId) return;
  try {
    const res = await api(`/api/bots/${accId}/inventory`, "GET");
    const inv = res.inventory;
    const opts = [`<option value="">🎯 Tự tìm theo loại dụng cụ đã chọn</option>`];
    const pushItems = (arr, prefix) => {
      for (const it of arr || []) {
        if (!it) continue;
        const slotLbl = it.slot >= 36 ? `Hotbar ${it.slot - 35}` : `Túi #${it.slot}`;
        opts.push(`<option value="${it.slot}">[${slotLbl}] ${escapeHtml(it.displayName)} (${escapeHtml(it.name)})</option>`);
      }
    };
    pushItems(inv.hotbar, "Hotbar");
    pushItems(inv.main, "Túi");
    itemSel.innerHTML = opts.join("");
    toast(`Đã tải ${opts.length - 1} vật phẩm từ kho đồ của ${inv.username}.`, "success");
  } catch (err) {
    toast(err.message, "error");
  }
}

function renderSingleCraftLiveBar(boxId, accountSelectId, expectType) {
  const box = document.getElementById(boxId);
  const accId = document.getElementById(accountSelectId)?.value;
  const acc = accounts.find(a => a.id === accId);
  const c = acc?.state?.craft;

  if (!box) return;
  if (!c || (c.type && c.type !== expectType && !c.active)) {
    box.className = "craft-live-bar";
    box.innerHTML = `<span class="muted">Sẵn sàng — chọn cấu hình bên dưới rồi bấm Bắt đầu.</span>`;
    return;
  }

  const cls = c.active ? "running" : (c.matched ? "done" : (c.phase === "error" ? "error" : ""));
  box.className = `craft-live-bar ${cls}`;

  let detailHtml = "";
  if (c.item) {
    const enchStr = expectType === "enchant" && c.currentEnchants
      ? Object.entries(c.currentEnchants).map(([k, v]) => `<span class="ench-tag">✨ ${escapeHtml(k)} ${craftCatalog?.romanLevels?.[v - 1] || v}</span>`).join(" ")
      : "";
    const rfStr = expectType === "reforge" && c.currentReforge
      ? `<span class="ench-tag">🔨 ${escapeHtml(c.currentReforge.tierName || "?")} — ${escapeHtml(c.currentReforge.reforgeName || "?")}</span>`
      : "";
    const lorePreview = c.item.lore && c.item.lore.length > 0
      ? `<div class="lore-box" style="margin-top:4px">${c.item.lore.slice(0, 6).map(l => `<div>${escapeHtml(l)}</div>`).join("")}</div>`
      : "";

    detailHtml = `
      <div style="font-size:12.5px">
        <strong>Vật phẩm ô 23:</strong> ${escapeHtml(c.item.displayName)} <span class="muted">(${escapeHtml(c.item.name)})</span>
        <div class="ench-list" style="margin-top:5px">${enchStr}${rfStr}</div>
        ${lorePreview}
      </div>
    `;
  }

  box.innerHTML = `
    <div class="craft-live-top">
      <div>
        <strong>[${escapeHtml(acc.username)}]</strong>
        <span>${escapeHtml(c.message || "Đang chờ...")}</span>
      </div>
      <span class="status-badge ${c.active ? "st-warping" : (c.matched ? "st-mining" : "st-stopped")}">
        Roll: ${c.rolls || 0}${c.maxRolls ? ` / ${c.maxRolls}` : ""} • ${escapeHtml(c.phase || "idle")}
      </span>
    </div>
    ${detailHtml}
  `;
}

function renderCraftLiveBars() {
  renderSingleCraftLiveBar("enc-live-box", "enc-account", "enchant");
  renderSingleCraftLiveBar("rf-live-box", "rf-account", "reforge");
}

// Enchant UI Events
document.getElementById("enc-category").addEventListener("change", renderEnchantList);
document.getElementById("enc-account").addEventListener("change", renderCraftLiveBars);
document.getElementById("btn-enc-load-inv").addEventListener("click", () => loadItemsIntoCraftSelect("enc-account", "enc-item-slot"));

document.getElementById("enc-targets-list").addEventListener("change", (e) => {
  if (e.target.classList.contains("enc-chk")) {
    const row = e.target.closest(".enc-row");
    if (row) row.classList.toggle("selected", e.target.checked);
  }
});

// Bấm vào bất kỳ đâu trên dòng Enchant (trừ ô chọn cấp) cũng tự tích/bỏ tích
document.getElementById("enc-targets-list").addEventListener("click", (e) => {
  if (e.target.closest("select") || e.target.closest("input")) return;
  const row = e.target.closest(".enc-row");
  if (!row) return;
  const chk = row.querySelector(".enc-chk");
  if (chk) {
    chk.checked = !chk.checked;
    row.classList.toggle("selected", chk.checked);
  }
});

document.getElementById("btn-enc-start").addEventListener("click", async () => {
  const accId = document.getElementById("enc-account").value;
  if (!accId) { toast("Chưa chọn tài khoản!", "error"); return; }

  const targets = [];
  document.querySelectorAll("#enc-targets-list .enc-row").forEach(row => {
    const chk = row.querySelector(".enc-chk");
    const sel = row.querySelector(".enc-lvl");
    if (chk && chk.checked) {
      targets.push({ id: chk.dataset.encId, minLevel: Number(sel.value) || 1 });
    }
  });
  if (targets.length === 0) {
    toast("Hãy tích chọn ít nhất 1 dòng Enchant mong muốn!", "error");
    return;
  }

  const payload = {
    itemCategory: document.getElementById("enc-category").value,
    sourceSlot: document.getElementById("enc-item-slot").value,
    targets,
    matchMode: document.getElementById("enc-matchMode").value,
    exactLevel: document.getElementById("enc-exactLevel").value === "true",
    standPos: {
      x: Number(document.getElementById("enc-sx").value),
      y: Number(document.getElementById("enc-sy").value),
      z: Number(document.getElementById("enc-sz").value)
    },
    tablePos: {
      x: Number(document.getElementById("enc-tx").value),
      y: Number(document.getElementById("enc-ty").value),
      z: Number(document.getElementById("enc-tz").value)
    },
    warpSlot: Number(document.getElementById("enc-warpSlot").value),
    autoWarp: document.getElementById("enc-autoWarp").checked,
    itemSlot1Based: Number(document.getElementById("enc-itemSlotNum").value) || 23,
    actionSlot1Based: Number(document.getElementById("enc-actionSlotNum").value) || 41,
    rollDelayMs: Number(document.getElementById("enc-delay").value) || 650,
    maxRolls: Number(document.getElementById("enc-maxRolls").value) || 0
  };

  try {
    await api(`/api/bots/${accId}/enchant/start`, "POST", payload);
    toast("Đã bắt đầu Auto Enchant!", "success");
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("btn-enc-stop").addEventListener("click", async () => {
  const accId = document.getElementById("enc-account").value;
  if (!accId) return;
  try {
    await api(`/api/bots/${accId}/craft/stop`, "POST");
    toast("Đang dừng Auto Enchant và thu hồi đồ về túi...", "info");
  } catch (err) { toast(err.message, "error"); }
});

// Reforge UI Events
document.getElementById("rf-category").addEventListener("change", renderReforgeList);
document.getElementById("rf-account").addEventListener("change", renderCraftLiveBars);
document.getElementById("btn-rf-load-inv").addEventListener("click", () => loadItemsIntoCraftSelect("rf-account", "rf-item-slot"));

document.getElementById("rf-tier-badges").addEventListener("click", (e) => {
  const chip = e.target.closest(".tier-chip[data-tier-id]");
  if (!chip) return;
  const tid = chip.dataset.tierId;
  if (selectedReforgeTiers.has(tid)) selectedReforgeTiers.delete(tid);
  else selectedReforgeTiers.add(tid);
  renderReforgeTiers();
});

document.getElementById("btn-tier-epic-up").addEventListener("click", () => {
  selectedReforgeTiers.clear();
  ["epic", "legendary", "mythical", "divine", "secret"].forEach(t => selectedReforgeTiers.add(t));
  renderReforgeTiers();
});

document.getElementById("btn-tier-select-all").addEventListener("click", () => {
  if (!craftCatalog) return;
  craftCatalog.reforgeTiers.forEach(t => selectedReforgeTiers.add(t.id));
  renderReforgeTiers();
});

document.getElementById("btn-tier-clear-all").addEventListener("click", () => {
  selectedReforgeTiers.clear();
  renderReforgeTiers();
});

document.getElementById("rf-targets-list").addEventListener("click", (e) => {
  const chip = e.target.closest(".rf-chip[data-rf-id]");
  if (!chip) return;
  const id = chip.dataset.rfId;
  if (selectedReforges.has(id)) selectedReforges.delete(id);
  else selectedReforges.add(id);
  chip.classList.toggle("selected", selectedReforges.has(id));
});

document.getElementById("btn-rf-select-all").addEventListener("click", () => {
  if (!craftCatalog) return;
  const cat = document.getElementById("rf-category").value;
  craftCatalog.reforges.filter(r => r.categories.includes(cat)).forEach(r => selectedReforges.add(r.id));
  renderReforgeList();
});

document.getElementById("btn-rf-clear-all").addEventListener("click", () => {
  selectedReforges.clear();
  document.querySelectorAll("#rf-targets-list .rf-chip").forEach(c => c.classList.remove("selected"));
});

document.getElementById("btn-rf-start").addEventListener("click", async () => {
  const accId = document.getElementById("rf-account").value;
  if (!accId) { toast("Chưa chọn tài khoản!", "error"); return; }

  const targetTiers = Array.from(selectedReforgeTiers);
  const targetReforges = Array.from(selectedReforges);
  if (targetReforges.length === 0 && targetTiers.length === 0) {
    toast("Hãy chọn ít nhất 1 dòng Reforge hoặc 1 Cấp bậc mục tiêu!", "error");
    return;
  }

  const payload = {
    itemCategory: document.getElementById("rf-category").value,
    sourceSlot: document.getElementById("rf-item-slot").value,
    targetReforges,
    targetTiers,
    keepHigherTier: document.getElementById("rf-keepHigherTier").checked,
    standPos: {
      x: Number(document.getElementById("rf-sx").value),
      y: Number(document.getElementById("rf-sy").value),
      z: Number(document.getElementById("rf-sz").value)
    },
    tablePos: {
      x: Number(document.getElementById("rf-tx").value),
      y: Number(document.getElementById("rf-ty").value),
      z: Number(document.getElementById("rf-tz").value)
    },
    warpSlot: Number(document.getElementById("rf-warpSlot").value),
    autoWarp: document.getElementById("rf-autoWarp").checked,
    itemSlot1Based: Number(document.getElementById("rf-itemSlotNum").value) || 23,
    actionSlot1Based: Number(document.getElementById("rf-actionSlotNum").value) || 41,
    rollDelayMs: Number(document.getElementById("rf-delay").value) || 650,
    maxRolls: Number(document.getElementById("rf-maxRolls").value) || 0
  };

  try {
    await api(`/api/bots/${accId}/reforge/start`, "POST", payload);
    toast("Đã bắt đầu Auto Reforge!", "success");
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("btn-rf-stop").addEventListener("click", async () => {
  const accId = document.getElementById("rf-account").value;
  if (!accId) return;
  try {
    await api(`/api/bots/${accId}/craft/stop`, "POST");
    toast("Đang dừng Auto Reforge và thu hồi đồ về túi...", "info");
  } catch (err) { toast(err.message, "error"); }
});

// ==================== GOM ĐỒ MODAL ====================
function renderDumpAccountList() {
  const listEl = document.getElementById("dump-account-list");
  if (!listEl) return;

  // Dọn ID không còn tồn tại
  const validIds = new Set(accounts.map(a => a.id));
  for (const id of Array.from(dumpSelectedIds)) {
    if (!validIds.has(id)) dumpSelectedIds.delete(id);
  }

  const cntEl = document.getElementById("dump-selected-count");
  if (cntEl) cntEl.textContent = dumpSelectedIds.size;

  if (accounts.length === 0) {
    listEl.innerHTML = `<div class="muted" style="text-align:center;padding:18px">Chưa có tài khoản nào.</div>`;
    return;
  }

  listEl.innerHTML = accounts.map(acc => {
    const st = acc.state || {};
    const online = Boolean(st.running);
    const dump = st.dump || {};
    const isDumping = Boolean(dump.active);
    const checked = dumpSelectedIds.has(acc.id);
    return `
      <div class="dump-acc-item ${checked ? "selected" : ""} ${online ? "" : "offline"}" data-dump-id="${escapeHtml(acc.id)}">
        <div class="dump-acc-left">
          <input type="checkbox" class="dump-acc-chk" data-dump-id="${escapeHtml(acc.id)}" ${checked ? "checked" : ""} ${online ? "" : "disabled"} />
          <span class="dot ${online ? "online" : "offline"}"></span>
          <div>
            <div class="dump-acc-name">${escapeHtml(acc.username)}</div>
            <div class="dump-acc-sub">${escapeHtml(st.mapName || acc.mapId)} • ${escapeHtml(st.statusText || "Đã dừng")}</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
          ${online ? `<button type="button" class="btn btn-sm btn-secondary" data-dump-pick-inv="${escapeHtml(acc.id)}" title="Mở kho đồ & /pv của ${escapeHtml(acc.username)} để chọn vật phẩm vứt">🎒 Chọn đồ</button>` : ""}
          ${isDumping
            ? `<span class="status-badge st-warping">${escapeHtml(dump.message || "Đang Gom đồ...")}</span>
               <button type="button" class="btn btn-sm btn-danger-outline" data-dump-stop="${escapeHtml(acc.id)}" title="Dừng Gom đồ acc này">⏹</button>`
            : `<span class="status-badge ${online ? "st-mining" : "st-stopped"}">${online ? "Online" : "Offline"}</span>`
          }
        </div>
      </div>
    `;
  }).join("");
}

function openDumpModal() {
  // Nếu người dùng đã tích chọn acc ở ngoài danh sách thì chọn sẵn các acc đang online đó, ngược lại chọn sẵn tất cả acc online
  dumpSelectedIds.clear();
  const preSelectedOnline = accounts.filter(a => selectedIds.has(a.id) && a.state?.running);
  if (preSelectedOnline.length > 0) {
    preSelectedOnline.forEach(a => dumpSelectedIds.add(a.id));
  } else {
    accounts.filter(a => a.state?.running).forEach(a => dumpSelectedIds.add(a.id));
  }
  renderDumpAccountList();
  renderDumpItemChips();
  openModal("modal-dump");
}

document.getElementById("btn-open-dump")?.addEventListener("click", openDumpModal);

document.getElementById("btn-dump-select-online")?.addEventListener("click", () => {
  dumpSelectedIds.clear();
  accounts.filter(a => a.state?.running).forEach(a => dumpSelectedIds.add(a.id));
  renderDumpAccountList();
});

document.getElementById("btn-dump-clear-select")?.addEventListener("click", () => {
  dumpSelectedIds.clear();
  renderDumpAccountList();
});

document.getElementById("dump-account-list")?.addEventListener("click", async (e) => {
  const pickBtn = e.target.closest("[data-dump-pick-inv]");
  if (pickBtn) {
    e.stopPropagation();
    openDumpInventoryPicker(pickBtn.dataset.dumpPickInv);
    return;
  }

  const stopBtn = e.target.closest("[data-dump-stop]");
  if (stopBtn) {
    e.stopPropagation();
    const id = stopBtn.dataset.dumpStop;
    try {
      await api(`/api/bots/${id}/dump/stop`, "POST");
      toast("Đã gửi lệnh dừng Gom đồ.", "info");
    } catch (err) { toast(err.message, "error"); }
    return;
  }

  const row = e.target.closest(".dump-acc-item[data-dump-id]");
  if (!row || row.classList.contains("offline")) return;
  const id = row.dataset.dumpId;
  if (e.target.classList.contains("dump-acc-chk")) {
    if (e.target.checked) dumpSelectedIds.add(id);
    else dumpSelectedIds.delete(id);
  } else {
    if (dumpSelectedIds.has(id)) dumpSelectedIds.delete(id);
    else dumpSelectedIds.add(id);
  }
  renderDumpAccountList();
});

let dumpFilterMode = "selected"; // Mặc định an toàn: chỉ vứt món đã chọn (không lỡ tay vứt hết kho!)

const DUMP_PRESET_ITEMS = [
  { rule: "sugar", label: "Sugar", icon: "⬜" },
  { rule: "phantom_membrane", label: "Phantom Membrane", icon: "🪽" },
  { rule: "bone", label: "Bone", icon: "🦴" },
  { rule: "pumpkin_seeds", label: "Pumpkin Seeds", icon: "🌱" }
];

let dumpCustomItems = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("luckyvn_dump_custom_items") || "[]");
    return Array.isArray(saved) ? saved.map(s => String(s || "").trim()).filter(Boolean) : [];
  } catch { return []; }
})();
const dumpHiddenPresets = new Set((() => {
  try {
    const saved = JSON.parse(localStorage.getItem("luckyvn_dump_hidden_presets") || "[]");
    return Array.isArray(saved) ? saved.map(s => String(s || "").trim()).filter(Boolean) : [];
  } catch { return []; }
})());
// Các ô vật phẩm lẻ được chọn trực tiếp từ kho đồ / PV của từng acc: Map<rule, { rule, accountId, source, rawSlot, uiIdx, itemId, count, label, icon }>
const dumpPickedItemsMap = new Map((() => {
  try {
    const saved = JSON.parse(localStorage.getItem("luckyvn_dump_picked_items") || "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(it => it && typeof it.rule === "string" && it.rule.startsWith("slot:"))
      .map(it => [it.rule, it]);
  } catch { return []; }
})());
const dumpCheckedRules = new Set([
  ...DUMP_PRESET_ITEMS.map(p => p.rule).filter(r => !dumpHiddenPresets.has(r)),
  ...dumpPickedItemsMap.keys(),
  ...dumpCustomItems
]);

let dumpPickerAccountId = null;
let dumpPickerSource = "inv"; // "inv" | "pv1" | "pv2" | "pv3" | "pv4"
let dumpPickerPvOpened = false;
let dumpPickerSlots = [];

function buildDumpSlotRule(accountId, username, source, uiIdx, item) {
  const itemId = String(item?.name || "").toLowerCase().replace(/^minecraft:/, "").trim();
  const dispClean = String(item?.displayName || itemId).trim();
  const count = Number(item?.count) || 1;
  const rawSlot = source === "inv"
    ? (typeof item?.slot === "number" ? item.slot : (9 + uiIdx))
    : (typeof item?.slot === "number" ? item.slot : uiIdx);
  const locTag = source === "inv"
    ? (uiIdx < 27 ? `Túi #${uiIdx + 1}` : `Hotbar #${uiIdx - 26}`)
    : `/${source.replace(/^pv/i, "pv ")} #${uiIdx + 1}`;
  const rule = `slot:${accountId}:${source}:${rawSlot}|${itemId}`;
  const accTag = username ? `${username} • ` : "";
  const label = `[${accTag}${locTag}] ${dispClean}${count > 1 ? ` ×${count}` : ""}`;
  return {
    rule,
    accountId,
    source,
    rawSlot,
    uiIdx,
    itemId,
    count,
    label,
    icon: getItemEmojiFallback({ name: itemId })
  };
}

function saveDumpCustomItems() {
  try { localStorage.setItem("luckyvn_dump_custom_items", JSON.stringify(dumpCustomItems)); } catch {}
}

function saveDumpHiddenPresets() {
  try { localStorage.setItem("luckyvn_dump_hidden_presets", JSON.stringify(Array.from(dumpHiddenPresets))); } catch {}
}

function saveDumpPickedItems() {
  try { localStorage.setItem("luckyvn_dump_picked_items", JSON.stringify(Array.from(dumpPickedItemsMap.values()))); } catch {}
}

function getAllDumpItemEntries() {
  const entries = [];
  const seen = new Set();

  // 1. Các món người dùng vừa bấm chọn trực tiếp từ kho đồ / PV của từng acc
  for (const it of dumpPickedItemsMap.values()) {
    if (seen.has(it.rule)) continue;
    seen.add(it.rule);
    entries.push({
      rule: it.rule,
      label: it.label,
      icon: it.icon || "📦",
      removable: "picked"
    });
  }

  // 2. Các món người dùng tự nhập thêm
  for (const rule of dumpCustomItems) {
    if (seen.has(rule)) continue;
    seen.add(rule);
    entries.push({
      rule,
      label: rule,
      icon: "🏷",
      removable: "custom"
    });
  }

  // 3. 4 món gợi ý mặc định (cho phép xóa từng món, lưu lại trạng thái đã xóa)
  for (const p of DUMP_PRESET_ITEMS) {
    if (dumpHiddenPresets.has(p.rule)) continue;
    if (seen.has(p.rule) || seen.has(`id:${p.rule}`)) continue;
    seen.add(p.rule);
    entries.push({
      rule: p.rule,
      label: p.label,
      icon: p.icon,
      removable: "preset"
    });
  }
  return entries;
}

function renderDumpItemChips() {
  const box = document.getElementById("dump-item-chips");
  if (!box) return;
  const entries = getAllDumpItemEntries();
  if (entries.length === 0) {
    box.innerHTML = `<div class="dump-items-empty">Chưa có vật phẩm nào trong danh sách vứt — bấm <strong>🎒 Mở kho chọn đồ</strong> hoặc nhập tên / ID món ở trên để thêm.</div>`;
  } else {
    box.innerHTML = entries.map(ent => {
      const isChecked = dumpCheckedRules.has(ent.rule);
      const delHtml = `<button type="button" class="dump-chip-del" data-del-kind="${ent.removable}" data-del-rule="${escapeHtml(ent.rule)}" title="Xóa vật phẩm này khỏi danh sách vứt">✕</button>`;
      return `
        <label class="dump-item-chip ${isChecked ? "active" : ""}">
          <input type="checkbox" class="dump-item-chk" value="${escapeHtml(ent.rule)}" ${isChecked ? "checked" : ""} />
          <span class="dump-chip-name">${ent.icon} ${escapeHtml(ent.label)}</span>
          ${delHtml}
        </label>
      `;
    }).join("");
  }
  const resetBtn = document.getElementById("btn-dump-items-reset");
  if (resetBtn) resetBtn.style.display = dumpHiddenPresets.size > 0 ? "" : "none";
  syncDumpItemFilterUI();
  updateDumpPickerSelectedInfo();
}

function updateDumpPickerSelectedInfo() {
  const el = document.getElementById("dump-picker-selected-info");
  if (!el) return;
  const tabPrefix = dumpPickerAccountId ? `slot:${dumpPickerAccountId}:${dumpPickerSource}:` : "";
  let inThisTab = 0;
  let totalSlots = 0;
  for (const r of dumpCheckedRules) {
    if (String(r).startsWith("slot:")) {
      totalSlots++;
      if (tabPrefix && String(r).startsWith(tabPrefix)) inThisTab++;
    }
  }
  el.textContent = `Đã chọn ${inThisTab} ô ở kho này (Tổng ${totalSlots} ô lẻ • ${dumpCheckedRules.size} mục vứt)`;
}

function setDumpPickerStatus(text = "", kind = "") {
  const el = document.getElementById("dump-picker-status");
  if (!el) return;
  el.textContent = text;
  el.className = "mastery-status-line" + (kind ? ` is-${kind}` : "");
}

function renderDumpPickerGrid() {
  const grid = document.getElementById("dump-picker-grid");
  if (!grid) return;
  if (!Array.isArray(dumpPickerSlots) || dumpPickerSlots.length === 0) {
    grid.innerHTML = `<div class="muted" style="grid-column:1/-1;text-align:center;padding:20px">Không có vật phẩm nào trong kho này.</div>`;
    updateDumpPickerSelectedInfo();
    return;
  }

  const acc = accountsById.get(dumpPickerAccountId);
  const username = acc?.username || "";

  grid.innerHTML = dumpPickerSlots.map((item, idx) => {
    if (!item) {
      return `<div class="inv-slot empty"><span class="inv-slot-idx">${idx + 1}</span></div>`;
    }
    const info = buildDumpSlotRule(dumpPickerAccountId, username, dumpPickerSource, idx, item);
    // CHỈ đánh dấu ĐÚNG ô vừa bấm chọn (từng ô riêng lẻ — không tự chọn các ô khác cùng loại!)
    const isPicked = dumpCheckedRules.has(info.rule);
    const dispOnly = String(item.displayName || info.itemId).trim();
    return `
      <div class="inv-slot ${isPicked ? "dp-picked" : ""}" data-dp-idx="${idx}" title="Ô #${idx + 1}: ${escapeHtml(dispOnly)} (${escapeHtml(info.itemId)}) ×${info.count} — Bấm để ${isPicked ? "bỏ chọn ô này" : "chọn vứt riêng ô này"}">
        <span class="inv-slot-idx">${idx + 1}</span>
        ${isPicked ? `<span class="dp-check-mark">✔</span>` : ""}
        <span class="inv-slot-icon">${getItemIcon(item)}</span>
        <span class="inv-slot-label">${escapeHtml(dispOnly)}</span>
        ${info.count > 1 ? `<span class="inv-slot-cnt">${info.count}</span>` : ""}
      </div>
    `;
  }).join("");
  updateDumpPickerSelectedInfo();
}

async function loadDumpPickerSource(src) {
  if (!dumpPickerAccountId) return;
  const targetAccId = dumpPickerAccountId;
  dumpPickerSource = src;

  document.querySelectorAll("#dump-picker-tabs [data-dp-src]").forEach(b => {
    const active = b.dataset.dpSrc === src;
    b.classList.toggle("active", active);
    b.classList.toggle("btn-primary", active);
    b.classList.toggle("btn-secondary", !active);
  });

  const grid = document.getElementById("dump-picker-grid");
  if (grid) grid.innerHTML = `<div class="muted" style="grid-column:1/-1;text-align:center;padding:20px">⏳ Đang tải kho đồ...</div>`;

  try {
    if (src === "inv") {
      if (dumpPickerPvOpened) {
        api(`/api/bots/${targetAccId}/pv/close`, "POST").catch(() => {});
        dumpPickerPvOpened = false;
      }
      setDumpPickerStatus("⏳ Đang đọc túi chính & Hotbar (36 ô)...", "busy");
      const res = await api(`/api/bots/${targetAccId}/inventory`, "GET");
      if (dumpPickerAccountId !== targetAccId || dumpPickerSource !== src) return;
      const mainSlots = Array.isArray(res?.inventory?.main) ? res.inventory.main : [];
      const hotbarSlots = Array.isArray(res?.inventory?.hotbar) ? res.inventory.hotbar : [];
      dumpPickerSlots = mainSlots.concat(hotbarSlots);
      const nonEmpty = dumpPickerSlots.filter(Boolean).length;
      setDumpPickerStatus(`✅ Túi chính + Hotbar (${nonEmpty}/36 ô có đồ) — bấm vào món muốn vứt để chọn (cúp/kiếm/pháo hoa trên Hotbar luôn được bảo vệ).`, "ok");
      renderDumpPickerGrid();
    } else {
      const pvNum = Number(src.replace("pv", "")) || 1;
      setDumpPickerStatus(`⏳ Đang gửi lệnh /pv ${pvNum} để mở kho...`, "busy");
      const res = await api(`/api/bots/${targetAccId}/pv/open`, "POST", { pvNumber: pvNum });
      if (dumpPickerAccountId !== targetAccId || dumpPickerSource !== src) return;
      dumpPickerPvOpened = true;
      dumpPickerSlots = Array.isArray(res?.pv?.slots) ? res.pv.slots : [];
      const nonEmpty = dumpPickerSlots.filter(Boolean).length;
      setDumpPickerStatus(`✅ Kho /pv ${pvNum} (${nonEmpty}/${dumpPickerSlots.length} ô có đồ) — bấm vào món muốn vứt để chọn.`, "ok");
      renderDumpPickerGrid();
    }
  } catch (err) {
    setDumpPickerStatus(`⚠ ${err.message}`, "err");
    if (grid) grid.innerHTML = `<div class="muted" style="grid-column:1/-1;text-align:center;padding:20px">${escapeHtml(err.message)}</div>`;
  }
}

function openDumpInventoryPicker(accountId = null) {
  const onlineAccs = accounts.filter(a => a.state?.running);
  if (onlineAccs.length === 0) {
    toast("Chưa có tài khoản nào đang Online để mở kho đồ!", "error");
    return;
  }

  let pickedAcc = onlineAccs.find(a => a.id === accountId)
    || onlineAccs.find(a => dumpSelectedIds.has(a.id))
    || onlineAccs[0];
  dumpPickerAccountId = pickedAcc.id;
  dumpPickerPvOpened = false;

  const sel = document.getElementById("dump-picker-account");
  if (sel) {
    sel.innerHTML = onlineAccs.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.username)}</option>`).join("");
    sel.value = pickedAcc.id;
  }
  const titleEl = document.getElementById("dump-picker-title");
  if (titleEl) titleEl.textContent = `🎒 Chọn vật phẩm vứt — ${pickedAcc.username}`;

  openModal("modal-dump-picker");
  loadDumpPickerSource("inv");
}

document.getElementById("btn-dump-open-inv-picker")?.addEventListener("click", () => {
  openDumpInventoryPicker(null);
});

document.getElementById("dump-picker-account")?.addEventListener("change", (e) => {
  const prevAccId = dumpPickerAccountId;
  if (prevAccId && dumpPickerPvOpened) {
    api(`/api/bots/${prevAccId}/pv/close`, "POST").catch(() => {});
    dumpPickerPvOpened = false;
  }
  dumpPickerAccountId = e.target.value;
  const acc = accountsById.get(dumpPickerAccountId);
  const titleEl = document.getElementById("dump-picker-title");
  if (titleEl && acc) titleEl.textContent = `🎒 Chọn vật phẩm vứt — ${acc.username}`;
  loadDumpPickerSource("inv");
});

document.getElementById("dump-picker-tabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-dp-src]");
  if (!btn) return;
  loadDumpPickerSource(btn.dataset.dpSrc);
});

document.getElementById("dump-picker-grid")?.addEventListener("click", (e) => {
  const slotEl = e.target.closest("[data-dp-idx]");
  if (!slotEl) return;
  const idx = Number(slotEl.dataset.dpIdx);
  const item = dumpPickerSlots[idx];
  if (!item || !dumpPickerAccountId) return;

  const acc = accountsById.get(dumpPickerAccountId);
  const info = buildDumpSlotRule(dumpPickerAccountId, acc?.username || "", dumpPickerSource, idx, item);
  const alreadyPicked = dumpCheckedRules.has(info.rule);
  if (alreadyPicked) {
    dumpCheckedRules.delete(info.rule);
    if (dumpPickedItemsMap.delete(info.rule)) saveDumpPickedItems();
  } else {
    // Tự động bỏ tích các preset gộp cả loại (Sugar / Bone / Phantom Membrane / Pumpkin Seeds) nếu đang tích,
    // để đảm bảo bot CHỈ vứt đúng từng ô riêng lẻ người dùng vừa chọn chứ không vứt cả kho cùng loại!
    let uncheckedPresets = 0;
    for (const p of DUMP_PRESET_ITEMS) {
      if (dumpCheckedRules.delete(p.rule)) uncheckedPresets++;
    }
    if (uncheckedPresets > 0) {
      toast("Đã chuyển sang vứt từng ô riêng lẻ (tự bỏ tích các món gộp mặc định để không vứt nhầm đồ cùng loại).", "info");
    }

    dumpPickedItemsMap.set(info.rule, info);
    saveDumpPickedItems();
    dumpCheckedRules.add(info.rule);
    dumpFilterMode = "selected";

    // Tự động tích đúng tài khoản & đúng kho (/pv hoặc túi chính) tương ứng với ô vừa chọn
    if (!dumpSelectedIds.has(dumpPickerAccountId)) {
      dumpSelectedIds.add(dumpPickerAccountId);
      renderDumpAccountList();
    }
    if (dumpPickerSource === "inv") {
      const mainChk = document.getElementById("dump-chk-main");
      if (mainChk) mainChk.checked = true;
    } else if (/^pv(\d+)$/i.test(dumpPickerSource)) {
      const pvNum = dumpPickerSource.replace(/^pv/i, "");
      const pvChk = document.querySelector(`#dump-pv-chips .dump-pv-chk[value="${pvNum}"]`);
      if (pvChk) {
        pvChk.checked = true;
        syncDumpPvChipsUI();
      }
    }
  }
  renderDumpPickerGrid();
  renderDumpItemChips();
});

document.getElementById("btn-dump-picker-clear-tab")?.addEventListener("click", () => {
  if (!dumpPickerAccountId) return;
  const prefix = `slot:${dumpPickerAccountId}:${dumpPickerSource}:`;
  let removed = 0;
  for (const key of Array.from(dumpPickedItemsMap.keys())) {
    if (key.startsWith(prefix)) {
      dumpPickedItemsMap.delete(key);
      dumpCheckedRules.delete(key);
      removed++;
    }
  }
  if (removed > 0) {
    saveDumpPickedItems();
    renderDumpPickerGrid();
    renderDumpItemChips();
    toast(`Đã bỏ chọn ${removed} ô trong kho hiện tại.`, "info");
  }
});

function syncDumpPvChipsUI() {
  document.querySelectorAll("#dump-pv-chips .dump-pv-chip").forEach(chip => {
    const chk = chip.querySelector(".dump-pv-chk");
    chip.classList.toggle("active", Boolean(chk && chk.checked));
  });
}

function syncDumpItemFilterUI() {
  document.getElementById("btn-dump-mode-all")?.classList.toggle("active", dumpFilterMode === "all");
  document.getElementById("btn-dump-mode-selected")?.classList.toggle("active", dumpFilterMode === "selected");
  document.getElementById("dump-item-chips")?.classList.toggle("dimmed", dumpFilterMode === "all");
  document.querySelectorAll("#dump-item-chips .dump-item-chip").forEach(chip => {
    const chk = chip.querySelector(".dump-item-chk");
    chip.classList.toggle("active", Boolean(chk && chk.checked));
  });
}

document.getElementById("dump-pv-chips")?.addEventListener("change", syncDumpPvChipsUI);
document.getElementById("btn-dump-pv-all")?.addEventListener("click", () => {
  document.querySelectorAll("#dump-pv-chips .dump-pv-chk").forEach(chk => { chk.checked = true; });
  syncDumpPvChipsUI();
});
document.getElementById("btn-dump-pv-none")?.addEventListener("click", () => {
  document.querySelectorAll("#dump-pv-chips .dump-pv-chk").forEach(chk => { chk.checked = false; });
  syncDumpPvChipsUI();
});

document.getElementById("btn-dump-mode-all")?.addEventListener("click", () => {
  dumpFilterMode = "all";
  syncDumpItemFilterUI();
});
document.getElementById("btn-dump-mode-selected")?.addEventListener("click", () => {
  dumpFilterMode = "selected";
  syncDumpItemFilterUI();
});
document.getElementById("btn-dump-items-all")?.addEventListener("click", () => {
  dumpFilterMode = "selected";
  getAllDumpItemEntries().forEach(e => dumpCheckedRules.add(e.rule));
  renderDumpItemChips();
});
document.getElementById("btn-dump-items-none")?.addEventListener("click", () => {
  dumpFilterMode = "selected";
  dumpCheckedRules.clear();
  renderDumpItemChips();
});
document.getElementById("btn-dump-items-clear")?.addEventListener("click", () => {
  dumpFilterMode = "selected";
  dumpPickedItemsMap.clear();
  saveDumpPickedItems();
  dumpCustomItems = [];
  saveDumpCustomItems();
  DUMP_PRESET_ITEMS.forEach(p => dumpHiddenPresets.add(p.rule));
  saveDumpHiddenPresets();
  dumpCheckedRules.clear();
  renderDumpItemChips();
  renderDumpPickerGrid();
  toast("Đã xóa toàn bộ danh sách vật phẩm cần vứt!", "info");
});
document.getElementById("btn-dump-items-reset")?.addEventListener("click", () => {
  dumpFilterMode = "selected";
  dumpHiddenPresets.clear();
  saveDumpHiddenPresets();
  DUMP_PRESET_ITEMS.forEach(p => dumpCheckedRules.add(p.rule));
  renderDumpItemChips();
  toast("Đã khôi phục 4 món gợi ý mặc định!", "success");
});

function addCustomDumpItemFromInput() {
  const inp = document.getElementById("dump-custom-item-input");
  if (!inp) return;
  const rawParts = inp.value.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
  if (rawParts.length === 0) return;
  let presetChanged = false;
  for (const part of rawParts) {
    const low = part.toLowerCase().replace(/^minecraft:/, "").replace(/\s+/g, "_");
    const matchedPreset = DUMP_PRESET_ITEMS.find(p => p.rule === low || p.label.toLowerCase() === part.toLowerCase());
    if (matchedPreset) {
      if (dumpHiddenPresets.delete(matchedPreset.rule)) presetChanged = true;
      dumpCheckedRules.add(matchedPreset.rule);
      continue;
    }
    if (!dumpCustomItems.includes(part)) {
      dumpCustomItems.unshift(part);
    }
    dumpCheckedRules.add(part);
  }
  if (presetChanged) saveDumpHiddenPresets();
  saveDumpCustomItems();
  inp.value = "";
  dumpFilterMode = "selected";
  renderDumpItemChips();
}

document.getElementById("btn-dump-add-custom")?.addEventListener("click", addCustomDumpItemFromInput);
document.getElementById("dump-custom-item-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addCustomDumpItemFromInput();
  }
});

document.getElementById("dump-item-chips")?.addEventListener("click", (e) => {
  const delBtn = e.target.closest("[data-del-rule]");
  if (!delBtn) return;
  e.preventDefault();
  e.stopPropagation();
  const kind = delBtn.dataset.delKind;
  const rule = delBtn.dataset.delRule;
  if (kind === "custom") {
    dumpCustomItems = dumpCustomItems.filter(x => x !== rule);
    saveDumpCustomItems();
  } else if (kind === "picked") {
    dumpPickedItemsMap.delete(rule);
    saveDumpPickedItems();
  } else if (kind === "preset") {
    dumpHiddenPresets.add(rule);
    saveDumpHiddenPresets();
  }
  dumpCheckedRules.delete(rule);
  renderDumpItemChips();
  renderDumpPickerGrid();
});

document.getElementById("dump-item-chips")?.addEventListener("change", (e) => {
  if (e.target.classList.contains("dump-item-chk")) {
    const val = e.target.value;
    if (e.target.checked) dumpCheckedRules.add(val);
    else dumpCheckedRules.delete(val);
    dumpFilterMode = "selected";
    syncDumpItemFilterUI();
  }
});
renderDumpItemChips();

document.getElementById("btn-dump-start")?.addEventListener("click", async () => {
  const ids = Array.from(dumpSelectedIds);
  if (ids.length === 0) {
    toast("Hãy chọn ít nhất 1 tài khoản đang Online để Gom đồ!", "error");
    return;
  }

  const pvList = Array.from(document.querySelectorAll("#dump-pv-chips .dump-pv-chk:checked"))
    .map(chk => Number(chk.value))
    .filter(n => Number.isInteger(n) && n >= 1);
  const dumpMain = document.getElementById("dump-chk-main").checked;

  if (pvList.length === 0 && !dumpMain) {
    toast("Hãy tích chọn ít nhất 1 kho /pv hoặc mục Vứt túi chính!", "error");
    return;
  }

  const filterItems = dumpFilterMode === "selected"
    ? Array.from(document.querySelectorAll("#dump-item-chips .dump-item-chk:checked")).map(chk => chk.value)
    : [];

  if (dumpFilterMode === "selected" && filterItems.length === 0) {
    toast("Bạn đang ở chế độ Chỉ vứt món đã chọn — hãy tích chọn hoặc nhập thêm ít nhất 1 món cần vứt!", "error");
    return;
  }

  const payload = {
    ids,
    x: Number(document.getElementById("dump-x").value) || 5039,
    y: Number(document.getElementById("dump-y").value) || 50,
    z: Number(document.getElementById("dump-z").value) || 4970,
    pvList,
    filterItems,
    direction: document.getElementById("dump-direction").value || "north",
    dumpMain,
    returnToWork: document.getElementById("dump-chk-return").checked
  };

  try {
    const res = await api("/api/bots/bulk/dump/start", "POST", payload);
    if (res.startedCount > 0) {
      toast(`Đã bắt đầu Gom đồ cho ${res.startedCount} tài khoản (${res.startedUsers.join(", ")})!`, "success");
      closeModal("modal-dump");
    } else {
      const reason = res.skipped?.[0]?.reason || "Không có tài khoản nào sẵn sàng";
      toast(`Không khởi chạy được: ${reason}`, "error");
    }
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("btn-dump-stop-all")?.addEventListener("click", async () => {
  try {
    const res = await api("/api/bots/bulk/dump/stop", "POST", {});
    toast(res.count > 0 ? `Đã dừng Gom đồ cho ${res.count} tài khoản.` : "Không có tài khoản nào đang Gom đồ.", "info");
  } catch (err) {
    toast(err.message, "error");
  }
});

// ==================== GUILD MISSION HUB (Ô 13, 14, 15 + TÍCH HỢP ENCHANT/REFORGE) ====================
function switchMissionSubtab(subName) {
  document.querySelectorAll("#mission-subtabs .mission-subtab").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.msub === subName);
  });
  document.querySelectorAll("#tab-missions .mission-subpanel").forEach(panel => {
    panel.classList.toggle("active", panel.id === `msub-${subName}`);
  });
}

document.querySelectorAll("#mission-subtabs .mission-subtab").forEach(btn => {
  btn.addEventListener("click", () => switchMissionSubtab(btn.dataset.msub));
});

function getMissionTypeBadge(type, label) {
  const icons = { enchant: "✨", reforge: "🔨", mine: "⛏", combat: "⚔", afk: "⏱", unknown: "❔" };
  return `${icons[type] || "🎯"} ${label || "Chưa rõ"}`;
}

function formatCountdownMs(targetTs) {
  if (!targetTs) return "";
  const remSec = Math.max(0, Math.ceil((targetTs - Date.now()) / 1000));
  const m = String(Math.floor(remSec / 60)).padStart(2, "0");
  const s = String(remSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function renderMissionMultiAccountList() {
  const listEl = document.getElementById("mis-multi-acc-list");
  const cntEl = document.getElementById("mis-multi-count");
  if (!listEl) return;

  const validIds = new Set(accounts.map(a => a.id));
  for (const id of Array.from(missionSelectedIds)) {
    if (!validIds.has(id)) missionSelectedIds.delete(id);
  }
  if (cntEl) cntEl.textContent = String(missionSelectedIds.size);

  if (accounts.length === 0) {
    listEl.innerHTML = `<div class="muted" style="padding:10px;text-align:center">Chưa có tài khoản nào.</div>`;
    return;
  }

  const sorted = [...accounts].sort((a, b) => Number(Boolean(b.state?.running)) - Number(Boolean(a.state?.running)));
  listEl.innerHTML = sorted.map(acc => {
    const st = acc.state || {};
    const mis = st.mission || {};
    const isOnline = Boolean(st.running);
    const checked = missionSelectedIds.has(acc.id) ? "checked" : "";
    let badgeText = isOnline ? "Online" : "Offline";
    let badgeCls = isOnline ? "st-mining" : "st-stopped";
    if (mis.active) {
      if (mis.phase === "waiting_recheck" && mis.nextRecheckAt) {
        badgeText = `⏳ Check lại ${formatCountdownMs(mis.nextRecheckAt)}`;
        badgeCls = "st-warping";
      } else if (mis.activeSlot1Based) {
        badgeText = `▶ Đang làm Ô ${mis.activeSlot1Based}`;
        badgeCls = "st-warping";
      } else {
        badgeText = `▶ ${mis.phase || "đang chạy"}`;
        badgeCls = "st-warping";
      }
    } else if (mis.phase === "done") {
      badgeText = "✅ Xong";
      badgeCls = "st-mining";
    }
    return `
      <label class="dump-acc-item ${isOnline ? "" : "is-offline"}">
        <input type="checkbox" class="mis-acc-chk" data-mis-id="${escapeHtml(acc.id)}" ${checked} ${isOnline ? "" : "disabled"} />
        <div class="dump-acc-info">
          <div class="dump-acc-name">${escapeHtml(acc.username)}</div>
          <div class="dump-acc-sub">${escapeHtml(st.statusText || "Đã dừng")}</div>
        </div>
        <span class="status-badge ${badgeCls}" style="font-size:10.5px">${escapeHtml(badgeText)}</span>
      </label>
    `;
  }).join("");
}

function renderMissionPanel() {
  renderMissionMultiAccountList();
  const liveBox = document.getElementById("mis-live-box");
  const grid = document.getElementById("mis-cards-grid");
  const accId = document.getElementById("mis-account")?.value;
  const acc = accounts.find(a => a.id === accId);
  const mis = acc?.state?.mission;

  if (liveBox) {
    const activeCount = accounts.filter(a => a.state?.mission?.active).length;
    if (!mis || (!mis.active && !mis.message)) {
      liveBox.className = "craft-live-bar";
      liveBox.innerHTML = activeCount > 0
        ? `<div class="craft-live-top"><div><strong>[Đa tài khoản]</strong> <span>Đang có <strong>${activeCount}</strong> tài khoản tự động chạy Guild Mission (tự check lại mỗi 5 phút).</span></div><span class="status-badge st-warping">▶ ${activeCount} acc đang chạy</span></div>`
        : `<span class="muted">Chọn 1 hoặc nhiều tài khoản Online bên dưới → bấm <strong>Quét NPC (10, 200, 8)</strong> hoặc <strong>Chạy lần lượt 13→15</strong>.</span>`;
    } else {
      const cls = mis.active ? "running" : (mis.phase === "done" ? "done" : (mis.phase === "error" ? "error" : ""));
      const recheckCd = mis.phase === "waiting_recheck" && mis.nextRecheckAt ? formatCountdownMs(mis.nextRecheckAt) : "";
      const badgeTxt = recheckCd
        ? `⏳ Check lại sau ${recheckCd}`
        : (mis.activeSlot1Based ? `Đang làm Ô ${mis.activeSlot1Based}` : (mis.phase || "idle"));
      liveBox.className = `craft-live-bar ${cls}`;
      liveBox.innerHTML = `
        <div class="craft-live-top">
          <div>
            <strong>[${escapeHtml(acc.username)}]</strong>
            <span>${escapeHtml(mis.message || "Sẵn sàng")}</span>
            ${activeCount > 1 ? `<span class="muted" style="margin-left:8px">(Tổng ${activeCount} acc đang chạy NV)</span>` : ""}
          </div>
          <span class="status-badge ${mis.active ? "st-warping" : (mis.phase === "done" ? "st-mining" : "st-stopped")}">
            ${escapeHtml(badgeTxt)}
          </span>
        </div>
      `;
    }
  }

  if (!grid) return;
  const slots = [13, 14, 15];
  const savedMissions = Array.isArray(mis?.missions) ? mis.missions : [];

  grid.innerHTML = slots.map(slotNum => {
    const m = savedMissions.find(x => x.slot1Based === slotNum) || null;
    const isRunning = Boolean(mis?.active && mis?.activeSlot1Based === slotNum);
    const isDone = Boolean(m && (m.completed || m.status === "done"));
    const cardCls = isRunning ? "is-running" : (isDone ? "is-done" : "");
    const statusBadge = isRunning
      ? `<span class="status-badge st-warping">⏳ Đang làm</span>`
      : (isDone
        ? `<span class="status-badge st-mining">✓ Hoàn thành</span>`
        : (!m || m.empty
          ? `<span class="status-badge st-stopped">Chưa quét</span>`
          : `<span class="status-badge st-stopped">Đang chờ</span>`));

    const ovVal = missionOverrides[String(slotNum)] || "auto";
    const pct = m ? (m.completed ? 100 : (m.percent || 0)) : 0;
    const progText = m && m.target > 0 ? `${m.current.toLocaleString("vi-VN")} / ${m.target.toLocaleString("vi-VN")}` : (isDone ? "Xong" : "--");
    const loreHtml = m && Array.isArray(m.lore) && m.lore.length > 0
      ? m.lore.map(l => `<div>${escapeHtml(l)}</div>`).join("")
      : `<div class="muted">Bấm "Quét NPC (10, 200, 8)" để tải nội dung nhiệm vụ ô ${slotNum} (bảng 9×3).</div>`;

    return `
      <div class="mission-card ${cardCls}" data-mis-slot="${slotNum}">
        <div class="mission-card-head">
          <span class="mission-slot-tag">Ô ${slotNum} (9×3)</span>
          ${statusBadge}
        </div>
        <div class="mission-card-title">${escapeHtml(m ? m.title : `Nhiệm vụ Ô ${slotNum}`)}</div>
        <div class="acc-prog-row">
          <span class="mini-pill xp">${escapeHtml(m ? getMissionTypeBadge(m.type, m.typeLabel) : "🎯 Chưa nhận diện")}</span>
          ${(ovVal === "afk" || (ovVal === "auto" && m && m.type === "afk")) ? `<span class="mini-pill pres" title="Ưu tiên làm các nhiệm vụ khác trước, nhiệm vụ Online luôn làm cuối cùng">⏳ Làm cuối cùng</span>` : ""}
          ${m && m.claimable ? `<span class="mini-pill afk-gift">🎁 Có thể nhận thưởng</span>` : ""}
        </div>
        <div class="mission-prog-wrap">
          <div class="mission-prog-head">
            <span>Tiến độ</span>
            <span>${escapeHtml(progText)} (${pct}%)</span>
          </div>
          <div class="xp-bar"><div class="xp-bar-fill" style="width:${pct}%"></div></div>
        </div>
        <div class="mission-card-lore">${loreHtml}</div>
        <div class="mission-override-row">
          <label>Cách làm:</label>
          <select class="mis-override-sel" data-slot="${slotNum}">
            <option value="auto" ${ovVal === "auto" ? "selected" : ""}>🤖 Tự động nhận diện</option>
            <option value="enchant" ${ovVal === "enchant" ? "selected" : ""}>✨ Auto Enchant</option>
            <option value="reforge" ${ovVal === "reforge" ? "selected" : ""}>🔨 Auto Reforge</option>
            <option value="mine" ${ovVal === "mine" ? "selected" : ""}>⛏ Đào mỏ</option>
            <option value="combat" ${ovVal === "combat" ? "selected" : ""}>⚔ Đánh quái</option>
            <option value="afk" ${ovVal === "afk" ? "selected" : ""}>⏱ Nhiệm vụ Online (làm cuối)</option>
            <option value="skip" ${ovVal === "skip" ? "selected" : ""}>⏭ Bỏ qua ô này</option>
          </select>
        </div>
      </div>
    `;
  }).join("");
}

function buildMissionPayload() {
  return {
    npcStandPos: {
      x: Number(document.getElementById("mis-nx").value) || 10,
      y: Number(document.getElementById("mis-ny").value) || 200,
      z: Number(document.getElementById("mis-nz").value) || 8
    },
    npcDirection: document.getElementById("mis-dir").value || "east",
    slots1Based: [13, 14, 15],
    onlineMode: document.getElementById("mis-online-mode")?.value || "afk",
    mineMapId: document.getElementById("mis-mine-map").value || "3",
    combatMapId: document.getElementById("mis-combat-map").value || "map1_halloween",
    checkIntervalSec: Math.max(15, Number(document.getElementById("mis-check-sec").value) || 45),
    maxMinutesPerMission: Math.max(2, Number(document.getElementById("mis-max-min").value) || 20),
    autoRecheck: document.getElementById("mis-auto-recheck") ? document.getElementById("mis-auto-recheck").checked : true,
    recheckMinutes: Math.max(1, Number(document.getElementById("mis-recheck-min")?.value) || 5),
    overrides: { ...missionOverrides },
    // Tự động đính kèm cấu hình bàn Enchant & Anvil Reforge đang cài trong mục Nhiệm vụ!
    enchantConfig: {
      itemCategory: document.getElementById("enc-category")?.value || "Sword",
      sourceSlot: document.getElementById("enc-item-slot")?.value || "",
      standPos: {
        x: Number(document.getElementById("enc-sx")?.value) || 109,
        y: Number(document.getElementById("enc-sy")?.value) || 200,
        z: Number(document.getElementById("enc-sz")?.value) || 55
      },
      tablePos: {
        x: Number(document.getElementById("enc-tx")?.value) || 109,
        y: Number(document.getElementById("enc-ty")?.value) || 200,
        z: Number(document.getElementById("enc-tz")?.value) || 57
      },
      warpSlot: Number(document.getElementById("enc-warpSlot")?.value) || 10,
      autoWarp: Boolean(document.getElementById("enc-autoWarp")?.checked),
      itemSlot1Based: Number(document.getElementById("enc-itemSlotNum")?.value) || 23,
      actionSlot1Based: Number(document.getElementById("enc-actionSlotNum")?.value) || 41,
      rollDelayMs: Number(document.getElementById("enc-delay")?.value) || 650
    },
    reforgeConfig: {
      itemCategory: document.getElementById("rf-category")?.value || "Sword",
      sourceSlot: document.getElementById("rf-item-slot")?.value || "",
      standPos: {
        x: Number(document.getElementById("rf-sx")?.value) || 22,
        y: Number(document.getElementById("rf-sy")?.value) || 65,
        z: Number(document.getElementById("rf-sz")?.value) || 31
      },
      tablePos: {
        x: Number(document.getElementById("rf-tx")?.value) || 22,
        y: Number(document.getElementById("rf-ty")?.value) || 65,
        z: Number(document.getElementById("rf-tz")?.value) || 33
      },
      warpSlot: Number(document.getElementById("rf-warpSlot")?.value) || 11,
      autoWarp: document.getElementById("rf-autoWarp") ? document.getElementById("rf-autoWarp").checked : true,
      itemSlot1Based: Number(document.getElementById("rf-itemSlotNum")?.value) || 23,
      actionSlot1Based: Number(document.getElementById("rf-actionSlotNum")?.value) || 41,
      rollDelayMs: Number(document.getElementById("rf-delay")?.value) || 650
    }
  };
}

document.getElementById("mis-account")?.addEventListener("change", renderMissionPanel);
document.getElementById("mis-cards-grid")?.addEventListener("change", (e) => {
  if (e.target.classList.contains("mis-override-sel")) {
    missionOverrides[String(e.target.dataset.slot)] = e.target.value;
    renderMissionPanel();
  }
});

document.getElementById("btn-mis-scan")?.addEventListener("click", async () => {
  const accId = document.getElementById("mis-account")?.value;
  if (!accId) { toast("Chưa chọn tài khoản!", "error"); return; }
  toast("Đang đi tới (10, 200, 8) bấm NPC Guild Mission hướng East để đọc ô 13–15...", "info");
  try {
    const res = await api(`/api/bots/${accId}/mission/scan`, "POST", buildMissionPayload());
    toast(`Đã nhận diện xong ${(res.missions || []).filter(m => !m.empty).length}/3 nhiệm vụ Guild!`, "success");
    renderMissionPanel();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("mis-multi-acc-list")?.addEventListener("change", (e) => {
  if (e.target.classList.contains("mis-acc-chk")) {
    const id = e.target.dataset.misId;
    if (e.target.checked) missionSelectedIds.add(id);
    else missionSelectedIds.delete(id);
    const cntEl = document.getElementById("mis-multi-count");
    if (cntEl) cntEl.textContent = String(missionSelectedIds.size);
  }
});

document.getElementById("btn-mis-select-all")?.addEventListener("click", () => {
  accounts.forEach(a => {
    if (a.state?.running) missionSelectedIds.add(a.id);
  });
  renderMissionMultiAccountList();
});

document.getElementById("btn-mis-select-none")?.addEventListener("click", () => {
  missionSelectedIds.clear();
  renderMissionMultiAccountList();
});

document.getElementById("btn-mis-start")?.addEventListener("click", async () => {
  const payload = buildMissionPayload();
  const multiIds = Array.from(missionSelectedIds);
  if (multiIds.length > 0) {
    try {
      const res = await api("/api/bots/bulk/mission/start", "POST", { ids: multiIds, ...payload });
      const skipNote = res.skipped && res.skipped.length > 0 ? ` (bỏ qua ${res.skipped.length} acc)` : "";
      toast(`Đã bắt đầu Nhiệm vụ Guild cho ${res.startedCount} tài khoản${skipNote}!${payload.autoRecheck ? ` (Tự check lại mỗi ${payload.recheckMinutes}p)` : ""}`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
    return;
  }

  const accId = document.getElementById("mis-account")?.value;
  if (!accId) { toast("Chưa chọn tài khoản nào!", "error"); return; }
  try {
    await api(`/api/bots/${accId}/mission/start`, "POST", payload);
    toast(`Đã bắt đầu chuỗi Nhiệm vụ Guild Ô 13 → 14 → 15!${payload.autoRecheck ? ` (Tự check lại mỗi ${payload.recheckMinutes}p)` : ""}`, "success");
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("btn-mis-stop")?.addEventListener("click", async () => {
  const multiIds = Array.from(missionSelectedIds);
  if (multiIds.length > 0) {
    try {
      const res = await api("/api/bots/bulk/mission/stop", "POST", { ids: multiIds });
      toast(`Đã gửi lệnh dừng Nhiệm vụ Guild cho ${res.count} tài khoản.`, "info");
    } catch (err) {
      toast(err.message, "error");
    }
    return;
  }
  const accId = document.getElementById("mis-account")?.value;
  if (!accId) return;
  try {
    await api(`/api/bots/${accId}/mission/stop`, "POST");
    toast("Đã gửi lệnh dừng Nhiệm vụ Guild.", "info");
  } catch (err) {
    toast(err.message, "error");
  }
});

// ==================== WEB ACCOUNT AUTH MODAL & BOOTSTRAP ====================
let authModalMode = "login"; // "login" | "register"
let authServerModeDraft = getServerMode();

function setAuthServerModeUI(mode) {
  authServerModeDraft = mode === "local" ? "local" : "current";
  document.getElementById("btn-srv-current")?.classList.toggle("active", authServerModeDraft === "current");
  document.getElementById("btn-srv-local")?.classList.toggle("active", authServerModeDraft === "local");
  const urlGroup = document.getElementById("auth-local-url-group");
  const urlInp = document.getElementById("auth-local-url");
  if (urlGroup) urlGroup.style.display = authServerModeDraft === "local" ? "flex" : "none";
  if (urlInp && !urlInp.value.trim()) urlInp.value = getLocalServerDisplayInput();
  if (authServerModeDraft === "local") {
    fetchOnlineLocalHosts(false);
  }
}

async function fetchOnlineLocalHosts(autoFillFirst = true) {
  const listEl = document.getElementById("auth-local-hosts-list");
  const urlInp = document.getElementById("auth-local-url");
  const stEl = document.getElementById("auth-status");
  try {
    const res = await fetch("/api/local-host/list");
    const data = await res.json();
    const hosts = Array.isArray(data?.hosts) ? data.hosts : [];
    const selfLan = Array.isArray(data?.selfLanIps) ? data.selfLanIps : [];

    if (hosts.length > 0) {
      if (listEl) {
        listEl.style.display = "flex";
        listEl.innerHTML = hosts.map(h => {
          const ipLabel = h.lanIp || h.hostName || "PC";
          return `<span class="auth-user-chip active" data-pick-host-ip="${escapeHtml(ipLabel)}" data-pick-host-url="${escapeHtml(h.publicUrl)}" title="Bấm để chọn máy chủ Local này (dùng được cả 4G/5G)">💻 ${escapeHtml(h.hostName || "PC")} • ${escapeHtml(ipLabel)} 🟢</span>`;
        }).join("");
      }
      if (autoFillFirst && urlInp) {
        const first = hosts[0];
        urlInp.value = first.lanIp || first.hostName || first.publicUrl;
        saveServerConfig("local", first.publicUrl, urlInp.value);
        if (stEl) {
          stEl.innerHTML = `<span style="color:#34d399">✅ Đã lấy IP Local: ${escapeHtml(urlInp.value)} (sẵn sàng dùng trên cả 4G/5G không cần chung Wi-Fi!)</span>`;
        }
      }
      return;
    }

    // Nếu trên Render chưa thấy máy PC đồng bộ -> thử hỏi thẳng http://localhost:3456 trên chính PC này để tự bắt cặp 1 chạm!
    if (isBrowserOnRemoteHttps() && hosts.length === 0) {
      try {
        const localRes = await fetch("http://localhost:3456/api/local-host/self");
        if (localRes.ok) {
          const localInfo = await localRes.json();
          if (localInfo && localInfo.ok) {
            // Tự động gửi link Render hiện tại cho máy Local PC lưu vào local-sync.json & đồng bộ lên Render luôn!
            fetch("http://localhost:3456/api/local-host/set-render-url", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ renderUrl: location.origin })
            }).catch(() => {});

            const chosenUrl = localInfo.publicUrl || "http://localhost:3456";
            const ipLabel = localInfo.lanIp || localInfo.hostName || "localhost";
            if (localInfo.publicUrl) {
              // Đăng ký ngay lên Render để điện thoại dùng được lập tức
              fetch("/api/local-host/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(localInfo)
              }).catch(() => {});
            }
            if (listEl) {
              listEl.style.display = "flex";
              listEl.innerHTML = `<span class="auth-user-chip active" data-pick-host-ip="${escapeHtml(ipLabel)}" data-pick-host-url="${escapeHtml(chosenUrl)}">💻 ${escapeHtml(localInfo.hostName || "PC")} • ${escapeHtml(ipLabel)} 🟢</span>`;
            }
            if (autoFillFirst && urlInp) {
              urlInp.value = ipLabel;
              saveServerConfig("local", chosenUrl, ipLabel);
              if (stEl) {
                stEl.innerHTML = `<span style="color:#34d399">✅ Đã tự động kết nối PC Local (${escapeHtml(ipLabel)}) &amp; đồng bộ lên web cho điện thoại 4G/5G!</span>`;
              }
            }
            return;
          }
        }
      } catch {}
    }

    if (!isBrowserOnRemoteHttps() && selfLan.length > 0) {
      if (listEl) {
        listEl.style.display = "flex";
        listEl.innerHTML = `<span class="auth-user-chip" data-pick-host-ip="http://${escapeHtml(selfLan[0])}:${data.selfPort || 3456}">💻 IP máy này: ${escapeHtml(selfLan[0])}:${data.selfPort || 3456}</span>`;
      }
      if (autoFillFirst && urlInp) {
        urlInp.value = `http://${selfLan[0]}:${data.selfPort || 3456}`;
      }
      return;
    }

    if (listEl) {
      listEl.style.display = "none";
      listEl.innerHTML = "";
    }
    if (autoFillFirst && stEl) {
      stEl.innerHTML = `<span style="color:#fbbf24">⚠ Chưa thấy PC Local nào bật đồng bộ! Hãy chạy install-autostart.bat trên máy tính.</span>`;
    }
  } catch (e) {
    if (autoFillFirst && stEl) {
      stEl.innerHTML = `<span style="color:#f87171">Không lấy được danh sách IP Local: ${escapeHtml(e.message)}</span>`;
    }
  }
}

function renderSavedUserChips() {
  const box = document.getElementById("auth-saved-users");
  if (!box) return;
  const users = getSavedUsernames();
  if (users.length === 0 || authModalMode === "register") {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  const curVal = String(document.getElementById("auth-username")?.value || "").trim().toLowerCase();
  box.style.display = "flex";
  box.innerHTML = users.map(u => {
    const active = u.toLowerCase() === curVal ? "active" : "";
    const hasVault = Boolean(getUserVaultBackup(u));
    return `
      <span class="auth-user-chip ${active}" data-pick-user="${escapeHtml(u)}" title="${hasVault ? "Đã lưu tên & bản sao lưu dữ liệu trên trình duyệt" : "Chọn nhanh tên tài khoản"}">
        <span>👤 ${escapeHtml(u)}</span>
        <button type="button" class="auth-user-chip-del" data-del-user="${escapeHtml(u)}" title="Xóa khỏi danh sách gợi nhớ">✕</button>
      </span>
    `;
  }).join("");
}

function setAuthModalMode(mode) {
  authModalMode = mode === "register" ? "register" : "login";
  const tabLogin = document.getElementById("auth-tab-login");
  const tabReg = document.getElementById("auth-tab-register");
  const pass2Group = document.getElementById("auth-password2-group");
  const passInp = document.getElementById("auth-password");
  const submitBtn = document.getElementById("btn-auth-submit");
  const stEl = document.getElementById("auth-status");

  tabLogin?.classList.toggle("active", authModalMode === "login");
  tabReg?.classList.toggle("active", authModalMode === "register");
  if (pass2Group) pass2Group.style.display = authModalMode === "register" ? "flex" : "none";
  if (passInp) passInp.autocomplete = authModalMode === "register" ? "new-password" : "current-password";
  if (submitBtn) {
    submitBtn.textContent = authModalMode === "register" ? "✨ Tạo tài khoản & Đăng nhập" : "🔑 Đăng nhập";
  }
  if (stEl) stEl.textContent = "";
  renderSavedUserChips();
}

function showAuthFormView(mode = "login", noticeText = "") {
  const formView = document.getElementById("form-auth");
  const profView = document.getElementById("auth-profile-view");
  const backBtn = document.getElementById("btn-auth-back-profile");
  const titleEl = document.getElementById("modal-auth-title");
  const remInp = document.getElementById("auth-remember");
  const userInp = document.getElementById("auth-username");
  const passInp = document.getElementById("auth-password");
  const pass2Inp = document.getElementById("auth-password2");
  const localUrlInp = document.getElementById("auth-local-url");
  const stEl = document.getElementById("auth-status");

  if (formView) formView.style.display = "flex";
  if (profView) profView.style.display = "none";
  if (backBtn) backBtn.style.display = currentUser ? "inline-flex" : "none";
  if (titleEl) titleEl.textContent = currentUser ? "🔄 Đổi tài khoản / Máy chủ" : "🔐 Đăng nhập Tài khoản Web";
  if (remInp) remInp.checked = isAuthRememberEnabled();
  if (localUrlInp) localUrlInp.value = getLocalServerDisplayInput();
  setAuthServerModeUI(getServerMode());

  // Tự động điền sẵn tên tài khoản Web đã lưu -> vào lại chỉ cần nhập mật khẩu!
  const savedName = getLastSavedUsername();
  if (userInp && mode !== "register") {
    userInp.value = savedName || userInp.value || "";
  } else if (userInp && mode === "register") {
    userInp.value = "";
  }
  if (passInp) passInp.value = "";
  if (pass2Inp) pass2Inp.value = "";

  setAuthModalMode(mode);
  if (stEl && noticeText) {
    stEl.innerHTML = `<span style="color:#fbbf24">${escapeHtml(noticeText)}</span>`;
  }
  setTimeout(() => {
    if (mode !== "register" && userInp && userInp.value.trim()) {
      passInp?.focus();
    } else {
      userInp?.focus();
    }
  }, 80);
}

function showAuthProfileView() {
  const formView = document.getElementById("form-auth");
  const profView = document.getElementById("auth-profile-view");
  const titleEl = document.getElementById("modal-auth-title");
  const avatarEl = document.getElementById("auth-profile-avatar");
  const nameEl = document.getElementById("auth-profile-username");
  const srvEl = document.getElementById("auth-profile-server");
  const cntEl = document.getElementById("auth-profile-acc-count");

  if (formView) formView.style.display = "none";
  if (profView) profView.style.display = "flex";
  if (titleEl) titleEl.textContent = "👤 Tài khoản Web đang dùng";
  if (avatarEl && currentUser) avatarEl.textContent = (currentUser.username || "U").slice(0, 1).toUpperCase();
  if (nameEl && currentUser) nameEl.textContent = `@${currentUser.username}`;
  if (srvEl) {
    const mode = getServerMode();
    srvEl.textContent = mode === "local"
      ? `💻 Máy chủ Local: ${getLocalServerDisplayInput()} • Đồng bộ chung dữ liệu với Server Web`
      : (isRunningOnLocalServer() ? "💻 Máy chủ Local PC • Đồng bộ chung dữ liệu với Server Web" : "🌐 Server hiện tại • Đồng bộ chung dữ liệu với Local PC");
  }
  if (cntEl) cntEl.textContent = String(accounts.length);
}

function openAuthModal(forceMode = null, noticeText = "") {
  if (currentUser && !forceMode) {
    showAuthProfileView();
  } else {
    showAuthFormView(forceMode || "login", noticeText);
  }
  openModal("modal-auth");
}

document.getElementById("ws-status")?.addEventListener("click", () => openAuthModal());
document.getElementById("btn-banner-login")?.addEventListener("click", () => openAuthModal("login"));
document.getElementById("auth-tab-login")?.addEventListener("click", () => setAuthModalMode("login"));
document.getElementById("auth-tab-register")?.addEventListener("click", () => setAuthModalMode("register"));
document.getElementById("btn-srv-current")?.addEventListener("click", () => setAuthServerModeUI("current"));
document.getElementById("btn-srv-local")?.addEventListener("click", () => setAuthServerModeUI("local"));
document.getElementById("btn-fetch-local-ip")?.addEventListener("click", () => fetchOnlineLocalHosts(true));
document.getElementById("auth-local-hosts-list")?.addEventListener("click", (e) => {
  const chip = e.target.closest("[data-pick-host-ip]");
  if (!chip) return;
  const ip = chip.dataset.pickHostIp || "";
  const url = chip.dataset.pickHostUrl || ip;
  const urlInp = document.getElementById("auth-local-url");
  if (urlInp) urlInp.value = ip;
  if (url) saveServerConfig("local", url, ip);
  const stEl = document.getElementById("auth-status");
  if (stEl) stEl.innerHTML = `<span style="color:#34d399">✅ Đã chọn máy chủ Local: ${escapeHtml(ip)}</span>`;
});
document.getElementById("btn-auth-switch")?.addEventListener("click", () => {
  if (currentUser && currentUser.username && getAuthToken()) {
    api("/api/backup", "GET", null, { skipAuthRedirect: true })
      .then((res) => { if (res && res.backup) saveUserVaultBackup(currentUser.username, res.backup); })
      .catch(() => {});
  }
  showAuthFormView("login");
});
document.getElementById("btn-auth-back-profile")?.addEventListener("click", () => showAuthProfileView());

document.getElementById("auth-saved-users")?.addEventListener("click", (e) => {
  const delBtn = e.target.closest("[data-del-user]");
  if (delBtn) {
    e.stopPropagation();
    removeSavedUsername(delBtn.dataset.delUser);
    renderSavedUserChips();
    return;
  }
  const chip = e.target.closest("[data-pick-user]");
  if (chip) {
    const picked = chip.dataset.pickUser;
    const uInp = document.getElementById("auth-username");
    const pInp = document.getElementById("auth-password");
    if (uInp) uInp.value = picked;
    renderSavedUserChips();
    if (pInp) {
      pInp.value = "";
      pInp.focus();
    }
  }
});

document.getElementById("btn-auth-logout")?.addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", "POST", null, { skipAuthRedirect: true });
  } catch {}
  currentUser = null;
  clearAuthSession();
  resetClientWorkspace();
  setWsPill(false);
  showAuthFormView("login", "Đã đăng xuất — tên tài khoản vẫn được lưu sẵn, chỉ cần nhập mật khẩu để vào lại.");
  toast("Đã đăng xuất tài khoản Web!", "info");
});

document.getElementById("form-auth")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = String(document.getElementById("auth-username")?.value || "").trim();
  const password = String(document.getElementById("auth-password")?.value || "");
  const password2 = String(document.getElementById("auth-password2")?.value || "");
  const remember = document.getElementById("auth-remember") ? document.getElementById("auth-remember").checked : false;
  const localRawInput = String(document.getElementById("auth-local-url")?.value || "").trim();
  const stEl = document.getElementById("auth-status");
  const submitBtn = document.getElementById("btn-auth-submit");

  if (!username || !password) {
    if (stEl) stEl.innerHTML = `<span style="color:#f87171">Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu!</span>`;
    return;
  }
  if (authModalMode === "register" && password !== password2) {
    if (stEl) stEl.innerHTML = `<span style="color:#f87171">Mật khẩu nhập lại không khớp!</span>`;
    return;
  }

  if (submitBtn) submitBtn.disabled = true;

  try {
    // Nếu đang chọn Máy chủ Local (PC) -> tự giải mã IP Local (vd 192.168.1.10) qua Render sang link Tunnel 4G/5G!
    if (authServerModeDraft === "local") {
      if (stEl) stEl.innerHTML = `<span style="color:#38bdf8">📡 Đang tìm máy chủ Local (${escapeHtml(localRawInput || "tự động")})...</span>`;
      const resolved = await resolveLocalServerAddress(localRawInput);
      saveServerConfig("local", resolved.url, resolved.display);
    } else {
      saveServerConfig("current", "", "");
    }

    if (stEl) {
      const srvLabel = authServerModeDraft === "local" ? getLocalServerDisplayInput() : "Server hiện tại";
      stEl.innerHTML = `<span style="color:#38bdf8">${authModalMode === "register" ? `Đang tạo tài khoản trên ${escapeHtml(srvLabel)}...` : `Đang đăng nhập vào ${escapeHtml(srvLabel)}...`}</span>`;
    }

    const endpoint = authModalMode === "register" ? "/api/auth/register" : "/api/auth/login";
    const body = { username, password, remember };
    if (authModalMode === "login") {
      const savedVault = getUserVaultBackup(username);
      if (savedVault) body.backupVault = savedVault;
    }

    const data = await api(endpoint, "POST", body, { skipAuthRedirect: true });
    if (data && data.backup && data.user?.username) {
      saveUserVaultBackup(data.user.username, data.backup);
    }

    // Xóa sạch dữ liệu của người dùng cũ (nếu đang chuyển tài khoản) trước khi nạp dữ liệu người dùng mới
    resetClientWorkspace();
    currentUser = data.user;
    saveAuthSession(data.token, data.user, remember);
    loadPinnedIdsForCurrentUser();
    setWsPill(false);
    closeModal("modal-auth");

    let welcomeMsg = authModalMode === "register"
      ? `Đã tạo & đồng bộ chung tài khoản "${data.user.username}"!`
      : (data.syncedWithPeer
        ? `Chào mừng ${data.user.username}! (Đã đồng bộ chung dữ liệu giữa Web & Local PC)`
        : `Chào mừng ${data.user.username}!`);
    if (data.restored && !data.syncedWithPeer) {
      welcomeMsg = `Đã khôi phục & đồng bộ tài khoản "${data.user.username}" (${data.restoredAccounts || 0} acc Minecraft)!`;
    }
    toast(welcomeMsg, "success");

    initCraftCatalog();
    connectWS();
  } catch (err) {
    if (stEl) {
      stEl.innerHTML = `<span style="color:#f87171">${escapeHtml(err.message)}</span>`;
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

async function bootstrapAuth() {
  const token = getAuthToken();
  if (!token) {
    currentUser = null;
    setWsPill(false);
    const saved = getLastSavedUsername();
    openAuthModal("login", saved ? `👤 Đã lưu sẵn tài khoản "${saved}" — chỉ cần nhập mật khẩu để vào lại.` : "");
    return;
  }

  try {
    const data = await api("/api/auth/me", "GET", null, { skipAuthRedirect: true, timeoutMs: 5500 });
    currentUser = data.user;
    addSavedUsername(data.user.username);
    loadPinnedIdsForCurrentUser();
    setWsPill(false);
    initCraftCatalog();
    connectWS();
  } catch (err) {
    currentUser = null;
    clearAuthSession();
    resetClientWorkspace();
    setWsPill(false);
    const saved = getLastSavedUsername();
    openAuthModal("login", saved ? `🔒 Nhập lại mật khẩu cho "${saved}" (dữ liệu sẽ tự động khôi phục nếu server vừa khởi động lại).` : "🔒 Vui lòng đăng nhập tài khoản Web để tiếp tục.");
  }
}

// ==================== MASTERY (/mastery) & AUTO-PRESTIGE PER ACCOUNT ====================
const MASTERY_UI_DEFS = [
  { key: "money", label: "Wealthy (Money)", icon: "💰", slot1Based: 11, slotIndex: 10, defaultMax: 275 },
  { key: "exp", label: "Wisdom (EXP)", icon: "⭐", slot1Based: 12, slotIndex: 11, defaultMax: 275 },
  { key: "fortune", label: "Lucky (Fortune)", icon: "💎", slot1Based: 13, slotIndex: 12, defaultMax: 250 },
  { key: "mining_speed", label: "Haste (Mining Speed)", icon: "⛏", slot1Based: 14, slotIndex: 13, defaultMax: 100 },
  { key: "drop", label: "Treasure Hunter (Drop Fortune)", icon: "🎁", slot1Based: 15, slotIndex: 14, defaultMax: 250 },
  { key: "magic", label: "Serendipity (Magic Find)", icon: "✨", slot1Based: 16, slotIndex: 15, defaultMax: 175 },
  { key: "intelligence", label: "Arcane Mind (Intelligence)", icon: "🧠", slot1Based: 17, slotIndex: 16, defaultMax: 175 }
];

let currentMasteryAccountId = null;
let masteryActionBusy = false;

function setMasteryStatus(text = "", kind = "") {
  const el = document.getElementById("mastery-status-line");
  if (!el) return;
  el.textContent = text;
  el.className = "mastery-status-line" + (kind ? ` is-${kind}` : "");
}

function renderMasteryModal() {
  if (!currentMasteryAccountId) return;
  const acc = accountsById.get(currentMasteryAccountId) || accounts.find(a => a.id === currentMasteryAccountId);
  if (!acc) return;

  const st = acc.state || { running: false, stats: {} };
  const isOnline = Boolean(st.running && st.status !== "stopped" && st.status !== "connecting" && st.status !== "reconnecting");
  const mastery = st.stats?.mastery || null;
  const autoPresOn = acc.autoPrestige !== false;

  const titleEl = document.getElementById("modal-mastery-title");
  if (titleEl) titleEl.textContent = `🌟 Mastery — ${acc.username}`;

  const chkEl = document.getElementById("mastery-auto-prestige");
  const pillEl = document.getElementById("mastery-prestige-pill");
  if (chkEl) chkEl.checked = autoPresOn;
  if (pillEl) {
    pillEl.textContent = autoPresOn ? "ĐANG BẬT" : "ĐÃ TẮT";
    pillEl.classList.toggle("off", !autoPresOn);
  }

  const refreshBtn = document.getElementById("btn-mastery-refresh");
  const ascBtn = document.getElementById("btn-mastery-check-asc");
  if (refreshBtn) refreshBtn.disabled = masteryActionBusy || !st.running;
  if (ascBtn) ascBtn.disabled = masteryActionBusy || !st.running;

  const ptsValEl = document.getElementById("mastery-points-val");
  if (ptsValEl) {
    ptsValEl.textContent = mastery && mastery.availablePoints != null
      ? `${mastery.availablePoints} điểm`
      : "Chưa check";
  }

  const sumEl = document.getElementById("mastery-summary-bar");
  if (sumEl) {
    const sumItems = Array.isArray(mastery?.summary) ? mastery.summary : [];
    if (sumItems.length > 0) {
      sumEl.style.display = "flex";
      sumEl.innerHTML = sumItems.map(s => {
        const extra = Array.isArray(s.lines) && s.lines.length > 0 ? `: ${escapeHtml(s.lines.join(" • "))}` : "";
        return `<span><strong>${escapeHtml(s.title)}</strong>${extra}</span>`;
      }).join("");
    } else {
      sumEl.style.display = "none";
      sumEl.innerHTML = "";
    }
  }

  const listEl = document.getElementById("mastery-list");
  if (listEl) {
    const byKey = new Map();
    if (Array.isArray(mastery?.items)) {
      for (const it of mastery.items) byKey.set(it.key, it);
    }

    const disableUpgrade = masteryActionBusy || !isOnline;
    listEl.innerHTML = MASTERY_UI_DEFS.map(def => {
      const it = byKey.get(def.key) || null;
      const slotNum = it?.slot1Based || def.slot1Based;
      const hasLvl = it && it.level != null;
      const lvlText = hasLvl
        ? (it.maxLevel != null ? `Progress: ${it.level} / ${it.maxLevel}` : `Progress: ${it.level}`)
        : "Chưa check";
      const bonusPart = it?.bonusText ? `<span>${escapeHtml(it.bonusText)}</span>` : "";
      const costPart = it?.costText ? `<span class="mastery-cost">${escapeHtml(it.costText)}</span>` : "";
      const fallbackLore = (!bonusPart && !costPart && Array.isArray(it?.lore) && it.lore.length > 0)
        ? `<span>${escapeHtml(it.lore.slice(0, 2).join(" • "))}</span>`
        : "";
      const metaHtml = [bonusPart, costPart, fallbackLore].filter(Boolean).join(" • ")
        || (st.running ? `Bấm "Check /mastery" để đọc thông tin ô #${slotNum}` : "Tài khoản đang dừng — hãy chạy bot để check & nâng Mastery.");

      return `
        <div class="mastery-row">
          <div class="mastery-row-left">
            <div class="mastery-icon">${def.icon}</div>
            <div class="mastery-info">
              <div class="mastery-title-line">
                <span class="mastery-name">${escapeHtml(def.label)}</span>
                <span class="mastery-slot-chip">Ô #${slotNum}</span>
                <span class="mastery-lvl-badge ${hasLvl ? "" : "empty"}">${escapeHtml(lvlText)}</span>
              </div>
              <div class="mastery-meta-line">${metaHtml}</div>
            </div>
          </div>
          <div class="mastery-btns">
            <button type="button" class="mastery-btn-up1" data-mastery-key="${escapeHtml(def.key)}" data-mastery-mode="left" ${disableUpgrade ? "disabled" : ""} title="Chuột trái ô #${slotNum} — nâng +1 level">🖱 Trái (+1)</button>
            <button type="button" class="mastery-btn-up5" data-mastery-key="${escapeHtml(def.key)}" data-mastery-mode="right" ${disableUpgrade ? "disabled" : ""} title="Chuột phải ô #${slotNum} — nâng +5 level">🖱 Phải (+5)</button>
          </div>
        </div>
      `;
    }).join("");
  }

  const updEl = document.getElementById("mastery-updated-at");
  if (updEl) {
    if (mastery?.updatedAt) {
      updEl.textContent = `Cập nhật lúc ${new Date(mastery.updatedAt).toLocaleTimeString("vi-VN", { hour12: false })}`;
    } else {
      updEl.textContent = "Chưa check /mastery";
    }
  }
}

async function refreshMasteryModal(silent = false) {
  if (!currentMasteryAccountId || masteryActionBusy) return;
  const targetId = currentMasteryAccountId;
  masteryActionBusy = true;
  setMasteryStatus("⏳ Đang gửi lệnh /mastery và đọc bảng 9×4...", "busy");
  renderMasteryModal();
  try {
    const res = await api(`/api/bots/${targetId}/mastery/check`, "POST");
    const acc = accountsById.get(targetId);
    if (acc && acc.state && res.mastery) {
      if (!acc.state.stats) acc.state.stats = {};
      acc.state.stats.mastery = res.mastery;
    }
    setMasteryStatus("✅ Đã cập nhật cấp độ Mastery thành công!", "ok");
    if (!silent) toast("Đã check /mastery thành công!", "success");
  } catch (err) {
    setMasteryStatus(`⚠ ${err.message}`, "err");
    if (!silent) toast(err.message, "error");
  } finally {
    masteryActionBusy = false;
    if (currentMasteryAccountId === targetId) renderMasteryModal();
  }
}

async function upgradeMasteryStat(key, mode) {
  if (!currentMasteryAccountId || masteryActionBusy) return;
  const targetId = currentMasteryAccountId;
  const def = MASTERY_UI_DEFS.find(d => d.key === key);
  const label = def ? def.label : key;
  const isRight = mode === "right";
  masteryActionBusy = true;
  setMasteryStatus(`⏳ Đang bấm ${isRight ? "chuột phải (+5 Lv)" : "chuột trái (+1 Lv)"} nâng ${label}...`, "busy");
  renderMasteryModal();
  try {
    const res = await api(`/api/bots/${targetId}/mastery/upgrade`, "POST", { key, mode });
    const acc = accountsById.get(targetId);
    if (acc && acc.state && res.mastery) {
      if (!acc.state.stats) acc.state.stats = {};
      acc.state.stats.mastery = res.mastery;
    }
    const delta = (res.prevLevel != null && res.newLevel != null)
      ? `Progress ${res.prevLevel} → ${res.newLevel}`
      : `Progress ${res.newLevel ?? "?"}`;
    const msg = `${isRight ? "🖱 Phải (+5)" : "🖱 Trái (+1)"} ${label}: ${delta}`;
    setMasteryStatus(`✅ ${msg}`, "ok");
    toast(msg, res.newLevel != null && res.prevLevel != null && res.newLevel > res.prevLevel ? "success" : "info");
  } catch (err) {
    setMasteryStatus(`⚠ ${err.message}`, "err");
    toast(err.message, "error");
  } finally {
    masteryActionBusy = false;
    if (currentMasteryAccountId === targetId) renderMasteryModal();
  }
}

function openMasteryModal(accountId) {
  const acc = accountsById.get(accountId) || accounts.find(a => a.id === accountId);
  if (!acc) return;
  currentMasteryAccountId = accountId;
  masteryActionBusy = false;
  setMasteryStatus(acc.state?.running ? "" : "Tài khoản đang offline — bạn vẫn có thể bật/tắt Auto-Prestige.", "");
  renderMasteryModal();
  openModal("modal-mastery");

  // Nếu bot đang online và chưa có dữ liệu Mastery -> tự động check /mastery ngay khi mở bảng
  const st = acc.state || {};
  const isOnline = Boolean(st.running && st.status !== "stopped" && st.status !== "connecting" && st.status !== "reconnecting");
  if (isOnline && !st.stats?.mastery) {
    refreshMasteryModal(true);
  }
}

document.getElementById("mastery-auto-prestige")?.addEventListener("change", async (e) => {
  if (!currentMasteryAccountId) return;
  const targetId = currentMasteryAccountId;
  const enabled = e.target.checked;
  const acc = accountsById.get(targetId);
  try {
    await api(`/api/accounts/${targetId}`, "PUT", { autoPrestige: enabled });
    if (acc) {
      acc.autoPrestige = enabled;
      if (acc.state) acc.state.autoPrestige = enabled;
      patchAccountDOM(acc);
    }
    renderMasteryModal();
    setMasteryStatus(
      enabled
        ? "✅ Đã BẬT tự động Prestige cho tài khoản này."
        : "⏸ Đã TẮT tự động Prestige cho tài khoản này.",
      "ok"
    );
    toast(`[${acc?.username || "Acc"}] Đã ${enabled ? "BẬT" : "TẮT"} tự động Prestige!`, "success");
  } catch (err) {
    e.target.checked = !enabled;
    toast(err.message, "error");
  }
});

document.getElementById("btn-mastery-refresh")?.addEventListener("click", () => {
  refreshMasteryModal(false);
});

document.getElementById("btn-mastery-check-asc")?.addEventListener("click", async () => {
  if (!currentMasteryAccountId || masteryActionBusy) return;
  const targetId = currentMasteryAccountId;
  masteryActionBusy = true;
  setMasteryStatus("⏳ Đang gửi lệnh /ascension...", "busy");
  renderMasteryModal();
  try {
    const res = await api(`/api/bots/${targetId}/ascension/check`, "POST");
    const msg = `Kết quả /ascension → Prestige: ${res.prestige ?? "?"} | Ascension: ${res.ascension ?? "?"}`;
    setMasteryStatus(`✅ ${msg}`, "ok");
    toast(msg, "success");
  } catch (err) {
    setMasteryStatus(`⚠ ${err.message}`, "err");
    toast(err.message, "error");
  } finally {
    masteryActionBusy = false;
    if (currentMasteryAccountId === targetId) renderMasteryModal();
  }
});

document.getElementById("mastery-list")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mastery-key]");
  if (!btn || btn.disabled) return;
  const key = btn.dataset.masteryKey;
  const mode = btn.dataset.masteryMode || "left";
  upgradeMasteryStat(key, mode);
});

applyUiMode(window.innerWidth <= 920 ? "cards" : uiMode);
renderMaps();
bootstrapAuth();
