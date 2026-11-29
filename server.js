if (process.platform === "win32") {
  try { require("child_process").execSync("chcp 65001", { stdio: "ignore" }); } catch (e) {}
}

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const express = require("express");
const { WebSocketServer } = require("ws");
const BotManager = require("./src/BotManager");
const authStore = require("./src/authStore");
const craftData = require("./src/craftData");

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || "0.0.0.0";
const app = express();
const server = http.createServer(app);

// ==================== CHỐNG SẬP WEB SERVER KHI CHẠY 20+ BOT ====================
process.on("uncaughtException", (err) => {
  console.error("[CRASH-GUARD] uncaughtException (đã chặn sập server):", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[CRASH-GUARD] unhandledRejection (đã chặn sập server):", reason);
});

// ==================== MULTI-USER MANAGER REGISTRY + WS BATCHING ====================
// Mỗi tài khoản Web (userId) có 1 BotManager & thư mục data/users/<userId>/ hoàn toàn riêng biệt!
const userManagers = new Map();
const userWsQueues = new Map(); // userId -> { states: Map<id, state>, logs: [], timer: null }
const WS_BATCH_MS = 650;
const WS_MAX_BUFFERED_BYTES = 512 * 1024;

function hasConnectedClients(userId) {
  for (const client of wss.clients) {
    if (client.readyState === 1 && client.userId === userId) return true;
  }
  return false;
}

function sendToUserClients(userId, jsonStr, allowDropOnBackpressure = false) {
  for (const client of wss.clients) {
    if (client.readyState !== 1 || client.userId !== userId) continue;
    if (allowDropOnBackpressure && client.bufferedAmount > WS_MAX_BUFFERED_BYTES) continue;
    try {
      client.send(jsonStr);
    } catch (e) {}
  }
}

function broadcastToUser(userId, type, payload) {
  if (!hasConnectedClients(userId)) return;
  const data = JSON.stringify({ type, payload });
  sendToUserClients(userId, data, false);
}

function flushUserWsQueue(userId) {
  const q = userWsQueues.get(userId);
  if (!q) return;
  q.timer = null;
  if (q.states.size === 0 && q.logs.length === 0) return;

  const states = Array.from(q.states.values());
  const logs = q.logs.splice(0, 40);
  q.states.clear();

  if (!hasConnectedClients(userId)) return;
  const data = JSON.stringify({ type: "batch", payload: { states, logs } });
  sendToUserClients(userId, data, true);
}

function queueUserWsEvent(userId, kind, payload) {
  if (!hasConnectedClients(userId)) return;
  let q = userWsQueues.get(userId);
  if (!q) {
    q = { states: new Map(), logs: [], timer: null };
    userWsQueues.set(userId, q);
  }
  if (kind === "botState" && payload && payload.id) {
    q.states.set(payload.id, payload);
  } else if (kind === "log" && payload) {
    q.logs.push(payload);
    if (q.logs.length > 60) q.logs.shift();
  }
  if (!q.timer) {
    q.timer = setTimeout(() => flushUserWsQueue(userId), WS_BATCH_MS);
  }
}

function getSeedForUser(user) {
  const key = `ACCOUNTS_SEED_${String(user.username || "").toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  if (process.env[key]) return process.env[key];
  if (process.env.ACCOUNTS_SEED) {
    const allUsers = authStore.listUsers();
    if (user.usernameLower === "admin" || allUsers.length <= 1 || (allUsers[0] && allUsers[0].id === user.id)) {
      return process.env.ACCOUNTS_SEED;
    }
  }
  return "";
}

function getManagerForUser(user) {
  if (!user || !user.id) throw new Error("Thiếu thông tin người dùng.");
  let mgr = userManagers.get(user.id);
  if (mgr) return mgr;

  const userDir = authStore.getUserDataDir(user.id);
  mgr = new BotManager(userDir, {
    userId: user.id,
    username: user.username,
    seedString: getSeedForUser(user),
    useDefaultAccounts: false
  });

  mgr.on("log", (entry) => queueUserWsEvent(user.id, "log", entry));
  mgr.on("botState", (state) => queueUserWsEvent(user.id, "botState", state));
  mgr.on("accountsUpdated", (accounts) => broadcastToUser(user.id, "accountsUpdated", accounts));
  mgr.on("settingsUpdated", (settings) => broadcastToUser(user.id, "settingsUpdated", settings));
  mgr.on("dataChanged", () => schedulePushUserToPeers(user.id));

  userManagers.set(user.id, mgr);
  return mgr;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function extractAuthToken(req) {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  const headerTok = req.headers["x-auth-token"];
  if (headerTok && String(headerTok).trim()) return String(headerTok).trim();

  try {
    const parsedUrl = new URL(req.url || "/", "http://localhost");
    const qTok = parsedUrl.searchParams.get("token");
    if (qTok && qTok.trim()) return qTok.trim();
  } catch (e) {}

  const cookies = parseCookies(req.headers.cookie);
  if (cookies.lvn_auth_tok) return cookies.lvn_auth_tok;

  return "";
}

function authenticateRequest(req) {
  const token = extractAuthToken(req);
  if (!token) return null;
  return authStore.verifyToken(token);
}

const wss = new WebSocketServer({
  server,
  verifyClient: (info, done) => {
    const user = authenticateRequest(info.req);
    if (!user) return done(false, 401, "Unauthorized");
    info.req.authUser = user;
    return done(true);
  }
});

app.set("trust proxy", 1);

// CORS sạch cho phép giao diện Web kết nối tới Máy chủ Local PC (http://localhost:3456 hoặc Cloudflare Tunnel)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Auth-Token");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  return next();
});

app.use(express.json({ limit: "2mb" }));

// Nén Gzip sẵn các file giao diện tĩnh trong RAM (~68KB thay vì 316KB -> mở web nhanh gấp 4.5 lần trên cả 4G/5G!)
const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC_GZIP_CACHE = new Map();
(function buildStaticGzipCache() {
  const entries = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/index.html", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "application/javascript; charset=utf-8"],
    ["/style.css", "style.css", "text/css; charset=utf-8"]
  ];
  for (const [route, fileName, mime] of entries) {
    try {
      const raw = fs.readFileSync(path.join(PUBLIC_DIR, fileName));
      const gz = zlib.gzipSync(raw, { level: 6 });
      const etag = `W/"${raw.length}-${gz.length}"`;
      STATIC_GZIP_CACHE.set(route, { raw, gz, mime, etag });
    } catch (e) {}
  }
})();

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const hit = STATIC_GZIP_CACHE.get(req.path);
  if (!hit) return next();
  res.setHeader("Content-Type", hit.mime);
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.setHeader("ETag", hit.etag);
  res.setHeader("Vary", "Accept-Encoding");
  if (req.headers["if-none-match"] === hit.etag) {
    return res.status(304).end();
  }
  const acceptEnc = String(req.headers["accept-encoding"] || "");
  if (acceptEnc.includes("gzip")) {
    res.setHeader("Content-Encoding", "gzip");
    return req.method === "HEAD" ? res.status(200).end() : res.status(200).send(hit.gz);
  }
  return req.method === "HEAD" ? res.status(200).end() : res.status(200).send(hit.raw);
});

app.use(express.static(PUBLIC_DIR));

// ==================== WEBSOCKET CONNECTION + KEEPALIVE PING ====================
wss.on("connection", (ws, req) => {
  const user = req.authUser;
  if (!user) {
    try { ws.close(4001, "Unauthorized"); } catch (e) {}
    return;
  }
  ws.isAlive = true;
  ws.userId = user.id;
  ws.username = user.username;
  ws.on("pong", () => { ws.isAlive = true; });

  const mgr = getManagerForUser(user);
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw || ""));
      if (msg && msg.type === "setPinned" && Array.isArray(msg.ids)) {
        mgr.setPinnedIds(msg.ids);
      }
    } catch (e) {}
  });
  ws.send(JSON.stringify({
    type: "init",
    payload: {
      user: { id: user.id, username: user.username },
      accounts: mgr.getAccountsWithState(),
      settings: mgr.getSettings(),
      logs: mgr.getLogs("pinned").slice(-80)
    }
  }));
});

// Ping WebSocket mỗi 25s + dọn chunk xa nhẹ nhàng (chống nghẽn CPU 0.1 vCPU & chống OOM 512MB trên Render Free!)
let gcTickCount = 0;
let lastManualGcAt = 0;
const wsHeartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      try { client.terminate(); } catch (e) {}
      continue;
    }
    client.isAlive = false;
    try { client.ping(); } catch (e) {}
  }

  gcTickCount++;
  const isRender = process.env.RENDER === "true";
  // Trên Render: dọn chunk xa mỗi 50s (2 nhịp); Local PC mỗi 75s (3 nhịp)
  if ((isRender && gcTickCount % 2 === 0) || (!isRender && gcTickCount % 3 === 0)) {
    let unloaded = 0;
    for (const mgr of userManagers.values()) {
      try { unloaded += mgr.pruneAllBotsMemory(); } catch (e) {}
    }
    if (isRender && typeof global.gc === "function") {
      const mem = process.memoryUsage();
      const rssMB = mem.rss / 1048576;
      const now = Date.now();
      // Chỉ gọi global.gc() khi RAM thật sự cao (>380MB) & giãn cách tối thiểu 90s (hoặc khẩn cấp >445MB) để không làm đơ CPU 0.1 vCPU!
      if (rssMB > 445 || ((rssMB > 380 || unloaded > 80) && now - lastManualGcAt >= 90000)) {
        lastManualGcAt = now;
        try { global.gc(); } catch (e) {}
      }
    }
  }
}, 25000);
wsHeartbeat.unref();

// ==================== PUBLIC ENDPOINTS (HEALTH + LOCAL HOST RELAY + PEER SYNC + AUTH) ====================
// Danh bạ ánh xạ IP Local PC (192.168.x.x / tên máy) -> link Cloudflare Tunnel đang hoạt động
// Giúp điện thoại (4G/5G khác Wi-Fi) chỉ cần nhập IP Local của PC hoặc bấm "Lấy IP Local" trên web Render là dùng được ngay!
const LOCAL_PEER_KEY = authStore.getOrCreatePeerKey();
const localHostsRegistry = new Map(); // key(lower) -> { hostName, alias, lanIp, lanIps, publicUrl, localPort, _peerKey, updatedAt }
const peerPushTimers = new Map();

function sanitizeHostRecord(rec) {
  if (!rec) return null;
  return {
    hostName: rec.hostName,
    alias: rec.alias,
    lanIp: rec.lanIp,
    lanIps: rec.lanIps,
    publicUrl: rec.publicUrl,
    localPort: rec.localPort,
    updatedAt: rec.updatedAt
  };
}

function getConfiguredRenderUrl() {
  if (process.env.RENDER === "true") return "";
  const envUrl = String(process.env.RENDER_SYNC_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/.+/i.test(envUrl)) return envUrl;
  try {
    const syncPath = path.join(__dirname, "local-sync.json");
    if (fs.existsSync(syncPath)) {
      const cfg = JSON.parse(fs.readFileSync(syncPath, "utf8").replace(/^\uFEFF/, ""));
      const u = String(cfg?.renderUrl || "").trim().replace(/\/+$/, "");
      if (/^https?:\/\/.+/i.test(u)) return u;
    }
  } catch (e) {}
  return "";
}

function cleanupExpiredLocalHosts() {
  const now = Date.now();
  for (const [k, v] of localHostsRegistry.entries()) {
    if (!v || now - v.updatedAt > 5 * 60 * 1000) {
      localHostsRegistry.delete(k);
    }
  }
}

function getUniqueActiveLocalHostsRaw() {
  cleanupExpiredLocalHosts();
  const byUrl = new Map();
  for (const rec of localHostsRegistry.values()) {
    if (rec && rec.publicUrl) {
      const prev = byUrl.get(rec.publicUrl);
      if (!prev || rec.updatedAt > prev.updatedAt) {
        byUrl.set(rec.publicUrl, rec);
      }
    }
  }
  return Array.from(byUrl.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

function getUniqueActiveLocalHosts() {
  return getUniqueActiveLocalHostsRaw().map(sanitizeHostRecord);
}

function isAuthorizedPeerKey(rawKey) {
  const k = String(rawKey || "").trim();
  if (!k || k.length < 16) return false;
  if (k === LOCAL_PEER_KEY) return true;
  cleanupExpiredLocalHosts();
  for (const rec of localHostsRegistry.values()) {
    if (rec && rec._peerKey && rec._peerKey === k) return true;
  }
  return false;
}

function getPeerTargets() {
  const targets = [];
  const seen = new Set();
  for (const h of getUniqueActiveLocalHostsRaw()) {
    if (h.publicUrl && !seen.has(h.publicUrl)) {
      seen.add(h.publicUrl);
      targets.push({ url: h.publicUrl, peerKey: h._peerKey || LOCAL_PEER_KEY });
    }
  }
  const renderUrl = getConfiguredRenderUrl();
  if (renderUrl && !seen.has(renderUrl)) {
    seen.add(renderUrl);
    targets.push({ url: renderUrl, peerKey: LOCAL_PEER_KEY });
  }
  return targets;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ac.signal });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: e.message || String(e), data: {} };
  } finally {
    clearTimeout(timer);
  }
}

async function pushUserToPeers(userId) {
  const targets = getPeerTargets();
  if (targets.length === 0) return false;
  const userRecord = authStore.exportUserRecord(userId);
  if (!userRecord) return false;

  const mgr = getManagerForUser({ id: userRecord.id, username: userRecord.username, usernameLower: userRecord.usernameLower });
  const backup = mgr.exportBackupSnapshot();
  const ts = Date.now();
  const hashProof = authStore.makePeerHashProof(userRecord, ts);
  let anySynced = false;

  for (const t of targets) {
    const resp = await fetchJsonWithTimeout(`${t.url}/api/peer/sync-state`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-peer-key": t.peerKey || ""
      },
      body: JSON.stringify({ userRecord, backup, ts, hashProof })
    }, 5000);
    if (resp.ok && resp.data && resp.data.ok) {
      anySynced = true;
      // Đồng bộ 2 chiều: nếu máy chủ bên kia có bản mới hơn -> tự kéo về cập nhật ngay!
      if (resp.data.backup && Number(resp.data.backup.savedAt || 0) > (mgr.dataUpdatedAt || 0)) {
        mgr.importBackupSnapshot(resp.data.backup, { preferNewer: true, fromPeer: true });
      }
    }
  }
  return anySynced;
}

function schedulePushUserToPeers(userId) {
  if (!userId) return;
  if (peerPushTimers.has(userId)) {
    clearTimeout(peerPushTimers.get(userId));
  }
  const timer = setTimeout(() => {
    peerPushTimers.delete(userId);
    pushUserToPeers(userId).catch(() => {});
  }, 800);
  timer.unref();
  peerPushTimers.set(userId, timer);
}

async function syncAllLocalUsersWithPeers() {
  const targets = getPeerTargets();
  if (targets.length === 0) return 0;
  const records = authStore.listUserRecordsRaw();
  let count = 0;
  for (const rec of records) {
    const ok = await pushUserToPeers(rec.id).catch(() => false);
    if (ok) count++;
  }
  return count;
}

app.post("/api/local-host/register", (req, res) => {
  try {
    const body = req.body || {};
    const publicUrl = String(body.publicUrl || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/.+/i.test(publicUrl)) {
      return res.status(400).json({ ok: false, error: "Thiếu publicUrl hợp lệ." });
    }
    const lanIp = String(body.lanIp || "").trim();
    const lanIps = Array.isArray(body.lanIps) ? body.lanIps.map(x => String(x || "").trim()).filter(Boolean) : (lanIp ? [lanIp] : []);
    const hostName = String(body.hostName || "PC-Local").trim().slice(0, 48);
    const alias = String(body.alias || "").trim().slice(0, 48);
    const localPort = Number(body.localPort) || 3456;
    const peerKey = String(body.peerKey || "").trim();
    const record = {
      hostName,
      alias,
      lanIp: lanIp || lanIps[0] || "",
      lanIps,
      publicUrl,
      localPort,
      _peerKey: peerKey,
      updatedAt: Date.now()
    };

    const keys = new Set();
    if (record.lanIp) {
      keys.add(record.lanIp.toLowerCase());
      keys.add(`${record.lanIp.toLowerCase()}:${localPort}`);
    }
    for (const ip of lanIps) {
      keys.add(ip.toLowerCase());
      keys.add(`${ip.toLowerCase()}:${localPort}`);
    }
    if (hostName) keys.add(hostName.toLowerCase());
    if (alias) keys.add(alias.toLowerCase());
    keys.add("latest");

    for (const k of keys) {
      localHostsRegistry.set(k, record);
    }

    return res.json({
      ok: true,
      host: sanitizeHostRecord(record),
      userCount: authStore.getUserCount()
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/local-host/list", (req, res) => {
  const hosts = getUniqueActiveLocalHosts();
  res.json({
    ok: true,
    hosts,
    selfLanIps: getLanIPs(),
    selfPort: PORT
  });
});

app.get("/api/local-host/self", (req, res) => {
  const fsMod = require("fs");
  const statusPath = path.join(__dirname, "data", "tunnel-status.json");
  let tunnelInfo = null;
  try {
    if (fsMod.existsSync(statusPath)) {
      tunnelInfo = JSON.parse(fsMod.readFileSync(statusPath, "utf8").replace(/^\uFEFF/, ""));
    }
  } catch (e) {}
  const lanIps = getLanIPs();
  res.json({
    ok: true,
    hostName: os.hostname(),
    lanIp: (tunnelInfo && tunnelInfo.lanIp) || lanIps[0] || "",
    lanIps,
    localPort: PORT,
    publicUrl: (tunnelInfo && tunnelInfo.publicUrl) || "",
    renderUrl: (tunnelInfo && tunnelInfo.renderUrl) || ""
  });
});

app.post("/api/local-host/set-render-url", async (req, res) => {
  const rawUrl = String(req.body?.renderUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/.+/i.test(rawUrl)) {
    return res.status(400).json({ ok: false, error: "Link Render không hợp lệ." });
  }
  const syncPath = path.join(__dirname, "local-sync.json");
  let existing = {};
  try {
    if (fs.existsSync(syncPath)) {
      existing = JSON.parse(fs.readFileSync(syncPath, "utf8").replace(/^\uFEFF/, ""));
    }
  } catch (e) {}
  try {
    fs.writeFileSync(syncPath, JSON.stringify({ ...existing, renderUrl: rawUrl }, null, 2), "utf8");
  } catch (e) {}

  // Đồng bộ ngay lập tức nếu đang có tunnel-status.json
  const statusPath = path.join(__dirname, "data", "tunnel-status.json");
  let synced = false;
  try {
    if (fs.existsSync(statusPath)) {
      const info = JSON.parse(fs.readFileSync(statusPath, "utf8").replace(/^\uFEFF/, ""));
      if (info && info.publicUrl) {
        const pushRes = await fetch(`${rawUrl}/api/local-host/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...info, peerKey: LOCAL_PEER_KEY })
        });
        synced = pushRes.ok;
      }
    }
  } catch (e) {}
  syncAllLocalUsersWithPeers().catch(() => {});
  return res.json({ ok: true, renderUrl: rawUrl, synced });
});

app.get("/api/local-host/resolve", (req, res) => {
  cleanupExpiredLocalHosts();
  const rawQ = String(req.query.q || "").trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();

  let found = null;
  if (!rawQ) {
    const active = getUniqueActiveLocalHosts();
    found = active[0] || null;
  } else {
    found = sanitizeHostRecord(localHostsRegistry.get(rawQ) || localHostsRegistry.get(rawQ.replace(/:\d+$/, "")) || null);
  }

  if (!found) {
    return res.status(404).json({
      ok: false,
      error: rawQ
        ? `Không tìm thấy máy chủ Local "${rawQ}" đang bật đồng bộ lên web Render! Hãy chạy install-autostart.bat trên PC.`
        : "Chưa có máy chủ Local PC nào đang kết nối! Hãy chạy install-autostart.bat trên máy tính."
    });
  }
  return res.json({ ok: true, host: found });
});

// ==================== PEER-TO-PEER UNIFIED ACCOUNT & DATA SYNC (RENDER <-> LOCAL PC) ====================
app.get("/api/peer/user-exists", (req, res) => {
  const u = String(req.query.u || "").trim();
  const exists = Boolean(u && authStore.exportUserRecord(u));
  res.json({ ok: true, exists });
});

app.post("/api/peer/auth-sync", (req, res) => {
  try {
    const { username, password, localBackup } = req.body || {};
    const check = authStore.verifyCredentialsRaw(username, password);
    if (!check.found) {
      return res.status(404).json({ ok: false, code: "USER_NOT_FOUND" });
    }
    if (!check.valid) {
      return res.status(401).json({ ok: false, code: "INVALID_PASSWORD", error: "Sai tên đăng nhập hoặc mật khẩu!" });
    }
    const mgr = getManagerForUser(check.user);
    if (localBackup && typeof localBackup === "object") {
      mgr.importBackupSnapshot(localBackup, { preferNewer: true, fromPeer: true });
    }
    return res.json({
      ok: true,
      userRecord: check.record,
      backup: mgr.exportBackupSnapshot()
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/peer/sync-state", (req, res) => {
  try {
    const peerKey = String(req.headers["x-peer-key"] || req.body?.peerKey || "").trim();
    const { userRecord, backup, ts, hashProof } = req.body || {};
    if (!userRecord || !userRecord.username || !userRecord.hash || !userRecord.salt) {
      return res.status(400).json({ ok: false, error: "Thiếu dữ liệu người dùng." });
    }

    const existing = authStore.exportUserRecord(userRecord.username);
    if (existing) {
      const proofOk = authStore.verifyPeerHashProof(existing, ts, hashProof);
      const keyMatchSameHash = isAuthorizedPeerKey(peerKey) && existing.hash === userRecord.hash;
      if (!proofOk && !keyMatchSameHash) {
        return res.status(403).json({ ok: false, error: "Không hợp lệ hoặc khác mật khẩu tài khoản." });
      }
    } else {
      const proofOk = authStore.verifyPeerHashProof(userRecord, ts, hashProof);
      if (!isAuthorizedPeerKey(peerKey) || !proofOk) {
        return res.status(403).json({ ok: false, error: "Peer chưa được ghép đôi đồng bộ." });
      }
      authStore.upsertUserRecord(userRecord);
    }

    const activeRec = authStore.exportUserRecord(userRecord.username);
    const mgr = getManagerForUser({
      id: activeRec.id,
      username: activeRec.username,
      usernameLower: activeRec.usernameLower
    });

    let importRes = { applied: false, restoredAccounts: 0, restoredSettings: false };
    if (backup && typeof backup === "object") {
      importRes = mgr.importBackupSnapshot(backup, { preferNewer: true, fromPeer: true });
    }

    return res.json({
      ok: true,
      applied: importRes.applied,
      backup: mgr.exportBackupSnapshot()
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/peer/trigger-sync", async (req, res) => {
  const remoteIp = String(req.socket?.remoteAddress || "");
  const isLoopback = remoteIp === "127.0.0.1" || remoteIp === "::1" || remoteIp === "::ffff:127.0.0.1";
  const peerKey = String(req.headers["x-peer-key"] || "").trim();
  if (!isLoopback && !isAuthorizedPeerKey(peerKey)) {
    return res.status(403).json({ ok: false, error: "Forbidden" });
  }
  const syncedUsers = await syncAllLocalUsersWithPeers();
  return res.json({ ok: true, syncedUsers });
});

app.get("/api/health", (req, res) => {
  const mem = process.memoryUsage();
  let runningBots = 0;
  for (const mgr of userManagers.values()) {
    runningBots += mgr.getRunningIds().length;
  }
  res.json({
    ok: true,
    version: "3.2.2",
    features: ["mastery", "masteryPoints31", "autoPrestige", "autoHoiSuc", "autoDaily", "dumpPicker"],
    port: PORT,
    runningBots,
    activeUsers: userManagers.size,
    registeredUsers: authStore.getUserCount(),
    rssMB: Math.round(mem.rss / 1048576),
    heapMB: Math.round(mem.heapUsed / 1048576),
    uptimeSec: Math.round(process.uptime())
  });
});

app.post("/api/auth/register", async (req, res) => {
  try {
    const { username, password, remember, fromPeerRegister } = req.body || {};
    const cleanName = String(username || "").trim();

    // Kiểm tra xem tên tài khoản đã tồn tại trên máy chủ đồng bộ (Render / Local PC) chưa
    const peers = fromPeerRegister ? [] : getPeerTargets();
    for (const p of peers) {
      const check = await fetchJsonWithTimeout(`${p.url}/api/peer/user-exists?u=${encodeURIComponent(cleanName)}`, {}, 2000);
      if (check.ok && check.data && check.data.exists) {
        return res.status(400).json({
          ok: false,
          error: `Tên đăng nhập "${cleanName}" đã tồn tại trên hệ thống đồng bộ! Hãy chuyển sang tab Đăng nhập bằng đúng mật khẩu cũ.`
        });
      }
    }

    const result = authStore.registerUser(username, password, remember === true);
    // Khởi tạo sẵn manager cô lập cho user mới & đẩy ngay sang máy chủ đồng bộ
    const mgr = getManagerForUser(result.user);
    if (!fromPeerRegister && peers.length > 0) {
      pushUserToPeers(result.user.id).then((synced) => {
        if (!synced) {
          // Trường hợp chạy start-local.bat chưa ghép tunnel -> đăng ký gương sang Render luôn
          for (const p of peers) {
            fetchJsonWithTimeout(`${p.url}/api/auth/register`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ username: cleanName, password, remember: false, fromPeerRegister: true })
            }, 3500).catch(() => {});
          }
        }
      }).catch(() => {});
    }

    res.json({
      ok: true,
      token: result.token,
      user: { id: result.user.id, username: result.user.username },
      backup: mgr.exportBackupSnapshot()
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { username, password, remember, backupVault } = req.body || {};
    const hasVault = Boolean(backupVault && typeof backupVault === "object");
    const wantRemember = remember === true;

    const localCheck = authStore.verifyCredentialsRaw(username, password);
    if (localCheck.found && !localCheck.valid) {
      return res.status(401).json({ ok: false, error: "Sai tên đăng nhập hoặc mật khẩu!" });
    }

    let activeUser = localCheck.found ? localCheck.user : null;
    let restored = false;
    let syncedWithPeer = false;
    let peerFoundNotOnLocal = false;

    const localMgrBefore = activeUser ? getManagerForUser(activeUser) : null;
    const localSnapshotForPeer = localMgrBefore ? localMgrBefore.exportBackupSnapshot() : (hasVault ? backupVault : null);

    // Đồng bộ xác thực & dữ liệu 2 chiều với máy chủ còn lại (Render <-> Local PC)
    const peers = getPeerTargets();
    for (const p of peers) {
      const resp = await fetchJsonWithTimeout(`${p.url}/api/peer/auth-sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, localBackup: localSnapshotForPeer })
      }, 3500);

      if (resp.status === 401 && resp.data?.code === "INVALID_PASSWORD") {
        return res.status(401).json({ ok: false, error: "Sai tên đăng nhập hoặc mật khẩu!" });
      }
      if (resp.ok && resp.data && resp.data.ok && resp.data.userRecord) {
        syncedWithPeer = true;
        if (!activeUser) {
          activeUser = authStore.upsertUserRecord(resp.data.userRecord);
          peerFoundNotOnLocal = true;
          restored = true;
        }
        const mgr = getManagerForUser(activeUser);
        if (resp.data.backup) {
          mgr.importBackupSnapshot(resp.data.backup, { preferNewer: true, fromPeer: true });
        }
        break;
      }
    }

    // Nếu cả 2 máy chủ đều chưa có user (vd Render restart khi PC đang tắt), khôi phục từ kho trình duyệt
    let token = "";
    if (!activeUser) {
      const fallback = authStore.loginOrRestoreUser(username, password, wantRemember, hasVault);
      activeUser = fallback.user;
      token = fallback.token;
      restored = Boolean(fallback.restored);
    } else {
      token = authStore.signToken(activeUser, wantRemember);
    }

    const mgr = getManagerForUser(activeUser);

    // So sánh thêm với kho trình duyệt theo mốc thời gian (chỉ lấy nếu kho trình duyệt MỚI HƠN hoặc máy chủ rỗng!)
    let restoredInfo = { applied: false, restoredAccounts: 0, restoredSettings: false };
    if (hasVault) {
      restoredInfo = mgr.importBackupSnapshot(backupVault, { preferNewer: true, fromPeer: false });
    }

    // Nếu peer chưa có user này hoặc cần đồng bộ bản mới nhất -> đẩy sang peer ngay
    if (peers.length > 0 && (!syncedWithPeer || restoredInfo.applied || !peerFoundNotOnLocal)) {
      pushUserToPeers(activeUser.id).catch(() => {});
    }

    res.json({
      ok: true,
      token,
      user: { id: activeUser.id, username: activeUser.username },
      restored: Boolean(restored || restoredInfo.restoredAccounts > 0),
      restoredAccounts: restoredInfo.restoredAccounts || mgr.accounts.length,
      syncedWithPeer,
      backup: mgr.exportBackupSnapshot()
    });
  } catch (e) {
    res.status(401).json({ ok: false, error: e.message });
  }
});

app.get("/api/auth/me", (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    return res.status(401).json({ ok: false, code: "AUTH_REQUIRED", error: "Chưa đăng nhập." });
  }
  return res.json({
    ok: true,
    user: { id: user.id, username: user.username }
  });
});

app.post("/api/auth/logout", (req, res) => {
  res.json({ ok: true });
});

// ==================== AUTH MIDDLEWARE FOR ALL PROTECTED /api/* ====================
app.use("/api", (req, res, next) => {
  const user = authenticateRequest(req);
  if (!user) {
    return res.status(401).json({
      ok: false,
      code: "AUTH_REQUIRED",
      error: "Vui lòng đăng nhập tài khoản Web để sử dụng dữ liệu của bạn!"
    });
  }
  req.user = user;
  req.manager = getManagerForUser(user);
  return next();
});

// ==================== PROTECTED REST API (PER-USER ISOLATED) ====================
app.get("/api/backup", (req, res) => {
  res.json({
    ok: true,
    backup: req.manager.exportBackupSnapshot()
  });
});

app.post("/api/backup/restore", (req, res) => {
  try {
    const snapshot = req.body && req.body.backup ? req.body.backup : req.body;
    const force = Boolean(req.body && req.body.force);
    const info = req.manager.importBackupSnapshot(snapshot, { onlyIfEmpty: !force });
    res.json({ ok: true, ...info });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/accounts/seed", (req, res) => {
  const seed = req.manager.accounts
    .map(a => `${a.username}:${a.password || ""}:${a.mapId || "3"}${a.proxy ? `:${a.proxy}` : ""}`)
    .join(";");
  res.json({ ok: true, count: req.manager.accounts.length, seed });
});

app.get("/api/state", (req, res) => {
  res.json({
    ok: true,
    user: { id: req.user.id, username: req.user.username },
    accounts: req.manager.getAccountsWithState(),
    settings: req.manager.getSettings()
  });
});

// Accounts CRUD
app.post("/api/accounts", (req, res) => {
  try {
    const acc = req.manager.addAccount(req.body);
    res.json({ ok: true, account: acc });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/accounts/bulk", (req, res) => {
  try {
    const { lines, defaultMapId } = req.body;
    const added = req.manager.bulkImportAccounts(lines, defaultMapId);
    res.json({ ok: true, count: added.length, accounts: added });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/accounts/bulk/delete", (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
    const count = req.manager.deleteMultipleAccounts(ids);
    res.json({ ok: true, count });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.put("/api/accounts/:id", (req, res) => {
  try {
    const updated = req.manager.updateAccount(req.params.id, req.body);
    res.json({ ok: true, account: updated });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete("/api/accounts/:id", (req, res) => {
  try {
    req.manager.deleteAccount(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Multi-Bot Bulk Actions (PHẢI khai báo TRƯỚC các route /api/bots/:id/*)
app.post("/api/bots/bulk/start", (req, res) => {
  const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
  req.manager.startMultiple(ids).catch(err => console.error("Bulk start error:", err));
  res.json({ ok: true, message: "Đang lần lượt khởi chạy các tài khoản..." });
});

app.post("/api/bots/bulk/stop", (req, res) => {
  const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
  const runningCount = req.manager.getRunningIds(ids).length;
  const delayMs = Math.max(0, Number(req.manager.settings.server?.staggerDelayMs ?? 2500));
  req.manager.stopMultiple(ids).catch(err => console.error("Bulk stop error:", err));
  res.json({
    ok: true,
    count: runningCount,
    delayMs,
    message: delayMs > 0
      ? `Đang tắt lần lượt ${runningCount} tài khoản (mỗi acc cách nhau ${(delayMs / 1000).toFixed(1)}s)...`
      : `Đã dừng ${runningCount} tài khoản.`
  });
});

app.post("/api/bots/bulk/chat", (req, res) => {
  const { message, ids } = req.body || {};
  const count = req.manager.broadcastChat(message, ids);
  res.json({ ok: true, count });
});

app.post("/api/bots/bulk/dump/start", (req, res) => {
  try {
    const { ids, ...options } = req.body || {};
    const data = req.manager.startMultipleDump(ids, options);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/bulk/dump/stop", (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    const count = req.manager.stopMultipleDump(ids);
    res.json({ ok: true, count });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/bulk/mission/start", (req, res) => {
  try {
    const { ids, ...options } = req.body || {};
    const data = req.manager.startMultipleMissions(ids, options);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/bulk/mission/stop", (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    const count = req.manager.stopMultipleMissions(ids);
    res.json({ ok: true, count });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/bulk/ascension/check", async (req, res) => {
  try {
    const checked = await req.manager.checkAllOnlineAscension();
    res.json({ ok: true, checked });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/bulk/ping", async (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    const data = await req.manager.checkAllBotsPing(ids);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Single Bot Actions
app.post("/api/bots/:id/start", (req, res) => {
  try {
    const state = req.manager.startBot(req.params.id);
    res.json({ ok: true, state });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/stop", (req, res) => {
  try {
    const state = req.manager.stopBot(req.params.id);
    res.json({ ok: true, state });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/rewarp", async (req, res) => {
  try {
    const ok = await req.manager.rewarpBot(req.params.id);
    res.json({ ok });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/scan", (req, res) => {
  try {
    const entities = req.manager.scanBot(req.params.id, Number(req.body?.radius) || 12);
    res.json({ ok: true, count: entities.length, entities });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/stats", (req, res) => {
  res.json({ ok: true, stats: req.manager.getAllStats() });
});

app.post("/api/bots/:id/afk-points/reset", (req, res) => {
  try {
    const points = req.manager.resetBotAfkPoints(req.params.id);
    res.json({ ok: true, afkGiftPoints: points });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/ascension/check", async (req, res) => {
  try {
    const data = await req.manager.checkBotAscension(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/bots/:id/mastery", (req, res) => {
  try {
    const data = req.manager.getBotMastery(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/mastery/check", async (req, res) => {
  try {
    const data = await req.manager.checkBotMastery(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/mastery/upgrade", async (req, res) => {
  try {
    const keyOrSlot = req.body?.key != null ? req.body.key : req.body?.slotIndex;
    const mode = req.body?.mode || "left";
    const data = await req.manager.upgradeBotMastery(req.params.id, keyOrSlot, mode);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/money/check", async (req, res) => {
  try {
    const data = await req.manager.checkBotMoney(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/ping", async (req, res) => {
  try {
    const data = await req.manager.checkBotPing(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/bots/:id/scoreboard", (req, res) => {
  try {
    const data = req.manager.getBotScoreboard(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/bots/:id/inventory", (req, res) => {
  try {
    const inventory = req.manager.getBotInventory(req.params.id);
    res.json({ ok: true, inventory });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/inventory/equip", async (req, res) => {
  try {
    const inventory = await req.manager.equipBotSlot(req.params.id, req.body?.slot);
    res.json({ ok: true, inventory });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Player Vault (/pv 1 - 4) & Stash Inventory (except Hotbar)
app.get("/api/bots/:id/pv", (req, res) => {
  try {
    const data = req.manager.getBotPv(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/pv/open", async (req, res) => {
  try {
    const data = await req.manager.openBotPv(req.params.id, req.body?.pvNumber);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/pv/close", (req, res) => {
  try {
    const data = req.manager.closeBotPv(req.params.id);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/pv/stash", async (req, res) => {
  try {
    const data = await req.manager.stashBotToPv(req.params.id, req.body?.pvNumber, Boolean(req.body?.autoClose));
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/pv/stash-all", async (req, res) => {
  try {
    const fromPv = Number(req.body?.from) || 1;
    const toPv = Number(req.body?.to) || 4;
    const data = await req.manager.stashBotAutoPv(req.params.id, fromPv, toPv);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/pv/shift-click", async (req, res) => {
  try {
    const data = await req.manager.shiftClickBotPv(req.params.id, req.body?.slot);
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Enchant & Reforge Catalog + Controls
app.get("/api/craft/catalog", (req, res) => {
  res.json({
    ok: true,
    categories: craftData.ITEM_CATEGORIES,
    romanLevels: craftData.ROMAN_LEVELS,
    enchants: craftData.ENCHANT_LIST,
    reforges: craftData.REFORGE_LIST,
    reforgeTiers: craftData.REFORGE_TIERS,
    stations: craftData.DEFAULT_STATIONS
  });
});

app.post("/api/bots/:id/enchant/start", (req, res) => {
  try {
    const data = req.manager.startBotCraft(req.params.id, "enchant", req.body || {});
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/reforge/start", (req, res) => {
  try {
    const data = req.manager.startBotCraft(req.params.id, "reforge", req.body || {});
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/craft/stop", (req, res) => {
  try {
    const craft = req.manager.stopBotCraft(req.params.id);
    res.json({ ok: true, craft });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Auto Gom đồ (Single bot)
app.post("/api/bots/:id/dump/start", (req, res) => {
  try {
    const data = req.manager.startBotDump(req.params.id, req.body || {});
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/dump/stop", (req, res) => {
  try {
    const dump = req.manager.stopBotDump(req.params.id);
    res.json({ ok: true, dump });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Guild Mission Automation (10 200 8 -> NPC East -> Slots 13, 14, 15)
app.post("/api/bots/:id/mission/scan", async (req, res) => {
  try {
    const missions = await req.manager.scanBotMissions(req.params.id, req.body || {});
    res.json({ ok: true, missions });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/mission/start", (req, res) => {
  try {
    const data = req.manager.startBotMissions(req.params.id, req.body || {});
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/mission/stop", (req, res) => {
  try {
    const mission = req.manager.stopBotMissions(req.params.id);
    res.json({ ok: true, mission });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/bots/:id/chat", (req, res) => {
  try {
    const ok = req.manager.sendChat(req.params.id, req.body.message);
    res.json({ ok });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Logs & Pinned Sync
app.post("/api/pinned", (req, res) => {
  const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
  req.manager.setPinnedIds(ids);
  res.json({ ok: true, count: req.manager.pinnedIds.size });
});

app.get("/api/logs", (req, res) => {
  const accountId = req.query.accountId || "pinned";
  res.json({ ok: true, logs: req.manager.getLogs(accountId) });
});

app.delete("/api/logs", (req, res) => {
  const accountId = req.query.accountId || "all";
  req.manager.clearLogs(accountId);
  res.json({ ok: true });
});

// Settings & Maps
app.put("/api/settings", (req, res) => {
  try {
    const settings = req.manager.updateSettings(req.body);
    res.json({ ok: true, settings });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/maps", (req, res) => {
  try {
    const map = req.manager.upsertMap(req.body);
    res.json({ ok: true, map, settings: req.manager.getSettings() });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete("/api/maps/:id", (req, res) => {
  try {
    req.manager.deleteMap(req.params.id);
    res.json({ ok: true, settings: req.manager.getSettings() });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Luôn trả JSON cho các API không tồn tại (không trả HTML <!DOCTYPE>)
app.use("/api", (req, res) => {
  res.status(404).json({ ok: false, error: `Không tìm thấy API: ${req.method} ${req.originalUrl}` });
});

// Graceful Shutdown
function shutdown() {
  console.log("\n[SERVER] Đang dừng toàn bộ bot của tất cả người dùng và thoát...");
  for (const mgr of userManagers.values()) {
    try { mgr.shutdownAll(); } catch (e) {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function getLanIPs() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  const rank = (ip) => {
    if (ip.startsWith("192.168.")) return 0;
    if (ip.startsWith("10.")) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    return 3;
  };
  return ips.sort((a, b) => rank(a) - rank(b));
}

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(`[SERVER] Cổng ${PORT} đã có tiến trình khác sử dụng (EADDRINUSE). Thoát để tránh vòng lặp.`);
    process.exit(1);
  }
  console.error("[SERVER] Lỗi HTTP server:", err && err.message ? err.message : err);
});

server.listen(PORT, HOST, () => {
  console.log("====================================================");
  console.log("  LUCKYVN MANAGER (Multi-User Web Accounts) đang chạy!");
  console.log(`  Trên máy tính : http://localhost:${PORT}`);
  for (const ip of getLanIPs()) {
    console.log(`  Trên điện thoại (cùng Wi-Fi): http://${ip}:${PORT}`);
  }
  console.log(`  Tài khoản Web : ${authStore.getUserCount()} tài khoản đã đăng ký (mỗi user dữ liệu riêng biệt)`);
  console.log("====================================================");

  if (String(process.env.AUTO_START_BOTS || "").toLowerCase() === "true") {
    console.log("[CLOUD] AUTO_START_BOTS=true -> tự động khởi chạy bot của các tài khoản Web sau 3 giây...");
    setTimeout(() => {
      for (const user of authStore.listUsers()) {
        const mgr = getManagerForUser(user);
        if (mgr.accounts.length > 0) {
          mgr.startMultiple().catch(err => console.error(`[CLOUD] Auto-start (${user.username}) error:`, err));
        }
      }
    }, 3000);
  }

  // Đồng bộ tự động tài khoản & dữ liệu giữa Local PC và Render khi khởi động (và định kỳ 3 phút chống Render Free ngủ)
  const configuredRender = getConfiguredRenderUrl();
  if (configuredRender) {
    setTimeout(() => {
      syncAllLocalUsersWithPeers().catch(() => {});
    }, 4000).unref();
    setInterval(() => {
      syncAllLocalUsersWithPeers().catch(() => {});
    }, 3 * 60 * 1000).unref();
  }

  // Tự ping giữ ấm mỗi 4 phút trên Render (kết hợp UptimeRobot mỗi 5 phút trỏ vào /api/health để không ngủ sau 15 phút)
  const externalUrl = String(process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (externalUrl) {
    console.log(`[RENDER] Phát hiện URL công khai: ${externalUrl}`);
    const pingSelf = () => {
      const opts = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(8000) }
        : {};
      fetch(`${externalUrl}/api/health`, opts).catch(() => {});
    };
    setInterval(pingSelf, 4 * 60 * 1000).unref();
  }
});
