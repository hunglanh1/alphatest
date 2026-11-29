const fs = require("fs");
const path = require("path");
const { DEFAULT_SETTINGS, DEFAULT_ACCOUNTS, clone } = require("./defaultConfig");

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "..", "data");

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (e) {
    console.error(`[STORAGE] Lỗi đọc ${filePath}:`, e.message);
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = filePath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function mergeSettings(saved) {
  const base = clone(DEFAULT_SETTINGS);
  if (!saved || typeof saved !== "object") return base;

  const mergedMaps = saved.maps && Object.keys(saved.maps).length > 0 ? { ...saved.maps } : base.maps;
  if (saved.maps && !mergedMaps.map1_mine && base.maps.map1_mine) {
    mergedMaps.map1_mine = clone(base.maps.map1_mine);
  }

  return {
    server: { ...base.server, ...(saved.server || {}) },
    maps: mergedMaps,
    autoTool: {
      ...base.autoTool,
      ...(saved.autoTool || {}),
      customBlockTools: {
        ...base.autoTool.customBlockTools,
        ...((saved.autoTool && saved.autoTool.customBlockTools) || {})
      }
    },
    combat: { ...base.combat, ...(saved.combat || {}) },
    autoStash: { ...base.autoStash, ...(saved.autoStash || {}) },
    navigation: {
      ...base.navigation,
      ...(saved.navigation || {})
    }
  };
}

function normalizeAccount(acc, index = 0) {
  return {
    id: acc.id || `acc_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 7)}`,
    username: String(acc.username || "").trim(),
    password: String(acc.password || ""),
    mapId: String(acc.mapId || "3"),
    auth: acc.auth === "microsoft" ? "microsoft" : "offline",
    host: String(acc.host || "").trim(),
    port: acc.port ? Number(acc.port) : null,
    version: String(acc.version || "").trim(),
    proxy: String(acc.proxy || "").trim(),
    autoReconnect: acc.autoReconnect !== false,
    autoPrestige: acc.autoPrestige !== false,
    note: String(acc.note || "").trim()
  };
}

function parseAccountsSeed(rawSeed) {
  if (!rawSeed || !String(rawSeed).trim()) return [];
  const entries = String(rawSeed)
    .split(/[\r\n;]+/)
    .map(s => s.trim())
    .filter(Boolean);
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const parts = entries[i].split(":").map(s => s.trim());
    const username = parts[0];
    if (!username) continue;
    const password = parts[1] || "";
    const mapId = parts[2] || "3";
    const proxy = parts.length > 3 ? parts.slice(3).join(":") : "";
    out.push(normalizeAccount({
      id: `seed_${i + 1}_${username.replace(/[^a-zA-Z0-9_]/g, "")}`,
      username,
      password,
      mapId,
      proxy,
      auth: "offline",
      autoReconnect: true,
      note: "Auto-seed (Cloud ENV)"
    }, i));
  }
  return out;
}

/**
 * Tạo bộ lưu trữ cô lập riêng cho từng thư mục người dùng (DATA_DIR/users/<userId>/).
 * Mỗi người dùng có accounts.json, settings.json, stats.json hoàn toàn độc lập.
 */
function createStorage(baseDir, opts = {}) {
  const dir = path.resolve(baseDir || DATA_DIR);
  const ACCOUNTS_FILE = path.join(dir, "accounts.json");
  const SETTINGS_FILE = path.join(dir, "settings.json");
  const STATS_FILE = path.join(dir, "stats.json");
  const META_FILE = path.join(dir, "sync-meta.json");
  const useDefaultAccounts = Boolean(opts.useDefaultAccounts);
  const seedString = typeof opts.seedString === "string" ? opts.seedString : "";

  function loadSettings() {
    ensureDir(dir);
    const saved = readJsonSafe(SETTINGS_FILE, null);
    const merged = mergeSettings(saved);
    if (!fs.existsSync(SETTINGS_FILE)) {
      writeJsonAtomic(SETTINGS_FILE, merged);
    }
    return merged;
  }

  function saveSettings(settings) {
    const merged = mergeSettings(settings);
    writeJsonAtomic(SETTINGS_FILE, merged);
    return merged;
  }

  function loadAccounts() {
    ensureDir(dir);
    const saved = readJsonSafe(ACCOUNTS_FILE, null);
    if (!Array.isArray(saved)) {
      const seeded = parseAccountsSeed(seedString);
      const initial = seeded.length > 0
        ? seeded
        : (useDefaultAccounts ? clone(DEFAULT_ACCOUNTS) : []);
      writeJsonAtomic(ACCOUNTS_FILE, initial);
      return initial;
    }
    return saved.map((a, idx) => normalizeAccount(a, idx));
  }

  function saveAccounts(accounts) {
    const normalized = accounts.map((a, idx) => normalizeAccount(a, idx));
    writeJsonAtomic(ACCOUNTS_FILE, normalized);
    return normalized;
  }

  function loadStats() {
    ensureDir(dir);
    const saved = readJsonSafe(STATS_FILE, null);
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }

  function saveStats(statsMap) {
    writeJsonAtomic(STATS_FILE, statsMap || {});
    return statsMap;
  }

  let statsWriteInFlight = false;
  async function saveStatsAsync(statsMap) {
    if (statsWriteInFlight) return;
    statsWriteInFlight = true;
    try {
      ensureDir(dir);
      const tmpPath = STATS_FILE + ".tmp";
      await fs.promises.writeFile(tmpPath, JSON.stringify(statsMap || {}, null, 2), "utf8");
      await fs.promises.rename(tmpPath, STATS_FILE);
    } catch (e) {
      try { writeJsonAtomic(STATS_FILE, statsMap || {}); } catch {}
    } finally {
      statsWriteInFlight = false;
    }
  }

  function loadSyncMeta() {
    ensureDir(dir);
    const saved = readJsonSafe(META_FILE, null);
    return {
      updatedAt: saved && Number(saved.updatedAt) > 0 ? Number(saved.updatedAt) : 0
    };
  }

  function saveSyncMeta(meta) {
    const clean = {
      updatedAt: meta && Number(meta.updatedAt) > 0 ? Number(meta.updatedAt) : Date.now()
    };
    writeJsonAtomic(META_FILE, clean);
    return clean;
  }

  return {
    dir,
    loadSettings,
    saveSettings,
    loadAccounts,
    saveAccounts,
    loadStats,
    saveStats,
    saveStatsAsync,
    loadSyncMeta,
    saveSyncMeta
  };
}

const defaultStore = createStorage(DATA_DIR, {
  useDefaultAccounts: true,
  seedString: process.env.ACCOUNTS_SEED || ""
});

module.exports = {
  DATA_DIR,
  createStorage,
  normalizeAccount,
  parseAccountsSeed,
  loadSettings: defaultStore.loadSettings,
  saveSettings: defaultStore.saveSettings,
  loadAccounts: defaultStore.loadAccounts,
  saveAccounts: defaultStore.saveAccounts,
  loadStats: defaultStore.loadStats,
  saveStats: defaultStore.saveStats
};
