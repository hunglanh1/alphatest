const EventEmitter = require("events");
const dns = require("dns");
const net = require("net");
const os = require("os");
const { Vec3 } = require("vec3");

// Nạp lười (Lazy-load) các thư viện Minecraft nặng để server.js mở web trong ~0.15 giây thay vì chờ 10-20s trên Render!
let _mineflayer = null;
let _pathfinderMod = null;
let _minecraftData = null;
let _socksMod = null;
let _SmartNavigator = null;

function getMineflayer() {
  if (!_mineflayer) _mineflayer = require("mineflayer");
  return _mineflayer;
}
function getPathfinderMod() {
  if (!_pathfinderMod) _pathfinderMod = require("mineflayer-pathfinder");
  return _pathfinderMod;
}
function getSocksClient() {
  if (!_socksMod) _socksMod = require("socks").SocksClient;
  return _socksMod;
}
function getSmartNavigatorClass() {
  if (!_SmartNavigator) _SmartNavigator = require("./SmartNavigator");
  return _SmartNavigator;
}

const MC_DATA_CACHE = new Map();
const SRV_TARGET_CACHE = new Map(); // host:port -> { host, port, expiresAt }

function getPreferredLocalInterface() {
  if (process.env.RENDER === "true") return null;
  try {
    const nets = os.networkInterfaces();
    const candidates = [];
    for (const [ifName, list] of Object.entries(nets || {})) {
      const lowerName = String(ifName || "").toLowerCase();
      // Bỏ qua các card mạng ảo / VPN / Tailscale / máy ảo để bot đi thẳng qua Wi-Fi hoặc LAN thật của máy!
      if (/tailscale|zerotier|wireguard|openvpn|hamachi|radmin|vpn|vmware|virtualbox|vbox|hyper-v|vethernet|wsl|docker|loopback|teredo|isatap/.test(lowerName)) {
        continue;
      }
      for (const netInfo of list || []) {
        if (netInfo.family !== "IPv4" || netInfo.internal) continue;
        const ip = String(netInfo.address || "").trim();
        // Bỏ qua APIPA (169.254.x.x = chưa có mạng) và dải CGNAT/VPN (100.64-127.x.x)
        if (!ip || ip.startsWith("169.254.") || ip.startsWith("127.")) continue;
        if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) continue;

        let priority = 3;
        if (/wi-?fi|wlan|wireless/.test(lowerName)) priority = 0; // Ưu tiên tuyệt đối Wi-Fi của máy!
        else if (/ethernet|lan|local area/.test(lowerName)) priority = 1; // Kế tiếp là dây mạng LAN thật
        else if (ip.startsWith("192.168.") || ip.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) priority = 2;

        candidates.push({ name: ifName, ip, priority });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.priority - b.priority);
    return candidates[0];
  } catch (e) {
    return null;
  }
}

function getMcDataCached(version) {
  if (!version) return null;
  let d = MC_DATA_CACHE.get(version);
  if (!d) {
    if (!_minecraftData) _minecraftData = require("minecraft-data");
    d = _minecraftData(version);
    MC_DATA_CACHE.set(version, d);
  }
  return d;
}
const {
  DEFAULT_STATIONS,
  chuanHoaUnicode,
  matchItemCategory,
  parseEnchantsOnItem,
  checkEnchantTargets,
  parseReforgeOnItem,
  checkReforgeTargets,
  numberToRoman
} = require("./craftData");
const {
  DEFAULT_MISSION_CONFIG,
  parseGuildMissionSlot
} = require("./missionData");

const BLOCK_BO_QUA = new Set([
  "air", "cave_air", "void_air",
  "water", "flowing_water", "lava", "flowing_lava",
  "bedrock", "barrier", "command_block", "light"
]);

const ENTITY_HOLOGRAM = new Set([
  "armor_stand", "text_display", "item_display", "block_display", "marker"
]);

const ENTITY_KHONG_DANH = new Set([
  "armor_stand", "text_display", "item_display", "block_display", "marker",
  "item", "experience_orb", "arrow", "spectral_arrow", "trident",
  "area_effect_cloud", "falling_block", "boat", "chest_boat", "minecart",
  "item_frame", "glow_item_frame", "painting", "leash_knot", "end_crystal",
  "firework_rocket", "snowball", "egg", "ender_pearl", "potion",
  "fishing_bobber", "lightning_bolt", "tnt"
]);

const SMALL_CAPS_MAP = {
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ǫ": "q", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z"
};

function chuanHoaSmallCaps(str) {
  if (!str) return "";
  return String(str).replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/g, ch => SMALL_CAPS_MAP[ch] || ch);
}

function phanTichSoTien(rawStr) {
  if (rawStr == null) return null;
  const cleaned = chuanHoaSmallCaps(String(rawStr))
    .replace(/[$₫€£,\s]/g, "")
    .trim();
  const m = cleaned.match(/^([0-9]+(?:\.[0-9]+)?)(qa|qi|sx|sp|oc|no|dc|k|m|b|t|q)?$/i);
  if (!m) return null;
  let num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const suffix = (m[2] || "").toLowerCase();
  const mults = {
    k: 1e3,
    m: 1e6,
    b: 1e9,
    t: 1e12,
    q: 1e15,
    qa: 1e15,
    qi: 1e18,
    sx: 1e21,
    sp: 1e24,
    oc: 1e27,
    no: 1e30,
    dc: 1e33
  };
  if (suffix && mults[suffix]) num *= mults[suffix];
  return num;
}

function xoaMaMau(str) {
  if (!str) return "";
  return String(str)
    .replace(/§[0-9a-fk-orx]/gi, "")
    .replace(/&#[0-9a-f]{6}/gi, "")
    .replace(/&[0-9a-fk-orx]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function trichXuatTextTuChat(val, depth = 0) {
  if (val == null || depth > 12) return "";
  if (typeof val === "string") {
    const trimmed = val.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        const extracted = trichXuatTextTuChat(parsed, depth + 1);
        if (extracted) return xoaMaMau(extracted);
      } catch (e) {}
    }
    return xoaMaMau(trimmed);
  }
  if (Array.isArray(val)) {
    return xoaMaMau(val.map(v => trichXuatTextTuChat(v, depth + 1)).filter(Boolean).join(""));
  }
  if (typeof val === "object") {
    // Hỗ trợ đầy đủ Prismarine-NBT (Minecraft 1.20.5 / 1.21+ cho customName & TextDisplay)
    if (typeof val.type === "string" && "value" in val) {
      if (val.type === "string") return xoaMaMau(String(val.value || ""));
      if (val.type === "compound") return trichXuatTextTuChat(val.value, depth + 1);
      if (val.type === "list") {
        if (val.value && Array.isArray(val.value.value)) {
          return trichXuatTextTuChat(val.value.value, depth + 1);
        }
        return trichXuatTextTuChat(val.value, depth + 1);
      }
      return "";
    }

    // Mineflayer ChatMessage object
    if (val.json && typeof val.json === "object" && val.json !== val) {
      const fromJson = trichXuatTextTuChat(val.json, depth + 1);
      if (fromJson) return fromJson;
    }

    let out = "";
    // MC 1.20.3+ NBT compound list bọc text trong key rỗng ""
    if (val[""] !== undefined) out += trichXuatTextTuChat(val[""], depth + 1);
    if (val.text !== undefined) out += trichXuatTextTuChat(val.text, depth + 1);
    else if (val.value !== undefined) out += trichXuatTextTuChat(val.value, depth + 1);

    if (val.extra !== undefined) {
      out += trichXuatTextTuChat(val.extra, depth + 1);
    }
    if (val.with !== undefined) {
      const w = trichXuatTextTuChat(val.with, depth + 1);
      if (w) out += (out ? " " : "") + w;
    }
    if (!out && typeof val.toString === "function") {
      const s = val.toString();
      if (s && s !== "[object Object]") out = s;
    }
    return xoaMaMau(out);
  }
  return "";
}

function parseProxyString(raw) {
  if (!raw || !raw.trim()) return null;
  let cleaned = raw.trim().replace(/^socks5h?:\/\//i, "");
  let userId = null;
  let password = null;
  let hostPort = cleaned;

  if (cleaned.includes("@")) {
    const [authPart, hp] = cleaned.split("@");
    hostPort = hp;
    const [u, ...p] = authPart.split(":");
    userId = u;
    password = p.join(":");
    const [host, portStr] = hostPort.split(":");
    const port = Number(portStr);
    if (!host || !port) return null;
    return { host, port, userId, password };
  }

  const parts = cleaned.split(":");
  if (parts.length === 2) {
    const port = Number(parts[1]);
    if (!parts[0] || !port) return null;
    return { host: parts[0], port };
  }
  if (parts.length >= 4) {
    const port = Number(parts[1]);
    if (!parts[0] || !port) return null;
    return { host: parts[0], port, userId: parts[2], password: parts.slice(3).join(":") };
  }
  return null;
}

// Giới hạn số bot đồng thời bắt tay TCP + giải nén chunk spawn (tránh nghẽn Event Loop & Anti-Bot đá socketClosed khi bật 20 acc!)
const MAX_CONCURRENT_HANDSHAKES = Math.max(1, Number(process.env.MAX_CONCURRENT_HANDSHAKES) || 2);
let activeHandshakes = 0;
const handshakeWaiters = [];

function acquireHandshakeSlot() {
  if (activeHandshakes < MAX_CONCURRENT_HANDSHAKES) {
    activeHandshakes++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    handshakeWaiters.push(resolve);
  });
}

function releaseHandshakeSlot() {
  if (handshakeWaiters.length > 0) {
    const next = handshakeWaiters.shift();
    setTimeout(() => next(), 600);
  } else {
    activeHandshakes = Math.max(0, activeHandshakes - 1);
  }
}

// Danh sách 7 ô Mastery cố định trên bảng 9x4 (/mastery - UPGRADES): Ô 11..17 (1-based) => index 10..16 (0-based)
const MASTERY_SLOTS = [
  { key: "money", label: "Wealthy (Money)", shortName: "Wealthy", booster: "Money", defaultMax: 275, icon: "💰", slot1Based: 11, slotIndex: 10, keywords: ["wealthy", "money", "tiền", "tien", "coin", "xu"] },
  { key: "exp", label: "Wisdom (EXP)", shortName: "Wisdom", booster: "EXP", defaultMax: 275, icon: "⭐", slot1Based: 12, slotIndex: 11, keywords: ["wisdom", "exp", "xp", "kinh nghiệm", "kinh nghiem"] },
  { key: "fortune", label: "Lucky (Fortune)", shortName: "Lucky", booster: "Fortune", defaultMax: 250, icon: "💎", slot1Based: 13, slotIndex: 12, keywords: ["lucky", "fortune", "gia tài", "gia tai", "may mắn", "may man"] },
  { key: "mining_speed", label: "Haste (Mining Speed)", shortName: "Haste", booster: "Mining speed", defaultMax: 100, icon: "⛏", slot1Based: 14, slotIndex: 13, keywords: ["haste", "mining speed", "speed", "tốc độ đào", "toc do dao"] },
  { key: "drop", label: "Treasure Hunter (Drop Fortune)", shortName: "Treasure Hunter", booster: "Drop Fortune", defaultMax: 250, icon: "🎁", slot1Based: 15, slotIndex: 14, keywords: ["treasure hunter", "drop fortune", "drop", "rơi", "roi", "loot"] },
  { key: "magic", label: "Serendipity (Magic Find)", shortName: "Serendipity", booster: "Magic Find", defaultMax: 175, icon: "✨", slot1Based: 16, slotIndex: 15, keywords: ["serendipity", "magic find", "magic", "phép", "phep", "ma thuật", "ma thuat"] },
  { key: "intelligence", label: "Arcane Mind (Intelligence)", shortName: "Arcane Mind", booster: "Intelligence", defaultMax: 175, icon: "🧠", slot1Based: 17, slotIndex: 16, keywords: ["arcane mind", "intelligence", "intel", "trí tuệ", "tri tue", "mana"] }
];

class BotInstance extends EventEmitter {
  constructor(account, getSettingsFn, initialStats = null) {
    super();
    this.account = { ...account };
    this.getSettings = getSettingsFn;
    this._navigator = null;

    this.bot = null;
    this.shuttingDown = true;
    this.isPinned = false;
    this.runToken = 0;

    // Runtime states (100% isolated per bot)
    this.loggedIn = false;
    this.loginStarted = false;
    this.loginCompleted = false;
    this.bootPhase = "disconnected"; // disconnected | logging_in | entering_boxmining | in_boxmining | ready
    this.lastWorkingVersion = null;
    this.fallbackVersionIdx = 0;
    this.consecutivePreLoginCloses = 0;
    this.pingMs = null;
    this.pingSource = null;
    this.pingUpdatedAt = null;
    this.lastKeepAliveAt = null;
    this.lowCpuActive = false;
    this.idlePosHeartbeat = null;
    this._stateEmitTimer = null;
    this._lastStateEmitAt = 0;
    this.warpSelected = false;
    this.waitingForWarpMenu = false;
    this.autoclickSent = false;
    this.dangDoiDungCu = false;
    this.lanDoiDungCuCuoi = 0;
    this.combatActive = false;
    this.dangTanCong = false;
    this.thoiGianBatDauCombat = 0;
    this.dangQuayVeViTri = false;
    this.lanDanhCuoiTheoEntity = new Map();
    this.thoiGianAutoclickCuoi = Date.now();
    this.dangThucThiVaoDao = false;
    this.navAbortSeq = 0;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;
    this.afkActive = false;
    this.thoiGianBatDauAfk = 0;

    // Timers & Intervals
    this.antiAfkInterval = null;
    this.autoToolInterval = null;
    this.killAuraInterval = null;
    this.watchdogInterval = null;
    this.telemetryInterval = null;
    this.reconnectTimer = null;
    this.vaoDaoCooldownTimer = null;
    this.jumpTimer = null;
    this.returnPosTimer = null;

    // UI Status & Metrics
    this.status = "stopped"; // stopped | connecting | logging_in | warping | moving | mining | combat | reconnecting | error
    this.statusText = "Đã dừng";
    this.startedAt = null;
    this.lastError = null;
    this.reconnectCount = 0;
    this.attackCount = 0;
    this.lastCombatHitAt = 0;
    this.lastCombatDiagLogAt = 0;
    this.logs = [];
    this.maxLogs = 35;

    // Progression Stats (XP / Prestige & Ascension từ /ascension / AFK Gift Points)
    this.stats = {
      xpLevel: initialStats?.xpLevel ?? null,
      xpProgress: initialStats?.xpProgress ?? 0,
      xpPoints: initialStats?.xpPoints ?? null,
      serverLevel: initialStats?.serverLevel ?? null,
      money: typeof initialStats?.money === "number" ? initialStats.money : null,
      moneyRaw: initialStats?.moneyRaw ?? null,
      prestige: initialStats?.prestige ?? null,
      ascension: initialStats?.ascension ?? null,
      afkGiftPoints: Number(initialStats?.afkGiftPoints) || 0,
      mastery: initialStats?.mastery || null,
      scoreboardLines: [],
      actionBarText: "",
      updatedAt: initialStats?.updatedAt || null
    };
    this.masteryCheckedThisSession = false;
    this.afkCycleStartAt = null;
    this.rawScoreItems = new Map();
    this.afkGiftInterval = null;
    this.autoAscensionInterval = null;
    this.lastAutoAscensionAt = 0;
    this.autoHoiSucInterval = null;
    this.lastAutoHoiSucAt = 0;
    this.autoDailyInterval = null;
    this.lastAutoDailyAt = 0;
    this.lastUpgradeFailAt = 0;
    this.lastInventory = null;
    this.manualWindowBusy = false;
    this.activePvNumber = null;
    this.autoStashInterval = null;
    this.dangTuDongCatDo = false;
    this.lastAutoStashAt = 0;
    this.autoStashFullCooldownUntil = 0;
    this.nextAutoStashPv = null;

    // Auto Enchant / Reforge state
    this.craftCancel = false;
    this.craftState = {
      active: false,
      type: null,
      phase: "idle",
      message: "",
      rolls: 0,
      maxRolls: 0,
      item: null,
      currentEnchants: {},
      currentReforge: null,
      matched: false,
      startedAt: null
    };

    // Auto Gom đồ (Dump PV 1-4 + Main Inventory tại khu AFK)
    this.dumpCancel = false;
    this.dumpState = {
      active: false,
      phase: "idle",
      message: "",
      droppedPvSlots: 0,
      droppedMainSlots: 0,
      startedAt: null
    };

    // Guild Mission Automation (Ô 13, 14, 15 trên bảng 9x3 tại NPC 10 200 8 hướng East)
    this.missionCancel = false;
    this.missionState = {
      active: false,
      phase: "idle",
      message: "",
      activeSlot1Based: null,
      missions: [],
      lastScanAt: null,
      startedAt: null
    };
  }

  get navigator() {
    if (!this._navigator) {
      const NavClass = getSmartNavigatorClass();
      this._navigator = new NavClass(this);
    }
    return this._navigator;
  }

  updateAccount(newAccount) {
    const prevMapId = this.account ? this.account.mapId : null;
    const prevAutoPrestige = this.account ? this.account.autoPrestige !== false : true;
    this.account = { ...this.account, ...newAccount };
    const nextAutoPrestige = this.account.autoPrestige !== false;
    const mapChanged = Boolean(newAccount && newAccount.mapId && newAccount.mapId !== prevMapId);
    if (prevAutoPrestige !== nextAutoPrestige) {
      this.log(`[PRESTIGE] Đã ${nextAutoPrestige ? "BẬT" : "TẮT"} chế độ tự động nâng Prestige cho tài khoản này.`, "info");
    }
    this.emitState();

    // Khi tài khoản đang chạy mà người dùng đổi sang map khác -> tự động hủy di chuyển/farm cũ và warp lại ngay!
    if (mapChanged && !this.shuttingDown && this.bot && this.bot.entity) {
      const nextMap = this.getMapConfig();
      if (this.craftState.active || this.dumpState.active || this.missionState.active) {
        this.log(`[ĐỔI MAP] Đã lưu map mới [${nextMap.name}] (tác vụ đặc biệt đang chạy, sẽ áp dụng ngay sau khi hoàn tất).`, "info");
      } else {
        this.switchMapLive().catch(err => {
          this.log(`[ĐỔI MAP] Lỗi tự động warp sang [${nextMap.name}]: ${err.message}`, "error");
        });
      }
    }
  }

  async switchMapLive() {
    if (this.shuttingDown || !this.bot || !this.bot.entity) return false;
    const token = this.runToken;
    const nextMap = this.getMapConfig();

    // Hủy lập tức mọi tác vụ di chuyển/đào/đánh/AFK/warp cũ mà KHÔNG cần ngắt kết nối server
    this.setLowCpuMode(false);
    this.navAbortSeq++;
    const myNavSeq = this.navAbortSeq;
    this.dangThucThiVaoDao = false;
    this.waitingForWarpMenu = false;
    this.warpSelected = false;
    this.warpRetryCount = 0;
    this.autoclickSent = false;
    this.afkActive = false;
    this.dangQuayVeViTri = false;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;

    this.stopAfkGiftTimer();
    this.stopAutoTool();
    this.stopKillAura();
    if (this.vaoDaoCooldownTimer) {
      clearTimeout(this.vaoDaoCooldownTimer);
      this.vaoDaoCooldownTimer = null;
    }

    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
    try { this.bot.clearControlStates(); } catch (e) {}
    try { if (this.bot.currentWindow) this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}

    this.log(`[ĐỔI MAP] Đang tự động warp sang [${nextMap.name}]...`, "info");
    await this.sleep(80);
    if (this.shuttingDown || !this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) {
      return false;
    }

    await this.vaoDao(token, { skipLobby: true });
    return true;
  }

  getMapConfig() {
    const settings = this.getSettings();
    const maps = settings.maps || {};
    return maps[this.account.mapId] || maps["3"] || Object.values(maps)[0];
  }

  getConfig() {
    const settings = this.getSettings();
    const srv = settings.server || {};
    return {
      host: this.account.host || srv.host || "mc.luckyvn.com",
      port: Number(this.account.port || srv.port || 25565),
      version: this.account.version || srv.version || false,
      auth: this.account.auth || srv.auth || "offline",
      lobbyCommand: srv.lobbyCommand || "/boxmining",
      warpCommand: srv.warpCommand || "/warps",
      autoclickCommand: srv.autoclickCommand || "/autoclick",
      reconnectDelayMs: Number(srv.reconnectDelayMs) || 6000,
      autoAscensionMinutes: srv.autoAscensionMinutes !== undefined ? Number(srv.autoAscensionMinutes) : 5,
      lowCpuMode: srv.lowCpuMode !== false,
      autoTool: settings.autoTool,
      combat: settings.combat,
      autoStash: settings.autoStash || { enabled: true, fromPv: 1, toPv: 4, minEmptyMainSlots: 0, checkIntervalMs: 5000, cooldownMs: 30000 }
    };
  }

  log(msg, level = "info") {
    const entry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      time: new Date().toLocaleTimeString("vi-VN", { hour12: false }),
      accountId: this.account.id,
      username: this.account.username,
      level,
      message: String(msg)
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.shift();
    }
    this.emit("log", entry);
  }

  setStatus(status, statusText) {
    this.status = status;
    this.statusText = statusText || status;
    this.emitState(true);
  }

  getState() {
    const mapCfg = this.getMapConfig();
    const pos = this.bot && this.bot.entity && this.bot.entity.position
      ? {
          x: Number(this.bot.entity.position.x.toFixed(1)),
          y: Number(this.bot.entity.position.y.toFixed(1)),
          z: Number(this.bot.entity.position.z.toFixed(1))
        }
      : null;

    const held = this.bot && this.bot.heldItem
      ? {
          name: this.bot.heldItem.name,
          displayName: this.bot.heldItem.displayName || this.bot.heldItem.name,
          durabilityLeft: this.doBenConLai(this.bot.heldItem)
        }
      : null;

    return {
      id: this.account.id,
      username: this.account.username,
      mapId: this.account.mapId,
      mapName: mapCfg ? mapCfg.name : this.account.mapId,
      mode: mapCfg ? (mapCfg.mode || "mine") : "mine",
      autoPrestige: this.account.autoPrestige !== false,
      running: !this.shuttingDown,
      status: this.status,
      statusText: this.statusText,
      position: pos,
      health: this.bot && typeof this.bot.health === "number" ? Math.round(this.bot.health) : null,
      food: this.bot && typeof this.bot.food === "number" ? Math.round(this.bot.food) : null,
      heldItem: held,
      startedAt: this.startedAt,
      reconnectCount: this.reconnectCount,
      attackCount: this.attackCount,
      lastError: this.lastError,
      pingMs: typeof this.pingMs === "number" ? this.pingMs : null,
      pingSource: this.pingSource || null,
      pingUpdatedAt: this.pingUpdatedAt || null,
      mcVersion: (this.bot && this.bot.version) || this.lastWorkingVersion || null,
      lowCpuActive: Boolean(this.lowCpuActive),
      afkActive: this.afkActive,
      afkStartedAt: this.afkActive ? this.thoiGianBatDauAfk : null,
      afkCycleStartAt: this.afkActive ? this.afkCycleStartAt : null,
      stats: {
        xpLevel: this.stats.xpLevel,
        xpProgress: this.stats.xpProgress,
        xpPoints: this.stats.xpPoints,
        serverLevel: this.stats.serverLevel,
        money: this.stats.money,
        moneyRaw: this.stats.moneyRaw,
        prestige: this.stats.prestige,
        ascension: this.stats.ascension,
        afkGiftPoints: this.stats.afkGiftPoints,
        mastery: this.stats.mastery || null,
        updatedAt: this.stats.updatedAt
      },
      craft: { ...this.craftState },
      dump: { ...this.dumpState },
      mission: {
        ...this.missionState,
        missions: Array.isArray(this.missionState.missions)
          ? this.missionState.missions.map(m => ({ ...m }))
          : []
      }
    };
  }

  // ==================== BỘ ĐẾM QUÀ AFK (10 PHÚT = +1 ĐIỂM QUÀ) ====================
  startAfkGiftTimer() {
    this.stopAfkGiftTimer();
    const CYCLE_MS = 10 * 60 * 1000; // 10 phút = 600,000ms
    this.afkCycleStartAt = Date.now();
    this.afkGiftInterval = setInterval(() => {
      if (!this.afkActive || !this.afkCycleStartAt || this.shuttingDown || !this.bot || !this.bot.entity) {
        this.stopAfkGiftTimer();
        return;
      }
      const elapsed = Date.now() - this.afkCycleStartAt;
      if (elapsed >= CYCLE_MS) {
        const earned = Math.floor(elapsed / CYCLE_MS);
        this.stats.afkGiftPoints = (Number(this.stats.afkGiftPoints) || 0) + earned;
        this.stats.updatedAt = Date.now();
        this.afkCycleStartAt += earned * CYCLE_MS;
        this.log(`[AFK] 🎁 Hoàn thành 10 phút AFK: +${earned} điểm quà AFK! (Tổng tích lũy: ${this.stats.afkGiftPoints} điểm)`, "success");
        this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
        this.emitState();
      }
    }, 1000);
    this.emitState();
  }

  stopAfkGiftTimer() {
    if (this.afkGiftInterval) {
      clearInterval(this.afkGiftInterval);
      this.afkGiftInterval = null;
    }
    this.afkCycleStartAt = null;
  }

  resetAfkGiftPoints() {
    this.stats.afkGiftPoints = 0;
    this.stats.updatedAt = Date.now();
    this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
    this.emitState();
    return this.stats.afkGiftPoints;
  }

  // ==================== CHECK CHUẨN PRESTIGE & ASCENSION QUA LỆNH /ASCENSION ====================
  _trichLevelTuOItemAscension(serItem, kind) {
    if (!serItem) return null;
    const nameNorm = chuanHoaUnicode(serItem.displayName || "");
    const loreNorm = Array.isArray(serItem.lore) ? serItem.lore.map(l => chuanHoaUnicode(l)) : [];
    const allLines = [nameNorm, ...loreNorm].filter(Boolean);

    // Loại bỏ các dòng nói về yêu cầu (Required / Cần / Next / Tiếp theo) nếu có dòng "Current / Hiện tại"
    const isReqLine = (l) => /\b(require|required|need|cost|next|cần|yêu\s*cầu|tiếp\s*theo|mở\s*khóa|unlock)\b/i.test(l);
    const isCurLine = (l) => /\b(current|hiện\s*tại|your|của\s*bạn|đang\s*ở|now)\b/i.test(l);

    // 1. Ưu tiên dòng ghi rõ chuyển cấp: "Current: 12 -> 13" hoặc "Prestige: 12 → 13" (lấy số TRƯỚC mũi tên = cấp hiện tại!)
    for (const line of allLines) {
      const arrow = line.match(/(\d[\d.,]*)\s*(?:→|->|=>|»|➜|➤)\s*(\d[\d.,]*)/);
      if (arrow) return arrow[1].replace(/[.,]/g, "");
    }

    // 2. Ưu tiên dòng có chữ "Current / Hiện tại / Your / Của bạn"
    for (const line of allLines) {
      if (!isCurLine(line)) continue;
      const m = line.match(/(\d[\d.,]*)/);
      if (m) return m[1].replace(/[.,]/g, "");
    }

    // 3. Dòng có đúng từ khóa Prestige/Ascension kèm số (không phải dòng yêu cầu)
    const kwRe = kind === "prestige"
      ? /(?:prestige|chuyển\s*sinh|chuyen\s*sinh|tái\s*sinh|tai\s*sinh)\s*(?:level|lv\.?|cấp)?\s*[:=\-»›>|#]?\s*(\d[\d.,]*)/i
      : /(?:ascension|thăng\s*thiên|thang\s*thien|đột\s*phá|dot\s*pha)\s*(?:level|lv\.?|cấp)?\s*[:=\-»›>|#]?\s*(\d[\d.,]*)/i;
    for (const line of allLines) {
      if (isReqLine(line)) continue;
      const m = line.match(kwRe);
      if (m) return m[1].replace(/[.,]/g, "");
    }

    // 4. Dòng có chữ "Level / Lv / Cấp" (không phải dòng yêu cầu)
    for (const line of allLines) {
      if (isReqLine(line)) continue;
      const m = line.match(/(?:level|cấp\s*độ|cấp|lv\.?)\s*[:=\-»›>|#]?\s*(\d[\d.,]*)/i);
      if (m) return m[1].replace(/[.,]/g, "");
    }

    // 5. Cuối cùng kiểm tra số trong ngoặc / cuối tên item (vd: "Prestige [12]" hoặc "Ascension II")
    const romanMatch = nameNorm.match(/\b(X{0,3}(?:IX|IV|V?I{0,3}))\b\s*$/);
    if (romanMatch && romanMatch[1]) {
      const romanMap = { I: 1, V: 5, X: 10 };
      let tot = 0;
      const r = romanMatch[1];
      for (let i = 0; i < r.length; i++) {
        const cur = romanMap[r[i]] || 0;
        const nxt = romanMap[r[i + 1]] || 0;
        tot += cur < nxt ? -cur : cur;
      }
      if (tot > 0) return String(tot);
    }

    return null;
  }

  _phanTichGuiAscension(win) {
    const containerSize = typeof win.inventoryStart === "number" ? win.inventoryStart : win.slots.length;
    const rawSlots = [];
    let prestigeItem = null;
    let ascensionItem = null;
    let prestigeSlotIndex = null;
    let ascensionSlotIndex = null;

    for (let i = 0; i < containerSize; i++) {
      const raw = win.slots[i];
      if (!raw) continue;
      const ser = this.serializeItem(raw);
      if (!ser) continue;
      const nameNorm = chuanHoaUnicode(ser.displayName || "").toLowerCase();
      const loreText = (ser.lore || []).map(l => chuanHoaUnicode(l)).join(" | ");
      const fullLower = `${nameNorm} ${loreText.toLowerCase()}`;

      // Bỏ qua kính trang trí rỗng không có chữ
      if ((ser.name.includes("glass_pane") || ser.name === "barrier") && !nameNorm.trim() && !loreText.trim()) continue;

      rawSlots.push({ slot: i, name: ser.name, displayName: ser.displayName, lore: ser.lore });

      // Tìm ô Prestige (ưu tiên tên ô chứa "prestige" / "chuyển sinh")
      if (!prestigeItem && /prestige|chuyển\s*sinh|chuyen\s*sinh|tái\s*sinh/i.test(nameNorm)) {
        prestigeItem = ser;
        prestigeSlotIndex = i;
      }
      // Tìm ô Ascension (ưu tiên tên ô chứa "ascension" / "thăng thiên")
      if (!ascensionItem && /ascension|thăng\s*thiên|thang\s*thien|đột\s*phá/i.test(nameNorm)) {
        ascensionItem = ser;
        ascensionSlotIndex = i;
      }

      // Fallback theo lore nếu tên ô không ghi rõ
      if (!prestigeItem && /prestige|chuyển\s*sinh|chuyen\s*sinh/i.test(fullLower) && !/ascension|thăng\s*thiên/i.test(nameNorm)) {
        prestigeItem = ser;
        prestigeSlotIndex = i;
      }
      if (!ascensionItem && /ascension|thăng\s*thiên|thang\s*thien/i.test(fullLower) && !/prestige|chuyển\s*sinh/i.test(nameNorm)) {
        ascensionItem = ser;
        ascensionSlotIndex = i;
      }
    }

    const prestige = this._trichLevelTuOItemAscension(prestigeItem, "prestige");
    const ascension = this._trichLevelTuOItemAscension(ascensionItem, "ascension");

    return {
      prestige,
      ascension,
      rawSlots,
      prestigeItem,
      ascensionItem,
      prestigeSlotIndex,
      ascensionSlotIndex
    };
  }

  _kiemTraDieuKienNangCapAscension(serItem, kind, currentPrestigeNum, currentXpLevel) {
    if (!serItem) return { eligible: false, requiredXp: (currentPrestigeNum + 1) * 10, reason: "Không thấy ô" };

    const nameNorm = chuanHoaUnicode(serItem.displayName || "");
    const loreNorm = Array.isArray(serItem.lore) ? serItem.lore.map(l => chuanHoaUnicode(l)) : [];
    const allText = [nameNorm, ...loreNorm].join("\n");
    const lower = allText.toLowerCase();
    const itemName = String(serItem.name || "").toLowerCase();

    // Dấu hiệu bị khóa / chưa đủ điều kiện rõ ràng trong lore hoặc loại block
    const isLockedMaterial = itemName === "barrier" || itemName === "red_stained_glass_pane" || itemName === "red_concrete" || itemName === "red_wool";
    const hasNegative = /(chưa\s*đủ|chua\s*du|không\s*đủ|khong\s*du|not\s*enough|insufficient|locked|bị\s*khóa|bi\s*khoa|chưa\s*đạt|chua\s*dat|thiếu|thieu|need\s*more|cannot|không\s*thể|khong\s*the|✗|✖|❌)/i.test(allText);
    const hasPositive = /(click\s*to\s*(?:prestige|ascend|upgrade)|bấm\s*để|bam\s*de|nhấp\s*để|nhap\s*de|đủ\s*điều\s*kiện|du\s*dieu\s*kien|có\s*thể\s*nâng|co\s*the\s*nang|ready|unlocked|đã\s*đủ|da\s*du|✔|✓)/i.test(allText);

    // Kiểm tra tiến độ dạng X / Y trong lore (nếu có dòng nào X < Y thì chưa đủ!)
    let allFractionsMet = true;
    let hasAnyFraction = false;
    for (const line of loreNorm) {
      const m = line.match(/(\d[\d.,]*)\s*\/\s*(\d[\d.,]*)/);
      if (m) {
        const cur = Number(m[1].replace(/[.,]/g, "")) || 0;
        const req = Number(m[2].replace(/[.,]/g, "")) || 0;
        if (req > 0) {
          hasAnyFraction = true;
          if (cur < req) allFractionsMet = false;
        }
      }
    }

    if (isLockedMaterial || hasNegative || (hasAnyFraction && !allFractionsMet)) {
      return { eligible: false, requiredXp: (currentPrestigeNum + 1) * 10, reason: "Chưa đủ điều kiện trong lore" };
    }

    if (kind === "prestige") {
      // Quy tắc chuẩn: Prestige 1 cần 10 level, mỗi cấp Prestige tiếp theo tăng thêm 10 level => (P + 1) * 10
      const formulaReqXp = (Math.max(0, currentPrestigeNum) + 1) * 10;
      let loreReqXp = null;
      for (const line of loreNorm) {
        if (/(require|need|cost|cần|yêu\s*cầu|level|lv\.?)/i.test(line)) {
          const m = line.match(/(?:level|lv\.?|cấp)\s*[:=\-»]?\s*(\d+)/i) || line.match(/(\d+)\s*(?:level|lv\.?|cấp)/i);
          if (m) {
            const val = Number(m[1]);
            if (val >= 10) { loreReqXp = val; break; }
          }
        }
      }
      const requiredXp = loreReqXp != null ? Math.max(formulaReqXp, loreReqXp) : formulaReqXp;
      const xpOk = typeof currentXpLevel === "number" && currentXpLevel >= requiredXp;
      return {
        eligible: xpOk || (hasAnyFraction && allFractionsMet),
        requiredXp,
        reason: xpOk ? `Đủ ${currentXpLevel}/${requiredXp} XP` : `Thiếu XP (${currentXpLevel ?? 0}/${requiredXp})`
      };
    }

    // kind === "ascension"
    let reqPrestige = null;
    for (const line of loreNorm) {
      if (/(prestige|chuyển\s*sinh|chuyen\s*sinh)/i.test(line) && /(require|need|cần|yêu\s*cầu|\/)/i.test(line)) {
        const slash = line.match(/(\d+)\s*\/\s*(\d+)/);
        if (slash) {
          reqPrestige = Number(slash[2]);
          break;
        }
        const m = line.match(/(\d+)/);
        if (m) { reqPrestige = Number(m[1]); break; }
      }
    }

    const prestigeReqOk = reqPrestige != null && reqPrestige > 0 && currentPrestigeNum >= reqPrestige;
    const eligible = prestigeReqOk || (hasAnyFraction && allFractionsMet) || hasPositive;
    return {
      eligible,
      reqPrestige,
      reason: eligible ? "Đủ điều kiện Ascension" : "Chưa đủ điều kiện Ascension"
    };
  }

  async _bamXacNhanNeuCoConfirm(activeBot) {
    if (!activeBot || !activeBot.currentWindow) return false;
    const win = activeBot.currentWindow;
    const limit = typeof win.inventoryStart === "number" ? win.inventoryStart : win.slots.length;
    for (let i = 0; i < limit; i++) {
      const raw = win.slots[i];
      if (!raw) continue;
      const ser = this.serializeItem(raw);
      if (!ser) continue;
      const n = chuanHoaUnicode(ser.displayName || "").toLowerCase();
      const mat = String(ser.name || "").toLowerCase();
      const isConfirmText = /(confirm|xác\s*nhận|xac\s*nhan|đồng\s*ý|dong\s*y|accept|\byes\b)/i.test(n);
      const isGreenConfirmMat = ["lime_wool", "green_wool", "lime_stained_glass_pane", "lime_concrete", "emerald_block"].includes(mat);
      if (isConfirmText || (isGreenConfirmMat && !/(prestige|ascension|close|cancel|hủy|đóng)/i.test(n))) {
        await activeBot.clickWindow(i, 0, 0);
        await this.sleep(450);
        this.log(`[ASCENSION] Đã bấm xác nhận nâng cấp ("${ser.displayName}").`, "info");
        return true;
      }
    }
    return false;
  }

  async _moMenuAscension(activeBot) {
    if (activeBot.currentWindow) {
      try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      await this.sleep(200);
    }
    const win = await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        activeBot.removeListener("windowOpen", onOpen);
        reject(new Error("Quá thời gian chờ mở menu /ascension."));
      }, 5000);
      const onOpen = (w) => {
        clearTimeout(t);
        resolve(w);
      };
      activeBot.once("windowOpen", onOpen);
      activeBot.chat("/ascension");
    });
    await this.sleep(450);
    return activeBot.currentWindow || win;
  }

  async checkAscensionViaCommand(allowAutoUpgrade = true) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online để chạy /ascension.");
    }
    if (this.manualWindowBusy || this.craftState.active || this.dangTuDongCatDo) {
      throw new Error("Tài khoản đang mở cửa sổ khác, hãy thử lại sau vài giây.");
    }

    const activeBot = this.bot;
    this.manualWindowBusy = true;

    try {
      this.log("[ASCENSION] Đang gửi lệnh /ascension để kiểm tra & tự động nâng cấp Prestige / Ascension...");
      let curWin = await this._moMenuAscension(activeBot);
      let parsed = this._phanTichGuiAscension(curWin);

      const syncStatsFromParsed = (pObj) => {
        if (pObj.prestige !== null) this.stats.prestige = pObj.prestige;
        if (pObj.ascension !== null) this.stats.ascension = pObj.ascension;
        if (activeBot.experience && typeof activeBot.experience.level === "number") {
          this.stats.xpLevel = activeBot.experience.level;
        }
        this.stats.updatedAt = Date.now();
      };

      syncStatsFromParsed(parsed);

      this.log(
        `[ASCENSION] Kết quả /ascension -> XP Lv.${this.stats.xpLevel ?? "?"} | Prestige: ${parsed.prestige ?? "?"} | Ascension: ${parsed.ascension ?? "?"}`,
        parsed.prestige !== null || parsed.ascension !== null ? "success" : "warn"
      );

      // TỰ ĐỘNG NÂNG CẤP ASCENSION & PRESTIGE KHI ĐỦ ĐIỀU KIỆN (tối đa 5 lần liên tiếp mỗi lượt check)
      // Tôn trọng cấu hình bật/tắt tự động Prestige riêng của từng tài khoản (account.autoPrestige)
      const allowAutoPrestige = this.account.autoPrestige !== false;
      let upgradedAny = false;
      if (allowAutoUpgrade && Date.now() - this.lastUpgradeFailAt > 60000) {
        for (let step = 0; step < 5; step++) {
          if (!this.bot || this.bot !== activeBot || !activeBot.entity || this.shuttingDown) break;
          if (!activeBot.currentWindow) {
            try {
              curWin = await this._moMenuAscension(activeBot);
              parsed = this._phanTichGuiAscension(curWin);
              syncStatsFromParsed(parsed);
            } catch (e) { break; }
          }

          const curP = Math.max(0, Number(parsed.prestige ?? this.stats.prestige) || 0);
          const curA = Math.max(0, Number(parsed.ascension ?? this.stats.ascension) || 0);
          const curXp = activeBot.experience && typeof activeBot.experience.level === "number"
            ? activeBot.experience.level
            : (typeof this.stats.xpLevel === "number" ? this.stats.xpLevel : 0);

          const ascEval = this._kiemTraDieuKienNangCapAscension(parsed.ascensionItem, "ascension", curP, curXp);
          const presEval = this._kiemTraDieuKienNangCapAscension(parsed.prestigeItem, "prestige", curP, curXp);

          let clickKind = null;
          let clickSlot = null;

          if (ascEval.eligible && parsed.ascensionSlotIndex != null) {
            clickKind = "ascension";
            clickSlot = parsed.ascensionSlotIndex;
          } else if (allowAutoPrestige && presEval.eligible && parsed.prestigeSlotIndex != null) {
            clickKind = "prestige";
            clickSlot = parsed.prestigeSlotIndex;
          } else {
            break;
          }

          this.log(
            clickKind === "ascension"
              ? `[AUTO-ASCENSION] 🌟 Đủ điều kiện Ascension (hiện tại A:${curA}, P:${curP}) -> Tự động bấm ô #${clickSlot + 1}!`
              : `[AUTO-PRESTIGE] ⭐ Đủ điều kiện Prestige ${curP + 1} (XP Lv.${curXp} >= ${presEval.requiredXp}) -> Tự động bấm ô #${clickSlot + 1}!`,
            "success"
          );

          try {
            await activeBot.clickWindow(clickSlot, 0, 0);
            await this.sleep(500);
            // Nếu hiện cửa sổ xác nhận Confirm -> tự bấm xác nhận
            await this._bamXacNhanNeuCoConfirm(activeBot);
            await this.sleep(550);
          } catch (e) {
            this.log(`[ASCENSION] Lỗi khi bấm tăng cấp ${clickKind}: ${e.message}`, "warn");
            this.lastUpgradeFailAt = Date.now();
            break;
          }

          // Đọc lại GUI /ascension để xác nhận tăng cấp thành công
          try {
            curWin = activeBot.currentWindow || await this._moMenuAscension(activeBot);
            const afterParsed = this._phanTichGuiAscension(curWin);
            const newP = Math.max(0, Number(afterParsed.prestige ?? curP) || 0);
            const newA = Math.max(0, Number(afterParsed.ascension ?? curA) || 0);
            const newXp = activeBot.experience && typeof activeBot.experience.level === "number" ? activeBot.experience.level : curXp;

            parsed = afterParsed;
            syncStatsFromParsed(parsed);

            const changed = (newP > curP) || (newA > curA) || (newXp < curXp);
            if (changed) {
              upgradedAny = true;
              this.log(
                `[AUTO-${clickKind.toUpperCase()}] 🎉 Nâng cấp THÀNH CÔNG! XP Lv.${newXp} | Prestige: ${curP} → ${newP} | Ascension: ${curA} → ${newA}`,
                "success"
              );
            } else {
              // Không đổi cấp (có thể thiếu điều kiện phụ như xu/block) -> tạm nghỉ 60s để không spam
              this.lastUpgradeFailAt = Date.now();
              this.log(`[AUTO-${clickKind.toUpperCase()}] Đã bấm nhưng cấp chưa tăng (có thể thiếu điều kiện phụ), tạm nghỉ 60s.`, "warn");
              break;
            }
          } catch (e) {
            break;
          }
        }
      }

      if (parsed.prestige === null || parsed.ascension === null) {
        const dump = parsed.rawSlots
          .map(s => `[slot ${s.slot}] "${s.displayName}" :: ${(s.lore || []).join(" / ")}`)
          .join(" || ");
        this.log(`[ASCENSION DEBUG] ${dump || "Không thấy ô nào trong GUI /ascension"}`, "warn");
      }

      this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
      this.emitState();

      return {
        prestige: this.stats.prestige,
        ascension: this.stats.ascension,
        upgradedAny,
        rawSlots: parsed.rawSlots
      };
    } finally {
      if (activeBot && activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      this.lastAutoAscensionAt = Date.now();
    }
  }

  startAutoAscensionCheck(token) {
    if (this.autoAscensionInterval) clearInterval(this.autoAscensionInterval);
    this.autoAscensionInterval = setInterval(async () => {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;

      const mapCfg = this.getMapConfig();
      const dangOnDinh = this.bootPhase === "ready" && (this.afkActive || this.combatActive || this.autoclickSent || mapCfg.mode === "idle");
      if (!dangOnDinh || this.isInMainHub(this.bot)) return;
      if (this.manualWindowBusy || this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo || this.waitingForWarpMenu || this.dangThucThiVaoDao) return;

      const now = Date.now();
      const mins = Number(this.getConfig().autoAscensionMinutes);
      const periodicMs = mins > 0 ? Math.max(60000, mins * 60 * 1000) : (5 * 60 * 1000);

      // Luôn tự động kích hoạt NGAY khi đủ XP level cho Prestige tiếp theo (chỉ khi acc đang bật Auto-Prestige)
      const allowAutoPrestige = this.account.autoPrestige !== false;
      const curXp = this.bot.experience && typeof this.bot.experience.level === "number"
        ? this.bot.experience.level
        : (typeof this.stats.xpLevel === "number" ? this.stats.xpLevel : 0);
      const curPrestige = Math.max(0, Number(this.stats.prestige) || 0);
      const nextPrestigeReqXp = (curPrestige + 1) * 10;
      const readyForPrestigeNow = allowAutoPrestige && curXp >= nextPrestigeReqXp && (now - this.lastAutoAscensionAt >= 35000) && (now - this.lastUpgradeFailAt >= 60000);
      const periodicDue = (now - this.lastAutoAscensionAt >= periodicMs);

      if (!readyForPrestigeNow && !periodicDue) return;

      try {
        await this.checkAscensionViaCommand(true);
        // Nếu đang ở chế độ đào mỏ, nhìn lại xuống block sau khi đóng /ascension
        if (this.autoclickSent && this.bot && this.bot.entity && this.isTokenValid(token)) {
          const bd = this.blockDuoiChan();
          if (bd) {
            try { await this.bot.lookAt(bd.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
          }
        }
      } catch (e) {}
    }, 15000);
  }

  // ==================== CHECK & NÂNG MASTERY (/MASTERY - BẢNG 9x4, Ô 11..17) ====================
  getMasterySnapshot() {
    return {
      accountId: this.account.id,
      username: this.account.username,
      running: !this.shuttingDown && Boolean(this.bot && this.bot.entity),
      autoPrestige: this.account.autoPrestige !== false,
      mastery: this.stats.mastery || null,
      defs: MASTERY_SLOTS
    };
  }

  async _moMenuMastery(activeBot) {
    if (activeBot.currentWindow) {
      try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      await this.sleep(200);
    }
    const win = await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        activeBot.removeListener("windowOpen", onOpen);
        reject(new Error("Quá thời gian chờ mở bảng /mastery (5s)."));
      }, 5000);
      const onOpen = (w) => {
        clearTimeout(t);
        resolve(w);
      };
      activeBot.once("windowOpen", onOpen);
      activeBot.chat("/mastery");
    });

    // Chờ các ô 11..17 (index 10..16) trên bảng 9x4 tải xong item từ server
    const waitEnd = Date.now() + 900;
    await this.sleep(320);
    while (Date.now() < waitEnd && activeBot.currentWindow) {
      const cur = activeBot.currentWindow;
      const loaded = MASTERY_SLOTS.filter(d => cur.slots && cur.slots[d.slotIndex]).length;
      if (loaded >= 5) break;
      await this.sleep(100);
    }
    return activeBot.currentWindow || win;
  }

  _trichLevelMastery(serItem) {
    if (!serItem) return { level: null, maxLevel: null };
    const normLine = (s) => chuanHoaUnicode(chuanHoaSmallCaps(s || ""));
    const nameNorm = normLine(serItem.displayName || "");
    const loreNorm = Array.isArray(serItem.lore) ? serItem.lore.map(normLine) : [];

    let level = null;
    let maxLevel = null;

    // 1. ƯU TIÊN SỐ 1: Dòng "| Progress: X / Y" chuẩn trên LuckyVN Mastery GUI (vd: "| Progress: 0 / 275")
    for (const line of loreNorm) {
      const mProg = line.match(/progress\s*[:=\-»]?\s*(\d[\d.,]*)(?:\s*\/\s*(\d[\d.,]*))?/i);
      if (mProg) {
        level = Number(String(mProg[1]).replace(/[.,]/g, ""));
        if (mProg[2]) maxLevel = Number(String(mProg[2]).replace(/[.,]/g, ""));
        break;
      }
    }

    // 2. Dự phòng: dòng Level / Cấp / Tier rõ ràng (bỏ qua dòng mô tả "mỗi level nâng cấp..." và hướng dẫn chuột)
    if (level === null) {
      for (const line of loreNorm) {
        if (/(click|chuột|chuot|bấm|bam|nhấp|nhap|left|right|trái|trai|phải|phai|mỗi\s*level|moi\s*level|per\s*level|cho\s*mastery)/i.test(line)) continue;
        const mExplicit = line.match(/(?:current\s*)?(?:level|lv\.?|cấp\s*độ|cap\s*do|cấp|cap|tier|hiện\s*tại|hien\s*tai)\s*[:=\-»]?\s*(\d[\d.,]*)(?:\s*\/\s*(\d[\d.,]*))?/i);
        if (mExplicit) {
          level = Number(String(mExplicit[1]).replace(/[.,]/g, ""));
          if (mExplicit[2]) maxLevel = Number(String(mExplicit[2]).replace(/[.,]/g, ""));
          break;
        }
      }
    }

    // 3. Dự phòng: phân số X / Y trong lore (không phải giá tiền/chi phí/hướng dẫn)
    if (level === null) {
      for (const line of loreNorm) {
        if (/(cost|price|giá|gia|cần|can|money|xu|token|point|\$|click|chuột|chuot|trái|phải|cho\s*mastery)/i.test(line)) continue;
        const mFrac = line.match(/\b(\d[\d.,]*)\s*\/\s*(\d[\d.,]*)\b/);
        if (mFrac) {
          level = Number(String(mFrac[1]).replace(/[.,]/g, ""));
          maxLevel = Number(String(mFrac[2]).replace(/[.,]/g, ""));
          break;
        }
      }
    }

    // 4. Dự phòng: tìm trên tên item
    if (level === null && nameNorm) {
      const mNameFrac = nameNorm.match(/(?:lv\.?|level|cấp|cap)?\s*[\[\(]?\s*(\d+)\s*\/\s*(\d+)\s*[\]\)]?/i);
      if (mNameFrac) {
        level = Number(mNameFrac[1]);
        maxLevel = Number(mNameFrac[2]);
      } else {
        const mNameLv = nameNorm.match(/(?:lv\.?|level|cấp|cap|tier)\s*[:=\-]?\s*(\d+)/i)
          || nameNorm.match(/[\[\(]\s*(\d+)\s*[\]\)]/)
          || nameNorm.match(/\b(\d+)\s*$/);
        if (mNameLv) level = Number(mNameLv[1]);
      }
    }

    return {
      level: Number.isFinite(level) ? level : null,
      maxLevel: Number.isFinite(maxLevel) ? maxLevel : null
    };
  }

  _phanTichGuiMastery(win) {
    const rawTitle = win ? xoaMaMau(trichXuatTextTuChat(win.title || "")) : "";
    const slots = (win && Array.isArray(win.slots)) ? win.slots : [];
    const limit = win && typeof win.inventoryStart === "number" ? win.inventoryStart : Math.min(36, slots.length);

    const serializedBySlot = new Map();
    for (let i = 0; i < limit; i++) {
      if (!slots[i]) continue;
      const ser = this.serializeItem(slots[i]);
      if (ser) serializedBySlot.set(i, ser);
    }

    const isFiller = (ser) => {
      if (!ser) return true;
      const mat = String(ser.name || "").toLowerCase();
      return mat.includes("glass_pane") || mat === "air";
    };

    const usedSlots = new Set();
    const items = MASTERY_SLOTS.map(def => {
      let matchedSlot = def.slotIndex;
      let ser = serializedBySlot.get(def.slotIndex) || null;

      // Nếu ô cố định 11..17 (index 10..16) trống hoặc là kính viền -> tìm dự phòng theo từ khóa trong bảng 9x4
      if (!ser || isFiller(ser)) {
        for (const [idx, cand] of serializedBySlot.entries()) {
          if (usedSlots.has(idx) || isFiller(cand)) continue;
          const nm = chuanHoaUnicode(chuanHoaSmallCaps(cand.displayName || "")).toLowerCase();
          const loreTxt = (cand.lore || []).map(l => chuanHoaUnicode(chuanHoaSmallCaps(l)).toLowerCase()).join(" ");
          if (def.keywords.some(kw => nm.includes(kw) || loreTxt.includes(`booster: ${kw}`))) {
            matchedSlot = idx;
            ser = cand;
            break;
          }
        }
      }

      if (ser && !isFiller(ser)) {
        usedSlots.add(matchedSlot);
      }

      const loreClean = ser && Array.isArray(ser.lore)
        ? ser.lore.map(l => xoaMaMau(l)).filter(Boolean)
        : [];
      const { level, maxLevel } = this._trichLevelMastery(ser);

      let boosterText = "";
      let multiplierText = "";
      let costText = "";
      let fallbackBonus = "";

      for (const line of loreClean) {
        const cleanTrim = line.replace(/^[^a-zA-Z0-9\u00C0-\u1EF9]+/, "").trim();
        const lower = chuanHoaUnicode(chuanHoaSmallCaps(cleanTrim)).toLowerCase();
        const isClickHint = /(click|chuột|chuot|bấm|bam|nhấp|nhap|left[\s-]*click|right[\s-]*click|điểm\s*cho\s*mastery|diem\s*cho\s*mastery|when\s*in\s*main\s*hand|attack\s*damage|attack\s*speed)/i.test(lower);
        if (!boosterText && /booster\s*[:=\-]/i.test(lower)) {
          boosterText = cleanTrim;
        }
        if (!multiplierText && /multiplier\s*[:=\-]/i.test(lower)) {
          multiplierText = cleanTrim;
        }
        if (!costText && !isClickHint && /(cost|price|giá|gia|cần|can|yêu\s*cầu|yeu\s*cau|point|token|\$)/i.test(lower)) {
          costText = cleanTrim;
        }
        if (!fallbackBonus && !isClickHint && !/^information\s*:?$/i.test(lower) && !/progress\s*:/i.test(lower) && /(%|\+\d|bonus|boost|tăng|tang|multiplier|x\d)/i.test(lower)) {
          fallbackBonus = cleanTrim;
        }
      }

      const bonusText = [boosterText || `Booster: ${def.booster}`, multiplierText].filter(Boolean).join(" • ") || fallbackBonus;

      return {
        key: def.key,
        label: def.label,
        shortName: def.shortName,
        icon: def.icon,
        slot1Based: matchedSlot + 1,
        slotIndex: matchedSlot,
        displayName: ser ? (xoaMaMau(trichXuatTextTuChat(ser.displayName || "")) || def.label) : def.label,
        itemName: ser ? ser.name : null,
        level,
        maxLevel: maxLevel != null ? maxLevel : def.defaultMax,
        boosterText: boosterText || `Booster: ${def.booster}`,
        multiplierText,
        costText,
        bonusText,
        lore: loreClean.slice(0, 14)
      };
    });

    // Đọc số điểm Mastery đang có ở Ô 31 (1-based => index 30, Nether Star "PRESTIGE POINTS" -> "Điểm đang có: X")
    let availablePoints = null;
    let pointsSlot1Based = 31;
    const parsePointsFromSer = (ser) => {
      if (!ser || isFiller(ser)) return null;
      const lines = (ser.lore || []).map(l =>
        chuanHoaSmallCaps(xoaMaMau(l))
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[đĐ]/g, "d")
          .toLowerCase()
      );
      for (const l of lines) {
        const m = l.match(/(?:diem\s*dang\s*co|points?\s*available|current\s*points?|so\s*diem\s*hien\s*co|diem\s*hien\s*co)\s*[:=\-»]?\s*(\d[\d.,]*)/i);
        if (m) {
          const val = Number(String(m[1]).replace(/[.,]/g, ""));
          if (Number.isFinite(val)) return val;
        }
      }
      return null;
    };

    const slot31Ser = serializedBySlot.get(30) || null;
    availablePoints = parsePointsFromSer(slot31Ser);
    if (availablePoints === null) {
      // Dự phòng quét các ô khác ở hàng 4 (index 27..35) hoặc ô nether_star nếu server dịch vị trí ô
      for (const [idx, ser] of serializedBySlot.entries()) {
        if (usedSlots.has(idx) || isFiller(ser)) continue;
        const val = parsePointsFromSer(ser);
        if (val !== null) {
          availablePoints = val;
          pointsSlot1Based = idx + 1;
          break;
        }
      }
    }

    // Thu thập thêm thông tin điểm Mastery / tổng quan từ các ô thông tin khác (như ô 31 Nether Star ở hàng 4 trên bảng 9x4)
    const summary = [];
    for (const [idx, ser] of serializedBySlot.entries()) {
      if (usedSlots.has(idx) || isFiller(ser)) continue;
      const nm = xoaMaMau(trichXuatTextTuChat(ser.displayName || ""));
      const nmLower = chuanHoaUnicode(chuanHoaSmallCaps(nm)).toLowerCase();
      const mat = String(ser.name || "").toLowerCase();
      if (!nm || mat === "barrier" || /(close|đóng|dong|back|quay\s*lại|quay\s*lai|exit)/i.test(nmLower)) continue;
      const allLore = (ser.lore || []).map(l => xoaMaMau(l).replace(/^[^a-zA-Z0-9\u00C0-\u1EF9]+/, "").trim()).filter(Boolean);
      const infoLines = allLore.filter(l => /(point|điểm|diem|mastery|token|money|level|cấp|tổng|total|progress|available|hiện\s*có|đang\s*có|dang\s*co|con\s*lai)/i.test(chuanHoaUnicode(chuanHoaSmallCaps(l))));
      if (idx === 30 || mat === "nether_star" || infoLines.length > 0 || /(point|điểm|diem|mastery|info|thông\s*tin|stats)/i.test(nmLower)) {
        summary.push({
          slot1Based: idx + 1,
          title: nm,
          lines: (infoLines.length > 0 ? infoLines : allLore).slice(0, 4)
        });
      }
    }

    return {
      rawTitle,
      items,
      availablePoints,
      pointsSlot1Based,
      summary: summary.slice(0, 4),
      updatedAt: Date.now()
    };
  }

  async _nhinLaiBlockSauMenu(activeBot) {
    if (this.autoclickSent && activeBot && this.bot === activeBot && activeBot.entity) {
      const bd = this.blockDuoiChan();
      if (bd) {
        try { await activeBot.lookAt(bd.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
      }
    }
  }

  async checkMasteryViaCommand() {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online để check /mastery.");
    }
    if (this.manualWindowBusy || this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo) {
      throw new Error("Tài khoản đang mở cửa sổ hoặc bận tác vụ khác, hãy thử lại sau vài giây.");
    }

    const activeBot = this.bot;
    this.manualWindowBusy = true;

    try {
      this.log("[MASTERY] Đang gửi lệnh /mastery để kiểm tra cấp độ Mastery...");
      const win = await this._moMenuMastery(activeBot);
      const parsed = this._phanTichGuiMastery(win);

      this.stats.mastery = parsed;
      this.stats.updatedAt = Date.now();
      this.masteryCheckedThisSession = true;

      const ptsPrefix = parsed.availablePoints != null ? `Điểm đang có (ô #${parsed.pointsSlot1Based || 31}): ${parsed.availablePoints} | ` : "";
      const summaryTxt = parsed.items
        .map(it => `${it.shortName || it.label}: ${it.level != null ? `${it.level}/${it.maxLevel ?? "?"}` : "?"}${it.multiplierText ? ` (${it.multiplierText.replace(/^multiplier\s*:\s*/i, "")})` : ""}`)
        .join(" | ");
      this.log(`[MASTERY] Đã cập nhật /mastery -> ${ptsPrefix}${summaryTxt}`, "success");

      if (parsed.items.some(it => it.level === null)) {
        const dbg = parsed.items
          .map(it => `[#${it.slot1Based}] ${it.displayName} :: ${(it.lore || []).slice(0, 6).join(" / ")}`)
          .join(" || ");
        this.log(`[MASTERY DEBUG] ${dbg}`, "warn");
      }

      this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
      this.emitState(true);

      return {
        mastery: parsed,
        autoPrestige: this.account.autoPrestige !== false
      };
    } finally {
      if (activeBot && activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      await this._nhinLaiBlockSauMenu(activeBot);
    }
  }

  async upgradeMasteryViaCommand(keyOrSlot, mode = "left") {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online để nâng Mastery.");
    }
    if (this.manualWindowBusy || this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo) {
      throw new Error("Tài khoản đang mở cửa sổ hoặc bận tác vụ khác, hãy thử lại sau vài giây.");
    }

    const def = MASTERY_SLOTS.find(d =>
      d.key === keyOrSlot ||
      String(d.slotIndex) === String(keyOrSlot) ||
      String(d.slot1Based) === String(keyOrSlot)
    );
    if (!def) {
      throw new Error("Không xác định được chỉ số Mastery cần nâng (ô 11–17).");
    }

    const modeStr = String(mode || "left").toLowerCase();
    const isRight = modeStr === "right" || modeStr === "5" || modeStr === "+5" || mode === 1 || mode === 5;
    const mouseButton = isRight ? 1 : 0; // Chuột trái = 0 (+1 Lv), Chuột phải = 1 (+5 Lv)

    const activeBot = this.bot;
    this.manualWindowBusy = true;

    try {
      let win = await this._moMenuMastery(activeBot);
      const beforeParsed = this._phanTichGuiMastery(win);
      const beforeItem = beforeParsed.items.find(it => it.key === def.key);
      const clickSlot = beforeItem ? beforeItem.slotIndex : def.slotIndex;
      const prevLevel = beforeItem ? beforeItem.level : null;

      this.log(
        `[MASTERY] Đang bấm ${isRight ? "chuột phải (+5 Lv)" : "chuột trái (+1 Lv)"} nâng [${def.label}] tại ô #${clickSlot + 1} (index ${clickSlot})...`
      );

      await activeBot.clickWindow(clickSlot, mouseButton, 0);
      await this.sleep(500);

      // Đọc lại bảng /mastery sau khi nâng (nếu server tự đóng GUI sau khi bấm -> mở lại để lấy level mới nhất)
      let afterWin = activeBot.currentWindow;
      if (!afterWin) {
        try {
          afterWin = await this._moMenuMastery(activeBot);
        } catch (e) {}
      } else {
        await this.sleep(150);
        afterWin = activeBot.currentWindow || afterWin;
      }

      const afterParsed = afterWin ? this._phanTichGuiMastery(afterWin) : beforeParsed;
      const afterItem = afterParsed.items.find(it => it.key === def.key);
      const newLevel = afterItem ? afterItem.level : prevLevel;

      this.stats.mastery = afterParsed;
      this.stats.updatedAt = Date.now();
      this.masteryCheckedThisSession = true;

      const deltaTxt = (prevLevel != null && newLevel != null)
        ? `Lv.${prevLevel} → Lv.${newLevel}`
        : `Lv.${newLevel ?? "?"}`;
      const improved = prevLevel != null && newLevel != null && newLevel > prevLevel;
      this.log(
        `[MASTERY] ${isRight ? "Chuột phải (+5)" : "Chuột trái (+1)"} [${def.label}] (ô #${clickSlot + 1}): ${deltaTxt}`,
        improved ? "success" : "info"
      );

      this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
      this.emitState(true);

      return {
        mastery: afterParsed,
        upgradedKey: def.key,
        label: def.label,
        slot1Based: clickSlot + 1,
        slotIndex: clickSlot,
        mode: isRight ? "right" : "left",
        prevLevel,
        newLevel,
        autoPrestige: this.account.autoPrestige !== false
      };
    } finally {
      if (activeBot && activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      await this._nhinLaiBlockSauMenu(activeBot);
    }
  }

  _schedulePostEntryChecks(token, myNavSeq = null, delayMs = 4500) {
    setTimeout(async () => {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;
      if (myNavSeq !== null && this.navAbortSeq !== myNavSeq) return;
      if (this.isInMainHub(this.bot)) return;

      if (!this.manualWindowBusy && !this.craftState.active && !this.dumpState.active && !this.missionState.active && !this.dangTuDongCatDo) {
        try {
          await this.checkAscensionViaCommand();
        } catch (e) {}
      }

      // Chờ 1.5s sau /ascension rồi tự động check /mastery khi vừa vào cụm (tránh đụng 2 cửa sổ cùng lúc)
      await this.sleep(1500);
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;
      if (myNavSeq !== null && this.navAbortSeq !== myNavSeq) return;
      if (this.isInMainHub(this.bot)) return;

      if (!this.masteryCheckedThisSession && !this.manualWindowBusy && !this.craftState.active && !this.dumpState.active && !this.missionState.active && !this.dangTuDongCatDo) {
        try {
          await this.checkMasteryViaCommand();
        } catch (e) {}
      }
    }, delayMs);
  }

  // ==================== TỰ ĐỘNG DÙNG LỆNH /HOISUC MỖI 10 PHÚT CHO TẤT CẢ ACC ====================
  startAutoHoiSuc(token) {
    if (this.autoHoiSucInterval) clearInterval(this.autoHoiSucInterval);
    const HOISUC_INTERVAL_MS = 10 * 60 * 1000; // 10 phút
    // Thêm độ lệch ngẫu nhiên nhỏ (0–4s) để khi chạy 20+ acc không gửi /hoisuc cùng 1 tick
    this.lastAutoHoiSucAt = Date.now() + Math.floor(Math.random() * 4000);
    this.autoHoiSucInterval = setInterval(() => {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.shuttingDown) return;
      if (this.bootPhase !== "ready" || this.isInMainHub(this.bot)) return;
      if (this.manualWindowBusy || this.waitingForWarpMenu || this.dangThucThiVaoDao || this.bot.currentWindow) return;

      const now = Date.now();
      if (now - this.lastAutoHoiSucAt < HOISUC_INTERVAL_MS) return;

      this.lastAutoHoiSucAt = now;
      try {
        this.bot.chat("/hoisuc");
        this.log("[AUTO-HOISUC] 🍖 Đã tự động dùng lệnh /hoisuc (chu kỳ 10 phút).", "info");
      } catch (e) {
        this.log(`[AUTO-HOISUC] Lỗi khi gửi lệnh /hoisuc: ${e.message}`, "warn");
      }
    }, 15000);
  }

  // ==================== TỰ ĐỘNG NHẬN GÓI QUÀ /DAILY (BẢNG 3x3 Ô THỨ 5) MỖI 1 TIẾNG ====================
  async claimDailyViaCommand() {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online để nhận /daily.");
    }
    if (this.manualWindowBusy || this.waitingForWarpMenu || this.dangThucThiVaoDao || this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo) {
      return { claimed: false, reason: "busy" };
    }

    const activeBot = this.bot;
    this.manualWindowBusy = true;

    try {
      if (activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
        await this.sleep(200);
      }

      const win = await new Promise((resolve) => {
        const t = setTimeout(() => {
          activeBot.removeListener("windowOpen", onOpen);
          resolve(null);
        }, 4500);
        const onOpen = (w) => {
          clearTimeout(t);
          resolve(w);
        };
        activeBot.once("windowOpen", onOpen);
        activeBot.chat("/daily");
      });

      if (!win || !this.bot || this.bot !== activeBot || this.shuttingDown) {
        this.log("[AUTO-DAILY] Đã gửi /daily (không thấy bảng 3×3 mở ra — có thể đang hồi chiêu).", "info");
        return { claimed: false, reason: "no_window" };
      }

      await this.sleep(450);
      const curWin = activeBot.currentWindow || win;
      // Bảng 3x3 (9 ô: 1..9) -> Ô thứ 5 (1-based) = slot index 4 (0-based)
      const targetSlotIndex = 4;
      const targetItem = curWin && Array.isArray(curWin.slots) ? curWin.slots[targetSlotIndex] : null;
      const itemLabel = targetItem ? (this.layTenItem(targetItem) || targetItem.name) : "ô #5";

      await activeBot.clickWindow(targetSlotIndex, 0, 0);
      await this.sleep(650);

      this.log(`[AUTO-DAILY] 🎁 Đã gửi /daily và bấm ô #5 (${itemLabel}) trên bảng 3×3 để nhận quà hàng ngày!`, "success");
      return { claimed: true, slotIndex: targetSlotIndex };
    } finally {
      if (activeBot && activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      await this._nhinLaiBlockSauMenu(activeBot);
    }
  }

  startAutoDaily(token) {
    if (this.autoDailyInterval) clearInterval(this.autoDailyInterval);
    const DAILY_INTERVAL_MS = 60 * 60 * 1000; // 1 tiếng
    // Thêm độ lệch ngẫu nhiên nhỏ (0–8s) để khi chạy 20+ acc không gửi /daily cùng 1 tick
    this.lastAutoDailyAt = Date.now() + Math.floor(Math.random() * 8000);
    this.autoDailyInterval = setInterval(async () => {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.shuttingDown) return;
      if (this.bootPhase !== "ready" || this.isInMainHub(this.bot)) return;
      if (this.manualWindowBusy || this.waitingForWarpMenu || this.dangThucThiVaoDao || this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo || this.bot.currentWindow) return;

      const now = Date.now();
      if (now - this.lastAutoDailyAt < DAILY_INTERVAL_MS) return;

      this.lastAutoDailyAt = now;
      try {
        await this.claimDailyViaCommand();
      } catch (e) {
        this.log(`[AUTO-DAILY] Lỗi khi nhận quà /daily: ${e.message}`, "warn");
      }
    }, 15000);
  }

  // ==================== STATS (LEVEL XP / MONEY / PRESTIGE / ASCENSION) & KHO ĐỒ ====================
  docScoreboardLines() {
    if (!this.bot) return [];
    const lines = [];
    const seen = new Set();
    const pushClean = (raw) => {
      const txt = xoaMaMau(trichXuatTextTuChat(raw));
      if (!txt) return;
      if (seen.has(txt)) return;
      seen.add(txt);
      lines.push(txt);
    };

    try {
      // 1. Mineflayer sidebar chuẩn (nếu có)
      const sidebar = this.bot.scoreboard && this.bot.scoreboard.sidebar;
      const sidebarName = sidebar ? sidebar.name : null;
      if (sidebar) {
        if (sidebar.title) pushClean(sidebar.title);
        if (Array.isArray(sidebar.items)) {
          for (const item of sidebar.items) {
            const dn = item && item.displayName ? item.displayName.toString() : (item ? item.name : "");
            pushClean(dn);
          }
        }
      } else if (this.bot.scoreboards) {
        for (const sb of Object.values(this.bot.scoreboards)) {
          if (!sb) continue;
          if (sb.title) pushClean(sb.title);
          if (Array.isArray(sb.items) && sb.items.length > 0) {
            for (const item of sb.items) {
              const dn = item && item.displayName ? item.displayName.toString() : (item ? item.name : "");
              pushClean(dn);
            }
            break;
          }
        }
      }

      // 2. Bắt trực tiếp gói tin scoreboard_score trên Minecraft 1.20.3+ / 1.21+ (vốn bị Mineflayer bỏ sót do thiếu packet.action!)
      if (this.rawScoreItems && this.rawScoreItems.size > 0) {
        const entries = Array.from(this.rawScoreItems.values())
          .filter(e => !sidebarName || !e.scoreName || e.scoreName === sidebarName)
          .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));

        for (const entry of entries) {
          let lineText = "";
          if (entry.displayName) {
            lineText = xoaMaMau(trichXuatTextTuChat(entry.displayName));
          }
          if (!lineText && this.bot.teamMap && entry.itemName && this.bot.teamMap[entry.itemName]) {
            try {
              const t = this.bot.teamMap[entry.itemName];
              const pfx = t.prefix ? trichXuatTextTuChat(t.prefix) : "";
              const sfx = t.suffix ? trichXuatTextTuChat(t.suffix) : "";
              const holder = xoaMaMau(entry.itemName);
              lineText = xoaMaMau(`${pfx}${holder}${sfx}`);
            } catch (e) {}
          }
          if (!lineText && entry.itemName) {
            lineText = xoaMaMau(entry.itemName);
          }
          if (entry.numberFormatText) {
            lineText = xoaMaMau(`${lineText} ${entry.numberFormatText}`);
          }
          if (lineText) pushClean(lineText);
        }
      }

      // 3. Dự phòng đọc trực tiếp từ bot.teams (các plugin TAB / AnimatedScoreboard hay nhét dòng chữ vào prefix + suffix)
      if (this.bot.teams) {
        for (const team of Object.values(this.bot.teams)) {
          if (!team) continue;
          const pfx = team.prefix ? trichXuatTextTuChat(team.prefix) : "";
          const sfx = team.suffix ? trichXuatTextTuChat(team.suffix) : "";
          const combined = xoaMaMau(`${pfx}${sfx}`);
          if (combined && combined.length >= 3) {
            const norm = chuanHoaSmallCaps(combined).toLowerCase();
            if (/money|monney|level|point|token|guild|user|overclock|surge|singular|tiền|tien|số dư/.test(norm)) {
              pushClean(combined);
            }
          }
        }
      }
    } catch (e) {}

    return lines.slice(0, 32);
  }

  _trichGiaTriSo(lines, patterns) {
    for (const line of lines) {
      const normLine = chuanHoaSmallCaps(line);
      for (const re of patterns) {
        const m = normLine.match(re);
        if (m && m[1]) {
          return String(m[1]).trim();
        }
      }
    }
    return null;
  }

  capNhatThongSoTienDo(extraText = null) {
    let changed = false;
    const prev = JSON.stringify(this.stats);

    // 1. Level kinh nghiệm trực tiếp từ Minecraft (bot.experience)
    if (this.bot && this.bot.experience) {
      if (typeof this.bot.experience.level === "number") {
        this.stats.xpLevel = this.bot.experience.level;
      }
      if (typeof this.bot.experience.progress === "number" && !Number.isNaN(this.bot.experience.progress)) {
        this.stats.xpProgress = Math.max(0, Math.min(100, Math.round(this.bot.experience.progress * 100)));
      }
      if (typeof this.bot.experience.points === "number") {
        this.stats.xpPoints = this.bot.experience.points;
      }
    }

    // 2. Gom text từ Scoreboard, ActionBar, Tablist và extraText (chat)
    const sbLines = this.docScoreboardLines();
    if (sbLines.length > 0) {
      this.stats.scoreboardLines = sbLines;
    }

    const sbAndBar = sbLines.concat(this.stats.actionBarText ? [this.stats.actionBarText] : []);
    const allSources = extraText ? sbAndBar.concat([xoaMaMau(extraText)]) : sbAndBar;

    // Đọc Level từ Scoreboard/ActionBar; Prestige & Ascension CHỈ đọc chuẩn từ lệnh /ascension để không bị nhầm số!
    const srvLvlVal = this._trichGiaTriSo(sbAndBar, [
      /(?:level|cấp\s*độ|cap\s*do|cấp|cap|lv\.?)\s*[^a-zA-Z0-9]*([0-9][0-9.,]*[kmb]?)(?:\s|$|\/|\)|\]|\|)/i
    ]);
    if (srvLvlVal !== null) this.stats.serverLevel = srvLvlVal;

    // Đọc MONEY tự động từ Scoreboard (vd: "MONEY: 360621111.95", "ᴍᴏɴᴇʏ: 360.62M") hoặc từ chat (/money, /bal)
    const moneyRawVal = this._trichGiaTriSo(allSources, [
      /(?:money|monney|balance|số\s*dư(?:\s*của\s*bạn)?|so\s*du(?:\s*cua\s*ban)?|tiền(?:\s*của\s*bạn)?|tien(?:\s*cua\s*ban)?)\s*[:：\-]?\s*\$?\s*([0-9][0-9.,]*(?:\s*(?:qa|qi|sx|sp|oc|no|dc|[kmbtq]))?)(?:\s|$|\/|\)|\]|\||\$|₫)/i
    ]);
    if (moneyRawVal !== null) {
      const parsedMoney = phanTichSoTien(moneyRawVal);
      if (parsedMoney !== null) {
        this.stats.money = parsedMoney;
        this.stats.moneyRaw = moneyRawVal.replace(/\s+/g, "");
      }
    }

    const next = JSON.stringify({ ...this.stats, updatedAt: this.stats.updatedAt });
    if (next !== prev) {
      this.stats.updatedAt = Date.now();
      changed = true;
      this.emit("stats", { accountId: this.account.id, stats: { ...this.stats } });
    }
    return changed;
  }

  async checkMoneyViaCommand() {
    if (this.shuttingDown || !this.bot || !this.bot.entity) {
      throw new Error("Tài khoản chưa online.");
    }
    // 1. Ưu tiên đọc trực tiếp từ Scoreboard trước (nhanh, tức thì, không spam chat)
    this.capNhatThongSoTienDo();
    if (typeof this.stats.money === "number") {
      this.emitState();
      this.log(`[MONEY] Đã cập nhật từ Scoreboard: $${this.stats.money.toLocaleString("en-US", { maximumFractionDigits: 2 })}`, "success");
      return { money: this.stats.money, moneyRaw: this.stats.moneyRaw, source: "scoreboard" };
    }
    // 2. Nếu Scoreboard chưa hiển thị -> gửi lệnh /money để đọc từ chat
    try {
      this.bot.chat("/money");
      this.log("[MONEY] Đang gửi lệnh /money để kiểm tra số dư...", "info");
    } catch (e) {}
    await this.sleep(1400);
    this.capNhatThongSoTienDo();
    this.emitState();
    return { money: this.stats.money, moneyRaw: this.stats.moneyRaw, source: "command" };
  }

  layLoreItem(item) {
    if (!item) return [];
    const lines = [];
    try {
      // Legacy NBT: display.Lore
      const nbtLore = item.nbt?.value?.display?.value?.Lore?.value?.value;
      if (Array.isArray(nbtLore)) {
        for (const l of nbtLore) {
          const txt = trichXuatTextTuChat(l);
          if (txt) lines.push(txt);
        }
      }
      // MC 1.20.5+ components array
      if (Array.isArray(item.components)) {
        for (const c of item.components) {
          if (c && (c.type === "lore" || c.name === "lore")) {
            const arr = Array.isArray(c.data) ? c.data : (Array.isArray(c.value) ? c.value : []);
            for (const l of arr) {
              const txt = trichXuatTextTuChat(l);
              if (txt) lines.push(txt);
            }
          }
        }
      }
      // MC 1.20.5+ componentMap
      if (item.componentMap && typeof item.componentMap.get === "function") {
        const c = item.componentMap.get("lore");
        const arr = Array.isArray(c?.data) ? c.data : (Array.isArray(c) ? c : []);
        for (const l of arr) {
          const txt = trichXuatTextTuChat(l);
          if (txt) lines.push(txt);
        }
      }
    } catch (e) {}
    return lines;
  }

  layRawCustomDataItem(item) {
    if (!item) return "";
    try {
      const chunks = [];
      if (item.nbt && item.nbt.value && item.nbt.value.PublicBukkitValues) {
        chunks.push(JSON.stringify(item.nbt.value.PublicBukkitValues));
      }
      if (Array.isArray(item.components)) {
        for (const c of item.components) {
          if (c && (c.type === "custom_data" || c.name === "custom_data")) {
            chunks.push(JSON.stringify(c.data !== undefined ? c.data : c.value));
          }
        }
      }
      if (item.componentMap && typeof item.componentMap.get === "function") {
        const cd = item.componentMap.get("custom_data");
        if (cd) chunks.push(JSON.stringify(cd.data !== undefined ? cd.data : cd));
      }
      return chunks.join(" ").slice(0, 2000);
    } catch (e) {
      return "";
    }
  }

  layRawNameJson(item) {
    if (!item) return "";
    try {
      if (item.customName) return typeof item.customName === "string" ? item.customName : JSON.stringify(item.customName);
      if (item.nbt?.value?.display?.value?.Name) return JSON.stringify(item.nbt.value.display.value.Name);
      if (Array.isArray(item.components)) {
        const c = item.components.find(x => x && (x.type === "custom_name" || x.name === "custom_name" || x.type === "item_name" || x.name === "item_name"));
        if (c) return JSON.stringify(c.data !== undefined ? c.data : c.value);
      }
      if (item.componentMap && typeof item.componentMap.get === "function") {
        const c = item.componentMap.get("custom_name") || item.componentMap.get("item_name");
        if (c) return JSON.stringify(c.data !== undefined ? c.data : c);
      }
    } catch (e) {}
    return "";
  }

  serializeItem(item) {
    if (!item) return null;
    const rawName = this.layTenItem(item);
    const displayName = rawName ? rawName.split(" | ")[0] : (item.displayName || item.name);
    const unbreakable = this.laDoKhongVo(item);
    const maxDurability = typeof item.maxDurability === "number" ? item.maxDurability : null;
    const durabilityUsed = typeof item.durabilityUsed === "number" ? item.durabilityUsed : 0;
    const durabilityLeft = unbreakable
      ? null
      : (maxDurability != null ? Math.max(0, maxDurability - durabilityUsed) : null);

    const enchants = Array.isArray(item.enchants)
      ? item.enchants.map(e => ({ name: String(e.name || ""), lvl: Number(e.lvl) || 1 }))
      : [];

    return {
      slot: item.slot,
      name: item.name,
      displayName,
      rawNameJson: this.layRawNameJson(item),
      customDataText: this.layRawCustomDataItem(item),
      count: item.count || 1,
      maxDurability,
      durabilityUsed,
      durabilityLeft,
      unbreakable,
      enchants,
      lore: this.layLoreItem(item),
      toolType: this.loaiDungCu(item)
    };
  }

  getInventorySnapshot() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) {
      if (this.lastInventory) {
        return { ...this.lastInventory, online: false };
      }
      return {
        accountId: this.account.id,
        username: this.account.username,
        online: false,
        heldHotbarIndex: 0,
        usedSlots: 0,
        totalItems: 0,
        armor: { head: null, torso: null, legs: null, feet: null },
        offhand: null,
        main: new Array(27).fill(null),
        hotbar: new Array(9).fill(null),
        updatedAt: null
      };
    }

    const slots = this.bot.inventory.slots;
    const armor = {
      head: this.serializeItem(slots[5]),
      torso: this.serializeItem(slots[6]),
      legs: this.serializeItem(slots[7]),
      feet: this.serializeItem(slots[8])
    };
    const offhand = this.serializeItem(slots[45]);

    const openWin = (this.manualWindowBusy && this.bot.currentWindow && typeof this.bot.currentWindow.inventoryStart === "number")
      ? this.bot.currentWindow
      : null;

    const main = [];
    let usedSlots = 0;
    let totalItems = 0;
    for (let i = 0; i < 27; i++) {
      const raw = openWin ? openWin.slots[openWin.inventoryStart + i] : slots[9 + i];
      const ser = this.serializeItem(raw);
      if (ser) {
        ser.slot = 9 + i;
        if (openWin) ser.windowSlot = openWin.inventoryStart + i;
        usedSlots++;
        totalItems += ser.count;
      }
      main.push(ser);
    }

    const hotbarStart = openWin
      ? (typeof openWin.hotbarStart === "number" ? openWin.hotbarStart : (openWin.inventoryEnd - 9))
      : 36;
    const hotbar = [];
    for (let i = 0; i < 9; i++) {
      const raw = openWin ? openWin.slots[hotbarStart + i] : slots[36 + i];
      const ser = this.serializeItem(raw);
      if (ser) {
        ser.slot = 36 + i;
        if (openWin) ser.windowSlot = hotbarStart + i;
        usedSlots++;
        totalItems += ser.count;
      }
      hotbar.push(ser);
    }

    const snap = {
      accountId: this.account.id,
      username: this.account.username,
      online: !this.shuttingDown && Boolean(this.bot && this.bot.entity),
      heldHotbarIndex: typeof this.bot.quickBarSlot === "number" ? this.bot.quickBarSlot : 0,
      usedSlots,
      totalItems,
      armor,
      offhand,
      main,
      hotbar,
      updatedAt: Date.now()
    };
    this.lastInventory = snap;
    return snap;
  }

  async equipSlot(slot) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online.");
    }
    const slotNum = Number(slot);
    if (slotNum >= 36 && slotNum <= 44) {
      const qb = slotNum - 36;
      this.bot.quickBarSlot = qb;
      try {
        this.bot._client.write("held_item_slot", { slotId: qb });
      } catch (e) {
        this.bot.setQuickBarSlot(qb);
      }
      try { this.bot.updateHeldItem(); } catch (e) {}
      this.emitState();
      return this.getInventorySnapshot();
    }
    const item = this.bot.inventory.slots[slotNum];
    if (!item) throw new Error("Ô này đang trống.");
    await this.bot.equip(item, "hand");
    this.emitState();
    return this.getInventorySnapshot();
  }

  // ==================== KHO DỰ BỊ (/PV 1 - 4) & CẤT ĐỒ TRỪ HOTBAR ====================
  getCurrentPvSnapshot() {
    if (!this.bot || !this.bot.currentWindow || !this.manualWindowBusy) {
      return null;
    }
    const win = this.bot.currentWindow;
    const containerSize = typeof win.inventoryStart === "number" ? win.inventoryStart : 0;
    if (containerSize <= 0) return null;

    const slots = [];
    let usedSlots = 0;
    let totalItems = 0;
    for (let i = 0; i < containerSize; i++) {
      const ser = this.serializeItem(win.slots[i]);
      if (ser) {
        usedSlots++;
        totalItems += ser.count;
      }
      slots.push(ser);
    }

    const title = xoaMaMau(trichXuatTextTuChat(win.title || `Kho PV ${this.activePvNumber || ""}`));
    return {
      pvNumber: this.activePvNumber,
      title: title || `Kho dự bị /pv ${this.activePvNumber || ""}`,
      slotCount: containerSize,
      inventoryStart: win.inventoryStart,
      hotbarStart: win.hotbarStart ?? (win.inventoryEnd - 9),
      usedSlots,
      freeSlots: Math.max(0, containerSize - usedSlots),
      totalItems,
      slots,
      updatedAt: Date.now()
    };
  }

  closePlayerVault() {
    this.manualWindowBusy = false;
    this.activePvNumber = null;
    if (this.bot && this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
    }
    return { closed: true, inventory: this.getInventorySnapshot() };
  }

  async openPlayerVault(pvNumber) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online để mở kho dự bị.");
    }
    const num = Number(pvNumber);
    if (!Number.isInteger(num) || num < 1 || num > 20) {
      throw new Error("Số kho dự bị không hợp lệ (chọn 1 - 4).");
    }

    // Đóng cửa sổ cũ nếu đang mở
    if (this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
      await this.sleep(250);
    }

    this.manualWindowBusy = true;
    this.activePvNumber = num;

    const activeBot = this.bot;
    let openedWindow = null;

    try {
      openedWindow = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          activeBot.removeListener("windowOpen", onOpen);
          reject(new Error(`Quá thời gian chờ mở /pv ${num} (kiểm tra quyền /pv hoặc trạng thái trong cụm).`));
        }, 5500);

        const onOpen = (win) => {
          clearTimeout(timer);
          resolve(win);
        };

        activeBot.once("windowOpen", onOpen);
        activeBot.chat(`/pv ${num}`);
        this.log(`[PV] Đang gửi lệnh mở kho dự bị: /pv ${num}`);
      });

      // Chờ server gửi đủ packet vật phẩm trong kho PV
      await this.sleep(450);

      if (!this.bot || this.bot !== activeBot || !this.bot.currentWindow) {
        this.manualWindowBusy = false;
        this.activePvNumber = null;
        throw new Error(`Kho /pv ${num} đã bị đóng ngay sau khi mở.`);
      }

      const pvSnap = this.getCurrentPvSnapshot();
      this.log(`[PV] Đã mở /pv ${num} (${pvSnap ? `${pvSnap.usedSlots}/${pvSnap.slotCount} ô` : openedWindow.slots.length + " ô"}).`, "success");
      return {
        pv: pvSnap,
        inventory: this.getInventorySnapshot()
      };
    } catch (err) {
      this.manualWindowBusy = false;
      this.activePvNumber = null;
      throw err;
    }
  }

  _coChoTrongTrongPv(win, item) {
    const containerSize = win.inventoryStart;
    for (let i = 0; i < containerSize; i++) {
      const slotItem = win.slots[i];
      if (!slotItem) return true;
      if (
        item &&
        slotItem.type === item.type &&
        slotItem.metadata === item.metadata &&
        slotItem.stackSize > 1 &&
        slotItem.count < slotItem.stackSize
      ) {
        return true;
      }
    }
    return false;
  }

  async shiftClickWindowSlot(winSlot) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online.");
    }
    const win = this.bot.currentWindow;
    if (!win || !this.manualWindowBusy) {
      throw new Error("Chưa mở kho /pv nào.");
    }
    const slotNum = Number(winSlot);
    if (!Number.isInteger(slotNum) || slotNum < 0 || slotNum >= win.slots.length) {
      throw new Error("Số slot không hợp lệ.");
    }
    if (!win.slots[slotNum]) {
      throw new Error("Ô này đang trống.");
    }
    await this.bot.clickWindow(slotNum, 0, 1);
    await this.sleep(160);
    return {
      pv: this.getCurrentPvSnapshot(),
      inventory: this.getInventorySnapshot()
    };
  }

  async stashInventoryToPv(pvNumber = null, autoClose = false) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online.");
    }

    const targetNum = pvNumber ? Number(pvNumber) : (this.activePvNumber || 1);
    // Nếu chưa mở đúng PV này thì mở trước
    if (!this.bot.currentWindow || !this.manualWindowBusy || this.activePvNumber !== targetNum) {
      await this.openPlayerVault(targetNum);
    }

    const win = this.bot.currentWindow;
    if (!win) throw new Error(`Không mở được kho /pv ${targetNum}.`);

    // QUAN TRỌNG: Chỉ quét đúng 27 ô Túi đồ chính [inventoryStart .. hotbarStart - 1], TUYỆT ĐỐI KHÔNG ĐỤNG HOTBAR!
    const mainStart = win.inventoryStart;
    const hotbarStart = typeof win.hotbarStart === "number" ? win.hotbarStart : (win.inventoryEnd - 9);

    let movedSlots = 0;
    let remainingSlots = 0;
    let vaultFull = false;

    for (let slot = mainStart; slot < hotbarStart; slot++) {
      if (!this.bot || !this.bot.currentWindow || this.bot.currentWindow !== win || this.shuttingDown) break;
      const item = win.slots[slot];
      if (!item) continue;

      if (!this._coChoTrongTrongPv(win, item)) {
        vaultFull = true;
        remainingSlots++;
        continue;
      }

      try {
        await this.bot.clickWindow(slot, 0, 1); // Shift-Left-Click -> cất thẳng vào PV
        movedSlots++;
        await this.sleep(120);
      } catch (e) {
        this.log(`[PV] Lỗi khi cất ô ${slot}: ${e.message}`, "warn");
      }

      // Kiểm tra lại xem ô đó còn sót đồ (do PV đầy giữa chừng) không
      if (win.slots[slot]) {
        remainingSlots++;
        if (!this._coChoTrongTrongPv(win, win.slots[slot])) {
          vaultFull = true;
        }
      }
    }

    await this.sleep(200);
    const pvSnap = this.getCurrentPvSnapshot();
    const invSnap = this.getInventorySnapshot();

    this.log(
      `[PV] Đã cất ${movedSlots} ô từ túi đồ vào /pv ${targetNum} (giữ nguyên 9 ô Hotbar)${vaultFull ? ` — PV ${targetNum} đã đầy, còn ${remainingSlots} ô trong túi!` : "."}`,
      vaultFull ? "warn" : "success"
    );

    if (autoClose) {
      this.closePlayerVault();
    }

    return {
      pvNumber: targetNum,
      movedSlots,
      remainingSlots,
      vaultFull,
      pv: autoClose ? null : pvSnap,
      inventory: this.getInventorySnapshot()
    };
  }

  async stashInventoryAutoPv1To4(fromPv = 1, toPv = 4) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online.");
    }

    let totalMoved = 0;
    const details = [];
    let lastRemaining = 0;

    for (let pvNum = fromPv; pvNum <= toPv; pvNum++) {
      if (this.shuttingDown || !this.bot || !this.bot.entity) break;
      const res = await this.stashInventoryToPv(pvNum, false);
      totalMoved += res.movedSlots;
      lastRemaining = res.remainingSlots;
      details.push({ pvNumber: pvNum, movedSlots: res.movedSlots, vaultFull: res.vaultFull });

      if (res.remainingSlots === 0) {
        break;
      }
      await this.sleep(300);
    }

    // Đóng PV sau khi tự cất xong để bot tiếp tục farm mượt mà
    this.closePlayerVault();

    return {
      totalMoved,
      remainingSlots: lastRemaining,
      details,
      pv: null,
      inventory: this.getInventorySnapshot()
    };
  }

  // ==================== TỰ ĐỘNG CẤT ĐỒ VÀO /PV KHI ĐẦY TÚI ====================
  demOTrongTuiChinh() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) {
      return { emptyMain: 27, usedMain: 0 };
    }
    let emptyMain = 0;
    let usedMain = 0;
    // Chỉ đếm 27 ô túi chính (slot 9..35), bỏ qua 9 ô Hotbar (slot 36..44)
    for (let s = 9; s <= 35; s++) {
      if (this.bot.inventory.slots[s]) usedMain++;
      else emptyMain++;
    }
    return { emptyMain, usedMain };
  }

  async kiemTraVaTuDongCatDo(token = this.runToken) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return false;
    const cfg = this.getConfig().autoStash || {};
    if (!cfg.enabled) return false;

    // Chỉ tự cất khi đang farm ổn định (đang đào hoặc đang đánh quái), không chen ngang lúc login/warp/đi bộ
    if (this.bootPhase !== "ready" || this.isInMainHub(this.bot)) return false;
    if (!this.autoclickSent && !this.combatActive) return false;
    if (this.dangTuDongCatDo || this.manualWindowBusy || this.waitingForWarpMenu || this.dangThucThiVaoDao || this.craftState.active || this.dumpState.active || this.missionState.active) return false;

    const now = Date.now();
    const cooldownMs = Math.max(5000, Number(cfg.cooldownMs) || 30000);
    if (now < this.autoStashFullCooldownUntil) return false;
    if (now - this.lastAutoStashAt < cooldownMs) return false;

    const { emptyMain, usedMain } = this.demOTrongTuiChinh();
    const minEmpty = Math.max(0, Math.min(26, Number(cfg.minEmptyMainSlots) || 0));
    if (usedMain === 0 || emptyMain > minEmpty) return false;

    const fromPv = Math.max(1, Number(cfg.fromPv) || 1);
    const toPv = Math.max(fromPv, Number(cfg.toPv) || 4);
    const startPv = (this.nextAutoStashPv && this.nextAutoStashPv >= fromPv && this.nextAutoStashPv <= toPv)
      ? this.nextAutoStashPv
      : fromPv;

    this.dangTuDongCatDo = true;
    this.lastAutoStashAt = now;
    const prevStatus = this.status;
    const prevStatusText = this.statusText;

    this.setStatus("warping", `Túi đầy (${usedMain}/27), đang cất /pv ${startPv}→${toPv}...`);
    this.log(`[AUTO-STASH] Phát hiện túi đồ chính đầy (${usedMain}/27 ô, còn ${emptyMain} ô trống). Tự động cất vào /pv ${startPv} → ${toPv} (giữ nguyên Hotbar)...`, "warn");

    try {
      const res = await this.stashInventoryAutoPv1To4(startPv, toPv);
      if (!this.isTokenValid(token)) return false;

      // Ghi nhớ PV gần nhất còn chỗ để lần sau cất thẳng vào PV đó
      const lastOpen = res.details.find(d => !d.vaultFull);
      if (lastOpen) {
        this.nextAutoStashPv = lastOpen.pvNumber;
      } else if (res.remainingSlots > 0) {
        // Nếu bắt đầu giữa chừng (vd PV 3->4) mà đầy thì reset về fromPv cho lần sau
        this.nextAutoStashPv = fromPv;
        this.autoStashFullCooldownUntil = Date.now() + 120000;
        this.log(`[AUTO-STASH] Toàn bộ kho /pv ${startPv}–${toPv} đã ĐẦY (còn ${res.remainingSlots} ô trong túi). Tạm nghỉ 2 phút trước khi thử lại!`, "error");
      }

      // Khôi phục lại tư thế/vũ khí farm sau khi đóng PV
      const mapCfg = this.getMapConfig();
      if (this.bot && this.bot.entity && this.isTokenValid(token)) {
        await this.sleep(250);
        if (mapCfg.mode === "combat") {
          await this.doiSangKiem(false);
        } else {
          const bd = this.blockDuoiChan();
          if (bd) {
            try { await this.bot.lookAt(bd.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
          }
          await this.tuDongDoiDungCu(true);
          this.thoiGianAutoclickCuoi = Date.now();
        }
      }

      this.setStatus(prevStatus, prevStatusText);
      return true;
    } catch (err) {
      this.log(`[AUTO-STASH] Lỗi khi tự cất đồ: ${err.message}`, "error");
      this.closePlayerVault();
      this.setStatus(prevStatus, prevStatusText);
      return false;
    } finally {
      this.dangTuDongCatDo = false;
    }
  }

  startAutoStash(token) {
    if (this.autoStashInterval) clearInterval(this.autoStashInterval);
    const checkMs = Math.max(2000, Number(this.getConfig().autoStash?.checkIntervalMs) || 5000);
    this.autoStashInterval = setInterval(() => {
      this.kiemTraVaTuDongCatDo(token).catch(() => {});
    }, checkMs);
  }

  // ==================== GOM ĐỒ (/SPAWN -> KHU AFK -> 5039 50 4970 -> VỨT PV 1-4 & TÚI CHÍNH HƯỚNG NORTH) ====================
  _setDumpState(patch) {
    this.dumpState = { ...this.dumpState, ...patch };
    this.emitState();
  }

  stopGomDo() {
    this.dumpCancel = true;
    if (this.dumpState.active) {
      this._setDumpState({ phase: "stopping", message: "Đang dừng Gom đồ..." });
      this.log("[GOM ĐỒ] Đã nhận lệnh dừng Gom đồ.", "warn");
    }
    return { ...this.dumpState };
  }

  async _nhinHuong(direction = "north") {
    if (!this.bot || !this.bot.entity) return;
    const p = this.bot.entity.position;
    let dx = 0;
    let dz = -8; // Mặc định North (-Z)
    const dir = String(direction || "north").toLowerCase();
    if (dir === "south") { dx = 0; dz = 8; }
    else if (dir === "east") { dx = 8; dz = 0; }
    else if (dir === "west") { dx = -8; dz = 0; }

    try {
      // Nhìn chếch nhẹ về phía trước theo hướng chọn để đồ vứt ra rơi gọn ngay phía đối diện
      await this.bot.lookAt(new Vec3(p.x + dx, p.y + 1.35, p.z + dz), true);
    } catch (e) {}
    await this.sleep(240);
  }

  _phanTichBoLocVutDo(filterItems = null) {
    if (!Array.isArray(filterItems) || filterItems.length === 0) {
      return { hasFilter: false, genericRules: [], invSlots: new Map(), pvSlots: new Map(), anySlotRules: false };
    }

    const myAccId = String(this.account?.id || "");
    const genericRules = [];
    const invSlots = new Map(); // rawSlot (9..44) -> expectedItemId (string)
    const pvSlots = new Map();  // pvNum (1..20) -> Map<rawSlot, expectedItemId>
    let anySlotRules = false;

    for (const rawRule of filterItems) {
      const ruleStr = String(rawRule || "").trim();
      if (!ruleStr) continue;

      if (ruleStr.startsWith("slot:")) {
        anySlotRules = true;
        const m = ruleStr.match(/^slot:([^:]+):(inv|pv(\d+)):(\d+)(?:\|(.*))?$/i);
        if (!m) continue;
        const targetAccId = m[1];
        if (myAccId && targetAccId !== myAccId) continue;
        const src = m[2].toLowerCase();
        const pvNum = m[3] ? Number(m[3]) : null;
        const rawSlot = Number(m[4]);
        const expectedItemId = String(m[5] || "").toLowerCase().replace(/^minecraft:/, "").trim();
        if (!Number.isInteger(rawSlot) || rawSlot < 0) continue;

        if (src === "inv") {
          invSlots.set(rawSlot, expectedItemId);
        } else if (pvNum && Number.isInteger(pvNum)) {
          if (!pvSlots.has(pvNum)) pvSlots.set(pvNum, new Map());
          pvSlots.get(pvNum).set(rawSlot, expectedItemId);
        }
        continue;
      }

      genericRules.push(ruleStr);
    }

    return { hasFilter: true, genericRules, invSlots, pvSlots, anySlotRules };
  }

  _khopItemIdChinhXac(rawItem, expectedItemId = "") {
    if (!rawItem) return false;
    if (!expectedItemId) return true;
    const itemId = String(rawItem.name || "").toLowerCase().replace(/^minecraft:/, "").trim();
    return itemId === expectedItemId;
  }

  _khopVatPhamCanVut(rawItem, filterItems = null) {
    if (!rawItem) return false;
    if (!Array.isArray(filterItems) || filterItems.length === 0) return true;

    const normText = (s) => chuanHoaSmallCaps(xoaMaMau(s || ""))
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();

    const itemId = String(rawItem.name || "").toLowerCase().replace(/^minecraft:/, "").trim();
    const dispNorm = normText(trichXuatTextTuChat(this.layTenItem(rawItem) || rawItem.displayName || ""));

    for (const rawRule of filterItems) {
      const ruleStr = String(rawRule || "").trim();
      if (!ruleStr) continue;

      // Dạng chính xác từ danh sách chọn trong kho đồ: "id:<itemId>" hoặc "id:<itemId>|<displayName>"
      if (ruleStr.startsWith("id:")) {
        const body = ruleStr.slice(3);
        const sepIdx = body.indexOf("|");
        if (sepIdx !== -1) {
          const targetId = body.slice(0, sepIdx).toLowerCase().replace(/^minecraft:/, "").trim();
          const targetDisp = normText(body.slice(sepIdx + 1));
          if (itemId === targetId && (!targetDisp || dispNorm === targetDisp || dispNorm.includes(targetDisp))) {
            return true;
          }
        } else {
          const targetId = body.toLowerCase().replace(/^minecraft:/, "").trim();
          if (itemId === targetId) return true;
        }
        continue;
      }

      const rule = normText(ruleStr);
      if (!rule) continue;
      if (rule === "sugar" || rule === "suger") {
        if (itemId === "sugar" || dispNorm.includes("sugar") || dispNorm.includes("suger")) return true;
      } else if (rule === "phantom_membrane" || rule === "phantom membrane") {
        if (itemId === "phantom_membrane" || dispNorm.includes("phantom membrane")) return true;
      } else if (rule === "bone") {
        if (itemId === "bone" || (/\bbone\b/.test(dispNorm) && itemId !== "bone_block" && itemId !== "bone_meal")) return true;
      } else if (rule === "pumpkin_seeds" || rule === "pumpkin seeds") {
        if (
          itemId === "pumpkin_seeds" ||
          itemId === "wheat_seeds" ||
          itemId === "melon_seeds" ||
          itemId === "beetroot_seeds" ||
          dispNorm.includes("pumpkin seed") ||
          dispNorm.includes("hat giong")
        ) return true;
      } else {
        const ruleId = rule.replace(/\s+/g, "_");
        if (itemId === ruleId || itemId.includes(ruleId) || dispNorm.includes(rule)) return true;
      }
    }
    return false;
  }

  _laDoCanBaoVeTrenHotbar(rawItem) {
    if (!rawItem) return true;
    const id = String(rawItem.name || "").toLowerCase().replace(/^minecraft:/, "");
    if (this.loaiDungCu(rawItem)) return true;
    return /(pickaxe|axe|shovel|hoe|sword|bow|crossbow|trident|shield|elytra|firework|totem|helmet|chestplate|leggings|boots|fishing_rod|flint_and_steel|shears|compass|clock|ender_pearl)/i.test(id);
  }

  /**
   * Liệt kê danh sách các loại vật phẩm đang có trong túi chính (27 ô, trừ Hotbar) để người dùng chọn vứt trong Gom đồ
   */
  getDumpableInventoryItems() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) return [];
    const map = new Map();
    // Chỉ quét 27 ô túi chính (slot 9..35) — Hotbar 36..44 luôn được giữ an toàn
    for (let slot = 9; slot <= 35; slot++) {
      const raw = this.bot.inventory.slots[slot];
      if (!raw) continue;
      const ser = this.serializeItem(raw);
      if (!ser) continue;
      const itemId = String(ser.name || "").toLowerCase().replace(/^minecraft:/, "").trim();
      const dispClean = xoaMaMau(trichXuatTextTuChat(ser.displayName || "")) || itemId;
      const isCustomNamed = dispClean.toLowerCase().replace(/\s+/g, "_") !== itemId;
      const ruleKey = isCustomNamed ? `id:${itemId}|${dispClean}` : `id:${itemId}`;
      const existing = map.get(ruleKey);
      if (existing) {
        existing.count += Number(ser.count) || 1;
        existing.stacks += 1;
      } else {
        map.set(ruleKey, {
          rule: ruleKey,
          itemId,
          displayName: dispClean,
          count: Number(ser.count) || 1,
          stacks: 1
        });
      }
    }
    return Array.from(map.values());
  }

  async _vutTatCaTuiChinhTruHotbar(token, direction = "north", filterItems = null, exactSlotsOverride = null) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return 0;

    // Đóng mọi cửa sổ đang mở để tossStack hoạt động chuẩn và tuyệt đối không đụng Hotbar (slot 36..44)
    if (this.bot.currentWindow) {
      this.closePlayerVault();
      await this.sleep(220);
    }

    await this._nhinHuong(direction);
    let dropped = 0;

    const dropOneInvSlot = async (slot, item) => {
      try {
        await this.bot.tossStack(item);
        dropped++;
        this._setDumpState({ droppedMainSlots: (this.dumpState.droppedMainSlots || 0) + 1 });
        await this.sleep(115);
        return true;
      } catch (err) {
        try {
          await this.bot.clickWindow(slot, 1, 4);
          dropped++;
          this._setDumpState({ droppedMainSlots: (this.dumpState.droppedMainSlots || 0) + 1 });
          await this.sleep(125);
          return true;
        } catch (e2) {
          this.log(`[GOM ĐỒ] Không vứt được ô túi #${slot}: ${err.message}`, "warn");
          return false;
        }
      }
    };

    // Chế độ vứt chính xác các ô vừa rút từ PV ra túi chính (Cách 3 fallback)
    if (exactSlotsOverride instanceof Set) {
      for (const slot of Array.from(exactSlotsOverride)) {
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return dropped;
        const item = this.bot.inventory?.slots?.[slot];
        if (!item) continue;
        if (slot >= 36 && this._laDoCanBaoVeTrenHotbar(item)) continue;
        await dropOneInvSlot(slot, item);
      }
      return dropped;
    }

    const parsed = this._phanTichBoLocVutDo(filterItems);

    // 1. Nếu có chọn từng ô riêng lẻ trong túi chính / Hotbar -> chỉ vứt ĐÚNG từng ô đó (mỗi ô 1 lần, không vứt sang ô khác cùng loại!)
    if (parsed.hasFilter && parsed.invSlots.size > 0) {
      for (const [slot, expectedItemId] of parsed.invSlots.entries()) {
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return dropped;
        const item = this.bot.inventory?.slots?.[slot];
        if (!item) continue;
        if (slot >= 36 && this._laDoCanBaoVeTrenHotbar(item)) continue;
        if (!this._khopItemIdChinhXac(item, expectedItemId)) continue;
        await dropOneInvSlot(slot, item);
      }
    }

    // Nếu đang ở chế độ lọc nhưng KHÔNG có rule chung theo loại (chỉ chọn từng ô lẻ) -> dừng luôn, tuyệt đối không vứt ô khác!
    if (parsed.hasFilter && parsed.genericRules.length === 0) {
      return dropped;
    }

    // 2. Chế độ vứt tất cả (hasFilter=false) hoặc vứt theo loại chung (genericRules)
    const activeGenericRules = parsed.hasFilter ? parsed.genericRules : null;
    const maxSlot = activeGenericRules ? 44 : 35;

    for (let pass = 0; pass < 2; pass++) {
      let droppedInPass = 0;
      for (let slot = 9; slot <= maxSlot; slot++) {
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return dropped;
        const item = this.bot.inventory?.slots?.[slot];
        if (!item) continue;
        if (slot >= 36 && this._laDoCanBaoVeTrenHotbar(item)) continue;
        if (activeGenericRules && !this._khopVatPhamCanVut(item, activeGenericRules)) continue;

        if (await dropOneInvSlot(slot, item)) {
          droppedInPass++;
        }
      }
      if (droppedInPass === 0) break;
      await this.sleep(180);
    }
    return dropped;
  }

  async _vutHetDoTrongPv(pvNum, token, direction = "north", filterItems = null) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return 0;

    const parsed = this._phanTichBoLocVutDo(filterItems);
    const remainingPvSlots = new Map(parsed.pvSlots.get(pvNum) || []);

    // Nếu đang ở chế độ lọc mà kho PV này không có ô nào được chọn và cũng không có rule loại chung -> bỏ qua không cần mở PV!
    if (parsed.hasFilter && parsed.genericRules.length === 0 && remainingPvSlots.size === 0) {
      return 0;
    }

    const isSlotMatch = (win, i) => {
      const item = win.slots[i];
      if (!item) return false;
      if (!parsed.hasFilter) return true;
      if (remainingPvSlots.has(i) && this._khopItemIdChinhXac(item, remainingPvSlots.get(i))) {
        return true;
      }
      if (parsed.genericRules.length > 0 && this._khopVatPhamCanVut(item, parsed.genericRules)) {
        return true;
      }
      return false;
    };

    let droppedFromPv = 0;
    let usePullFallback = false;

    for (let round = 0; round < 6; round++) {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) break;
      if (parsed.hasFilter && parsed.genericRules.length === 0 && remainingPvSlots.size === 0) break;

      // Luôn quay mặt hướng Bắc trước khi mở kho PV để đồ vứt từ GUI bay thẳng hướng Bắc
      await this._nhinHuong(direction);

      try {
        await this.openPlayerVault(pvNum);
      } catch (err) {
        this.log(`[GOM ĐỒ] Không mở được /pv ${pvNum} (${err.message}), bỏ qua sang kho tiếp theo.`, "warn");
        return droppedFromPv;
      }

      const win = this.bot.currentWindow;
      if (!win || typeof win.inventoryStart !== "number" || win.inventoryStart <= 0) {
        this.closePlayerVault();
        return droppedFromPv;
      }

      const containerSize = win.inventoryStart;
      const hotbarStart = typeof win.hotbarStart === "number" ? win.hotbarStart : (win.inventoryEnd - 9);

      // Kiểm tra các ô trong kho PV khớp với danh sách cần vứt
      const occupied = [];
      for (let i = 0; i < containerSize; i++) {
        if (isSlotMatch(win, i)) {
          occupied.push(i);
        }
      }
      if (occupied.length === 0) {
        this.closePlayerVault();
        break;
      }

      this._setDumpState({
        phase: "dumping_pv",
        message: `Đang xả /pv ${pvNum} (${occupied.length} ô phù hợp)...`
      });

      if (!usePullFallback) {
        // Thử vứt trực tiếp từ cửa sổ PV (Ctrl+Q hoặc Click nhấc + Click ngoài cửa sổ -999)
        let directFailCount = 0;
        for (const i of occupied) {
          if (!this.bot || this.bot.currentWindow !== win || !this.isTokenValid(token) || this.dumpCancel) break;
          if (!isSlotMatch(win, i)) continue;

          // Cách 1: Ctrl+Q (mode 4, button 1) vứt cả stack ra hướng North
          try {
            await this.bot.clickWindow(i, 1, 4);
            await this.sleep(110);
          } catch (e) {}

          if (!win.slots[i]) {
            remainingPvSlots.delete(i);
            droppedFromPv++;
            this._setDumpState({ droppedPvSlots: (this.dumpState.droppedPvSlots || 0) + 1 });
            continue;
          }

          // Cách 2: Click nhấc stack lên con trỏ -> Click ngoài cửa sổ (-999) để vứt ra ngoài
          try {
            await this.bot.clickWindow(i, 0, 0);
            await this.sleep(85);
            if (this.bot.currentWindow === win) {
              await this.bot.clickWindow(-999, 0, 0);
              await this.sleep(115);
            }
            if (win.selectedItem && this.bot.currentWindow === win) {
              // Nếu server chặn vứt ngoài cửa sổ, trả lại ô cũ
              await this.bot.clickWindow(i, 0, 0);
              await this.sleep(85);
            }
          } catch (e) {}

          if (!win.slots[i]) {
            remainingPvSlots.delete(i);
            droppedFromPv++;
            this._setDumpState({ droppedPvSlots: (this.dumpState.droppedPvSlots || 0) + 1 });
          } else {
            directFailCount++;
            if (directFailCount >= 2 || directFailCount >= occupied.length) {
              // Server chặn vứt trực tiếp trong GUI PV -> chuyển sang chế độ rút ra 27 ô túi chính rồi đóng PV vứt!
              usePullFallback = true;
              this.log(`[GOM ĐỒ] Server chặn vứt trực tiếp trong GUI /pv ${pvNum}, chuyển sang rút tạm ra 27 ô túi chính (không đụng Hotbar) để vứt...`, "info");
              break;
            }
          }
        }

        if (!usePullFallback) {
          // Kiểm tra lại xem còn sót ô phù hợp nào trong PV không
          const stillLeft = [];
          for (let i = 0; i < containerSize; i++) {
            if (isSlotMatch(win, i)) stillLeft.push(i);
          }
          this.closePlayerVault();
          await this.sleep(220);
          if (stillLeft.length === 0) break;
          continue;
        }
      }

      // Cách 3 (Fallback an toàn tuyệt đối cho Hotbar & đồ không chọn):
      let pulledCount = 0;
      const pulledMainSlots = new Set();
      const findEmptyMainWinSlot = () => {
        for (let ms = win.inventoryStart; ms < hotbarStart; ms++) {
          if (!win.slots[ms]) return ms;
        }
        return -1;
      };

      // Nếu túi chính đang đầy trước khi rút -> đóng PV, vứt các món khớp trong túi chính trước
      if (findEmptyMainWinSlot() === -1) {
        this.closePlayerVault();
        await this.sleep(200);
        const freed = await this._vutTatCaTuiChinhTruHotbar(token, direction, filterItems);
        if (freed === 0) {
          this.log(`[GOM ĐỒ] Túi chính đã đầy đồ không thuộc danh sách vứt, không thể rút thêm từ /pv ${pvNum}!`, "warn");
          break;
        }
        continue;
      }

      for (const i of occupied) {
        if (!this.bot || this.bot.currentWindow !== win || !this.isTokenValid(token) || this.dumpCancel) break;
        if (!isSlotMatch(win, i)) continue;
        const dst = findEmptyMainWinSlot();
        if (dst === -1) break;
        try {
          await this.bot.clickWindow(i, 0, 0);
          await this.sleep(75);
          if (this.bot.currentWindow === win) {
            await this.bot.clickWindow(dst, 0, 0);
            await this.sleep(90);
            pulledCount++;
            pulledMainSlots.add(9 + (dst - win.inventoryStart));
            remainingPvSlots.delete(i);
          }
        } catch (e) {
          break;
        }
      }

      this.closePlayerVault();
      await this.sleep(220);

      if (pulledCount > 0) {
        // Chỉ vứt ĐÚNG các ô túi chính vừa rút từ PV ra (không chạm tới bất kỳ món cùng loại nào khác trong túi!)
        const tossed = await this._vutTatCaTuiChinhTruHotbar(token, direction, null, pulledMainSlots);
        droppedFromPv += tossed;
      } else {
        break;
      }
    }

    return droppedFromPv;
  }

  async _diVaoKhuAfkBangSpawn(token, dumpPos, forceSpawn = false) {
    const activeBot = this.bot;
    const settings = this.getSettings();
    const afkMap = settings?.maps?.afk_zone;
    const portal = afkMap?.portalPosition || { x: 0, y: 200, z: 18 };
    const portalVec = new Vec3(portal.x + 0.5, portal.y, portal.z + 0.5);
    const dumpVec = new Vec3(dumpPos.x + 0.5, dumpPos.y, dumpPos.z + 0.5);

    const daTrongKhuAfk = () => {
      if (!this.bot || !this.bot.entity) return false;
      const p = this.bot.entity.position;
      return p.distanceTo(dumpVec) <= 280 || (p.x > 4500 && p.z > 4500);
    };

    // Nếu đang ở khu AFK NHƯNG đang tụt dưới hố AFK (Y < dumpPos.y - 0.35, vd 48.5/49) hoặc bị ép reset -> /spawn về lại lối vào trên cao Y=50!
    const dangTrenSanCaoKhuAfk = () => {
      if (!daTrongKhuAfk() || !this.bot || !this.bot.entity) return false;
      return this.bot.entity.position.y >= dumpPos.y - 0.35;
    };

    if (!forceSpawn && dangTrenSanCaoKhuAfk()) {
      this.log("[GOM ĐỒ] Nhân vật đang ở sẵn trên sàn cao khu AFK, tiến thẳng tới điểm vứt đồ!", "info");
      return true;
    }

    if (daTrongKhuAfk() && !dangTrenSanCaoKhuAfk()) {
      this.log(`[GOM ĐỒ] Nhân vật đang ở dưới hố khu AFK (Y=${this.bot.entity.position.y.toFixed(1)} < ${dumpPos.y}), gửi /spawn về sảnh để vào lại lối trên cao!`, "warn");
    }

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return false;

      // Bước 1: Dùng lệnh /spawn để về sảnh
      this.setLowCpuMode(false);
      this._setDumpState({ phase: "spawn", message: `Đang gửi /spawn về sảnh (lần ${attempt})...` });
      this.setStatus("warping", "Gom đồ: /spawn về sảnh...");
      this.log(`[GOM ĐỒ] Gửi lệnh /spawn về sảnh (lần ${attempt})...`, "info");
      const spawnStartPos = activeBot.entity.position.clone();
      activeBot.chat("/spawn");
      await this.waitForTeleportOrChunk(activeBot, spawnStartPos, { token, maxMs: 6500, minWaitMs: 900, settleMs: 1100, isCancelled: () => this.dumpCancel });
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dumpCancel) return false;
      if (dangTrenSanCaoKhuAfk()) break;

      // Bước 2: Đi thẳng hướng South tới đúng cửa dịch chuyển AFK (0.3, 200, 17.3) để vào khu AFK
      this._setDumpState({ phase: "portal", message: "Đang đi vào cửa dịch chuyển khu AFK (0.3, 200, 17.3)..." });
      this.setStatus("moving", "Gom đồ: vào cửa khu AFK");
      await this.buocVaoCongAfk(token, () => this.dumpCancel, "GOM ĐỒ");
      if (daTrongKhuAfk()) {
        return true;
      }
      await this.sleep(500);
    }

    return daTrongKhuAfk();
  }

  async startGomDo(options = {}) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (this.dumpState.active) {
      throw new Error("Tài khoản đang thực hiện Gom đồ.");
    }
    if (this.craftState.active) {
      throw new Error("Tài khoản đang chạy Auto Enchant/Reforge, hãy dừng trước khi Gom đồ.");
    }

    const token = this.runToken;
    const dumpPos = {
      x: Number(options.x ?? 5039),
      y: Number(options.y ?? 50),
      z: Number(options.z ?? 4970)
    };
    // Hỗ trợ chọn từng PV riêng lẻ (pvList: [1, 3]) hoặc khoảng fromPv..toPv cũ
    let pvList = [];
    if (Array.isArray(options.pvList)) {
      pvList = Array.from(new Set(
        options.pvList
          .map(n => Number(n))
          .filter(n => Number.isInteger(n) && n >= 1 && n <= 20)
      )).sort((a, b) => a - b);
    } else if (options.dumpPv !== false) {
      const fromPv = Math.max(1, Number(options.fromPv ?? 1) || 1);
      const toPv = Math.max(fromPv, Number(options.toPv ?? 4) || 4);
      for (let i = fromPv; i <= toPv; i++) pvList.push(i);
    }
    const direction = String(options.direction || "north").toLowerCase();
    const dumpMain = options.dumpMain !== false;
    const returnToWork = options.returnToWork !== false;
    const filterItems = Array.isArray(options.filterItems) && options.filterItems.length > 0
      ? options.filterItems.map(s => String(s).trim()).filter(Boolean)
      : null;
    const parsedSummary = this._phanTichBoLocVutDo(filterItems);
    const pvSlotTotal = Array.from(parsedSummary.pvSlots.values()).reduce((s, m) => s + m.size, 0);
    const exactSlotTotal = parsedSummary.invSlots.size + pvSlotTotal;
    const summaryParts = [];
    if (exactSlotTotal > 0) summaryParts.push(`${exactSlotTotal} ô lẻ đã chọn`);
    if (parsedSummary.genericRules.length > 0) summaryParts.push(parsedSummary.genericRules.join(", "));
    const pvSummaryText = pvList.length > 0 ? pvList.map(n => `/pv ${n}`).join(", ") : "không xả PV";
    const filterSummaryText = parsedSummary.hasFilter
      ? `chỉ vứt [${summaryParts.join(" + ") || "không có ô nào khớp acc này"}]`
      : "tất cả vật phẩm";

    // Tạm dừng toàn bộ chế độ farm/AFK/combat hiện tại
    const wasAutoclick = this.autoclickSent;
    this.stopAutoTool();
    this.stopKillAura();
    this.stopAfkGiftTimer();
    this.autoclickSent = false;
    this.afkActive = false;
    this.thoiGianBatDauAfk = 0;
    this.waitingForWarpMenu = false;
    this.warpSelected = true;
    this.dangThucThiVaoDao = false;
    this.navAbortSeq++;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;
    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
    try { this.bot.clearControlStates(); } catch (e) {}
    if (this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
    }

    if (wasAutoclick) {
      try {
        this.bot.chat(this.getConfig().autoclickCommand);
        this.log(`[GOM ĐỒ] Đã tạm tắt ${this.getConfig().autoclickCommand} để đi Gom đồ.`, "info");
      } catch (e) {}
      await this.sleep(350);
    }

    this.dumpCancel = false;
    this._setDumpState({
      active: true,
      phase: "starting",
      message: "Bắt đầu quy trình Gom đồ...",
      droppedPvSlots: 0,
      droppedMainSlots: 0,
      startedAt: Date.now()
    });
    this.log(`[GOM ĐỒ] Bắt đầu Gom đồ -> /spawn -> Khu AFK -> (${dumpPos.x}, ${dumpPos.y}, ${dumpPos.z}) -> xả [${pvSummaryText}]${dumpMain ? " + túi chính" : ""} (${filterSummaryText}) hướng ${direction.toUpperCase()}.`, "info");

    try {
      // 1 & 2. Vào khu AFK (trên sàn cao Y>=50) và đi vòng tránh rơi xuống hố khu AFK tới (5039, 50, 4970)
      let reachedDumpPoint = false;
      for (let navAttempt = 1; navAttempt <= 2 && !reachedDumpPoint; navAttempt++) {
        const enteredAfk = await this._diVaoKhuAfkBangSpawn(token, dumpPos, navAttempt > 1);
        if (this.dumpCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");
        if (!enteredAfk) {
          throw new Error("Không vào được khu AFK sau khi gửi /spawn và đi qua cổng (0, 200, 18).");
        }

        this._setDumpState({ phase: "moving", message: `Đang đi vòng tránh hố AFK tới (${dumpPos.x}, ${dumpPos.y}, ${dumpPos.z})...` });
        this.setStatus("moving", `Gom đồ: đi tới (${dumpPos.x}, ${dumpPos.y}, ${dumpPos.z})`);
        this.log(`[GOM ĐỒ] Đã ở trên sàn cao khu AFK! Đang đi tránh hố AFK tới (${dumpPos.x}, ${dumpPos.y}, ${dumpPos.z}) (lần ${navAttempt})...`);

        // Đi bộ trên sàn cao (minSafeY = dumpPos.y, allowWater = false, không bay Elytra) để tuyệt đối không rơi vào hố AFK (Y=48-49)!
        await this._diChuyenToiToaDoCuThe(dumpPos.x, dumpPos.y, dumpPos.z, token, () => this.dumpCancel, {
          logTag: "GOM ĐỒ",
          allowWater: false,
          allowElytra: false,
          minSafeY: dumpPos.y,
          alignMs: 9000
        });
        if (this.dumpCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

        const curP = this.bot.entity.position;
        const distXZ = Math.hypot(curP.x - (dumpPos.x + 0.5), curP.z - (dumpPos.z + 0.5));
        const fellIntoPit = curP.y < dumpPos.y - 0.55;
        if (distXZ <= 2.2 && !fellIntoPit) {
          reachedDumpPoint = true;
        } else {
          this.log(`[GOM ĐỒ] Chưa tới đúng điểm xả đồ (vị trí: ${curP.x.toFixed(1)}, ${curP.y.toFixed(1)}, ${curP.z.toFixed(1)}, lệch=${distXZ.toFixed(1)}m${fellIntoPit ? ", bị rơi xuống hố AFK" : ""}). ${navAttempt < 2 ? "Dùng /spawn để thử lại..." : ""}`, "warn");
        }
      }

      if (!reachedDumpPoint) {
        throw new Error(`Không thể đi tới đúng tọa độ xả đồ (${dumpPos.x}, ${dumpPos.y}, ${dumpPos.z}) do bị kẹt địa hình.`);
      }

      this.bot.clearControlStates();
      try { this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}
      await this.sleep(300);

      // 3. Quay mặt hướng North (-Z)
      await this._nhinHuong(direction);
      const fp = this.bot.entity.position;
      this.log(`[GOM ĐỒ] Đã đứng tại (${fp.x.toFixed(1)}, ${fp.y.toFixed(1)}, ${fp.z.toFixed(1)}), quay mặt hướng ${direction.toUpperCase()} (-Z). Bắt đầu xả đồ!`, "success");

      // 4. Vứt hết đồ khớp bộ lọc trong từng kho PV đã chọn
      let totalPvDropped = 0;
      if (pvList.length > 0) {
        this.setStatus("warping", `Gom đồ: đang xả ${pvSummaryText}...`);
        for (const pv of pvList) {
          if (this.dumpCancel || !this.isTokenValid(token)) break;
          const cnt = await this._vutHetDoTrongPv(pv, token, direction, filterItems);
          totalPvDropped += cnt;
          if (cnt > 0) {
            this.log(`[GOM ĐỒ] Đã xả ${cnt} ô vật phẩm từ /pv ${pv} (${filterSummaryText}) ra hướng ${direction.toUpperCase()}.`, "success");
          }
          await this.sleep(250);
        }
      }
      if (this.dumpCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

      // 5. Vứt đồ khớp bộ lọc trong Inventory trừ thanh Hotbar (9 ô cuối)
      let totalMainDropped = 0;
      if (dumpMain) {
        this._setDumpState({ phase: "dumping_main", message: `Đang vứt túi chính (${filterSummaryText}, giữ nguyên Hotbar)...` });
        this.setStatus("warping", "Gom đồ: đang vứt túi chính...");
        totalMainDropped = await this._vutTatCaTuiChinhTruHotbar(token, direction, filterItems);
        this.log(`[GOM ĐỒ] Đã vứt ${totalMainDropped} ô trong túi đồ chính (${filterSummaryText}, giữ nguyên 9 ô Hotbar) ra hướng ${direction.toUpperCase()}.`, "success");
      }

      // Reset trạng thái kho PV đầy nếu có xả PV
      if (pvList.length > 0) {
        this.nextAutoStashPv = pvList[0];
        this.autoStashFullCooldownUntil = 0;
      }

      await this.sleep(800);
      this.log(`[GOM ĐỒ] HOÀN TẤT! Đã xả tổng cộng ${totalPvDropped} ô từ [${pvSummaryText}] và ${totalMainDropped} ô từ túi chính!`, "success");

      this._setDumpState({
        active: false,
        phase: "done",
        message: `Hoàn tất (PV: ${totalPvDropped} ô, Túi: ${totalMainDropped} ô)`
      });

      // 6. Tự động quay lại Mine / Đánh quái / AFK theo map đang chọn
      if (returnToWork && !this.dumpCancel && this.isTokenValid(token) && this.bot && this.bot.entity) {
        const mapCfg = this.getMapConfig();
        this.log(`[GOM ĐỒ] Đang tự động quay lại chế độ [${mapCfg.name}]...`, "info");
        if (mapCfg.mode === "afk") {
          await this.diVaoKhuAfk(token);
        } else {
          this.dangThucThiVaoDao = false;
          await this.vaoDao(token);
        }
      }

      return { ok: true, totalPvDropped, totalMainDropped };
    } catch (err) {
      const isUserStop = this.dumpCancel;
      this.log(`[GOM ĐỒ] ${isUserStop ? "Đã dừng" : "Lỗi"}: ${err.message}`, isUserStop ? "warn" : "error");
      this._setDumpState({
        active: false,
        phase: isUserStop ? "stopped" : "error",
        message: err.message
      });
      if (this.bot && this.bot.entity && this.isTokenValid(token)) {
        this.setStatus("mining", isUserStop ? "Đã dừng Gom đồ" : "Lỗi Gom đồ");
      }
      return { ok: false, error: err.message };
    } finally {
      this.closePlayerVault();
      this.manualWindowBusy = false;
      this.dumpState.active = false;
      this.emitState();
    }
  }

  // ==================== GUILD MISSION AUTOMATION (10 200 8 -> NPC HƯỚNG EAST -> Ô 13, 14, 15) ====================
  _setMissionState(patch) {
    this.missionState = { ...this.missionState, ...patch };
    this.emitState();
  }

  stopGuildMissions() {
    this.missionCancel = true;
    this.craftCancel = true;
    this.stopAutoTool();
    this.stopKillAura();
    this.stopAfkGiftTimer();
    this.afkActive = false;
    try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
    try { if (this.bot) this.bot.clearControlStates(); } catch (e) {}
    if (this.missionState.active) {
      this._setMissionState({ phase: "stopping", message: "Đang dừng nhiệm vụ..." });
      this.log("[MISSION] Đã nhận lệnh dừng Guild Mission.", "warn");
    }
    return { ...this.missionState };
  }

  async _tamDungCheDoFarmChoTacVu(logTag = "MISSION") {
    const wasAutoclick = this.autoclickSent;
    this.stopAutoTool();
    this.stopKillAura();
    this.stopAfkGiftTimer();
    this.autoclickSent = false;
    this.afkActive = false;
    this.thoiGianBatDauAfk = 0;
    this.waitingForWarpMenu = false;
    this.warpSelected = true;
    this.dangThucThiVaoDao = false;
    this.navAbortSeq++;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;
    try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
    try { if (this.bot) this.bot.clearControlStates(); } catch (e) {}
    if (this.bot && this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
    }
    if (wasAutoclick && this.bot) {
      try {
        this.bot.chat(this.getConfig().autoclickCommand);
        this.log(`[${logTag}] Đã tạm tắt ${this.getConfig().autoclickCommand}.`, "info");
      } catch (e) {}
      await this.sleep(350);
    }
  }

  _timNpcGuildMission(direction = "east", keyword = "guild mission") {
    if (!this.bot || !this.bot.entity || !this.bot.entities) return null;
    const myPos = this.bot.entity.position;
    const kwTokens = chuanHoaUnicode(String(keyword || "guild mission")).toLowerCase().split(/\s+/).filter(Boolean);
    const dir = String(direction || "east").toLowerCase();

    const dirVec = dir === "west" ? { x: -1, z: 0 }
      : (dir === "north" ? { x: 0, z: -1 }
      : (dir === "south" ? { x: 0, z: 1 } : { x: 1, z: 0 }));

    // Quét trước toàn bộ hologram xung quanh (7m) để ghép tên NPC Citizens/ArmorStand
    const holos = [];
    for (const e of Object.values(this.bot.entities)) {
      if (!e || !e.position || e.id === this.bot.entity.id) continue;
      if (e.position.distanceTo(myPos) > 8.5) continue;
      const en = (e.name || "").toLowerCase();
      if (ENTITY_HOLOGRAM.has(en)) {
        const txt = chuanHoaUnicode(this.layTenDayDuEntity(e) || "").toLowerCase();
        if (txt) holos.push({ pos: e.position, text: txt, entity: e });
      }
    }

    const candidates = [];
    for (const e of Object.values(this.bot.entities)) {
      if (!e || !e.position || e.id === this.bot.entity.id) continue;
      const dist = e.position.distanceTo(myPos);
      if (dist > 7.0) continue;

      const en = (e.name || "").toLowerCase();
      if (!["player", "villager", "wandering_trader", "interaction", "armor_stand", "piglin", "iron_golem"].includes(en)) {
        continue;
      }

      const dx = e.position.x - myPos.x;
      const dz = e.position.z - myPos.z;
      const dot = dx * dirVec.x + dz * dirVec.z; // > 0 nghĩa là nằm đúng phía trước hướng chỉ định (East = +X)

      const ownName = chuanHoaUnicode(this.layTenDayDuEntity(e) || "").toLowerCase();
      const nearHoloText = holos
        .filter(h => Math.hypot(h.pos.x - e.position.x, h.pos.z - e.position.z) <= 1.8 && Math.abs(h.pos.y - e.position.y) <= 3.2)
        .map(h => h.text)
        .join(" ");
      const combinedName = `${ownName} ${nearHoloText}`.trim();

      let score = 0;
      if (combinedName.includes("guild") && combinedName.includes("mission")) score += 200;
      else if (combinedName.includes("guild") || combinedName.includes("mission") || combinedName.includes("nhiem vu") || combinedName.includes("nhiệm vụ")) score += 120;
      else if (kwTokens.length > 0 && kwTokens.some(k => combinedName.includes(k))) score += 90;

      if (dot > 0.2) score += 50;
      else if (dot < -0.5) score -= 40;

      if (["player", "villager", "interaction"].includes(en)) score += 25;
      score -= dist * 4;

      candidates.push({ entity: e, dist, dot, score, name: combinedName || en });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.length > 0 ? candidates[0] : null;
  }

  async _moGuiGuildMission(options, token) {
    const activeBot = this.bot;
    const standPos = {
      x: Number(options?.npcStandPos?.x ?? DEFAULT_MISSION_CONFIG.npcStandPos.x),
      y: Number(options?.npcStandPos?.y ?? DEFAULT_MISSION_CONFIG.npcStandPos.y),
      z: Number(options?.npcStandPos?.z ?? DEFAULT_MISSION_CONFIG.npcStandPos.z)
    };
    const direction = String(options?.npcDirection || DEFAULT_MISSION_CONFIG.npcDirection || "east").toLowerCase();
    const keyword = String(options?.npcKeyword || DEFAULT_MISSION_CONFIG.npcKeyword || "guild mission");
    const standVec = new Vec3(standPos.x + 0.5, standPos.y, standPos.z + 0.5);

    // 1. Nếu đang ở xa sảnh (> 45m) -> gửi /spawn về sảnh trước (phản xạ ngay khi tele xong!)
    if (activeBot.entity.position.distanceTo(standVec) > 45) {
      this._setMissionState({ phase: "moving_npc", message: "Đang dùng /spawn về sảnh..." });
      this.setStatus("warping", "Nhiệm vụ: /spawn về sảnh...");
      this.log("[MISSION] Đang ở xa sảnh, gửi /spawn về sảnh trước...");
      const spawnStart = activeBot.entity.position.clone();
      activeBot.chat("/spawn");
      await this.waitForTeleportOrChunk(activeBot, spawnStart, { token, maxMs: 6500, minWaitMs: 900, settleMs: 1100, isCancelled: () => this.missionCancel });
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.missionCancel) return null;
    }

    // 2. Đi bộ tới tọa độ (10, 200, 8)
    this._setMissionState({ phase: "moving_npc", message: `Đang đi tới NPC Guild Mission (${standPos.x}, ${standPos.y}, ${standPos.z})...` });
    this.setStatus("moving", `Nhiệm vụ: đi tới (${standPos.x}, ${standPos.y}, ${standPos.z})`);
    await this._diChuyenToiToaDoCuThe(standPos.x, standPos.y, standPos.z, token, () => this.missionCancel, {
      logTag: "MISSION",
      allowWater: false,
      allowElytra: false,
      alignMs: 6000
    });
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.missionCancel) return null;

    activeBot.clearControlStates();
    try { activeBot.entity.velocity.set(0, 0, 0); } catch (e) {}

    // 3. Quay mặt về hướng East (+X) và tìm NPC Guild Mission
    await this._nhinHuong(direction);
    this.manualWindowBusy = true;

    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.missionCancel) return null;
      if (activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
        await this.sleep(80);
      }

      const found = this._timNpcGuildMission(direction, keyword);
      let targetEnt = found ? found.entity : null;
      if (!targetEnt) {
        try { targetEnt = activeBot.entityAtCursor(5.5); } catch (e) {}
      }

      if (!targetEnt) {
        this.log(`[MISSION] Chưa thấy NPC Guild Mission ở hướng ${direction.toUpperCase()} (lần ${attempt}/3), đang quét lại...`, "warn");
        await this._nhinHuong(direction);
        await this.sleep(200);
        continue;
      }

      this.log(`[MISSION] Tìm thấy NPC "${found?.name || targetEnt.name}" cách ${found ? found.dist.toFixed(1) : "?"}m -> bấm chuột phải mở bảng Guild Mission (lần ${attempt}/3)...`, "info");
      try {
        await activeBot.lookAt(targetEnt.position.offset(0, 1.25, 0), true);
      } catch (e) {}
      await this.sleep(60);

      const win = await new Promise((resolve) => {
        let done = false;
        const onOpen = (w) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(w);
        };
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          activeBot.removeListener("windowOpen", onOpen);
          resolve(null);
        }, 3000);
        activeBot.once("windowOpen", onOpen);
        try {
          activeBot.activateEntity(targetEnt);
        } catch (err) {
          this.log(`[MISSION] Lỗi activateEntity: ${err.message}`, "warn");
        }
      });

      if (win) {
        const readyWin = await this.waitForWindowSlots(activeBot, [12, 13, 14], 900);
        await this.sleep(80);
        return readyWin || activeBot.currentWindow || win;
      }
      await this.sleep(180);
    }

    this.manualWindowBusy = false;
    throw new Error(`Không mở được bảng NPC Guild Mission tại (${standPos.x}, ${standPos.y}, ${standPos.z}) hướng ${direction.toUpperCase()}.`);
  }

  async _doc3NhiemVuTuGui(win, slots1Based = [13, 14, 15], claimCompleted = false) {
    const results = [];
    for (const s1 of slots1Based) {
      const idx = s1 - 1;
      const rawItem = (win && Array.isArray(win.slots) && idx >= 0 && idx < win.slots.length) ? win.slots[idx] : null;
      const ser = rawItem ? this.serializeItem(rawItem) : null;
      const parsed = parseGuildMissionSlot(ser, s1);

      if (claimCompleted && parsed.claimable && this.bot && this.bot.currentWindow === win) {
        try {
          await this.bot.clickWindow(idx, 0, 0);
          await this.sleep(300);
          this.log(`[MISSION] Đã bấm nhận thưởng nhiệm vụ ô ${s1}: "${parsed.title}"!`, "success");
        } catch (e) {}
      }

      results.push({
        ...parsed,
        status: parsed.empty ? "empty" : (parsed.completed ? "done" : "pending")
      });
    }

    // Nếu cả 3 ô trống -> in toàn bộ ô có vật phẩm trong bảng để chẩn đoán nhanh
    if (results.every(r => r.empty) && win && Array.isArray(win.slots)) {
      const topLimit = typeof win.inventoryStart === "number" ? win.inventoryStart : Math.min(27, win.slots.length);
      const nonEmpty = [];
      for (let i = 0; i < topLimit; i++) {
        if (win.slots[i]) {
          const s = this.serializeItem(win.slots[i]);
          nonEmpty.push(`ô ${i + 1}: "${s?.displayName}"`);
        }
      }
      this.log(`[MISSION DEBUG] Không thấy vật phẩm ở ô ${slots1Based.join(", ")}. Các ô có đồ trong GUI: ${nonEmpty.join(" | ") || "(trống)"}`, "warn");
    }

    return results;
  }

  async scanGuildMissions(options = {}, keepActiveFlag = false) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    const token = this.runToken;
    const slots1Based = Array.isArray(options.slots1Based) && options.slots1Based.length > 0
      ? options.slots1Based.map(n => Number(n)).filter(n => n >= 1 && n <= 54)
      : DEFAULT_MISSION_CONFIG.slots1Based;

    if (!keepActiveFlag) {
      if (this.missionState.active) throw new Error("Tài khoản đang chạy chuỗi Nhiệm vụ.");
      if (this.craftState.active) throw new Error("Tài khoản đang chạy Auto Enchant/Reforge.");
      if (this.dumpState.active) throw new Error("Tài khoản đang Gom đồ.");
      this.missionCancel = false;
      await this._tamDungCheDoFarmChoTacVu("MISSION");
      this._setMissionState({ active: true, phase: "scanning", message: "Đang tới NPC Guild Mission để quét ô 13, 14, 15..." });
    }

    let win = null;
    try {
      win = await this._moGuiGuildMission(options, token);
      if (!win || this.missionCancel || !this.isTokenValid(token)) {
        throw new Error("Đã dừng hoặc không mở được GUI Guild Mission.");
      }

      const parsedList = await this._doc3NhiemVuTuGui(win, slots1Based, Boolean(options.claimCompleted));
      for (const m of parsedList) {
        const progStr = m.target > 0 ? ` (${m.current}/${m.target})` : "";
        this.log(`[MISSION Ô ${m.slot1Based}] ${m.title} | Loại: ${m.typeLabel}${progStr} | ${m.completed ? "✓ ĐÃ XONG" : "⏳ CHƯA XONG"}`, m.completed ? "success" : "info");
      }

      this._setMissionState({
        missions: parsedList,
        lastScanAt: Date.now(),
        phase: keepActiveFlag ? this.missionState.phase : "idle",
        message: `Đã quét 3 nhiệm vụ (Ô ${slots1Based.join(", ")}) lúc ${new Date().toLocaleTimeString("vi-VN", { hour12: false })}`
      });

      return parsedList;
    } finally {
      if (this.bot && this.bot.currentWindow) {
        try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      if (!keepActiveFlag) {
        this._setMissionState({ active: false });
        if (this.bot && this.bot.entity && this.isTokenValid(token)) {
          this.setStatus("mining", "Đã quét xong Guild Mission");
        }
      }
    }
  }

  /**
   * Thực hiện roll Enchant / Reforge cho nhiệm vụ Guild Mission (tích hợp trực tiếp bàn Enchant Map 1 & Anvil Map 2)
   */
  async _chayCraftChoNhiemVu(type, mission, options, token) {
    const isEnchant = type === "enchant";
    const def = isEnchant ? DEFAULT_STATIONS.enchant : DEFAULT_STATIONS.reforge;
    const userCraftOpts = isEnchant ? (options.enchantConfig || {}) : (options.reforgeConfig || {});
    const rollsNeeded = Math.max(1, Number(mission.remaining) || Number(mission.target) || 3);

    const standPos = {
      x: Number(userCraftOpts.standPos?.x ?? def.standPos.x),
      y: Number(userCraftOpts.standPos?.y ?? def.standPos.y),
      z: Number(userCraftOpts.standPos?.z ?? def.standPos.z)
    };
    const tablePos = {
      x: Number(userCraftOpts.tablePos?.x ?? def.tablePos.x),
      y: Number(userCraftOpts.tablePos?.y ?? def.tablePos.y),
      z: Number(userCraftOpts.tablePos?.z ?? def.tablePos.z)
    };
    const warpSlot = Number(userCraftOpts.warpSlot ?? def.warpSlot);
    const autoWarp = userCraftOpts.autoWarp !== undefined ? Boolean(userCraftOpts.autoWarp) : !isEnchant;
    const itemIdx = Math.max(0, (Number(userCraftOpts.itemSlot1Based ?? def.itemSlot1Based) || 23) - 1);
    const actionIdx = Math.max(0, (Number(userCraftOpts.actionSlot1Based ?? def.actionSlot1Based) || 41) - 1);
    const rollDelayMs = Math.max(250, Number(userCraftOpts.rollDelayMs ?? def.rollDelayMs) || 650);
    const itemCategory = String(userCraftOpts.itemCategory || "Sword");
    const sourceSlot = userCraftOpts.sourceSlot != null && userCraftOpts.sourceSlot !== "" ? Number(userCraftOpts.sourceSlot) : null;

    this.craftCancel = false;
    const activeBot = this.bot;
    let openWin = null;

    try {
      this.log(`[MISSION → ${type.toUpperCase()}] Bắt đầu làm nhiệm vụ "${mission.title}" (cần ${rollsNeeded} lần roll)...`, "info");

      if (autoWarp) {
        await this._warpToStationIfNeeded(warpSlot, standPos, token);
      }
      if (this.missionCancel || !this.isTokenValid(token)) return false;

      await this._diChuyenToiToaDoCuThe(standPos.x, standPos.y, standPos.z, token, () => this.missionCancel);
      if (this.missionCancel || !this.isTokenValid(token)) return false;

      this.manualWindowBusy = true;
      openWin = await this._moBanCraft(tablePos, type, token);
      if (!openWin || this.missionCancel || !this.isTokenValid(token)) return false;

      const srcWinSlot = this._timWinSlotDungCu(openWin, sourceSlot, itemCategory);
      if (srcWinSlot === -1) {
        throw new Error(`Không tìm thấy dụng cụ loại "${itemCategory}" trong kho đồ để làm nhiệm vụ ${type.toUpperCase()}.`);
      }

      const placed = await this._datVatPhamVaoO(openWin, srcWinSlot, itemIdx);
      if (!placed) {
        throw new Error(`Không đặt được dụng cụ vào ô ${itemIdx + 1} để ${type.toUpperCase()}.`);
      }

      let doneRolls = 0;
      while (doneRolls < rollsNeeded && !this.missionCancel && this.isTokenValid(token) && activeBot.currentWindow === openWin) {
        if (!openWin.slots[itemIdx]) break;
        await activeBot.clickWindow(actionIdx, 0, 0);
        doneRolls++;
        this._setMissionState({
          message: `Ô ${mission.slot1Based}: ${isEnchant ? "Auto Enchant" : "Auto Reforge"} (${doneRolls}/${rollsNeeded} lần)...`
        });
        await this.sleep(rollDelayMs);
      }

      if (openWin && activeBot.currentWindow === openWin) {
        await this._thuHoiVatPhamTuO(openWin, itemIdx);
      }
      this.log(`[MISSION → ${type.toUpperCase()}] Đã roll xong ${doneRolls}/${rollsNeeded} lần cho ô ${mission.slot1Based}!`, "success");
      return true;
    } finally {
      if (openWin && activeBot && activeBot.currentWindow === openWin) {
        await this._thuHoiVatPhamTuO(openWin, itemIdx);
        try { activeBot.closeWindow(openWin); } catch (e) {}
      }
      this.manualWindowBusy = false;
    }
  }

  /**
   * Warp tới map chỉ định (dùng cho nhiệm vụ Đào mỏ / Đánh quái)
   */
  async _warpVaChayMapChoNhiemVu(mapId, mode, token) {
    const settings = this.getSettings();
    const mapCfg = settings?.maps?.[mapId];
    if (!mapCfg) throw new Error(`Không tìm thấy cấu hình map "${mapId}".`);
    const activeBot = this.bot;
    const cfg = this.getConfig();

    const targetVec = new Vec3(mapCfg.minePosition.x + 0.5, mapCfg.minePosition.y, mapCfg.minePosition.z + 0.5);
    if (activeBot.entity.position.distanceTo(targetVec) > 85) {
      await this._warpToStationIfNeeded(mapCfg.warpSlot, mapCfg.minePosition, token);
      if (this.missionCancel || !this.isTokenValid(token)) return false;
    }

    await this._diChuyenToiToaDoCuThe(mapCfg.minePosition.x, mapCfg.minePosition.y, mapCfg.minePosition.z, token, () => this.missionCancel, {
      logTag: "MISSION",
      alignMs: 7000
    });
    if (this.missionCancel || !this.isTokenValid(token)) return false;

    if (mode === "combat") {
      await this.batCheDoDanhQuai(token);
      this.startAntiAfk();
    } else {
      await this.guiAutoclickAnToan(token);
      this.startAutoTool();
      this.startAntiAfk();
    }
    return true;
  }

  async _choHoanThanhNhiemVuFarm(mission, checkIntervalSec, maxMinutes, token) {
    const activeBot = this.bot;
    let chatCompleted = false;
    const onMsg = (m) => {
      const s = xoaMaMau(m.toString()).toLowerCase();
      if (
        (s.includes("nhiệm vụ") || s.includes("nhiem vu") || s.includes("guild mission") || s.includes("mission")) &&
        (s.includes("hoàn thành") || s.includes("hoan thanh") || s.includes("completed") || s.includes("đã xong") || s.includes("da xong"))
      ) {
        chatCompleted = true;
      }
    };
    activeBot.on("message", onMsg);

    try {
      const sliceMs = Math.max(15000, Number(checkIntervalSec || 45) * 1000);
      const startSlice = Date.now();
      while (Date.now() - startSlice < sliceMs && !chatCompleted && !this.missionCancel && this.isTokenValid(token)) {
        await this.sleep(500);
      }
      return chatCompleted;
    } finally {
      try { activeBot.removeListener("message", onMsg); } catch (e) {}
    }
  }

  async _thucHienMotNhiemVu(mission, options, token) {
    const override = options?.overrides?.[String(mission.slot1Based)] || "auto";
    const effectiveType = override !== "auto" ? override : mission.type;

    if (effectiveType === "skip") {
      this.log(`[MISSION Ô ${mission.slot1Based}] Bỏ qua theo cấu hình người dùng.`, "info");
      return "skipped";
    }
    if (effectiveType === "unknown") {
      this.log(`[MISSION Ô ${mission.slot1Based}] Không nhận diện được loại tự động cho "${mission.title}" -> bỏ qua sang ô tiếp theo (bạn có thể chọn loại thủ công trong tab Nhiệm vụ).`, "warn");
      return "skipped";
    }

    const checkIntervalSec = Math.max(15, Number(options.checkIntervalSec ?? DEFAULT_MISSION_CONFIG.checkIntervalSec) || 45);
    const maxMinutes = Math.max(2, Number(options.maxMinutesPerMission ?? DEFAULT_MISSION_CONFIG.maxMinutesPerMission) || 20);
    const deadline = Date.now() + maxMinutes * 60 * 1000;

    let currentMission = { ...mission };

    while (Date.now() < deadline && !this.missionCancel && this.isTokenValid(token)) {
      if (effectiveType === "enchant" || effectiveType === "reforge") {
        await this._chayCraftChoNhiemVu(effectiveType, currentMission, options, token);
        if (this.missionCancel || !this.isTokenValid(token)) return "stopped";
      } else if (effectiveType === "afk") {
        // Nhiệm vụ Online: cho phép tùy chỉnh đi Đào mỏ (mine) / Đánh quái (combat) / Khu AFK (afk)
        const onlineMode = String(options.onlineMode || "afk").toLowerCase();
        if (onlineMode === "mine" || onlineMode === "combat") {
          const targetMapId = onlineMode === "combat"
            ? (options.combatMapId || "map1_halloween")
            : (options.mineMapId || (this.getMapConfig()?.mode === "mine" ? this.account.mapId : "3"));
          const actLabel = onlineMode === "combat" ? "đánh quái (Farm)" : "đào mỏ (Mine)";
          this._setMissionState({ message: `Ô ${mission.slot1Based} (NV Online): Đang đi ${actLabel} trong lúc tích thời gian Online...` });
          this.log(`[MISSION Ô ${mission.slot1Based}] Làm NV Online bằng chế độ ${actLabel} tại Map ${targetMapId}...`, "info");
          await this._warpVaChayMapChoNhiemVu(targetMapId, onlineMode, token);
          if (this.missionCancel || !this.isTokenValid(token)) return "stopped";
          await this._choHoanThanhNhiemVuFarm(currentMission, checkIntervalSec, maxMinutes, token);
          await this._tamDungCheDoFarmChoTacVu("MISSION");
        } else {
          this._setMissionState({ message: `Ô ${mission.slot1Based} (NV Online): Đang vào khu AFK làm "${currentMission.title}"...` });
          this.log(`[MISSION Ô ${mission.slot1Based}] Làm NV Online bằng chế độ vào Khu AFK (5024, 49, 5000)...`, "info");
          await this._diVaoKhuAfkBangSpawn(token, { x: 5024, y: 49, z: 5000 }, false);
          if (this.missionCancel || !this.isTokenValid(token)) return "stopped";
          await this._diChuyenToiToaDoCuThe(5024, 49, 5000, token, () => this.missionCancel, { logTag: "MISSION", allowWater: true, alignMs: 8000 });
          const afkWaitSec = Math.max(checkIntervalSec, 30);
          await this._choHoanThanhNhiemVuFarm(currentMission, afkWaitSec, maxMinutes, token);
        }
      } else if (effectiveType === "mine" || effectiveType === "combat") {
        const targetMapId = effectiveType === "combat"
          ? (options.combatMapId || currentMission.hintMapId || "map1_halloween")
          : (options.mineMapId || currentMission.hintMapId || (this.getMapConfig()?.mode === "mine" ? this.account.mapId : "3"));
        this._setMissionState({ message: `Ô ${mission.slot1Based}: Đang ${effectiveType === "combat" ? "đánh quái" : "đào mỏ"} (Map ${targetMapId}) cho "${currentMission.title}"...` });
        await this._warpVaChayMapChoNhiemVu(targetMapId, effectiveType, token);
        if (this.missionCancel || !this.isTokenValid(token)) return "stopped";
        await this._choHoanThanhNhiemVuFarm(currentMission, checkIntervalSec, maxMinutes, token);
        await this._tamDungCheDoFarmChoTacVu("MISSION");
      }

      if (this.missionCancel || !this.isTokenValid(token)) return "stopped";

      // Quay lại NPC Guild Mission (10, 200, 8) kiểm tra tiến độ ô này trước khi quyết định xong hay làm tiếp!
      this._setMissionState({ message: `Ô ${mission.slot1Based}: Quay lại NPC Guild Mission kiểm tra hoàn thành...` });
      const refreshed = await this.scanGuildMissions({ ...options, claimCompleted: true }, true);
      const updated = refreshed.find(m => m.slot1Based === mission.slot1Based);
      if (!updated || updated.empty || updated.completed) {
        this.log(`[MISSION Ô ${mission.slot1Based}] 🎉 ĐÃ HOÀN THÀNH nhiệm vụ "${mission.title}"!`, "success");
        return "done";
      }

      // Nếu Enchant/Reforge đã roll đủ số lần nhưng chưa có tiến độ tăng (hoặc hết nguyên liệu) -> dừng tránh vòng lặp vô hạn
      if ((effectiveType === "enchant" || effectiveType === "reforge") && updated.current === currentMission.current && updated.target === currentMission.target) {
        this.log(`[MISSION Ô ${mission.slot1Based}] Đã roll xong nhưng tiến độ chưa thay đổi (${updated.current}/${updated.target}), chuyển sang ô tiếp theo để tránh treo.`, "warn");
        return "done";
      }
      currentMission = updated;
    }

    this.log(`[MISSION Ô ${mission.slot1Based}] Quá thời gian giới hạn (${maxMinutes} phút), chuyển sang nhiệm vụ tiếp theo.`, "warn");
    return "timeout";
  }

  async startGuildMissions(options = {}) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (this.missionState.active) {
      throw new Error("Tài khoản đang chạy chuỗi Nhiệm vụ.");
    }
    if (this.craftState.active) {
      throw new Error("Tài khoản đang chạy Auto Enchant/Reforge, hãy dừng trước.");
    }
    if (this.dumpState.active) {
      throw new Error("Tài khoản đang Gom đồ, hãy chờ xong.");
    }

    const token = this.runToken;
    const slots1Based = Array.isArray(options.slots1Based) && options.slots1Based.length > 0
      ? options.slots1Based.map(n => Number(n)).filter(n => n >= 1 && n <= 54)
      : DEFAULT_MISSION_CONFIG.slots1Based;
    const autoRecheck = options.autoRecheck !== false;
    const recheckMinutes = Math.max(1, Number(options.recheckMinutes) || 5);
    const recheckMs = recheckMinutes * 60 * 1000;

    this.missionCancel = false;
    await this._tamDungCheDoFarmChoTacVu("MISSION");

    this._setMissionState({
      active: true,
      phase: "scanning",
      activeSlot1Based: null,
      nextRecheckAt: null,
      message: "Bắt đầu đi tới NPC Guild Mission (10, 200, 8) hướng East...",
      startedAt: Date.now()
    });
    this.setStatus("warping", "Guild Mission: đang tải nhiệm vụ...");
    this.log(
      `[MISSION] Bắt đầu chu trình Guild Mission (Ô ${slots1Based.join(" → ")})${autoRecheck ? ` — tự check lại mỗi ${recheckMinutes} phút sau khi xong` : ""}...`,
      "info"
    );

    try {
      let cycle = 0;
      while (!this.missionCancel && this.isTokenValid(token) && this.bot && this.bot.entity) {
        cycle++;
        this._setMissionState({
          phase: "scanning",
          activeSlot1Based: null,
          nextRecheckAt: null,
          message: cycle === 1
            ? "Đang đi tới NPC Guild Mission (10, 200, 8) để đọc nhiệm vụ..."
            : `Đang ra NPC kiểm tra lại nhiệm vụ mới (lượt #${cycle})...`
        });
        this.setStatus("warping", cycle === 1 ? "Guild Mission: đang quét NPC..." : `Guild Mission: check lại (#${cycle})...`);

        // 1. Quét 3 nhiệm vụ ở ô 13, 14, 15 (tự bấm nhận thưởng nếu ô nào đã xong)
        const list = await this.scanGuildMissions({ ...options, slots1Based, claimCompleted: true }, true);
        if (this.missionCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

        // 2. LUÔN ĐẨY NHIỆM VỤ ONLINE / AFK XUỐNG LÀM CUỐI CÙNG (ưu tiên làm nhiệm vụ khác trước!)
        const getEffectiveType = (slotNum) => {
          const ov = options?.overrides?.[String(slotNum)] || "auto";
          if (ov !== "auto") return ov;
          const found = list.find(x => x.slot1Based === slotNum);
          return found ? found.type : "unknown";
        };
        const prioritySlots = slots1Based.filter(s => getEffectiveType(s) !== "afk");
        const onlineSlots = slots1Based.filter(s => getEffectiveType(s) === "afk");
        const orderedSlots = [...prioritySlots, ...onlineSlots];

        if (onlineSlots.length > 0 && cycle === 1) {
          const orderDesc = orderedSlots.map(s => onlineSlots.includes(s) ? `Ô ${s} (Online - cuối)` : `Ô ${s}`).join(" → ");
          this.log(`[MISSION] Ưu tiên làm các nhiệm vụ khác trước, nhiệm vụ Online làm cuối cùng: ${orderDesc}`, "info");
        }

        // 3. Làm LẦN LƯỢT từng nhiệm vụ chưa xong theo thứ tự ưu tiên
        let completedCount = 0;
        let workedCount = 0;
        for (let i = 0; i < orderedSlots.length; i++) {
          if (this.missionCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

          const slotNum = orderedSlots[i];
          const m = (this.missionState.missions || list).find(x => x.slot1Based === slotNum);
          if (!m || m.empty) {
            this.log(`[MISSION Ô ${slotNum}] Ô trống, bỏ qua sang ô tiếp theo.`, "info");
            continue;
          }
          if (m.completed) {
            completedCount++;
            this.log(`[MISSION Ô ${slotNum}] "${m.title}" đã hoàn thành sẵn! Chuyển sang ô tiếp theo.`, "success");
            continue;
          }

          workedCount++;
          const nextMissions = (this.missionState.missions || []).map(item =>
            item.slot1Based === slotNum ? { ...item, status: "running" } : item
          );
          this._setMissionState({
            phase: "running",
            activeSlot1Based: slotNum,
            nextRecheckAt: null,
            missions: nextMissions,
            message: `Đang làm nhiệm vụ ô ${slotNum}: "${m.title}" (${m.typeLabel})...`
          });

          const res = await this._thucHienMotNhiemVu(m, { ...options, slots1Based }, token);
          if (res === "done") completedCount++;

          const afterMissions = (this.missionState.missions || []).map(item =>
            item.slot1Based === slotNum ? { ...item, status: res === "done" ? "done" : res } : item
          );
          this._setMissionState({ missions: afterMissions });
        }

        if (this.missionCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

        // Nếu không bật tự động check lại sau 5 phút -> kết thúc luôn
        if (!autoRecheck) {
          this._setMissionState({
            active: false,
            phase: "done",
            activeSlot1Based: null,
            nextRecheckAt: null,
            message: `🎉 Hoàn tất chu trình Guild Mission (${completedCount}/${slots1Based.length} nhiệm vụ xong)!`
          });
          this.setStatus("mining", `Guild Mission xong (${completedCount}/${slots1Based.length})`);
          this.log(`[MISSION] 🎉 Đã hoàn tất chuỗi nhiệm vụ Guild (Ô ${slots1Based.join(" → ")})!`, "success");
          return { ok: true, missions: this.missionState.missions };
        }

        // Bật chế độ tự check lại mỗi 5 phút: nghỉ đúng 5 phút (chống AFK kick) rồi tự ra NPC kiểm tra nhiệm vụ mới!
        const nextCheckAt = Date.now() + recheckMs;
        this._setMissionState({
          phase: "waiting_recheck",
          activeSlot1Based: null,
          nextRecheckAt: nextCheckAt,
          message: workedCount > 0
            ? `✅ Đã xong lượt #${cycle} (${completedCount}/${slots1Based.length})! Tự ra NPC kiểm tra lại sau ${recheckMinutes} phút...`
            : `✅ Hiện chưa có nhiệm vụ mới (${completedCount}/${slots1Based.length}). Tự kiểm tra lại sau ${recheckMinutes} phút...`
        });
        this.setStatus("mining", `Guild Mission: chờ ${recheckMinutes}p check lại`);
        this.log(
          `[MISSION] ${workedCount > 0 ? `Hoàn tất lượt #${cycle}` : `Chưa có NV mới ở lượt #${cycle}`}. Chờ ${recheckMinutes} phút sẽ tự ra NPC kiểm tra lại!`,
          "success"
        );
        this.startAntiAfk();

        while (Date.now() < nextCheckAt && !this.missionCancel && this.isTokenValid(token) && this.bot && this.bot.entity) {
          await this.sleep(1000);
        }
        if (this.missionCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");
      }

      return { ok: true, missions: this.missionState.missions };
    } catch (err) {
      const isUserStop = this.missionCancel;
      this.log(`[MISSION] ${isUserStop ? "Đã dừng" : "Lỗi"}: ${err.message}`, isUserStop ? "warn" : "error");
      this._setMissionState({
        active: false,
        phase: isUserStop ? "stopped" : "error",
        activeSlot1Based: null,
        nextRecheckAt: null,
        message: err.message
      });
      if (this.bot && this.bot.entity && this.isTokenValid(token)) {
        this.setStatus("mining", isUserStop ? "Đã dừng Nhiệm vụ" : "Lỗi Nhiệm vụ");
      }
      return { ok: false, error: err.message };
    } finally {
      await this._tamDungCheDoFarmChoTacVu("MISSION");
      this.manualWindowBusy = false;
      this.missionState.active = false;
      this.missionState.nextRecheckAt = null;
      this.emitState();
    }
  }

  // ==================== AUTO ENCHANT & AUTO REFORGE ====================
  _setCraftState(patch) {
    this.craftState = { ...this.craftState, ...patch };
    this.emitState();
  }

  stopCraftTask() {
    this.craftCancel = true;
    if (this.craftState.active) {
      this._setCraftState({ phase: "stopping", message: "Đang dừng & thu hồi dụng cụ về túi..." });
      this.log("[CRAFT] Đã yêu cầu dừng Auto Enchant/Reforge, đang thu hồi vật phẩm an toàn...", "warn");
    }
    return { ...this.craftState };
  }

  async _diChuyenToiToaDoCuThe(tx, ty, tz, token, shouldCancelFn = null, extraOpts = {}) {
    return this.navigator.navigateTo(tx, ty, tz, token, {
      shouldCancel: shouldCancelFn,
      allowWater: Boolean(extraOpts.allowWater),
      allowElytra: extraOpts.allowElytra !== false,
      logTag: extraOpts.logTag || "MOVE",
      alignMs: extraOpts.alignMs || 6000,
      tolerance: extraOpts.tolerance || 0.32
    });
  }

  async _warpToStationIfNeeded(warpSlot, standPos, token) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftCancel) return;
    const targetVec = new Vec3(standPos.x + 0.5, standPos.y, standPos.z + 0.5);
    const dist = this.bot.entity.position.distanceTo(targetVec);
    if (dist <= 15) {
      this.log(`[CRAFT] Đang đứng ngay gần bàn (${dist.toFixed(1)}m), đi thẳng không cần warp lại.`);
      return;
    }

    const cfg = this.getConfig();
    const activeBot = this.bot;

    const tryOpenWarpMenu = () => new Promise((resolve) => {
      let done = false;
      const onOpen = (win) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(win);
      };
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        activeBot.removeListener("windowOpen", onOpen);
        resolve(null);
      }, 4500);
      activeBot.once("windowOpen", onOpen);
      activeBot.chat(cfg.warpCommand);
    });

    this.log(`[CRAFT] Mở menu ${cfg.warpCommand} để warp tới slot ${warpSlot}...`);
    let win = await tryOpenWarpMenu();
    if (!win && !this.craftCancel && this.isTokenValid(token)) {
      this.log(`[CRAFT] Chưa mở được menu warp, thử vào cụm ${cfg.lobbyCommand} trước...`, "warn");
      activeBot.chat(cfg.lobbyCommand);
      await this.sleep(5500);
      if (this.craftCancel || !this.isTokenValid(token)) return;
      win = await tryOpenWarpMenu();
    }

    if (!win || this.craftCancel || !this.isTokenValid(token)) {
      throw new Error("Không mở được menu /warps để dịch chuyển tới Map.");
    }

    await this.sleep(700);
    if (!activeBot.currentWindow || !activeBot.currentWindow.slots[warpSlot]) {
      throw new Error(`Slot warp ${warpSlot} trống trong menu /warps.`);
    }
    await activeBot.clickWindow(warpSlot, 0, 0);
    this.log(`[CRAFT] Đã bấm slot warp ${warpSlot}, chờ server teleport...`);
    await this.sleep(4500);
    if (activeBot.currentWindow) {
      try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
    }
  }

  _laKhoiBanDungLoai(block, type) {
    if (!block || !block.name) return false;
    const n = String(block.name).toLowerCase();
    if (type === "enchant") {
      return n === "enchanting_table" || n.includes("enchant");
    }
    return n === "anvil" || n === "chipped_anvil" || n === "damaged_anvil" || n.includes("anvil");
  }

  _timKhoiBanGanNhat(tablePos, type) {
    const activeBot = this.bot;
    const exactVec = new Vec3(tablePos.x, tablePos.y, tablePos.z);
    const exactBlock = activeBot.blockAt(exactVec);

    if (this._laKhoiBanDungLoai(exactBlock, type)) {
      return exactBlock;
    }

    // Nếu tọa độ nhập lệch 1-3 ô (vd Y=200 là sàn còn bàn ở Y=201), tự quét tìm đúng bàn Enchanting Table / Anvil xung quanh!
    let best = null;
    let bestDist = Infinity;
    for (let dx = -3; dx <= 3; dx++) {
      for (let dy = -2; dy <= 3; dy++) {
        for (let dz = -3; dz <= 3; dz++) {
          const v = new Vec3(tablePos.x + dx, tablePos.y + dy, tablePos.z + dz);
          const b = activeBot.blockAt(v);
          if (!this._laKhoiBanDungLoai(b, type)) continue;
          const d = v.distanceTo(exactVec);
          if (d < bestDist) {
            bestDist = d;
            best = b;
          }
        }
      }
    }

    if (best) {
      this.log(
        `[CRAFT] Tại (${tablePos.x}, ${tablePos.y}, ${tablePos.z}) là "${exactBlock ? exactBlock.name : "air"}", tự tìm thấy "${best.name}" gần nhất tại (${best.position.x}, ${best.position.y}, ${best.position.z})!`,
        "info"
      );
      return best;
    }

    // Nếu không tìm thấy bàn chuẩn, vẫn dùng khối tại tọa độ người dùng chỉ định (nếu không phải air)
    if (exactBlock && exactBlock.name !== "air") {
      this.log(`[CRAFT] Khối tại (${tablePos.x}, ${tablePos.y}, ${tablePos.z}) là "${exactBlock.name}" (không thấy ${type === "enchant" ? "enchanting_table" : "anvil"} gần đó), vẫn thử bấm chuột phải...`, "warn");
      return exactBlock;
    }

    return null;
  }

  async _moBanCraft(tablePos, type, token) {
    const activeBot = this.bot;
    const block = this._timKhoiBanGanNhat(tablePos, type);
    if (!block) {
      throw new Error(`Không tìm thấy bàn ${type === "enchant" ? "Enchanting Table" : "Anvil"} quanh tọa độ (${tablePos.x}, ${tablePos.y}, ${tablePos.z}).`);
    }

    const pos = activeBot.entity.position;
    const blockCenter = block.position.offset(0.5, 0.5, 0.5);
    const dist = pos.distanceTo(blockCenter);
    this.log(`[CRAFT] Vị trí bot: (${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)}) | Bàn: ${block.name} tại (${block.position.x}, ${block.position.y}, ${block.position.z}) | Khoảng cách: ${dist.toFixed(2)}m`);

    // Nếu đứng hơi xa bàn (> 3.8m) thì tiến lại gần 1 chút trong tầm với
    if (dist > 3.8) {
      this.log(`[CRAFT] Hơi xa bàn (${dist.toFixed(1)}m), đang tiến lại gần hơn...`, "info");
      await this._diChuyenToiToaDoCuThe(block.position.x, block.position.y, block.position.z - 1, token, () => this.craftCancel);
    }

    // Tính mặt khối hướng về phía nhân vật để vượt anti-cheat (Grim/Vulcan/Matrix)
    const botPos = activeBot.entity.position;
    const dx = botPos.x - (block.position.x + 0.5);
    const dz = botPos.z - (block.position.z + 0.5);
    let sideFace;
    let sideCursor;
    if (Math.abs(dz) >= Math.abs(dx)) {
      sideFace = dz < 0 ? new Vec3(0, 0, -1) : new Vec3(0, 0, 1);
      sideCursor = new Vec3(0.5, 0.5, dz < 0 ? 0.0 : 1.0);
    } else {
      sideFace = dx < 0 ? new Vec3(-1, 0, 0) : new Vec3(1, 0, 0);
      sideCursor = new Vec3(dx < 0 ? 0.0 : 1.0, 0.5, 0.5);
    }

    const topY = block.name === "enchanting_table" ? 0.75 : 1.0;
    const attempts = [
      { label: "mặt trên", face: new Vec3(0, 1, 0), cursor: new Vec3(0.5, topY, 0.5) },
      { label: "mặt trước", face: sideFace, cursor: sideCursor },
      { label: "mặt trên (0.5)", face: new Vec3(0, 1, 0), cursor: new Vec3(0.5, 0.5, 0.5) }
    ];

    for (let i = 0; i < attempts.length; i++) {
      if (!activeBot || !activeBot.entity || !this.isTokenValid(token) || this.craftCancel) return null;

      // Đảm bảo tắt sneak và đứng yên hoàn toàn trước khi bấm chuột phải vào bàn
      activeBot.clearControlStates();
      activeBot.setControlState("sneak", false);

      if (activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
        await this.sleep(250);
      }

      const att = attempts[i];
      const aimWorld = block.position.offset(att.cursor.x, att.cursor.y, att.cursor.z);
      try {
        await activeBot.lookAt(aimWorld, true);
      } catch (e) {}
      await this.sleep(150);

      this.log(`[CRAFT] Bấm chuột phải vào ${block.name} (${att.label}, lần ${i + 1}/${attempts.length})...`);
      const win = await new Promise((resolve) => {
        let done = false;
        const onOpen = (w) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(w);
        };
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          activeBot.removeListener("windowOpen", onOpen);
          resolve(null);
        }, 3500);

        activeBot.once("windowOpen", onOpen);
        activeBot.activateBlock(block, att.face, att.cursor).catch((err) => {
          this.log(`[CRAFT] Lỗi activateBlock (${att.label}): ${err.message}`, "warn");
        });
      });

      if (win) {
        await this.sleep(450);
        return activeBot.currentWindow || win;
      }

      // Dự phòng: kiểm tra xem có entity tương tác (interaction / armor_stand / villager) đè trên bàn không
      if (i === 1 && activeBot.entities) {
        const nearEnt = Object.values(activeBot.entities).find(e =>
          e && e.position && e.id !== activeBot.entity.id &&
          ["interaction", "villager", "armor_stand", "player"].includes((e.name || "").toLowerCase()) &&
          e.position.distanceTo(blockCenter) <= 2.2
        );
        if (nearEnt) {
          this.log(`[CRAFT] Thử bấm chuột phải vào thực thể "${nearEnt.name}" tại bàn...`, "info");
          const entWin = await new Promise((resolve) => {
            let done = false;
            const onOpen = (w) => { if (done) return; done = true; clearTimeout(t); resolve(w); };
            const t = setTimeout(() => { if (done) return; done = true; activeBot.removeListener("windowOpen", onOpen); resolve(null); }, 3000);
            activeBot.once("windowOpen", onOpen);
            try { activeBot.activateEntity(nearEnt); } catch (e) {}
          });
          if (entWin) {
            await this.sleep(450);
            return activeBot.currentWindow || entWin;
          }
        }
      }

      await this.sleep(350);
    }

    throw new Error(`Không mở được giao diện ${block.name} tại (${block.position.x}, ${block.position.y}, ${block.position.z}) sau ${attempts.length} lần thử.`);
  }

  _timWinSlotDungCu(win, sourceSlot, itemCategory) {
    const invStart = win.inventoryStart;
    const invEnd = win.inventoryEnd;
    const hotbarStart = typeof win.hotbarStart === "number" ? win.hotbarStart : (invEnd - 9);

    // 1. Nếu người dùng chọn đúng ô trong kho đồ (9..44)
    if (sourceSlot != null && sourceSlot !== "") {
      const s = Number(sourceSlot);
      if (s >= 9 && s <= 35) {
        const ws = invStart + (s - 9);
        if (win.slots[ws]) return ws;
      } else if (s >= 36 && s <= 44) {
        const ws = hotbarStart + (s - 36);
        if (win.slots[ws]) return ws;
      }
    }

    // 2. Tự tìm theo loại dụng cụ (Sword, Bow, WAND, Armor, Offhand, Tool, Axe, Hoe, Shovel)
    // Ưu tiên tìm trên Hotbar trước, sau đó tới 27 ô túi chính
    for (let ws = hotbarStart; ws < invEnd; ws++) {
      const it = win.slots[ws];
      if (it && matchItemCategory(this.serializeItem(it), itemCategory)) return ws;
    }
    for (let ws = invStart; ws < hotbarStart; ws++) {
      const it = win.slots[ws];
      if (it && matchItemCategory(this.serializeItem(it), itemCategory)) return ws;
    }
    return -1;
  }

  async _datVatPhamVaoO(win, srcWinSlot, targetIdx) {
    const activeBot = this.bot;
    const srcItem = win.slots[srcWinSlot];
    if (!srcItem) throw new Error("Không tìm thấy vật phẩm tại ô nguồn để đặt vào bàn.");

    // Cách 1: Click nhấc -> Click thả vào ô 23 (index 22)
    await activeBot.clickWindow(srcWinSlot, 0, 0);
    await this.sleep(180);
    if (activeBot.currentWindow === win) {
      await activeBot.clickWindow(targetIdx, 0, 0);
      await this.sleep(300);
    }

    if (win.slots[targetIdx]) return true;

    // Fallback: nếu còn dính trên con trỏ thì trả về ô cũ rồi thử Shift-Click
    if (win.selectedItem && activeBot.currentWindow === win) {
      await activeBot.clickWindow(srcWinSlot, 0, 0);
      await this.sleep(180);
    }
    if (win.slots[srcWinSlot] && activeBot.currentWindow === win) {
      await activeBot.clickWindow(srcWinSlot, 0, 1);
      await this.sleep(300);
    }

    return Boolean(win.slots[targetIdx]);
  }

  async _thuHoiVatPhamTuO(win, itemIdx) {
    if (!this.bot || !this.bot.currentWindow || this.bot.currentWindow !== win) return;
    if (!win.slots[itemIdx]) return;
    try {
      await this.bot.clickWindow(itemIdx, 0, 1); // Shift-click rút về túi
      await this.sleep(250);
      if (win.slots[itemIdx] && this.bot.currentWindow === win) {
        // Fallback: click nhấc rồi bỏ vào ô trống đầu tiên trong túi
        const emptySlot = win.slots.findIndex((it, idx) => idx >= win.inventoryStart && idx < win.inventoryEnd && !it);
        if (emptySlot !== -1) {
          await this.bot.clickWindow(itemIdx, 0, 0);
          await this.sleep(150);
          await this.bot.clickWindow(emptySlot, 0, 0);
          await this.sleep(200);
        }
      }
      this.log("[CRAFT] Đã thu hồi dụng cụ từ ô bàn về kho đồ an toàn.", "info");
    } catch (e) {
      this.log(`[CRAFT] Lỗi khi thu hồi vật phẩm: ${e.message}`, "warn");
    }
  }

  async startCraftTask(type, options = {}) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (this.craftState.active) {
      throw new Error("Tài khoản đang chạy tác vụ Enchant/Reforge khác. Hãy dừng trước khi chạy mới.");
    }

    const isEnchant = type === "enchant";
    const def = isEnchant ? DEFAULT_STATIONS.enchant : DEFAULT_STATIONS.reforge;
    const token = this.runToken;

    const standPos = {
      x: Number(options.standPos?.x ?? def.standPos.x),
      y: Number(options.standPos?.y ?? def.standPos.y),
      z: Number(options.standPos?.z ?? def.standPos.z)
    };
    const tablePos = {
      x: Number(options.tablePos?.x ?? def.tablePos.x),
      y: Number(options.tablePos?.y ?? def.tablePos.y),
      z: Number(options.tablePos?.z ?? def.tablePos.z)
    };
    const warpSlot = Number(options.warpSlot ?? def.warpSlot);
    const autoWarp = options.autoWarp !== undefined ? Boolean(options.autoWarp) : !isEnchant;
    const itemIdx = Math.max(0, (Number(options.itemSlot1Based ?? def.itemSlot1Based) || 23) - 1);
    const actionIdx = Math.max(0, (Number(options.actionSlot1Based ?? def.actionSlot1Based) || 41) - 1);
    const rollDelayMs = Math.max(200, Number(options.rollDelayMs ?? def.rollDelayMs) || 650);
    const maxRolls = Math.max(0, Number(options.maxRolls ?? 0) || 0);
    const itemCategory = String(options.itemCategory || "Sword");
    const sourceSlot = options.sourceSlot != null && options.sourceSlot !== "" ? Number(options.sourceSlot) : null;

    // TỰ ĐỘNG TẮT HOÀN TOÀN CHẾ ĐỘ FARM (Auto-Tool, Kill Aura, /autoclick, pathfinder, warp farm)
    const wasAutoclick = this.autoclickSent;
    this.stopAutoTool();
    this.stopKillAura();
    this.autoclickSent = false;
    this.waitingForWarpMenu = false;
    this.warpSelected = true;
    this.dangThucThiVaoDao = false;
    this.navAbortSeq++;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;
    this.afkActive = false;
    this.thoiGianBatDauAfk = 0;
    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
    try { this.bot.clearControlStates(); } catch (e) {}
    if (wasAutoclick) {
      try {
        this.bot.chat(this.getConfig().autoclickCommand);
        this.log(`[${type.toUpperCase()}] Đã tự động tắt chế độ farm (${this.getConfig().autoclickCommand}) để bắt đầu ${isEnchant ? "Enchant" : "Reforge"}.`, "info");
      } catch (e) {}
      await this.sleep(400);
    } else {
      this.log(`[${type.toUpperCase()}] Đã tự động tắt chế độ farm (Kill Aura / Auto-Tool / Di chuyển) để bắt đầu ${isEnchant ? "Enchant" : "Reforge"}.`, "info");
    }

    this.craftCancel = false;

    this._setCraftState({
      active: true,
      type,
      phase: "starting",
      message: isEnchant ? "Chuẩn bị Auto Enchant..." : "Chuẩn bị Auto Reforge...",
      rolls: 0,
      maxRolls,
      item: null,
      currentEnchants: {},
      currentReforge: null,
      matched: false,
      startedAt: Date.now()
    });
    this.setStatus("warping", isEnchant ? "Auto Enchant..." : "Auto Reforge...");

    // Bắt lỗi hết tiền/XP VÀ tin nhắn thông báo kết quả roll từ chat server
    let outOfResourceMsg = null;
    let lastRollChat = "";
    const onChatCheck = (m) => {
      const clean = xoaMaMau(m.toString());
      const s = clean.toLowerCase();
      if (clean) {
        lastRollChat = (lastRollChat ? lastRollChat + "\n" : "") + clean;
        if (lastRollChat.length > 600) lastRollChat = lastRollChat.slice(-600);
      }
      if (
        s.includes("không đủ") || s.includes("khong du") ||
        s.includes("not enough") || s.includes("insufficient") ||
        s.includes("hết tiền") || s.includes("hết xu") || s.includes("hết xp")
      ) {
        outOfResourceMsg = clean;
      }
    };
    const activeBot = this.bot;
    activeBot.on("message", onChatCheck);

    let openWin = null;
    try {
      // 1. Warp tới Map 1 (Enchant) hoặc Map 2 (Reforge) nếu đang ở xa
      if (autoWarp) {
        this._setCraftState({ phase: "warping", message: `Đang dịch chuyển tới Map (slot ${warpSlot})...` });
        await this._warpToStationIfNeeded(warpSlot, standPos, token);
      }
      if (this.craftCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

      // 2. Di chuyển đến đúng tọa độ đứng trước bàn
      this._setCraftState({ phase: "moving", message: `Đang đi tới (${standPos.x}, ${standPos.y}, ${standPos.z})...` });
      await this._diChuyenToiToaDoCuThe(standPos.x, standPos.y, standPos.z, token, () => this.craftCancel);
      if (this.craftCancel || !this.isTokenValid(token)) throw new Error("Đã dừng theo yêu cầu.");

      // 3. Bấm chuột phải vào bàn Enchanting Table / Anvil
      this.manualWindowBusy = true;
      this._setCraftState({ phase: "opening", message: `Đang mở bàn tại (${tablePos.x}, ${tablePos.y}, ${tablePos.z})...` });
      openWin = await this._moBanCraft(tablePos, type, token);
      if (!openWin || this.craftCancel || !this.isTokenValid(token)) throw new Error("Đã dừng hoặc không mở được bàn.");

      // 4. Đặt dụng cụ vào ô 23 (index 22)
      const srcWinSlot = this._timWinSlotDungCu(openWin, sourceSlot, itemCategory);
      if (srcWinSlot === -1) {
        throw new Error(`Không tìm thấy dụng cụ loại "${itemCategory}" trong kho đồ để đặt vào ô ${itemIdx + 1}.`);
      }

      const placed = await this._datVatPhamVaoO(openWin, srcWinSlot, itemIdx);
      if (!placed) {
        throw new Error(`Không đặt được dụng cụ vào ô ${itemIdx + 1} (index ${itemIdx}).`);
      }

      const itemInfo = this.serializeItem(openWin.slots[itemIdx]);
      this.log(`[${type.toUpperCase()}] Đã đặt "${itemInfo?.displayName}" vào ô ${itemIdx + 1}. Bắt đầu roll bằng ô ${actionIdx + 1}...`, "success");
      this._setCraftState({
        phase: "rolling",
        message: `Đang ${isEnchant ? "Enchant" : "Reforge"} "${itemInfo?.displayName}"...`,
        item: itemInfo
      });

      // 5. Vòng lặp kiểm tra & bấm ô 41 (index 40)
      let rolls = 0;
      let printedReforgeDebug = false;
      while (!this.craftCancel && this.isTokenValid(token) && activeBot.currentWindow === openWin) {
        const curRaw = openWin.slots[itemIdx];
        if (!curRaw) {
          throw new Error(`Vật phẩm biến mất khỏi ô ${itemIdx + 1}, dừng ngay để an toàn.`);
        }

        const curSer = this.serializeItem(curRaw);
        if (isEnchant) {
          const check = checkEnchantTargets(curSer, options.targets, options.matchMode || "any", Boolean(options.exactLevel));
          this._setCraftState({
            rolls,
            item: curSer,
            currentEnchants: check.found,
            message: `Lần roll #${rolls} — ${curSer.displayName}`
          });

          if (check.matched) {
            const summary = check.matchedList.map(x => `${x.id} ${numberToRoman(x.level)}`).join(", ");
            this.log(`[ENCHANT] THÀNH CÔNG sau ${rolls} lần roll! Đạt: ${summary} trên "${curSer.displayName}"!`, "success");
            await this._thuHoiVatPhamTuO(openWin, itemIdx);
            this._setCraftState({
              active: false,
              phase: "done",
              matched: true,
              rolls,
              item: curSer,
              currentEnchants: check.found,
              message: `🎉 ĐẠT MỤC TIÊU sau ${rolls} lần roll (${summary})!`
            });
            this.setStatus("mining", `Enchant xong (${rolls} lần)`);
            return { ...this.craftState };
          }
        } else {
          const actionBtnSer = openWin.slots[actionIdx] ? this.serializeItem(openWin.slots[actionIdx]) : null;
          const extraContext = [
            lastRollChat,
            actionBtnSer ? `${actionBtnSer.displayName} ${(actionBtnSer.lore || []).join("\n")}` : ""
          ].filter(Boolean).join("\n");

          const targetTiersInput = Array.isArray(options.targetTiers) ? options.targetTiers : (options.minTierId || "");
          const keepHigherTier = options.keepHigherTier !== false;
          const check = checkReforgeTargets(curSer, options.targetReforges, targetTiersInput, extraContext, keepHigherTier);
          this._setCraftState({
            rolls,
            item: curSer,
            currentReforge: check.parsed,
            message: `Lần roll #${rolls} — ${check.parsed.tierName || "?"} ${check.parsed.reforgeName || "?"}`
          });

          if (rolls > 0) {
            const loreShort = (curSer.lore || []).slice(0, 6).join(" | ");
            this.log(
              `[REFORGE #${rolls}] Dòng: ${check.parsed.reforgeName || "?"} | Cấp: ${check.parsed.tierName || "?"} | Tên: "${curSer.displayName}"${loreShort ? ` | Lore: ${loreShort}` : ""}`,
              check.matched ? "success" : "info"
            );

            // Nếu vẫn chưa nhận được cấp bậc -> in 1 lần toàn bộ dữ liệu thô (full lore + màu tên + custom_data + ô 41) để kiểm tra chính xác
            if (!check.parsed.tierId && !printedReforgeDebug) {
              printedReforgeDebug = true;
              this.log(
                `[REFORGE DEBUG] FULL_LORE: ${(curSer.lore || []).join(" || ")} | RAW_NAME: ${(curSer.rawNameJson || "").slice(0, 350)} | CUSTOM_DATA: ${(curSer.customDataText || "").slice(0, 350)} | BTN41: ${actionBtnSer ? `${actionBtnSer.displayName} :: ${(actionBtnSer.lore || []).join(" || ")}` : "none"}`,
                "warn"
              );
            }
          }

          if (check.matched) {
            const label = `${check.parsed.tierName || ""} ${check.parsed.reforgeName || ""}`.trim();
            this.log(`[REFORGE] THÀNH CÔNG sau ${rolls} lần roll! Đạt: ${label} trên "${curSer.displayName}"!`, "success");
            await this._thuHoiVatPhamTuO(openWin, itemIdx);
            this._setCraftState({
              active: false,
              phase: "done",
              matched: true,
              rolls,
              item: curSer,
              currentReforge: check.parsed,
              message: `🎉 ĐẠT MỤC TIÊU sau ${rolls} lần roll (${label})!`
            });
            this.setStatus("mining", `Reforge xong: ${label}`);
            return { ...this.craftState };
          }
        }

        if (outOfResourceMsg) {
          throw new Error(`Dừng do hết tài nguyên: ${outOfResourceMsg}`);
        }
        if (maxRolls > 0 && rolls >= maxRolls) {
          throw new Error(`Đã đạt giới hạn ${maxRolls} lần roll mà chưa ra dòng mong muốn.`);
        }

        // Xóa buffer chat cũ trước khi bấm roll tiếp để chỉ đọc thông báo của lần roll mới
        lastRollChat = "";
        await activeBot.clickWindow(actionIdx, 0, 0);
        rolls++;
        await this.sleep(rollDelayMs);
      }

      throw new Error(this.craftCancel ? "Đã dừng theo yêu cầu người dùng." : "Cửa sổ bàn bị đóng ngoài ý muốn.");
    } catch (err) {
      if (openWin && activeBot.currentWindow === openWin) {
        await this._thuHoiVatPhamTuO(openWin, itemIdx);
      }
      const isUserStop = this.craftCancel;
      this.log(`[${type.toUpperCase()}] ${isUserStop ? "Đã dừng" : "Kết thúc"}: ${err.message}`, isUserStop ? "warn" : "error");
      this._setCraftState({
        active: false,
        phase: isUserStop ? "stopped" : "error",
        message: err.message
      });
      this.setStatus("stopped", isUserStop ? "Đã dừng craft" : `Lỗi craft`);
      return { ...this.craftState };
    } finally {
      try { activeBot.removeListener("message", onChatCheck); } catch (e) {}
      if (activeBot && activeBot.currentWindow) {
        try { activeBot.closeWindow(activeBot.currentWindow); } catch (e) {}
      }
      this.manualWindowBusy = false;
      this.craftState.active = false;
      this.emitState();
    }
  }

  getScoreboardSnapshot() {
    return {
      scoreboardLines: Array.isArray(this.stats.scoreboardLines) ? this.stats.scoreboardLines : [],
      actionBarText: this.stats.actionBarText || ""
    };
  }

  emitState(immediate = false) {
    const MIN_INTERVAL_MS = process.env.RENDER === "true" ? 2500 : 1000;
    const now = Date.now();
    const elapsed = now - this._lastStateEmitAt;

    if (immediate || elapsed >= MIN_INTERVAL_MS) {
      if (this._stateEmitTimer) {
        clearTimeout(this._stateEmitTimer);
        this._stateEmitTimer = null;
      }
      this._lastStateEmitAt = now;
      this.emit("state", this.getState());
      return;
    }

    if (!this._stateEmitTimer) {
      this._stateEmitTimer = setTimeout(() => {
        this._stateEmitTimer = null;
        this._lastStateEmitAt = Date.now();
        this.emit("state", this.getState());
      }, MIN_INTERVAL_MS - elapsed);
    }
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Chờ dịch chuyển (teleport / đổi cụm / /spawn / warp) hoàn tất VÀ ĐỨNG ỔN ĐỊNH tại vị trí mới + chunk dưới chân đã tải đủ.
   * Chỉ kết thúc khi không còn forcedMove / respawn / giật vị trí mới trong suốt khoảng settleMs!
   */
  async waitForTeleportOrChunk(activeBot, startPos, opts = {}) {
    const token = opts.token !== undefined ? opts.token : this.runToken;
    const navSeq = opts.navSeq !== undefined ? opts.navSeq : this.navAbortSeq;
    const minDist = opts.minDist !== undefined ? opts.minDist : 4.5;
    const maxMs = opts.maxMs || 7500;
    const minWaitMs = opts.minWaitMs || 900;
    const settleMs = opts.settleMs || 1100;
    const cancelFn = typeof opts.isCancelled === "function" ? opts.isCancelled : () => false;

    if (!activeBot || !activeBot.entity) return false;
    const origin = startPos ? startPos.clone() : activeBot.entity.position.clone();
    let teleported = false;
    let lastEventAt = Date.now();
    let lastCheckedPos = activeBot.entity.position.clone();

    const onForcedOrSpawn = () => {
      teleported = true;
      lastEventAt = Date.now();
      if (activeBot && activeBot.entity) {
        lastCheckedPos = activeBot.entity.position.clone();
      }
    };
    activeBot.on("forcedMove", onForcedOrSpawn);
    activeBot.on("spawn", onForcedOrSpawn);
    activeBot.on("respawn", onForcedOrSpawn);

    const t0 = Date.now();
    try {
      while (Date.now() - t0 < maxMs) {
        if (this.bot !== activeBot || !activeBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== navSeq || cancelFn()) {
          return false;
        }
        const now = Date.now();
        const p = activeBot.entity.position;
        if (p.distanceTo(origin) >= minDist) {
          if (!teleported) lastEventAt = now;
          teleported = true;
        }
        // Nếu server tiếp tục kéo / dịch chuyển thêm đoạn nữa -> reset bộ đếm ổn định!
        if (p.distanceTo(lastCheckedPos) > 0.65) {
          lastCheckedPos = p.clone();
          lastEventAt = now;
        }
        if (teleported && (now - t0) >= minWaitMs && (now - lastEventAt) >= settleMs) {
          const floor = activeBot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y - 0.5), Math.floor(p.z)));
          if (floor) {
            return true;
          }
        }
        await this.sleep(80);
      }
      return teleported;
    } finally {
      try { activeBot.removeListener("forcedMove", onForcedOrSpawn); } catch (e) {}
      try { activeBot.removeListener("spawn", onForcedOrSpawn); } catch (e) {}
      try { activeBot.removeListener("respawn", onForcedOrSpawn); } catch (e) {}
    }
  }

  /**
   * Chờ ô vật phẩm trong GUI (menu /warps, /ascension, Guild Mission) xuất hiện ngay khi server gửi tới.
   */
  async waitForWindowSlots(activeBot, slotIndices = [], maxMs = 1200) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (this.bot !== activeBot || !activeBot.currentWindow) return null;
      const win = activeBot.currentWindow;
      if (slotIndices.length === 0) {
        const limit = typeof win.inventoryStart === "number" ? win.inventoryStart : win.slots.length;
        for (let i = 0; i < limit; i++) {
          if (win.slots[i]) return win;
        }
      } else {
        const anyReady = slotIndices.some(idx => Boolean(win.slots[idx]));
        if (anyReady) return win;
      }
      await this.sleep(40);
    }
    return activeBot.currentWindow || null;
  }

  /**
   * Chờ phản hồi chat khớp điều kiện (vd /login thành công, /autoclick đã bật) — phản hồi ngay khi server nhắn!
   */
  async waitForChatMatch(activeBot, regex, maxMs = 1500, token = this.runToken) {
    if (!activeBot) return false;
    return new Promise((resolve) => {
      let done = false;
      const finish = (matched) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { activeBot.removeListener("message", onMsg); } catch (e) {}
        resolve(matched);
      };
      const onMsg = (m) => {
        if (this.bot !== activeBot || !this.isTokenValid(token)) return finish(false);
        const txt = xoaMaMau(m.toString());
        if (regex.test(txt)) finish(true);
      };
      const timer = setTimeout(() => finish(false), maxMs);
      activeBot.on("message", onMsg);
    });
  }

  isTokenValid(token) {
    return !this.shuttingDown && token === this.runToken;
  }

  stopAutoTool() {
    if (this.autoToolInterval) {
      clearInterval(this.autoToolInterval);
      this.autoToolInterval = null;
    }
    this.dangDoiDungCu = false;
  }

  stopKillAura() {
    if (this.killAuraInterval) {
      clearInterval(this.killAuraInterval);
      this.killAuraInterval = null;
    }
    this.combatActive = false;
    this.dangTanCong = false;
    this.dangQuayVeViTri = false;
    this.lanDanhCuoiTheoEntity.clear();
  }

  // ==================== DỌN CHUNK XA & GIẢI PHÓNG RAM AN TOÀN ====================
  getActiveChunkRadius() {
    // Trên Render Free (512MB RAM): khi bot đang đứng yên (lowCpuActive) giữ bán kính 4 chunk (9x9 = 81 chunk ~ 64+ block)
    // giúp cắt giảm ~75% RAM chunk mỗi bot để tránh bị Render OOM-kill (512MB) mà vẫn đủ block xung quanh!
    if (process.env.RENDER === "true") {
      return this.lowCpuActive ? 4 : 6;
    }
    // Local PC: giữ bán kính 10 chunk (160 block) để warp/di chuyển mượt nhất
    return 10;
  }

  pruneDistantChunks(forceAll = false, targetBot = null) {
    const activeBot = targetBot || this.bot;
    if (!activeBot || !activeBot.world || typeof activeBot.world.unloadColumn !== "function") return 0;

    let myCX = 0;
    let myCZ = 0;
    if (!forceAll) {
      if (!activeBot.entity || !activeBot.entity.position) return 0;
      // TUYỆT ĐỐI không xả chunk khi đang dịch chuyển / di chuyển hoặc vừa teleport (< 6s) để không xóa nhầm chunk điểm đến!
      if (this.status === "warping" || this.status === "moving" || this.status === "connecting") return 0;
      if (this._lastTeleportAt && Date.now() - this._lastTeleportAt < 6000) return 0;
      myCX = Math.floor(activeBot.entity.position.x / 16);
      myCZ = Math.floor(activeBot.entity.position.z / 16);
    }
    const maxR = this.getActiveChunkRadius();
    let unloaded = 0;

    try {
      if (typeof activeBot.world.getColumns === "function") {
        const cols = activeBot.world.getColumns();
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          if (!c) continue;
          const cx = Number(c.chunkX);
          const cz = Number(c.chunkZ);
          if (forceAll || Math.abs(cx - myCX) > maxR || Math.abs(cz - myCZ) > maxR) {
            try {
              activeBot.world.unloadColumn(cx, cz);
              unloaded++;
            } catch (e) {}
          }
        }
      } else if (activeBot.world.columns && typeof activeBot.world.columns === "object") {
        for (const key of Object.keys(activeBot.world.columns)) {
          const parts = key.split(",");
          if (parts.length !== 2) continue;
          const cx = Number(parts[0]);
          const cz = Number(parts[1]);
          if (forceAll || Math.abs(cx - myCX) > maxR || Math.abs(cz - myCZ) > maxR) {
            try {
              activeBot.world.unloadColumn(cx, cz);
              unloaded++;
            } catch (e) {}
          }
        }
      }
    } catch (e) {}

    // Giới hạn cache rawScoreItems để không phình RAM theo thời gian
    if (this.rawScoreItems && this.rawScoreItems.size > 40) {
      this.rawScoreItems.clear();
    }
    return unloaded;
  }

  // ==================== GIẢM TẢI CPU (LOW-CPU ECO) & NẠP LƯỜI PATHFINDER ====================
  ensurePathfinderLoaded(activeBot = this.bot) {
    if (!activeBot) return false;
    if (activeBot.pathfinder) return true;
    try {
      const { pathfinder } = getPathfinderMod();
      activeBot.loadPlugin(pathfinder);
      return Boolean(activeBot.pathfinder);
    } catch (e) {
      return false;
    }
  }

  setLowCpuMode(enable, reason = "") {
    if (enable) {
      if (!this.bot || !this.bot.entity || this.shuttingDown) return;
      // Luôn đảm bảo tắt chạy nhanh & mọi phím di chuyển khi bot đứng im (kể cả khi tắt lowCpuMode!)
      try { this.bot.setControlState("sprint", false); } catch (e) {}
      try { this.bot.clearControlStates(); } catch (e) {}
      if (!this.getConfig().lowCpuMode) return;
      if (this.lowCpuActive) return;

      try { this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}
      this.bot.physicsEnabled = false;
      this.lowCpuActive = true;

      // Nhịp giữ ground siêu nhẹ 1 gói/giây (không chạy prismarine-physics 20 lần/giây -> giảm ~65% CPU & hạ ping in-game!)
      if (this.idlePosHeartbeat) clearInterval(this.idlePosHeartbeat);
      const activeBot = this.bot;
      this.idlePosHeartbeat = setInterval(() => {
        if (!this.lowCpuActive || this.bot !== activeBot || !activeBot.entity || this.shuttingDown) {
          if (this.idlePosHeartbeat) { clearInterval(this.idlePosHeartbeat); this.idlePosHeartbeat = null; }
          return;
        }
        try {
          if (activeBot._client && activeBot._client.state === "play") {
            activeBot._client.write("flying", { onGround: true });
          }
        } catch (e) {}
      }, 1000);

      if (reason) {
        this.log(`[LOW-CPU] ⚡ Đã bật chế độ giảm tải CPU (${reason}) — hạ ping & tiết kiệm ~65% CPU.`, "info");
      }
      // Xả ngay toàn bộ các chunk xa ngoài tầm 3x3 để giải phóng ~15–20 MB RAM mỗi acc!
      this.pruneDistantChunks(false);
      this.emitState();
    } else {
      if (this.idlePosHeartbeat) {
        clearInterval(this.idlePosHeartbeat);
        this.idlePosHeartbeat = null;
      }
      const wasActive = this.lowCpuActive;
      this.lowCpuActive = false;
      if (this.bot) {
        try { this.bot.physicsEnabled = true; } catch (e) {}
        try { if (this.bot.entity) this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}
      }
      if (wasActive) this.emitState();
    }
  }

  clearAllTimers() {
    if (this.antiAfkInterval) { clearInterval(this.antiAfkInterval); this.antiAfkInterval = null; }
    if (this.watchdogInterval) { clearInterval(this.watchdogInterval); this.watchdogInterval = null; }
    if (this.telemetryInterval) { clearInterval(this.telemetryInterval); this.telemetryInterval = null; }
    if (this.autoStashInterval) { clearInterval(this.autoStashInterval); this.autoStashInterval = null; }
    if (this.autoAscensionInterval) { clearInterval(this.autoAscensionInterval); this.autoAscensionInterval = null; }
    if (this.autoHoiSucInterval) { clearInterval(this.autoHoiSucInterval); this.autoHoiSucInterval = null; }
    if (this.autoDailyInterval) { clearInterval(this.autoDailyInterval); this.autoDailyInterval = null; }
    if (this.idlePosHeartbeat) { clearInterval(this.idlePosHeartbeat); this.idlePosHeartbeat = null; }
    this.lowCpuActive = false;
    this.stopAfkGiftTimer();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.vaoDaoCooldownTimer) { clearTimeout(this.vaoDaoCooldownTimer); this.vaoDaoCooldownTimer = null; }
    if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null; }
    if (this.returnPosTimer) { clearTimeout(this.returnPosTimer); this.returnPosTimer = null; }
    if (this._stateEmitTimer) { clearTimeout(this._stateEmitTimer); this._stateEmitTimer = null; }
    this.stopAutoTool();
    this.stopKillAura();
  }

  resetState() {
    this.loggedIn = false;
    this.loginStarted = false;
    this.loginCompleted = false;
    this.bootPhase = "disconnected";
    this.warpSelected = false;
    this.waitingForWarpMenu = false;
    this.autoclickSent = false;
    this.dangThucThiVaoDao = false;
    this.navAbortSeq++;
    this.autoJumpEnabled = false;
    this.dangNhayTuDong = false;
    this.afkActive = false;
    this.thoiGianBatDauAfk = 0;
    if (this.rawScoreItems) this.rawScoreItems.clear();
    this.manualWindowBusy = false;
    this.activePvNumber = null;
    this.masteryCheckedThisSession = false;
    this.dangTuDongCatDo = false;
    this.nextAutoStashPv = null;
    this.craftCancel = true;
    this.craftState.active = false;
    this.dumpCancel = true;
    this.dumpState.active = false;
    this.missionCancel = true;
    this.missionState.active = false;
    this.clearAllTimers();
  }

  startAntiAfk() {
    if (this.antiAfkInterval) return;
    this.antiAfkInterval = setInterval(() => {
      if (this.bot && this.bot.entity && !this.shuttingDown) {
        try { this.bot.swingArm(); } catch (e) {}
      }
    }, 25000);
  }

  blockDuoiChan() {
    if (!this.bot || !this.bot.entity || !this.bot.world) return null;
    return this.bot.blockAt(new Vec3(
      Math.floor(this.bot.entity.position.x),
      Math.floor(this.bot.entity.position.y) - 1,
      Math.floor(this.bot.entity.position.z)
    ));
  }

  // ==================== TỰ ĐỔI DỤNG CỤ ĐÀO THEO BLOCK ====================
  laBlockDaoDuoc(block) {
    if (!block || !block.name) return false;
    if (BLOCK_BO_QUA.has(block.name)) return false;
    return block.diggable !== false;
  }

  layBlockCanDao() {
    if (!this.bot || !this.bot.entity || !this.bot.world) return null;

    try {
      const cursorBlock = this.bot.blockAtCursor(5);
      if (this.laBlockDaoDuoc(cursorBlock)) return cursorBlock;
    } catch (e) {}

    const bd = this.blockDuoiChan();
    if (this.laBlockDaoDuoc(bd)) return bd;

    const bd2 = this.bot.blockAt(new Vec3(
      Math.floor(this.bot.entity.position.x),
      Math.floor(this.bot.entity.position.y) - 2,
      Math.floor(this.bot.entity.position.z)
    ));
    if (this.laBlockDaoDuoc(bd2)) return bd2;

    return null;
  }

  loaiDungCu(item) {
    if (!item || !item.name) return null;
    const name = item.name.toLowerCase();
    if (name.endsWith("_pickaxe")) return "pickaxe";
    if (name.endsWith("_axe")) return "axe";
    if (name.endsWith("_shovel")) return "shovel";
    if (name.endsWith("_hoe")) return "hoe";
    if (name === "shears") return "shears";
    if (name.endsWith("_sword")) return "sword";
    return null;
  }

  laDoKhongVo(item) {
    try {
      if (item.nbt && item.nbt.value && item.nbt.value.Unbreakable && item.nbt.value.Unbreakable.value) {
        return true;
      }
      if (Array.isArray(item.components)) {
        if (item.components.some(c => c && (c.type === "unbreakable" || c.name === "unbreakable"))) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  doBenConLai(item) {
    if (!item) return 0;
    if (this.laDoKhongVo(item)) return Infinity;
    if (typeof item.maxDurability === "number" && typeof item.durabilityUsed === "number") {
      return item.maxDurability - item.durabilityUsed;
    }
    return Infinity;
  }

  loaiDungCuTheoMaterial(block) {
    const mat = (block && block.material ? String(block.material) : "").toLowerCase();
    const name = (block && block.name ? String(block.name) : "").toLowerCase();

    if (mat.includes("pickaxe") || mat === "rock") return ["pickaxe"];
    if (mat.includes("axe") || mat === "wood") return ["axe"];
    if (mat.includes("shovel") || mat === "dirt") return ["shovel"];
    if (mat.includes("hoe")) return ["hoe"];
    if (mat === "web" || name.includes("cobweb")) return ["sword", "shears"];
    if (mat === "wool" || name.endsWith("_wool")) return ["shears"];
    if (name.endsWith("_leaves")) return ["shears", "hoe"];
    return [];
  }

  tinhThoiGianDaoAnToan(block, item) {
    try {
      const itemType = item ? item.type : null;
      const enchants = item && Array.isArray(item.enchants) ? item.enchants : [];
      const effects = (this.bot && this.bot.entity && this.bot.entity.effects) ? this.bot.entity.effects : {};
      const t = block.digTime(itemType, false, false, false, enchants, effects);
      return typeof t === "number" && !Number.isNaN(t) ? t : Infinity;
    } catch (e) {
      return Infinity;
    }
  }

  coTheThuHoachAnToan(block, itemType) {
    try {
      if (typeof block.canHarvest === "function") {
        return Boolean(block.canHarvest(itemType));
      }
    } catch (e) {}
    return true;
  }

  timDungCuTotNhat(block) {
    if (!this.bot || !this.bot.inventory || !block) return null;

    const cfg = this.getConfig().autoTool;
    let items = cfg.hotbarOnly
      ? this.bot.inventory.slots.slice(36, 45).filter(Boolean)
      : this.bot.inventory.items();

    items = items.filter(item => this.loaiDungCu(item) !== null);
    if (cfg.avoidLowDurability) {
      items = items.filter(item => this.doBenConLai(item) > cfg.minDurabilityLeft);
    }
    if (items.length === 0) return null;

    const forcedRule = cfg.customBlockTools && cfg.customBlockTools[block.name];
    let forcedMatched = false;
    if (forcedRule) {
      const rule = String(forcedRule).toLowerCase();
      const matched = items.filter(item =>
        item.name.toLowerCase() === rule || this.loaiDungCu(item) === rule
      );
      if (matched.length > 0) {
        items = matched;
        forcedMatched = true;
      }
    }

    const handCanHarvest = this.coTheThuHoachAnToan(block, null);
    const handDigTime = this.tinhThoiGianDaoAnToan(block, null);
    const preferredTypes = this.loaiDungCuTheoMaterial(block);
    const currentHeldSlot = this.bot.heldItem ? this.bot.heldItem.slot : -1;

    let best = null;

    for (const item of items) {
      const toolType = this.loaiDungCu(item);
      const canHarvest = this.coTheThuHoachAnToan(block, item.type);
      const digTime = this.tinhThoiGianDaoAnToan(block, item);
      const matchesMaterial = preferredTypes.includes(toolType);

      const huuIch =
        forcedMatched ||
        (canHarvest && !handCanHarvest) ||
        (digTime < handDigTime) ||
        matchesMaterial;

      if (!huuIch) continue;

      const candidate = {
        item,
        canHarvest,
        digTime,
        matchesMaterial,
        isHeld: item.slot === currentHeldSlot,
        inHotbar: item.slot >= 36 && item.slot <= 44,
        durability: this.doBenConLai(item)
      };

      if (!best) {
        best = candidate;
        continue;
      }

      if (candidate.canHarvest !== best.canHarvest) {
        if (candidate.canHarvest) best = candidate;
      } else if (candidate.digTime !== best.digTime) {
        if (candidate.digTime < best.digTime) best = candidate;
      } else if (candidate.matchesMaterial !== best.matchesMaterial) {
        if (candidate.matchesMaterial) best = candidate;
      } else if (candidate.isHeld !== best.isHeld) {
        if (candidate.isHeld) best = candidate;
      } else if (candidate.inHotbar !== best.inHotbar) {
        if (candidate.inHotbar) best = candidate;
      } else if (candidate.durability > best.durability) {
        best = candidate;
      }
    }

    return best ? best.item : null;
  }

  async tuDongDoiDungCu(force = false) {
    const cfg = this.getConfig().autoTool;
    const mapCfg = this.getMapConfig();
    if (!cfg.enabled || mapCfg.mode === "combat") return false;
    if (!this.bot || !this.bot.entity || this.shuttingDown) return false;
    if (this.bot.currentWindow || this.dangDoiDungCu) return false;

    const now = Date.now();
    if (!force && now - this.lanDoiDungCuCuoi < cfg.switchCooldownMs) return false;

    const block = this.layBlockCanDao();
    if (!block) return false;

    const bestTool = this.timDungCuTotNhat(block);
    if (!bestTool) return false;

    if (this.bot.heldItem && this.bot.heldItem.slot === bestTool.slot) return true;

    this.dangDoiDungCu = true;
    try {
      if (bestTool.slot >= 36 && bestTool.slot <= 44) {
        const quickBarSlot = bestTool.slot - 36;
        this.bot.setQuickBarSlot(quickBarSlot);
        this.log(`[AUTO-TOOL] Block: ${block.name} -> Đổi sang: ${bestTool.name} (hotbar ${quickBarSlot + 1})`);
      } else {
        await this.bot.equip(bestTool, "hand");
        this.log(`[AUTO-TOOL] Block: ${block.name} -> Lấy từ túi: ${bestTool.name}`);
      }
      this.lanDoiDungCuCuoi = Date.now();
      this.emitState();
      return true;
    } catch (e) {
      this.log(`[AUTO-TOOL] Lỗi khi đổi dụng cụ: ${e.message}`, "warn");
      return false;
    } finally {
      this.dangDoiDungCu = false;
    }
  }

  startAutoTool() {
    const cfg = this.getConfig().autoTool;
    const mapCfg = this.getMapConfig();
    if (!cfg.enabled || mapCfg.mode === "combat" || this.autoToolInterval) return;

    const intervalMs = process.env.RENDER === "true"
      ? Math.max(Number(cfg.checkIntervalMs) || 400, 1200)
      : Math.max(100, Number(cfg.checkIntervalMs) || 400);

    this.autoToolInterval = setInterval(() => {
      const latestMap = this.getMapConfig();
      if (!this.bot || !this.bot.entity || this.shuttingDown || !this.autoclickSent || latestMap.mode === "combat") return;
      this.tuDongDoiDungCu(false).catch(() => {});
    }, intervalMs);
    this.log(`[AUTO-TOOL] Đã bật tự động đổi dụng cụ theo block (${intervalMs}ms).`);
  }

  // ==================== CHẾ ĐỘ ĐÁNH QUÁI (KILL AURA + SWORD) ====================
  layTenDayDuEntity(entity) {
    if (!entity) return "";
    const parts = [];
    const addText = (val) => {
      if (val == null) return;
      const t = trichXuatTextTuChat(val);
      if (t && !parts.includes(t)) parts.push(t);
    };

    if (entity.customName) addText(entity.customName);
    if (entity.displayName && entity.displayName !== entity.name) addText(entity.displayName);
    if (entity.username) addText(entity.username);

    // Kiểm tra tên hiển thị trong tablist / scoreboard team (MythicMobs / Citizens / Team prefix)
    if (this.bot) {
      if (entity.username && this.bot.players && this.bot.players[entity.username]) {
        const p = this.bot.players[entity.username];
        if (p && p.displayName) addText(p.displayName);
      }
      if (this.bot.teamMap) {
        const team = (entity.username && this.bot.teamMap[entity.username]) || (entity.uuid && this.bot.teamMap[entity.uuid]);
        if (team) {
          const teamText = `${trichXuatTextTuChat(team.prefix)} ${trichXuatTextTuChat(team.suffix)}`.trim();
          if (teamText) addText(teamText);
        }
      }
    }

    // Quét metadata (hỗ trợ mọi phiên bản MC 1.16 -> 1.21+: index 2 customName, 22/23 TextDisplay, và các trường text/NBT khác)
    if (entity.metadata && typeof entity.metadata === "object") {
      const priorityKeys = [2, 23, 22, 24];
      for (const k of priorityKeys) {
        if (entity.metadata[k] != null) addText(entity.metadata[k]);
      }
      for (const [k, v] of Object.entries(entity.metadata)) {
        if (priorityKeys.includes(Number(k)) || v == null) continue;
        if (typeof v === "string") {
          addText(v);
        } else if (typeof v === "object" && (v.type === "compound" || v.type === "string" || v.text !== undefined || v.extra !== undefined || v.json !== undefined)) {
          addText(v);
        }
      }
    }

    return parts.filter(Boolean).join(" | ");
  }

  laNguoiChoiThat(entity) {
    if (!entity || entity.type !== "player") return false;
    if (this.bot && this.bot.entity && entity.id === this.bot.entity.id) return true;
    if (this.bot && entity.username && entity.username === this.bot.username) return true;

    const uname = String(entity.username || "");
    // Citizens / MythicMobs NPC thường có UUID version 2 (xxxxxxxx-xxxx-2xxx-...) hoặc tên chứa [, §, CIT-
    if (entity.uuid && /^[0-9a-f]{8}-[0-9a-f]{4}-2[0-9a-f]{3}-/i.test(String(entity.uuid))) {
      return false;
    }
    if (uname.includes("[") || uname.includes("§") || uname.startsWith("CIT-")) {
      return false;
    }
    if (this.bot && this.bot.players && uname && this.bot.players[uname]) {
      return true;
    }
    return false;
  }

  laQuaiDanhDuoc(entity, choPhepPlayerNpc = true) {
    if (!entity || !entity.position || entity.isValid === false) return false;
    if (!this.bot || !this.bot.entity || entity.id === this.bot.entity.id) return false;

    const entityName = (entity.name || "").toLowerCase();
    if (ENTITY_KHONG_DANH.has(entityName)) return false;

    if (entity.type === "player") {
      if (!choPhepPlayerNpc) return false;
      if (this.laNguoiChoiThat(entity)) return false;
      return true;
    }

    // Hỗ trợ cả ModelEngine / MythicMobs dùng entity 'interaction' hoặc các loại mob chuẩn
    if (entityName === "interaction") return true;

    const validTypes = new Set([
      "mob", "hostile", "animal", "passive", "water_creature",
      "ambient", "living", "npc", "player"
    ]);
    if (validTypes.has(entity.type)) return true;

    const kind = String(entity.kind || "").toLowerCase();
    if (kind.includes("mob") || kind.includes("hostile") || kind.includes("animal") || kind.includes("npc")) {
      return true;
    }

    return false;
  }

  khoangCachToiMob(entity) {
    if (!this.bot || !this.bot.entity || !entity || !entity.position) return Infinity;
    const botPos = this.bot.entity.position;
    const feetDist = entity.position.distanceTo(botPos);
    const eyePos = botPos.offset(0, 1.62, 0);
    const aimH = typeof entity.height === "number" && entity.height > 0 ? entity.height * 0.6 : 0.9;
    const bodyPos = entity.position.offset(0, aimH, 0);
    const eyeDist = bodyPos.distanceTo(eyePos);
    return Math.min(feetDist, eyeDist);
  }

  khopTagQuai(fullName) {
    const combatCfg = this.getConfig().combat;
    const rawTag = String(combatCfg.targetTag ?? "").trim();
    // Nếu người dùng để trống tag -> đánh mọi quái trong tầm
    if (!rawTag) return true;
    if (!fullName) return false;

    const upperName = fullName.toUpperCase();
    const tags = rawTag.split(",").map(t => t.trim().toUpperCase()).filter(Boolean);
    return tags.some(tag => {
      if (upperName.includes(tag)) return true;
      // Hỗ trợ khớp linh hoạt nếu tag viết là [HALLOWEEN] nhưng server hiển thị không có dấu [] hoặc ngược lại
      const stripped = tag.replace(/^\[|\]$/g, "").trim();
      if (stripped && stripped !== tag && upperName.includes(stripped)) return true;
      return false;
    });
  }

  layTenItem(item) {
    if (!item) return "";
    const parts = [];
    const add = (v) => {
      const t = trichXuatTextTuChat(v);
      if (t && !parts.includes(t)) parts.push(t);
    };
    if (item.customName) add(item.customName);
    if (item.nbt && item.nbt.value && item.nbt.value.display && item.nbt.value.display.value && item.nbt.value.display.value.Name) {
      add(item.nbt.value.display.value.Name);
    }
    if (Array.isArray(item.components)) {
      for (const c of item.components) {
        if (c && (c.type === "custom_name" || c.type === "item_name" || c.name === "custom_name" || c.name === "item_name")) {
          add(c.data !== undefined ? c.data : c.value);
        }
      }
    }
    if (item.componentMap && typeof item.componentMap.get === "function") {
      for (const key of ["custom_name", "item_name"]) {
        const c = item.componentMap.get(key);
        if (c) add(c.data !== undefined ? c.data : c);
      }
    }
    if (item.displayName) add(item.displayName);
    if (item.name) add(item.name);
    return parts.filter(Boolean).join(" | ");
  }

  laVuKhiDanhQuai(item) {
    if (!item || !item.name) return false;
    const name = item.name.toLowerCase();
    if (name.endsWith("_sword") || name === "mace" || name === "trident") return true;

    const fullName = this.layTenItem(item).toLowerCase();
    const combatCfg = this.getConfig().combat || {};
    const customKw = String(combatCfg.weaponKeyword || "")
      .split(",")
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);

    if (customKw.length > 0 && customKw.some(kw => fullName.includes(kw) || name.includes(kw))) {
      return true;
    }

    // Nhận diện kiếm/vũ khí custom theo tên hiển thị (resource pack / MMOItems)
    const defaultKeywords = ["sword", "kiếm", "kiem", "blade", "katana", "scythe", "lưỡi hái", "luoi hai", "đao", "trượng"];
    if (defaultKeywords.some(kw => fullName.includes(kw))) {
      // Tránh nhận nhầm cúp/xẻng nếu tên không phải kiếm
      if (!name.endsWith("_pickaxe") && !name.endsWith("_shovel")) return true;
    }

    // Nhận diện vũ khí có enchant đánh quái (Sharpness / Smite / Sweeping / Looting)
    const enchants = Array.isArray(item.enchants) ? item.enchants : [];
    const hasCombatEnch = enchants.some(e => {
      const n = String(e?.name || "").toLowerCase();
      return n.includes("sharpness") || n.includes("smite") || n.includes("sweeping") || n.includes("bane_of_arthropods") || n.includes("fire_aspect");
    });
    if (hasCombatEnch && !name.endsWith("_pickaxe") && !name.endsWith("_shovel")) {
      return true;
    }

    return false;
  }

  diemSucManhKiem(item) {
    const name = (item.name || "").toLowerCase();
    let score = 0;
    if (name === "netherite_sword") score = 10;
    else if (name === "diamond_sword") score = 9;
    else if (name === "iron_sword") score = 8;
    else if (name === "stone_sword") score = 7;
    else if (name === "golden_sword") score = 6.2;
    else if (name === "wooden_sword") score = 6;
    else if (name === "mace" || name === "trident") score = 8.5;
    else score = 5; // Vũ khí custom (MMOItems / resource pack)

    const combatCfg = this.getConfig().combat || {};
    const customKw = String(combatCfg.weaponKeyword || "")
      .split(",")
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
    if (customKw.length > 0) {
      const fullName = this.layTenItem(item).toLowerCase();
      if (customKw.some(kw => fullName.includes(kw) || name.includes(kw))) {
        score += 20; // Ưu tiên tuyệt đối vũ khí khớp từ khóa người dùng đặt
      }
    }

    const enchants = Array.isArray(item.enchants) ? item.enchants : [];
    for (const ench of enchants) {
      if (!ench || !ench.name) continue;
      const n = String(ench.name).toLowerCase();
      const lvl = Number(ench.lvl) || 0;
      if (n.includes("sharpness")) score += lvl * 0.6 + 0.5;
      else if (n.includes("smite")) score += lvl * 0.5;
      else if (n.includes("bane_of_arthropods")) score += lvl * 0.3;
      else if (n.includes("sweeping")) score += lvl * 0.5;
      else if (n.includes("fire_aspect")) score += lvl * 0.4;
      else if (n.includes("looting")) score += lvl * 0.25;
    }
    return score;
  }

  layTatCaItemTuiDo() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) return [];
    const seen = new Set();
    const list = [];
    // Quét trực tiếp cả Hotbar (36..44) và Túi chính (9..35)
    for (let slot = 9; slot <= 44; slot++) {
      const item = this.bot.inventory.slots[slot];
      if (item && !seen.has(slot)) {
        seen.add(slot);
        list.push(item);
      }
    }
    return list;
  }

  logHotbarHienTai() {
    if (!this.bot || !this.bot.inventory || !Array.isArray(this.bot.inventory.slots)) return;
    const summary = [];
    for (let i = 0; i < 9; i++) {
      const item = this.bot.inventory.slots[36 + i];
      if (item) {
        const ten = this.layTenItem(item);
        summary.push(`[${i + 1}] ${item.name}${ten && ten !== item.name ? ` ("${ten.split(" | ")[0]}")` : ""}`);
      }
    }
    this.log(`[COMBAT] Hotbar hiện tại (đang chọn ô ${(this.bot.quickBarSlot ?? 0) + 1}): ${summary.join(", ") || "Trống"}`, "info");
  }

  timKiemTotNhat() {
    if (!this.bot || !this.bot.inventory) return null;

    // 1. Nếu người dùng cấu hình ép ô Hotbar (1-9) -> lấy đúng ô đó luôn
    const combatCfg = this.getConfig().combat || {};
    const forcedSlot = Number(combatCfg.weaponSlot) || 0;
    if (forcedSlot >= 1 && forcedSlot <= 9) {
      const slotItem = this.bot.inventory.slots[36 + (forcedSlot - 1)];
      if (slotItem) return slotItem;
      return { slot: 36 + (forcedSlot - 1), name: `hotbar_slot_${forcedSlot}`, _forcedEmpty: true };
    }

    // 2. Tự động tìm Sword / vũ khí tốt nhất trong cả Hotbar & Túi đồ
    const cfg = this.getConfig().autoTool;
    let swords = this.layTatCaItemTuiDo().filter(item => this.laVuKhiDanhQuai(item));
    if (swords.length === 0) return null;

    if (cfg.avoidLowDurability) {
      const ben = swords.filter(item => this.doBenConLai(item) > cfg.minDurabilityLeft);
      if (ben.length > 0) swords = ben;
    }

    const currentHeldSlot = this.bot.heldItem ? this.bot.heldItem.slot : -1;
    swords.sort((a, b) => {
      const sa = this.diemSucManhKiem(a);
      const sb = this.diemSucManhKiem(b);
      if (sb !== sa) return sb - sa;

      const aHotbar = (a.slot >= 36 && a.slot <= 44) ? 1 : 0;
      const bHotbar = (b.slot >= 36 && b.slot <= 44) ? 1 : 0;
      if (bHotbar !== aHotbar) return bHotbar - aHotbar;

      const aHeld = a.slot === currentHeldSlot ? 1 : 0;
      const bHeld = b.slot === currentHeldSlot ? 1 : 0;
      if (bHeld !== aHeld) return bHeld - aHeld;

      return this.doBenConLai(b) - this.doBenConLai(a);
    });

    return swords[0];
  }

  async doiSangKiem(forceLog = false) {
    if (!this.bot || !this.bot.entity || this.shuttingDown) return false;
    if (this.manualWindowBusy) return false;
    if (this.bot.currentWindow && !this.waitingForWarpMenu) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
    }

    const bestSword = this.timKiemTotNhat();
    if (!bestSword) {
      if (forceLog) {
        this.log("[COMBAT] Không tìm thấy vũ khí Sword trong túi đồ! Hãy kiểm tra danh sách Hotbar bên dưới hoặc chỉnh ô Hotbar vũ khí trong Cài đặt.", "warn");
        this.logHotbarHienTai();
      }
      return false;
    }

    try {
      if (bestSword.slot >= 36 && bestSword.slot <= 44) {
        const quickBarSlot = bestSword.slot - 36;
        const alreadySameSlot = this.bot.quickBarSlot === quickBarSlot && this.bot.heldItem && this.bot.heldItem.slot === bestSword.slot;

        // Luôn gửi gói held_item_slot khi forceLog để chống lệch đồng bộ slot sau khi chuyển cụm / warp
        if (!alreadySameSlot || forceLog) {
          this.bot.quickBarSlot = quickBarSlot;
          try {
            this.bot._client.write("held_item_slot", { slotId: quickBarSlot });
          } catch (e) {
            this.bot.setQuickBarSlot(quickBarSlot);
          }
          try { this.bot.updateHeldItem(); } catch (e) {}
          const tenDep = bestSword._forcedEmpty ? `Ô Hotbar ${quickBarSlot + 1}` : `${bestSword.name} (hotbar ${quickBarSlot + 1})`;
          this.log(`[COMBAT] Đã đổi sang vũ khí: ${tenDep}`, "success");
          this.emitState();
        }
        return true;
      } else {
        await this.bot.equip(bestSword, "hand");
        this.log(`[COMBAT] Đã lấy vũ khí từ túi: ${bestSword.name}`, "success");
        this.emitState();
        return true;
      }
    } catch (e) {
      this.log(`[COMBAT] Lỗi khi đổi sang vũ khí: ${e.message}`, "warn");
      return false;
    }
  }

  timTatCaQuaiTheoTag(maxRange) {
    if (!this.bot || !this.bot.entity || !this.bot.entities) return [];

    const combatCfg = this.getConfig().combat;
    const rawTag = String(combatCfg.targetTag ?? "").trim();
    const allEntities = Object.values(this.bot.entities).filter(e => e && e.position && e.isValid !== false);

    // Nếu không nhập tag -> trả về tất cả quái hợp lệ trong tầm
    if (!rawTag) {
      return allEntities.filter(e => this.laQuaiDanhDuoc(e, true) && this.khoangCachToiMob(e) <= maxRange);
    }

    const matchedMobById = new Map();
    const holograms = [];

    for (const entity of allEntities) {
      const fullName = this.layTenDayDuEntity(entity);
      if (!this.khopTagQuai(fullName)) continue;

      const entityName = (entity.name || "").toLowerCase();
      if (ENTITY_HOLOGRAM.has(entityName)) {
        holograms.push(entity);
      } else if (this.laQuaiDanhDuoc(entity, true)) {
        if (this.khoangCachToiMob(entity) <= maxRange) {
          matchedMobById.set(entity.id, entity);
        }
      }
    }

    // Ghép hologram (ArmorStand / TextDisplay) với con quái ngay bên dưới (kể cả NPC player giả quái, vẫn tránh người chơi thật)
    for (const holo of holograms) {
      let closestMob = null;
      let closestScore = Infinity;

      for (const mob of allEntities) {
        if (!this.laQuaiDanhDuoc(mob, true)) continue;
        const dx = mob.position.x - holo.position.x;
        const dz = mob.position.z - holo.position.z;
        const horizDist = Math.sqrt(dx * dx + dz * dz);
        const dy = holo.position.y - mob.position.y;

        if (horizDist <= 1.8 && dy >= -0.6 && dy <= 4.5) {
          const distBot = this.khoangCachToiMob(mob);
          if (distBot <= maxRange) {
            const score = horizDist + Math.abs(dy - 1.8) * 0.25;
            if (score < closestScore) {
              closestScore = score;
              closestMob = mob;
            }
          }
        }
      }

      if (closestMob) {
        matchedMobById.set(closestMob.id, closestMob);
      }
    }

    return Array.from(matchedMobById.values());
  }

  scanNearbyEntities(radius = 12) {
    if (!this.bot || !this.bot.entity || !this.bot.entities) return [];
    const list = [];
    for (const e of Object.values(this.bot.entities)) {
      if (!e || !e.position || e.id === this.bot.entity.id) continue;
      const dist = this.khoangCachToiMob(e);
      if (dist > radius) continue;
      const entityName = (e.name || "").toLowerCase();
      if (ENTITY_KHONG_DANH.has(entityName) && !ENTITY_HOLOGRAM.has(entityName)) continue;

      const fullName = this.layTenDayDuEntity(e);
      const isHolo = ENTITY_HOLOGRAM.has(entityName);
      const attackable = this.laQuaiDanhDuoc(e, true);
      if (!isHolo && !attackable) continue;

      list.push({
        id: e.id,
        name: e.name || e.type,
        type: e.type,
        isHolo,
        attackable,
        fullName: fullName || "(không tên)",
        matched: this.khopTagQuai(fullName),
        dist: Number(dist.toFixed(2))
      });
    }
    list.sort((a, b) => a.dist - b.dist);

    const summary = list.slice(0, 8)
      .map(x => `${x.isHolo ? "[HOLO]" : "[MOB]"}${x.name}(${x.type}, ${x.dist}m): "${x.fullName}"${x.matched ? " ✓KHỚP" : ""}`)
      .join(" | ");
    this.log(`[SCAN ${radius}m] Tìm thấy ${list.length} thực thể: ${summary || "Không có quái/hologram nào gần đây."}`, "info");
    return list;
  }

  _chonMucTieuTamCumQuai(targets, sweepRadius = 3.5) {
    if (!Array.isArray(targets) || targets.length <= 1) return targets[0] || null;
    const rad = Math.max(1.5, Number(sweepRadius) || 3.5);
    let best = targets[0];
    let bestScore = -Infinity;

    for (const cand of targets) {
      if (!cand || !cand.position) continue;
      let neighbors = 0;
      for (const other of targets) {
        if (!other || !other.position || other.id === cand.id) continue;
        if (cand.position.distanceTo(other.position) <= rad) {
          neighbors++;
        }
      }
      const dist = this.khoangCachToiMob(cand);
      const lastHit = this.lanDanhCuoiTheoEntity.get(cand.id) || 0;
      const ageBonus = Math.min(2, (Date.now() - lastHit) / 2000);
      // Ưu tiên mạnh mục tiêu có nhiều quái đứng xung quanh nhất để mỗi nhát chém lan trúng nhiều mục tiêu nhất!
      const score = neighbors * 10 + ageBonus - dist * 0.6;
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  async thucHienNhipKillAura() {
    if (!this.combatActive || !this.bot || !this.bot.entity || this.shuttingDown) return;
    if (this.dangTanCong || this.manualWindowBusy) return;

    // Nếu cửa sổ /warps cũ chưa đóng hẳn thì tự đóng để không chặn Kill Aura
    if (this.bot.currentWindow && !this.waitingForWarpMenu) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
      return;
    }

    const cfg = this.getConfig().combat;
    const sweepEnabled = cfg.sweepAttack !== false;
    const sweepCooldownMs = Math.max(200, Number(cfg.sweepCooldownMs) || 625);

    // Chế độ Đánh lan (Sweeping Edge): đợi hồi đủ thanh kiếm (mặc định 625ms) để phát chém nổ hiệu ứng đánh lan AoE chuẩn Minecraft!
    if (sweepEnabled && this.lastCombatHitAt > 0 && Date.now() - this.lastCombatHitAt < sweepCooldownMs) {
      return;
    }

    this.dangTanCong = true;
    try {
      const forcedSlot = Number(cfg.weaponSlot) || 0;
      const needSwitch = forcedSlot >= 1 && forcedSlot <= 9
        ? this.bot.quickBarSlot !== (forcedSlot - 1)
        : (!this.bot.heldItem || !this.laVuKhiDanhQuai(this.bot.heldItem));

      if (needSwitch) {
        await this.doiSangKiem(false);
      }

      const targetsInRange = this.timTatCaQuaiTheoTag(cfg.attackRange);

      if (targetsInRange.length === 0) {
        // Tự động ghi log chẩn đoán nếu quá 15s không đánh được con nào
        const now = Date.now();
        if (now - this.lastCombatHitAt > 15000 && now - this.lastCombatDiagLogAt > 20000) {
          this.lastCombatDiagLogAt = now;
          this.scanNearbyEntities(Math.max(10, cfg.attackRange + 4));
        }

        if (cfg.chaseMobs && !this.dangQuayVeViTri) {
          this.setLowCpuMode(false);
          this.ensurePathfinderLoaded(this.bot);
          const nearby = this.timTatCaQuaiTheoTag(cfg.chaseRange);
          if (nearby.length > 0) {
            const chaseTarget = sweepEnabled && cfg.sweepClusterCenter !== false
              ? this._chonMucTieuTamCumQuai(nearby, cfg.sweepRadius || 3.5)
              : nearby.sort((a, b) => this.khoangCachToiMob(a) - this.khoangCachToiMob(b))[0];
            const p = chaseTarget.position;
            try {
              if (this.bot.pathfinder) {
                const { goals } = getPathfinderMod();
                this.bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, Math.max(1.8, cfg.attackRange - 1.2)));
              }
            } catch (e) {}
          }
        }
        return;
      }

      for (const id of this.lanDanhCuoiTheoEntity.keys()) {
        if (!this.bot.entities[id]) this.lanDanhCuoiTheoEntity.delete(id);
      }

      const sweepRadius = Math.max(1.5, Number(cfg.sweepRadius) || 3.5);
      let batchTargets = [];

      if (sweepEnabled) {
        // Tư thế chuẩn để Minecraft kích hoạt Sweeping Edge (Đánh lan kiếm): KHÔNG chạy nước rút (sprint=false) và KHÔNG nhảy
        try {
          this.bot.setControlState("sprint", false);
          this.bot.setControlState("jump", false);
        } catch (e) {}

        // 1. Chọn mục tiêu nằm ở TÂM CỤM đông quái nhất để nhát chém Sweeping Edge quét rộng tối đa
        const primary = cfg.sweepClusterCenter !== false
          ? this._chonMucTieuTamCumQuai(targetsInRange, sweepRadius)
          : targetsInRange.sort((a, b) => this.khoangCachToiMob(a) - this.khoangCachToiMob(b))[0];

        if (primary) {
          batchTargets.push(primary);
          // 2. Nếu bật thêm Đa mục tiêu: quét lan bồi thêm các mục tiêu khác trong cụm/tầm đánh để dọn sạch cả đàn quái!
          if (cfg.multiTarget) {
            const others = targetsInRange
              .filter(e => e.id !== primary.id && primary.position && e.position && primary.position.distanceTo(e.position) <= Math.max(sweepRadius, cfg.attackRange))
              .sort((a, b) => {
                const ta = this.lanDanhCuoiTheoEntity.get(a.id) || 0;
                const tb = this.lanDanhCuoiTheoEntity.get(b.id) || 0;
                if (ta !== tb) return ta - tb;
                return a.position.distanceTo(primary.position) - b.position.distanceTo(primary.position);
              });
            const maxPerHit = Number(cfg.maxTargetsPerHit);
            const extraLimit = maxPerHit > 0 ? Math.max(0, maxPerHit - 1) : others.length;
            batchTargets.push(...others.slice(0, extraLimit));
          }
        }
      } else {
        if (cfg.multiTarget) {
          targetsInRange.sort((a, b) => {
            const ta = this.lanDanhCuoiTheoEntity.get(a.id) || 0;
            const tb = this.lanDanhCuoiTheoEntity.get(b.id) || 0;
            if (ta !== tb) return ta - tb;
            return this.khoangCachToiMob(a) - this.khoangCachToiMob(b);
          });
        } else {
          targetsInRange.sort((a, b) => this.khoangCachToiMob(a) - this.khoangCachToiMob(b));
        }

        // Đánh đa mục tiêu (nhiều con cùng lúc trong 1 nhịp) hoặc đơn mục tiêu
        const maxPerHit = Number(cfg.maxTargetsPerHit);
        batchTargets = cfg.multiTarget
          ? (maxPerHit > 0 ? targetsInRange.slice(0, maxPerHit) : targetsInRange)
          : [targetsInRange[0]];
      }

      const subDelay = Math.max(0, Number(cfg.multiHitDelayMs) || 0);

      for (let i = 0; i < batchTargets.length; i++) {
        const target = batchTargets[i];
        if (!target || target.isValid === false) continue;
        if (!this.combatActive || !this.bot || !this.bot.entity || this.shuttingDown) break;
        if (this.khoangCachToiMob(target) > cfg.attackRange + 0.6) continue;

        if (cfg.lookAtTarget) {
          const aimHeight = typeof target.height === "number" && target.height > 0 ? target.height * 0.65 : 1.0;
          try {
            await this.bot.lookAt(target.position.offset(0, aimHeight, 0), true);
          } catch (e) {}
        }

        if (!this.bot || !this.bot.entity || this.shuttingDown || target.isValid === false) break;
        if (this.khoangCachToiMob(target) > cfg.attackRange + 0.6) continue;

        try {
          this.bot.attack(target);
          this.attackCount++;
          this.lastCombatHitAt = Date.now();
          this.lanDanhCuoiTheoEntity.set(target.id, this.lastCombatHitAt);
        } catch (e) {}

        if (subDelay > 0 && i < batchTargets.length - 1) {
          await this.sleep(subDelay);
        }
      }
    } finally {
      this.dangTanCong = false;
    }
  }

  async batCheDoDanhQuai(token) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;
    this.stopAutoTool();
    this.stopKillAura();

    if (this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
      await this.sleep(150);
    }

    this.logHotbarHienTai();
    await this.doiSangKiem(true);
    await this.sleep(200);
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;

    const combatCfg = this.getConfig().combat;
    this.combatActive = true;
    this.thoiGianBatDauCombat = Date.now();
    this.lastCombatHitAt = Date.now();
    this.lastCombatDiagLogAt = 0;

    const tickMs = combatCfg.sweepAttack !== false
      ? Math.min(150, Math.max(80, Number(combatCfg.attackIntervalMs) || 150))
      : (Number(combatCfg.attackIntervalMs) || 500);

    this.killAuraInterval = setInterval(() => {
      this.thucHienNhipKillAura().catch(() => {});
    }, tickMs);

    const sweepTag = combatCfg.sweepAttack !== false
      ? ` + ĐÁNH LAN AoE (r=${combatCfg.sweepRadius || 3.5}m, hồi ${combatCfg.sweepCooldownMs || 625}ms)`
      : "";
    const modeDesc = (combatCfg.multiTarget
      ? `ĐA MỤC TIÊU (${Number(combatCfg.maxTargetsPerHit) > 0 ? combatCfg.maxTargetsPerHit + " con/nhịp" : "tất cả trong tầm"})`
      : "ĐƠN MỤC TIÊU") + sweepTag;
    this.setStatus("combat", `Farm quái${combatCfg.sweepAttack !== false ? " (Đánh lan)" : ""} ${combatCfg.targetTag || ""}`.trim());
    this.log(`[COMBAT] Đã bật Kill Aura ${modeDesc} đánh quái tag ${combatCfg.targetTag || "(Mọi quái)"} (tầm ${combatCfg.attackRange}m).`, "success");
    // Khi farm quái đứng yên tại chỗ (không đuổi quái) -> bật Low-CPU để giảm mạnh CPU & hạ ping!
    if (!combatCfg.chaseMobs) {
      this.setLowCpuMode(true, "Farm quái đứng yên");
    }
    // Quét thử ngay lần đầu để người dùng thấy rõ các quái xung quanh
    this.scanNearbyEntities(Math.max(10, combatCfg.attackRange + 4));
  }

  // ==================== DI CHUYỂN & ĐIỀU HƯỚNG ====================
  coBlockCanNhay() {
    if (!this.bot || !this.bot.entity || !this.bot.world) return false;
    // Dùng luôn Auto-Jump chuẩn Minecraft (isCollidedHorizontally), không quét block khi đang đi thoáng; không nhảy đâm vào tường >= 2 khối
    if (!this.bot.entity.isCollidedHorizontally) return false;
    if (this.navigator && typeof this.navigator._laTuongCaoTu2KhoiTruocMat === "function") {
      return !this.navigator._laTuongCaoTu2KhoiTruocMat(this.bot);
    }
    return true;
  }

  /**
   * Nhận diện bot ĐÃ VÀO ĐÚNG CỤM BOX MINING (dựa trên Scoreboard thật docScoreboardLines() & tọa độ cụm).
   */
  isInBoxMining(targetBot = this.bot) {
    if (!targetBot || !targetBot.entity) return false;
    const sbText = this.docScoreboardLines().join(" ").toLowerCase();
    if (sbText.includes("box mining") || sbText.includes("overclocks") || sbText.includes("singularities") || sbText.includes("tokens:")) {
      return true;
    }
    if (sbText.includes("luckyvn network")) {
      return false;
    }
    const p = targetBot.entity.position;
    if (!p) return false;
    // Loại trừ vùng sảnh chính Hub (3000..3350, 2600..3050)
    if (p.x > 2900 && p.x < 3350 && p.z > 2600 && p.z < 3050) {
      return false;
    }
    // Cụm Box Mining có sảnh/đảo quanh gốc (-1200..1200) hoặc khu AFK (x>4500, z>4500)
    return (Math.abs(p.x) < 1200 && Math.abs(p.z) < 1200) || (p.x > 4500 && p.z > 4500);
  }

  /**
   * Nhận diện bot đang ở Sảnh chính LuckyVN (Hub - LUCKYVN NETWORK, quanh 3125 / 143 / 2800) thay vì cụm Box Mining.
   */
  isInMainHub(targetBot = this.bot) {
    if (!targetBot || !targetBot.entity) return false;
    const sbText = this.docScoreboardLines().join(" ").toLowerCase();
    if (sbText.includes("box mining") || sbText.includes("overclocks") || sbText.includes("singularities") || sbText.includes("tokens:")) {
      return false;
    }
    if (sbText.includes("luckyvn network")) {
      return true;
    }
    const p = targetBot.entity.position;
    // Tọa độ sảnh chính Hub LuckyVN nằm quanh X: 2900..3350, Z: 2600..3050
    if (p && p.x > 2900 && p.x < 3350 && p.z > 2600 && p.z < 3050) {
      return true;
    }
    return false;
  }

  /**
   * Đưa bot đi thẳng tới cửa dịch chuyển khu AFK (0.3, 200, 17.3)
   * và chờ dịch chuyển ổn định sang khu AFK (X>4500, Z>4500) rồi mới đi tiếp.
   */
  async buocVaoCongAfk(token = this.runToken, isCancelledFn = () => false, logTag = "AFK") {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || isCancelledFn()) return false;
    const mapCfg = this.getMapConfig();
    const rawPortal = mapCfg.portalPosition;
    // Giữ chính xác tọa độ thập phân (0.3, 200, 17.3); tự nâng cấp cấu hình cũ (0, 200, 18) sang (0.3, 200, 17.3)
    const isLegacyPortal = !rawPortal || (rawPortal.x === 0 && rawPortal.y === 200 && rawPortal.z === 18);
    const portalX = isLegacyPortal ? 0.3 : Number(rawPortal.x);
    const portalY = isLegacyPortal ? 200 : Number(rawPortal.y);
    const portalZ = isLegacyPortal ? 17.3 : Number(rawPortal.z);

    const daTrongKhuAfk = () => {
      if (!this.bot || !this.bot.entity) return false;
      const p = this.bot.entity.position;
      return p.x > 4500 && p.z > 4500;
    };

    if (daTrongKhuAfk()) return true;

    const autoSprint = this.getSettings()?.navigation?.autoSprint !== false;

    for (let attempt = 1; attempt <= 4 && !daTrongKhuAfk(); attempt++) {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || isCancelledFn()) return false;

      // Nếu đang ở quá xa sảnh Box Mining (> 80m) -> /spawn về sảnh trước
      const pCheck = this.bot.entity.position;
      if (Math.hypot(pCheck.x - portalX, pCheck.z - portalZ) > 80) {
        this.log(`[${logTag}] Đang ở xa sảnh spawn, gửi /spawn để về sảnh trước...`);
        const startP = pCheck.clone();
        this.bot.chat("/spawn");
        await this.waitForTeleportOrChunk(this.bot, startP, {
          token,
          minWaitMs: 1000,
          settleMs: 1200,
          maxMs: 7000,
          isCancelled: isCancelledFn
        });
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || isCancelledFn()) return false;
        if (daTrongKhuAfk()) break;
      }

      this.setStatus("moving", `Đang đi tới cửa AFK (${portalX}, ${portalY}, ${portalZ})`);
      this.log(`[${logTag}] Đi thẳng tới cửa dịch chuyển (${portalX}, ${portalY}, ${portalZ}) (lần ${attempt}/4)...`);

      // Đi thẳng 1 mạch tới đúng tọa độ cửa dịch chuyển (0.3, 200, 17.3)
      const pBeforeWalk = this.bot.entity.position;
      const initDist = Math.hypot(portalX - pBeforeWalk.x, portalZ - pBeforeWalk.z);
      let sprintOn = false;
      let sprintOff = false;
      if (autoSprint && initDist > 4.0) {
        this.bot.setControlState("sprint", true);
        sprintOn = true;
      }
      this.bot.setControlState("jump", false);
      this.bot.setControlState("sneak", false);
      this.bot.setControlState("left", false);
      this.bot.setControlState("right", false);
      this.bot.setControlState("back", false);

      const walkDeadline = Date.now() + 9000;
      let bestDist = Infinity;
      let pushedBack = false;
      let reachedPortalAt = 0;

      while (!daTrongKhuAfk() && Date.now() < walkDeadline && this.bot && this.bot.entity && this.isTokenValid(token) && !isCancelledFn()) {
        const p = this.bot.entity.position;
        const dx = portalX - p.x;
        const dz = portalZ - p.z;
        const kc = Math.hypot(dx, dz);

        if (kc < bestDist) bestDist = kc;
        if (sprintOn && !sprintOff && kc <= 2.4) {
          this.bot.setControlState("sprint", false);
          sprintOff = true;
        }

        // Nếu bị cổng đẩy bật ngược lại rõ rệt -> thoát vòng để vào lại ngay
        if (kc - bestDist > 1.8 && bestDist < 2.5) {
          pushedBack = true;
          break;
        }

        if (kc <= 0.45) {
          if (!reachedPortalAt) reachedPortalAt = Date.now();
          this.bot.setControlState("forward", kc > 0.15);
          if (Date.now() - reachedPortalAt > 2600) break;
        } else {
          const desiredYaw = Math.atan2(-dx, -dz);
          let diffYaw = desiredYaw - this.bot.entity.yaw;
          while (diffYaw > Math.PI) diffYaw -= Math.PI * 2;
          while (diffYaw < -Math.PI) diffYaw += Math.PI * 2;
          if (Math.abs(diffYaw) > 0.04) {
            const stepYaw = this.bot.entity.yaw + Math.max(-0.28, Math.min(0.28, diffYaw));
            try { await this.bot.look(stepYaw, 0, true); } catch (e) {}
          }
          this.bot.setControlState("forward", true);
        }

        await this.sleep(55);
      }

      if (this.bot) {
        try { this.bot.setControlState("sprint", false); } catch (e) {}
        this.bot.clearControlStates();
      }
      if (daTrongKhuAfk()) break;
      await this.sleep(pushedBack ? 400 : 350);
    }

    // Chờ dịch chuyển vào khu AFK ổn định hoàn toàn + tải xong chunk dưới chân trước khi đi tiếp tới (5024, 49, 5000)!
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || isCancelledFn()) return false;
    if (daTrongKhuAfk()) {
      this.bot.clearControlStates();
      await this.sleep(1100);
      const waitChunkEnd = Date.now() + 3000;
      while (Date.now() < waitChunkEnd && this.bot && this.bot.entity && this.isTokenValid(token) && !isCancelledFn()) {
        const p = this.bot.entity.position;
        const fl = this.bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y - 0.5), Math.floor(p.z)));
        if (fl) break;
        await this.sleep(100);
      }
      return true;
    }
    return false;
  }

  async diVaoKhuAfk(token = this.runToken) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;
    if (this.isInMainHub(this.bot)) {
      this.log("[AFK] Đang ở sảnh chính Hub, chưa vào Box Mining — quay lại vào cụm trước!", "warn");
      return false;
    }
    this.setLowCpuMode(false);
    const mapCfg = this.getMapConfig();
    const afkPos = mapCfg.minePosition || { x: 5024, y: 49, z: 5000 };

    // Bước 1: Đi thẳng hướng South tới cửa dịch chuyển (0.3, 200, 17.3) & chờ vào khu AFK ổn định
    const enteredAfk = await this.buocVaoCongAfk(token, () => this.craftState.active, "AFK");
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;
    if (!enteredAfk) {
      this.log(`[AFK] Chưa vào được khu AFK (hiện tại: ${this.bot.entity.position.x.toFixed(1)}, ${this.bot.entity.position.y.toFixed(1)}, ${this.bot.entity.position.z.toFixed(1)}). Sẽ thử lại...`, "warn");
      return false;
    }

    const pAfter = this.bot.entity.position;
    this.log(`[AFK] Đã vào khu AFK tại (${pAfter.x.toFixed(1)}, ${pAfter.y.toFixed(1)}, ${pAfter.z.toFixed(1)}). Đi thẳng tới (${afkPos.x}, ${afkPos.y}, ${afkPos.z})...`, "success");

    // Bước 2: Đi thẳng đến tọa độ AFK cuối cùng (5024, 49, 5000) và đứng im
    this.setStatus("moving", `Đang đi tới điểm AFK (${afkPos.x}, ${afkPos.y}, ${afkPos.z})`);
    await this._diChuyenToiToaDoCuThe(afkPos.x, afkPos.y, afkPos.z, token, () => this.craftState.active, {
      logTag: "AFK",
      allowWater: true,
      alignMs: 9000
    });
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;

    this.bot.clearControlStates();
    try { this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}

    this.afkActive = true;
    this.bootPhase = "ready";
    this.thoiGianBatDauAfk = Date.now();
    this.startAntiAfk();
    this.startAfkGiftTimer();
    this.setLowCpuMode(true, "Đứng AFK");

    const fp = this.bot.entity.position;
    const kcCuoi = Math.hypot(fp.x - (afkPos.x + 0.5), fp.z - (afkPos.z + 0.5));
    this.setStatus("mining", `Đang AFK (${afkPos.x}, ${afkPos.y}, ${afkPos.z})`);
    this.log(`[AFK] Đã đứng im AFK tại (${fp.x.toFixed(2)}, ${fp.y.toFixed(2)}, ${fp.z.toFixed(2)}) | Lệch XZ: ${kcCuoi.toFixed(2)}m!`, kcCuoi <= 1.2 ? "success" : "warn");

    // Tự động check /ascension & /mastery tuần tự sau khi vào cụm và đứng ổn định
    this._schedulePostEntryChecks(token, null, 4500);
    return true;
  }

  async vaoDao(token = this.runToken, opts = {}) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dangThucThiVaoDao) return;
    this.setLowCpuMode(false);
    const myNavSeq = this.navAbortSeq;
    const skipLobby = Boolean(opts && opts.skipLobby);
    if (!opts || !opts._isRetry) {
      this.warpRetryCount = 0;
    }
    this.dangThucThiVaoDao = true;
    this.warpSelected = false;
    this.waitingForWarpMenu = false;
    this.autoclickSent = false;
    this.afkActive = false;
    this.stopAfkGiftTimer();
    this.stopAutoTool();
    this.stopKillAura();
    this.thoiGianAutoclickCuoi = Date.now();

    const cfg = this.getConfig();
    const mapCfg = this.getMapConfig();
    this.setStatus("warping", `Đang vào ${mapCfg.name}`);
    this.log(`[MAP MODE] Đang chạy chế độ: ${mapCfg.name.toUpperCase()}`);

    try {
      // ==================== BƯỚC 2/3: VÀO CỤM /BOXMINING & XÁC MINH ĐÃ VÀO ĐÚNG CỤM TRƯỚC KHI LÀM BẤT KỲ VIỆC GÌ KHÁC ====================
      if (!skipLobby || this.isInMainHub(this.bot) || !this.isInBoxMining(this.bot)) {
        this.bootPhase = "entering_boxmining";
        this.setStatus("warping", `Đang vào cụm ${cfg.lobbyCommand}...`);

        for (let hubTry = 1; hubTry <= 5; hubTry++) {
          if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
          if (this.isInBoxMining(this.bot) && !this.isInMainHub(this.bot)) break;

          await this.sleep(hubTry === 1 ? 500 : 2000);
          if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
          if (this.isInBoxMining(this.bot) && !this.isInMainHub(this.bot)) break;

          // Nếu thử lại từ lần 2 mà vẫn ở sảnh chính -> gửi lại /login trước phòng trường hợp login lần đầu chưa ăn
          if (hubTry >= 2 && this.account.auth !== "microsoft" && this.account.password && this.isInMainHub(this.bot)) {
            this.log(`[BƯỚC 2/3] Vẫn ở sảnh chính Hub (lần ${hubTry}/5), gửi lại /login rồi chờ ổn định...`, "warn");
            try { this.bot.chat("/login " + this.account.password); } catch (e) {}
            await this.sleep(1600);
            if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
          }

          const lobbyStartPos = this.bot.entity.position.clone();
          this.bot.chat(cfg.lobbyCommand);
          this.log(`[BƯỚC 2/3] Đang gửi lệnh vào cụm ${cfg.lobbyCommand} (lần ${hubTry}/5) — chờ chuyển cụm xong hoàn toàn...`);

          await this.waitForTeleportOrChunk(this.bot, lobbyStartPos, {
            token,
            navSeq: myNavSeq,
            minDist: 3.0,
            maxMs: 9000,
            minWaitMs: 1400,
            settleMs: 1300
          });
          if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

          // Chờ thêm 900ms để Scoreboard BOX MINING & plugin sảnh tải xong rồi mới kiểm tra
          await this.sleep(900);
          if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
          if (this.isInBoxMining(this.bot) && !this.isInMainHub(this.bot)) break;
        }

        // CHẶN TUYỆT ĐỐI: Nếu vẫn chưa vào được cụm Box Mining -> DỪNG TẠI ĐÂY, KHÔNG đi bộ hay /warps trong sảnh chính Hub!
        if (this.isInMainHub(this.bot) || !this.isInBoxMining(this.bot)) {
          this.log(`[BƯỚC 2/3] Chưa vào được cụm ${cfg.lobbyCommand} sau 5 lần thử — tạm dừng tại sảnh, Watchdog sẽ thử lại sau 12s!`, "warn");
          return;
        }

        this.bootPhase = "in_boxmining";
        this.log(`[BƯỚC 2/3] ✅ Đã vào cụm BOX MINING ổn định! Bắt đầu Bước 3/3 (thiết lập di chuyển/warp)...`, "success");
        await this.sleep(500);
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
      } else {
        this.bootPhase = "in_boxmining";
        await this.sleep(450);
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
      }

      // ==================== BƯỚC 3/3: CHỈ SAU KHI ĐÃ Ở CỤM BOX MINING MỚI WARP / ĐI TỚI TỌA ĐỘ CHỈ ĐỊNH ====================
      if (mapCfg.mode === "afk") {
        await this.diVaoKhuAfk(token);
        return;
      }

      // Đóng mọi cửa sổ cũ (nếu có) trước khi mở /warps để tránh click nhầm GUI cũ!
      if (this.bot.currentWindow) {
        try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
        await this.sleep(450);
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
      }

      // Mở menu /warps tuần tự (chờ tối đa 4.5s mỗi lần, nếu chưa mở mới gửi lại — KHÔNG chạy chồng chéo setTimeout!)
      for (let warpOpenTry = 1; warpOpenTry <= 2; warpOpenTry++) {
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
        if (this.isInMainHub(this.bot)) return;

        this.waitingForWarpMenu = true;
        this.bot.chat(cfg.warpCommand);
        this.log(`[BƯỚC 3/3] Đang mở menu warp: ${cfg.warpCommand}${warpOpenTry > 1 ? ` (thử lại lần ${warpOpenTry}/2)` : ""}...`);

        const waitOpenEnd = Date.now() + 4500;
        while (Date.now() < waitOpenEnd) {
          if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
          if (!this.waitingForWarpMenu || this.warpSelected) return; // windowOpen đã tiếp quản!
          await this.sleep(150);
        }
      }
    } finally {
      if (this.vaoDaoCooldownTimer) clearTimeout(this.vaoDaoCooldownTimer);
      this.vaoDaoCooldownTimer = setTimeout(() => {
        this.dangThucThiVaoDao = false;
      }, skipLobby ? 1200 : 2500);
    }
  }

  async guiAutoclickAnToan(token) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;
    const cfg = this.getConfig();
    const activeBot = this.bot;

    const xuLy = (m) => {
      const s = m.toString().toLowerCase();
      if (s.includes("đã bật") || s.includes("da bat")) {
        this.thoiGianAutoclickCuoi = Date.now();
      }
      if (s.includes("đã tắt") || s.includes("da tat")) {
        setTimeout(() => {
          if (this.bot === activeBot && this.bot.entity && this.isTokenValid(token)) {
            this.bot.chat(cfg.autoclickCommand);
            this.thoiGianAutoclickCuoi = Date.now();
          }
        }, 900);
      }
    };
    activeBot.on("message", xuLy);

    const bd = this.blockDuoiChan();
    if (bd) {
      try { await activeBot.lookAt(bd.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
    } else {
      try { await activeBot.look(activeBot.entity.yaw, -Math.PI / 2, true); } catch (e) {}
    }
    await this.sleep(450);
    if (!this.isTokenValid(token) || this.bot !== activeBot) {
      try { activeBot.removeListener("message", xuLy); } catch (e) {}
      return;
    }

    await this.tuDongDoiDungCu(true);
    await this.sleep(450);
    if (!this.isTokenValid(token) || this.bot !== activeBot) {
      try { activeBot.removeListener("message", xuLy); } catch (e) {}
      return;
    }

    const waitAck = this.waitForChatMatch(activeBot, /đã\s*bật|da\s*bat|autoclick/i, 2400, token);
    activeBot.chat(cfg.autoclickCommand);
    this.log(`Đã gửi ${cfg.autoclickCommand} tại bãi đào.`);
    await waitAck;
    await this.sleep(400);
    try { activeBot.removeListener("message", xuLy); } catch (e) {}

    if (!this.isTokenValid(token) || this.bot !== activeBot) return;
    this.autoclickSent = true;
    this.thoiGianAutoclickCuoi = Date.now();
    this.setStatus("mining", `Đang đào (${this.getMapConfig().name})`);
    this.log("Autoclick đã được kích hoạt.", "success");
    this.setLowCpuMode(true, "Đào /autoclick");
  }

  _exactCoord(v) {
    const n = Number(v);
    return Number.isInteger(n) ? n + 0.5 : n;
  }

  async canChinhChinhXacViTri(tx, ty, tz, token, maxMs = 5500, targetTol = 0.28) {
    this.setLowCpuMode(false);
    const mucX = this._exactCoord(tx);
    const mucZ = this._exactCoord(tz);
    const dichTam = new Vec3(mucX, ty, mucZ);
    const batDau = Date.now();
    const startNavSeq = this.navAbortSeq;
    // Bấm chạy nhanh 1 lần duy nhất nếu ở xa > 1.8m, chỉ nhả 1 lần khi áp sát < 1.2m (không spam bật/tắt!)
    const autoSprint = this.getSettings()?.navigation?.autoSprint !== false;
    let alignSprintOn = false;
    let alignSprintReleased = false;
    if (autoSprint && this.bot && this.bot.entity) {
      const pInit = this.bot.entity.position;
      if (Math.hypot(mucX - pInit.x, mucZ - pInit.z) > 1.8) {
        this.bot.setControlState("sprint", true);
        alignSprintOn = true;
      }
    }

    try {
      while (Date.now() - batDau < maxMs && this.bot && this.bot.entity && this.isTokenValid(token) && this.navAbortSeq === startNavSeq) {
        const pos = this.bot.entity.position;
        const dx = mucX - pos.x;
        const dz = mucZ - pos.z;
        const kcXZ = Math.sqrt(dx * dx + dz * dz);
        const dy = Math.abs(pos.y - ty);

        if (kcXZ <= targetTol && dy <= 0.6) break;

        // Xoay đầu mượt đồng bộ chuẩn physics (không lệch yaw client/server)
        if (kcXZ > 0.12) {
          const desiredYaw = Math.atan2(-(mucX - pos.x), -(mucZ - pos.z));
          let diffYaw = desiredYaw - this.bot.entity.yaw;
          while (diffYaw > Math.PI) diffYaw -= Math.PI * 2;
          while (diffYaw < -Math.PI) diffYaw += Math.PI * 2;
          if (Math.abs(diffYaw) > 0.04) {
            const nextYaw = this.bot.entity.yaw + Math.max(-0.28, Math.min(0.28, diffYaw));
            try { await this.bot.look(nextYaw, 0, true); } catch (e) {}
          }
        }

        this.bot.setControlState("forward", true);
        // Khi gần đích <= 1.25m thì tắt chạy nhanh (1 lần) & bật sneak để bước chậm không bị lố tâm block
        if (alignSprintOn && !alignSprintReleased && kcXZ <= 1.25) {
          this.bot.setControlState("sprint", false);
          alignSprintReleased = true;
        }
        this.bot.setControlState("sneak", kcXZ < 0.95);

        if (this.bot.entity.onGround && this.coBlockCanNhay()) {
          this.bot.setControlState("jump", true);
        } else if (!this.dangNhayTuDong) {
          this.bot.setControlState("jump", false);
        }

        await this.sleep(60);
      }
    } finally {
      if (this.bot) {
        try { this.bot.setControlState("sprint", false); } catch (e) {}
        try { this.bot.clearControlStates(); } catch (e) {}
        try { if (this.bot.entity) this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}
      }
    }
    return dichTam;
  }

  async epGiuaBlock(tx, tz, token) {
    const mucX = this._exactCoord(tx);
    const mucZ = this._exactCoord(tz);
    let lan = 0;
    while (lan < 12 && this.bot && this.bot.entity && this.isTokenValid(token)) {
      const dx = mucX - this.bot.entity.position.x;
      const dz = mucZ - this.bot.entity.position.z;
      const kc = Math.sqrt(dx * dx + dz * dz);
      // Chỉ ép nhẹ khi đã rất gần tâm ô (< 0.6m) để không bị anti-cheat server kéo ngược lại
      if (kc < 0.08 || kc > 0.65) break;
      this.bot.entity.position.x += Math.sign(dx) * Math.min(Math.abs(dx), 0.06);
      this.bot.entity.position.z += Math.sign(dz) * Math.min(Math.abs(dz), 0.06);
      try { this.bot.entity.velocity.set(0, 0, 0); } catch (e) {}
      this.bot.entity.onGround = true;
      await this.sleep(80);
      lan++;
    }
  }

  async diDenViTriDao(token) {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return false;
    const mapCfg = this.getMapConfig();
    const tx = mapCfg.minePosition.x;
    const ty = mapCfg.minePosition.y;
    const tz = mapCfg.minePosition.z;
    const destX = this._exactCoord(tx);
    const destZ = this._exactCoord(tz);
    const tinhKc = () => {
      if (!this.bot || !this.bot.entity) return { kc3D: 999, kcXZ: 999, dy: 999 };
      const p = this.bot.entity.position;
      const dx = p.x - destX;
      const dy = Math.abs(p.y - ty);
      const dz = p.z - destZ;
      return {
        kc3D: Math.sqrt(dx * dx + dy * dy + dz * dz),
        kcXZ: Math.sqrt(dx * dx + dz * dz),
        dy
      };
    };

    this.setStatus("moving", `Đang đi tới (${tx}, ${ty}, ${tz})`);
    this.log(`Khoảng cách đến đích (${mapCfg.name}): ${tinhKc().kc3D.toFixed(1)}m. Bắt đầu di chuyển thông minh...`);

    const waypoints = mapCfg.waypoints || [];
    if (waypoints.length > 0) {
      for (let i = 0; i < waypoints.length; i++) {
        if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;
        const wp = waypoints[i];
        this.log(`Đang đi qua mốc trung gian ${i + 1}/${waypoints.length}...`);
        await this.navigator.navigateTo(wp.x, wp.y, wp.z, token, {
          shouldCancel: () => this.craftState.active,
          logTag: "WAYPOINT",
          tolerance: 1.5,
          alignMs: 2500
        });
      }
    }

    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;
    await this.navigator.navigateTo(tx, ty, tz, token, {
      shouldCancel: () => this.craftState.active,
      logTag: "MOVE",
      tolerance: 0.25,
      alignMs: 6000
    });

    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.craftState.active) return false;
    await this.sleep(250);

    // Ở chế độ mine mới ép nhẹ tâm block (<= 0.6m); chế độ combat giữ vị trí đi bộ thật để tránh anti-cheat kéo lùi
    if (mapCfg.mode !== "combat") {
      await this.epGiuaBlock(tx, tz, token);
      await this.sleep(200);
    }

    const finalPos = this.bot.entity.position;
    const finalDist = tinhKc();
    this.log(`Đã dừng tại tọa độ (${finalPos.x.toFixed(2)}, ${finalPos.y.toFixed(2)}, ${finalPos.z.toFixed(2)}) | Đích (${destX}, ${ty}, ${destZ}) | Lệch XZ: ${finalDist.kcXZ.toFixed(2)}m`, finalDist.kcXZ <= 0.8 ? "success" : "warn");
    return true;
  }

  async quayVeToaDoChiDinhKhongWarp(tx, ty, tz, token, modeLabel = "MINE") {
    if (!this.bot || !this.bot.entity || !this.isTokenValid(token) || this.dangQuayVeViTri) return false;
    this.dangQuayVeViTri = true;
    const isMine = modeLabel === "MINE";
    const isCombat = modeLabel === "COMBAT";
    const destX = this._exactCoord(tx);
    const destZ = this._exactCoord(tz);
    try {
      this.setLowCpuMode(false);
      const p0 = this.bot.entity.position;
      const kc0 = Math.hypot(p0.x - destX, p0.z - destZ);
      const dy0 = Math.abs(p0.y - ty);
      this.log(`[${modeLabel}] Bị lệch vị trí chỉ định (kc=${kc0.toFixed(1)}m) — tự quay về (${tx}, ${ty}, ${tz}) không cần warp lại...`, "info");

      // Nếu lệch gần xung quanh <= 6m cùng độ cao -> đi thẳng mượt về đúng tâm block (không cần pathfinder nặng!)
      if (kc0 <= 6.2 && dy0 <= 1.8) {
        await this.canChinhChinhXacViTri(tx, ty, tz, token, 4500, 0.28);
      }

      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return false;
      const p1 = this.bot.entity.position;
      const kc1 = Math.hypot(p1.x - destX, p1.z - destZ);
      const dy1 = Math.abs(p1.y - ty);

      // Nếu có vật cản chắn đường hoặc lệch xa hơn -> dùng SmartNavigator đi về đúng tọa độ
      if (kc1 > 0.7 || dy1 > 1.2) {
        await this.navigator.navigateTo(tx, ty, tz, token, {
          shouldCancel: () => this.craftState.active || this.dumpState.active || this.missionState.active,
          logTag: modeLabel,
          tolerance: 0.28,
          alignMs: 4500
        });
      }

      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return false;

      if (isMine) {
        await this.epGiuaBlock(tx, tz, token);
        const bd = this.blockDuoiChan();
        if (bd) {
          try { await this.bot.lookAt(bd.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
        } else {
          try { await this.bot.look(this.bot.entity.yaw, -Math.PI / 2, true); } catch (e) {}
        }
        await this.tuDongDoiDungCu(true);
        if (this.autoclickSent) {
          this.setLowCpuMode(true, "Đào /autoclick");
        }
      } else if (isCombat) {
        if (this.combatActive && !this.getConfig().combat.chaseMobs) {
          this.setLowCpuMode(true, "Farm quái đứng yên");
        }
      }

      const pf = this.bot.entity.position;
      const kcf = Math.hypot(pf.x - destX, pf.z - destZ);
      this.log(`[${modeLabel}] ✅ Đã quay về đúng vị trí chỉ định (${tx}, ${ty}, ${tz}) (lệch ${kcf.toFixed(2)}m) không cần warp lại!`, kcf <= 0.9 ? "success" : "info");
      return true;
    } catch (e) {
      return false;
    } finally {
      this.dangQuayVeViTri = false;
    }
  }

  startWatchdog(token) {
    if (this.watchdogInterval) clearInterval(this.watchdogInterval);
    this.watchdogInterval = setInterval(() => {
      if (!this.bot || !this.bot.entity || !this.isTokenValid(token)) return;
      if (this.craftState.active || this.dumpState.active || this.missionState.active || this.dangTuDongCatDo) return;

      const mapCfg = this.getMapConfig();

      // TUYỆT ĐỐI KHÔNG can thiệp khi bot chưa xong Bước 1 (login) hoặc đang chạy Bước 2/3 tuần tự!
      if (!this.loginCompleted || this.bootPhase === "logging_in" || this.dangThucThiVaoDao) return;

      // CHỐNG KẸT SẢNH CHÍNH HUB: nếu đã login xong mà vẫn đang ở sảnh chính LUCKYVN NETWORK -> tự vào lại cụm /boxmining!
      if (this.isInMainHub(this.bot)) {
        const now = Date.now();
        if (!this._lastHubRecoveryAt || now - this._lastHubRecoveryAt >= 12000) {
          this._lastHubRecoveryAt = now;
          this.log("[HUB-WATCHDOG] Phát hiện bot đang kẹt ở sảnh chính Hub — tự động vào lại cụm /boxmining...", "warn");
          this.vaoDao(token, { skipLobby: false, _isRetry: true }).catch(() => {});
        }
        return;
      }

      if (mapCfg.mode === "idle") return;

      if (mapCfg.mode === "afk") {
        // CHỈ đưa bot vào cổng AFK khi ĐÃ VÀO ĐÚNG CỤM BOX MINING (bootPhase === in_boxmining / ready)!
        if (!this.afkActive && (this.bootPhase === "in_boxmining" || this.bootPhase === "ready") && this.isInBoxMining(this.bot) && this.status !== "moving" && this.status !== "warping") {
          const now = Date.now();
          if (!this._lastAfkRetryAt || now - this._lastAfkRetryAt >= 12000) {
            this._lastAfkRetryAt = now;
            this.log("[AFK-WATCHDOG] Bot đã ở Box Mining nhưng chưa vào khu AFK — tự động đi vào cổng AFK...", "warn");
            this.diVaoKhuAfk(token).catch(() => {});
          }
          return;
        }
        if (!this.afkActive || Date.now() - this.thoiGianBatDauAfk < 10000) return;
        const afkPos = mapCfg.minePosition || { x: 5024, y: 49, z: 5000 };
        const adx = this.bot.entity.position.x - (afkPos.x + 0.5);
        const ady = this.bot.entity.position.y - afkPos.y;
        const adz = this.bot.entity.position.z - (afkPos.z + 0.5);
        const akcXZ = Math.sqrt(adx * adx + adz * adz);
        const akc3D = Math.sqrt(adx * adx + ady * ady + adz * adz);

        if (akc3D > 35 && !this.dangThucThiVaoDao) {
          this.log(`[AFK] Bị rời khỏi khu AFK (kc=${akc3D.toFixed(1)}m), đang quay lại khu AFK...`, "warn");
          this.afkActive = false;
          this.stopAfkGiftTimer();
          this.diVaoKhuAfk(token).catch(() => {});
          return;
        }
        if (akcXZ > 2.5 && !this.dangQuayVeViTri) {
          this.dangQuayVeViTri = true;
          this._diChuyenToiToaDoCuThe(afkPos.x, afkPos.y, afkPos.z, token, () => this.craftState.active, { logTag: "AFK", allowWater: true, alignMs: 8000 })
            .catch(() => {})
            .finally(() => { this.dangQuayVeViTri = false; });
        }
        return;
      }

      const combatCfg = this.getConfig().combat;
      const tx = mapCfg.minePosition.x;
      const ty = mapCfg.minePosition.y;
      const tz = mapCfg.minePosition.z;
      const dx = this.bot.entity.position.x - this._exactCoord(tx);
      const dy = this.bot.entity.position.y - ty;
      const dz = this.bot.entity.position.z - this._exactCoord(tz);
      const kcXZ = Math.sqrt(dx * dx + dz * dz);
      const kc3D = Math.sqrt(dx * dx + dy * dy + dz * dz);

      if (mapCfg.mode === "combat") {
        if (!this.combatActive || Date.now() - this.thoiGianBatDauCombat < 6000) return;

        const rewarpLimit = Math.max(18, Number(combatCfg.rewarpDistance) || 18);
        if (kc3D > rewarpLimit) {
          this.log(`[COMBAT] RỜI KHỎI KHU VỰC QUÁ XA (kc=${kc3D.toFixed(1)}m > ${rewarpLimit}m)! Thực hiện warp lại...`, "warn");
          this.stopKillAura();
          this.vaoDao(token).catch(() => {});
          return;
        }

        // Trong phạm vi lệch xung quanh vị trí chỉ định (kể cả ~5 block) -> tự quay về KHÔNG cần warp lại!
        const driftLimit = Math.max(1.0, Number(combatCfg.maxDriftDistance) || 2.5);
        if (kcXZ > driftLimit && !this.dangQuayVeViTri) {
          this.quayVeToaDoChiDinhKhongWarp(tx, ty, tz, token, "COMBAT").catch(() => {});
        }
        return;
      }

      // CHẾ ĐỘ MINE: sau khi đã tới tọa độ chỉ định & bật /autoclick
      if (!this.autoclickSent || Date.now() - this.thoiGianAutoclickCuoi < 6000) return;

      // Chỉ warp lại khi bị văng/dịch chuyển quá xa khỏi đảo (> 18m)
      if (kc3D > 18) {
        this.log(`[MINE] RỜI KHỎI KHU VỰC QUÁ XA (kc=${kc3D.toFixed(1)}m)! Thực hiện warp lại...`, "warn");
        this.autoclickSent = false;
        this.vaoDao(token).catch(() => {});
        return;
      }

      // Bị lệch khỏi tọa độ chỉ định (xung quanh ~5 block hoặc trong phạm vi <= 18m) -> tự đi bộ quay về KHÔNG cần warp lại!
      if ((kcXZ > 1.2 || Math.abs(dy) > 1.2) && !this.dangQuayVeViTri) {
        this.quayVeToaDoChiDinhKhongWarp(tx, ty, tz, token, "MINE").catch(() => {});
      }
    }, process.env.RENDER === "true" ? 5000 : 2500);
  }

  // ==================== PING / LATENCY CHECK (IN-GAME + TCP RTT) ====================
  refreshLivePing() {
    if (!this.bot) return this.pingMs;
    const rawPing = this.bot.player && typeof this.bot.player.ping === "number"
      ? Math.round(this.bot.player.ping)
      : null;
    if (rawPing !== null && rawPing > 0 && rawPing < 30000) {
      this.pingMs = rawPing;
      this.pingSource = "ingame";
      this.pingUpdatedAt = Date.now();
    }
    return this.pingMs;
  }

  async _resolveMinecraftTarget(host, port) {
    const cleanHost = String(host || "").trim();
    const cleanPort = Number(port) || 25565;
    if (!cleanHost || net.isIP(cleanHost) || cleanPort !== 25565) {
      return { host: cleanHost, port: cleanPort };
    }
    const cacheKey = `${cleanHost.toLowerCase()}:${cleanPort}`;
    const cached = SRV_TARGET_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { host: cached.host, port: cached.port };
    }
    return new Promise((resolve) => {
      dns.resolveSrv(`_minecraft._tcp.${cleanHost}`, (err, records) => {
        if (!err && Array.isArray(records) && records.length > 0 && records[0].name) {
          const out = { host: records[0].name, port: Number(records[0].port) || cleanPort };
          SRV_TARGET_CACHE.set(cacheKey, { ...out, expiresAt: Date.now() + 5 * 60 * 1000 });
          return resolve(out);
        }
        const fallback = { host: cleanHost, port: cleanPort };
        SRV_TARGET_CACHE.set(cacheKey, { ...fallback, expiresAt: Date.now() + 60 * 1000 });
        return resolve(fallback);
      });
    });
  }

  async measureTcpPing(timeoutMs = 5000) {
    const cfg = this.getConfig();
    const target = await this._resolveMinecraftTarget(cfg.host, cfg.port);
    const proxyInfo = parseProxyString(this.account.proxy);
    const t0 = Date.now();

    if (proxyInfo) {
      const SocksClient = getSocksClient();
      const info = await SocksClient.createConnection({
        proxy: {
          host: proxyInfo.host,
          port: proxyInfo.port,
          type: 5,
          userId: proxyInfo.userId || undefined,
          password: proxyInfo.password || undefined
        },
        command: "connect",
        destination: { host: target.host, port: target.port },
        timeout: timeoutMs
      });
      const rtt = Math.max(1, Date.now() - t0);
      try { info.socket.destroy(); } catch (e) {}
      return rtt;
    }

    const localIf = getPreferredLocalInterface();
    const openDirectTcp = (useLocalAddr) => new Promise((resolve, reject) => {
      let settled = false;
      const connOpts = { host: target.host, port: target.port, family: 4 };
      if (useLocalAddr && localIf && localIf.ip) connOpts.localAddress = localIf.ip;
      const sock = net.createConnection(connOpts);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { sock.destroy(); } catch (e) {}
        reject(new Error(`Timeout kết nối TCP tới ${target.host}:${target.port} (>${timeoutMs}ms)`));
      }, timeoutMs);

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const rtt = Math.max(1, Date.now() - t0);
        try { sock.destroy(); } catch (e) {}
        resolve(rtt);
      });

      sock.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch (e) {}
        reject(err);
      });
    });

    try {
      return await openDirectTcp(true);
    } catch (err) {
      if (localIf && localIf.ip) {
        return openDirectTcp(false);
      }
      throw err;
    }
  }

  async checkPing(silent = false) {
    const cfg = this.getConfig();
    const ingamePing = (this.bot && this.bot.player && typeof this.bot.player.ping === "number" && this.bot.player.ping > 0)
      ? Math.round(this.bot.player.ping)
      : null;

    let tcpPingMs = null;
    try {
      tcpPingMs = await this.measureTcpPing(5000);
    } catch (err) {
      if (ingamePing === null) {
        if (!silent) this.log(`[PING] Không đo được ping tới ${cfg.host}:${cfg.port}: ${err.message}`, "warn");
        throw err;
      }
    }

    const bestPing = ingamePing !== null ? ingamePing : tcpPingMs;
    const source = ingamePing !== null ? "ingame" : "tcp";
    if (bestPing !== null) {
      this.pingMs = bestPing;
      this.pingSource = source;
      this.pingUpdatedAt = Date.now();
      this.emitState();
    }

    if (!silent) {
      const detail = ingamePing !== null && tcpPingMs !== null
        ? `In-game: ${ingamePing}ms | TCP: ${tcpPingMs}ms`
        : `${bestPing}ms (${source === "ingame" ? "In-game" : "TCP"})`;
      this.log(`[PING] ${cfg.host}:${cfg.port} → ${detail}`, bestPing <= 150 ? "success" : "warn");
    }

    return {
      id: this.account.id,
      username: this.account.username,
      pingMs: bestPing,
      ingamePing,
      tcpPingMs,
      source,
      host: cfg.host,
      port: cfg.port,
      viaProxy: Boolean(parseProxyString(this.account.proxy))
    };
  }

  _resolveConnectVersion(cfg) {
    const fallbackChain = ["1.20.4", "1.20.1", "1.21.1", "1.21.4"];
    const explicit = String(cfg.version || "").trim();

    // Nếu đã có bản từng login thành công trước đó và chưa bị lỗi trước login -> ưu tiên dùng lại ngay
    if (this.lastWorkingVersion && this.consecutivePreLoginCloses === 0) {
      return this.lastWorkingVersion;
    }

    // Nếu người dùng tự chỉ định bản MC cụ thể và mới thử < 2 lần -> tôn trọng bản đã đặt
    if (explicit && this.consecutivePreLoginCloses < 2) {
      return explicit;
    }

    // Tự động chọn bản ổn định chuẩn ViaVersion (tránh version: false gây 2 lần mở socket dễ bị Anti-Bot đóng socketClosed!)
    const picked = fallbackChain[this.fallbackVersionIdx % fallbackChain.length];
    return picked;
  }

  // ==================== START / STOP / ACTIONS ====================
  start() {
    if (!this.shuttingDown) {
      this.log("Bot đang chạy sẵn rồi.", "warn");
      return;
    }
    this.shuttingDown = false;
    this.lastError = null;
    this.startedAt = Date.now();
    this.reconnectCount = 0;
    this.consecutivePreLoginCloses = 0;
    this.attackCount = 0;
    this._connect();
  }

  async _connect() {
    if (this.shuttingDown) return;
    this.runToken++;
    const token = this.runToken;

    this.resetState();
    this.thoiGianAutoclickCuoi = Date.now();

    const cfg = this.getConfig();
    const mapCfg = this.getMapConfig();
    const targetVersion = this._resolveConnectVersion(cfg);
    this.setStatus("connecting", `Chờ lượt kết nối ${cfg.host}...`);

    // Xếp hàng bắt tay tối đa 2 acc/lượt để tránh bão TCP + giải nén chunk cùng lúc gây socketClosed & treo web!
    await acquireHandshakeSlot();
    let slotReleased = false;
    const releaseSlotOnce = () => {
      if (slotReleased) return;
      slotReleased = true;
      releaseHandshakeSlot();
    };
    const slotFailsafeTimer = setTimeout(releaseSlotOnce, 10000);

    if (this.shuttingDown || !this.isTokenValid(token)) {
      clearTimeout(slotFailsafeTimer);
      releaseSlotOnce();
      return;
    }

    this.setStatus("connecting", `Đang kết nối ${cfg.host} (v${targetVersion})...`);
    this.log(`Đang kết nối ${cfg.host}:${cfg.port} [v${targetVersion}] với [${mapCfg.name.toUpperCase()}]...`);

    // Luôn dùng viewDistance: "tiny" (2–3 chunk) trừ khi bật FULL_VIEW_DISTANCE=true -> giảm 70–80% RAM & CPU cho cả Local lẫn Render!
    const useFullView = process.env.FULL_VIEW_DISTANCE === "true";
    const botOptions = {
      host: cfg.host,
      port: cfg.port,
      username: this.account.username,
      auth: cfg.auth,
      version: targetVersion,
      brand: "vanilla",
      keepAlive: true,
      checkTimeoutInterval: 90 * 1000,
      closeTimeout: 120 * 1000,
      skipValidation: true,
      disableChatSigning: true,
      hideErrors: true,
      ...(useFullView ? {} : { viewDistance: "tiny" }),
      // Tắt toàn bộ plugin nội bộ Mineflayer không sử dụng để cắt giảm RAM & bộ lắng nghe gói tin cho mỗi bot!
      plugins: {
        anvil: false,
        bed: false,
        book: false,
        boss_bar: false,
        chest: false,
        command_block: false,
        craft: false,
        creative: false,
        enchantment_table: false,
        explosion: false,
        fishing: false,
        furnace: false,
        particle: false,
        rain: false,
        sound: false,
        spawn_point: false,
        title: false,
        villager: false
      }
    };

    const proxyInfo = parseProxyString(this.account.proxy);
    if (proxyInfo) {
      this.log(`Sử dụng SOCKS5 proxy ${proxyInfo.host}:${proxyInfo.port}`);
      botOptions.connect = (client) => {
        const SocksClient = getSocksClient();
        SocksClient.createConnection({
          proxy: {
            host: proxyInfo.host,
            port: proxyInfo.port,
            type: 5,
            userId: proxyInfo.userId || undefined,
            password: proxyInfo.password || undefined
          },
          command: "connect",
          destination: {
            host: cfg.host,
            port: cfg.port
          },
          timeout: 15000
        }).then((info) => {
          try {
            info.socket.setKeepAlive(true, 15000);
            info.socket.setNoDelay(true);
          } catch (e) {}
          client.setSocket(info.socket);
          client.emit("connect");
        }).catch((err) => {
          this.log(`Lỗi kết nối Proxy: ${err.message}`, "error");
          client.emit("error", err);
        });
      };
    }

    let createdBot;
    try {
      createdBot = getMineflayer().createBot(botOptions);
    } catch (err) {
      clearTimeout(slotFailsafeTimer);
      releaseSlotOnce();
      this.lastError = err.message;
      this.log(`Lỗi khởi tạo bot: ${err.message}`, "error");
      this.setStatus("error", `Lỗi: ${err.message}`);
      this._scheduleReconnect(token);
      return;
    }

    this.bot = createdBot;
    try {
      createdBot.setMaxListeners(40);
      if (createdBot._client && typeof createdBot._client.setMaxListeners === "function") {
        createdBot._client.setMaxListeners(40);
      }
      // Chặn crash nếu socket phát error trước khi bot kịp gắn listener
      if (createdBot._client) {
        createdBot._client.on("error", () => {});
        createdBot._client.once("connect", () => {
          try {
            if (createdBot._client && createdBot._client.socket) {
              createdBot._client.socket.setNoDelay(true);
              createdBot._client.socket.setKeepAlive(true, 15000);
            }
          } catch (e) {}
        });
      }
    } catch (e) {}
    // KHÔNG nạp sẵn mineflayer-pathfinder lúc mới vào (nạp lười khi thật sự cần -> giảm CPU & ping lúc di chuyển!)

    // Giải phóng lượt bắt tay sau khi đã vào sảnh hoặc ngắt kết nối
    createdBot.once("spawn", () => {
      clearTimeout(slotFailsafeTimer);
      setTimeout(releaseSlotOnce, 1200);
    });
    createdBot.once("end", () => {
      clearTimeout(slotFailsafeTimer);
      releaseSlotOnce();
    });

    // Gia cố TCP socket chống NAT / Cloud / Router tự đóng kết nối khi nhàn rỗi (fix socketClosed)
    const hardenSocket = () => {
      try {
        const sock = createdBot._client && createdBot._client.socket;
        if (sock) {
          if (typeof sock.setKeepAlive === "function") sock.setKeepAlive(true, 15000);
          if (typeof sock.setNoDelay === "function") sock.setNoDelay(true);
        }
      } catch (e) {}
    };
    hardenSocket();
    createdBot._client.once("connect", hardenSocket);

    // Tự động chấp nhận gói tài nguyên server để không bị kick / đóng socket ở sảnh
    createdBot.on("resourcePack", () => {
      if (this.bot !== createdBot) return;
      try { createdBot.acceptResourcePack(); } catch (e) {}
    });

    // Theo dõi gói Keep-Alive từ server để cập nhật trạng thái mạng
    createdBot._client.on("keep_alive", () => {
      if (this.bot !== createdBot) return;
      this.lastKeepAliveAt = Date.now();
      this.refreshLivePing();
    });

    createdBot.once("login", () => {
      if (this.bot !== createdBot) return;
      this.loggedIn = true;
      this.consecutivePreLoginCloses = 0;
      this.lastWorkingVersion = createdBot.version || targetVersion;
      this.log(`Đã bắt tay phiên bản Minecraft ${this.lastWorkingVersion} — đang chờ vào sảnh...`, "info");
      // Đo ping TCP ngay khi vào sảnh nếu server chưa trả tablist ping
      this.refreshLivePing();
      if (this.pingMs === null) {
        this.checkPing(true).catch(() => {});
      }
    });

    // Ghi nhận mốc teleport (KHÔNG xả chunk ngay trong chunkColumnLoad vì server gửi chunk điểm đến TRƯỚC gói position -> xả ngay sẽ làm bot đứng im vì chunk null!)
    const markTeleport = () => { this._lastTeleportAt = Date.now(); };
    createdBot.on("forcedMove", markTeleport);
    createdBot.on("spawn", markTeleport);
    createdBot.on("respawn", markTeleport);

    this.startWatchdog(token);
    this.startAutoStash(token);
    this.startAutoAscensionCheck(token);
    this.startAutoHoiSuc(token);
    this.startAutoDaily(token);
    // Giãn đều chu kỳ telemetry (Render 0.1 vCPU: 12–16s; Local PC: 5.5–7.5s) để KHÔNG làm nghẽn CPU & tăng ping!
    const telemetryMs = process.env.RENDER === "true"
      ? (12000 + Math.floor(Math.random() * 4000))
      : (5500 + Math.floor(Math.random() * 2000));
    this.telemetryInterval = setInterval(() => {
      if (this.bot === createdBot && this.bot.entity && this.isTokenValid(token)) {
        this.refreshLivePing();
        // Trong lúc đang di chuyển / warp -> ưu tiên 100% CPU & mạng cho di chuyển + keep_alive để giữ ping thấp!
        if (this.status !== "moving" && this.status !== "warping") {
          this.capNhatThongSoTienDo();
        }
        this.emitState();
      }
    }, telemetryMs);

    createdBot.on("experience", () => {
      if (this.bot !== createdBot) return;
      if (this.status === "moving" || this.status === "warping") return;
      this.capNhatThongSoTienDo();
      this.emitState();
    });

    createdBot.on("actionBar", (jsonMsg) => {
      if (this.bot !== createdBot) return;
      if (this.status === "moving" || this.status === "warping") return;
      const txt = xoaMaMau(trichXuatTextTuChat(jsonMsg));
      if (txt && txt !== this.stats.actionBarText) {
        this.stats.actionBarText = txt;
        if (this.capNhatThongSoTienDo(txt)) this.emitState();
      }
    });

    let lastSbCheckAt = 0;
    const onScoreboardChange = () => {
      if (this.bot !== createdBot) return;
      if (this.status === "moving" || this.status === "warping") return;
      const now = Date.now();
      if (now - lastSbCheckAt < 3000) return;
      lastSbCheckAt = now;
      if (this.capNhatThongSoTienDo()) this.emitState();
    };
    createdBot.on("scoreUpdated", onScoreboardChange);
    createdBot.on("scoreboardPosition", onScoreboardChange);
    createdBot.on("scoreboardTitleChanged", onScoreboardChange);
    createdBot.on("teamCreated", onScoreboardChange);
    createdBot.on("teamUpdated", onScoreboardChange);

    // Bắt trực tiếp packet scoreboard_score & reset_score trên Minecraft 1.20.3+ / 1.21+ để đọc đủ dòng MONEY trên Sidebar!
    createdBot._client.on("scoreboard_score", (packet) => {
      if (this.bot !== createdBot || !packet || !packet.itemName) return;
      if (packet.action === 1) {
        this.rawScoreItems.delete(packet.itemName);
      } else {
        let nfText = "";
        if (packet.styling) {
          nfText = xoaMaMau(trichXuatTextTuChat(packet.styling));
        } else if (packet.number_format && typeof packet.number_format === "object") {
          nfText = xoaMaMau(trichXuatTextTuChat(packet.number_format));
        }
        this.rawScoreItems.set(packet.itemName, {
          itemName: packet.itemName,
          scoreName: packet.scoreName || "",
          value: typeof packet.value === "number" ? packet.value : 0,
          displayName: packet.display_name || packet.displayName || null,
          numberFormatText: nfText
        });
      }
      onScoreboardChange();
    });
    createdBot._client.on("reset_score", (packet) => {
      if (this.bot !== createdBot || !packet || !packet.entity_name) return;
      this.rawScoreItems.delete(packet.entity_name);
      onScoreboardChange();
    });

    createdBot.on("physicsTick", () => {
      if (!this.autoJumpEnabled || this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token)) return;
      if (!createdBot.getControlState("forward") || !createdBot.entity.onGround || this.dangNhayTuDong) return;

      if (this.coBlockCanNhay()) {
        this.dangNhayTuDong = true;
        createdBot.setControlState("jump", true);
        if (this.jumpTimer) clearTimeout(this.jumpTimer);
        this.jumpTimer = setTimeout(() => {
          if (this.bot === createdBot && createdBot.entity) {
            createdBot.setControlState("jump", false);
          }
          this.dangNhayTuDong = false;
        }, 180);
      }
    });

    let lastBlockUpdateAt = 0;
    createdBot.on("blockUpdate", (oldBlock, newBlock) => {
      const autoCfg = this.getConfig().autoTool;
      if (!autoCfg.enabled || !this.autoclickSent || this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token)) return;
      const now = Date.now();
      if (now - lastBlockUpdateAt < 400) return;
      if (!newBlock || !newBlock.position) return;
      if (newBlock.position.distanceTo(createdBot.entity.position) <= 5) {
        lastBlockUpdateAt = now;
        this.tuDongDoiDungCu(false).catch(() => {});
      }
    });

    createdBot.on("message", (m) => {
      if (this.bot !== createdBot) return;
      const text = xoaMaMau(m.toString());
      if (!text) return;
      // Chỉ ghi & đẩy log CHAT cho tài khoản đã ghim (tiết kiệm 95% CPU & RAM khi chạy 20+ acc!)
      if (this.isPinned) {
        this.log(`CHAT: ${text}`, "chat");
      }
      if (/prestige|ascension|chuyển\s*sinh|thăng\s*thiên|tái\s*sinh|money|monney|balance|số\s*dư|so\s*du|tiền|tien/i.test(chuanHoaSmallCaps(text))) {
        if (this.capNhatThongSoTienDo(text)) this.emitState();
      }
    });

    let lastDeathHandleAt = 0;
    createdBot.on("death", async () => {
      if (this.bot !== createdBot || !this.isTokenValid(token) || this.shuttingDown) return;
      const now = Date.now();
      if (now - lastDeathHandleAt < 2500) return;
      lastDeathHandleAt = now;

      this.setLowCpuMode(false);
      this.navAbortSeq++;
      const myNavSeq = this.navAbortSeq;
      this.stopAutoTool();
      this.stopKillAura();
      this.stopAfkGiftTimer();
      this.autoclickSent = false;
      this.combatActive = false;
      this.afkActive = false;
      this.dangQuayVeViTri = false;
      this.waitingForWarpMenu = false;
      this.warpSelected = false;
      this.dangThucThiVaoDao = false;
      this.bootPhase = "in_boxmining";
      try { createdBot.setControlState("sprint", false); } catch (e) {}
      try { createdBot.clearControlStates(); } catch (e) {}

      this.setStatus("warping", "Bị chết — đang hồi sinh tại spawn...");
      this.log("💀 BỊ CHẾT! Không reconnect — chờ hồi sinh về spawn rồi tự quay lại vị trí cũ...", "warn");

      // Chờ sự kiện hồi sinh (spawn) từ server (tối đa 3.5s) + chờ 1.8s cho physics hồi sinh ổn định hoàn toàn
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(tm);
          try { createdBot.removeListener("spawn", finish); } catch (e) {}
          resolve();
        };
        const tm = setTimeout(finish, 3500);
        createdBot.once("spawn", finish);
      });
      await this.sleep(1800);
      if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

      const currentMap = this.getMapConfig();
      const inHub = this.isInMainHub(createdBot);
      const pos = createdBot.entity.position;
      const tx = currentMap.minePosition?.x ?? 0;
      const ty = currentMap.minePosition?.y ?? 200;
      const tz = currentMap.minePosition?.z ?? 0;
      const distSpawnToTargetXZ = Math.hypot(pos.x - (tx + 0.5), pos.z - (tz + 0.5));
      const dySpawnToTarget = Math.abs(pos.y - ty);

      const isMap1Direct = !inHub && currentMap.mode !== "afk" && (
        currentMap.id === "map1_halloween" ||
        currentMap.id === "map1_test" ||
        Number(currentMap.warpSlot) === 10 ||
        (distSpawnToTargetXZ <= 95 && dySpawnToTarget <= 15)
      );

      if (isMap1Direct) {
        this.log(`[HỒI SINH] Đang ở Map 1 [${currentMap.name}] — đi thẳng lại ra vị trí chỉ định (${tx}, ${ty}, ${tz}) không cần warp!`, "info");
        if (currentMap.mode === "idle") {
          this.bootPhase = "ready";
          this.setStatus("mining", `Sảnh chờ (${currentMap.name})`);
          this.startAntiAfk();
          this.setLowCpuMode(true, "Sảnh chờ");
          return;
        }
        if (currentMap.mode === "combat") {
          await this.doiSangKiem(false);
          await this.sleep(300);
        }
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

        await this.diDenViTriDao(token);
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;
        await this.sleep(550);
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

        if (currentMap.mode === "combat") {
          await this.batCheDoDanhQuai(token);
          this.bootPhase = "ready";
          this.startAntiAfk();
        } else {
          await this.guiAutoclickAnToan(token);
          this.bootPhase = "ready";
          this.startAutoTool();
          this.startAntiAfk();
        }
        return;
      }

      // Các map khác (Map 6/7/8/9, AFK...) -> warp lại map từ spawn và tự di chuyển lại vị trí chỉ định (không reconnect)
      this.log(`[HỒI SINH] Tự động warp lại [${currentMap.name}] và di chuyển về vị trí chỉ định...`, "info");
      await this.vaoDao(token, { skipLobby: !inHub });
    });

    createdBot.once("spawn", async () => {
      if (this.bot !== createdBot || this.loginStarted || !this.isTokenValid(token)) return;
      this.loginStarted = true;
      this.loginCompleted = false;
      this.bootPhase = "logging_in";
      this.setStatus("logging_in", "Bước 1/3: Đang đăng nhập...");
      this.log("[BƯỚC 1/3] Bot đã vào sảnh — chờ ổn định rồi đăng nhập...", "success");

      const password = this.account.password;
      if (this.account.auth !== "microsoft") {
        if (!password) {
          this.log("Cảnh báo: Chưa nhập mật khẩu cho tài khoản này, bỏ qua lệnh /login.", "warn");
          await this.sleep(1200);
        } else {
          await this.sleep(1100);
          if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token)) return;
          const waitLoginOk = this.waitForChatMatch(
            createdBot,
            /đăng\s*nhập\s*thành\s*công|dang\s*nhap\s*thanh\s*cong|logged\s*in|successfully|welcome|chào\s*mừng|already\s*logged/i,
            4200,
            token
          );
          createdBot.chat("/login " + password);
          this.log("[BƯỚC 1/3] Đã gửi /login — chờ xác nhận đăng nhập xong hoàn toàn...");
          await waitLoginOk;
          // Chờ ổn định hoàn toàn (nếu server chuyển từ Auth sang Hub) rồi mới sang Bước 2 (/boxmining)
          await this.sleep(1300);
        }
      } else {
        await this.sleep(1100);
      }

      if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token)) return;
      this.loginCompleted = true;
      this.log("[BƯỚC 1/3] ✅ Đăng nhập xong — chuyển sang Bước 2/3 (vào cụm Box Mining)...", "success");
      await this.vaoDao(token);
    });

    createdBot.on("windowOpen", async (openedWin) => {
      if (this.bot !== createdBot || !this.waitingForWarpMenu || this.warpSelected || !this.isTokenValid(token)) return;
      const myNavSeq = this.navAbortSeq;

      // Bỏ qua các cửa sổ KHÔNG phải menu /warps (vd kho /pv, /ascension, nhiệm vụ Guild, thưởng ngày, shop...) để không bao giờ bấm nhầm map!
      const rawTitle = xoaMaMau(trichXuatTextTuChat(openedWin?.title || createdBot.currentWindow?.title || "")).toLowerCase();
      if (rawTitle && /\b(pv|vault|kho\s*đồ|kho\s*do|ascension|chuyển\s*sinh|guild|nhiệm\s*vụ|nhiem\s*vu|daily|thưởng|thuong|shop|crate|hòm|hom|reforge|enchant|anvil|profile)\b/i.test(rawTitle)) {
        this.log(`[WARP] Bỏ qua cửa sổ không phải menu warp ("${rawTitle}"), tiếp tục chờ /warps...`, "info");
        return;
      }

      this.waitingForWarpMenu = false;

      const currentMap = this.getMapConfig();
      const readyWin = await this.waitForWindowSlots(createdBot, [currentMap.warpSlot], 2500);
      if (this.bot !== createdBot || !readyWin || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

      // Chờ thêm 550ms để toàn bộ slot trong menu /warps đồng bộ đầy đủ rồi mới bấm (chống bấm nhầm ô khi menu đang nạp!)
      await this.sleep(550);
      if (this.bot !== createdBot || !createdBot.currentWindow || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

      const winNow = createdBot.currentWindow;
      const item = winNow.slots[currentMap.warpSlot];
      const itemNameLower = String(item?.name || "").toLowerCase();
      if (!item || itemNameLower.includes("glass_pane") || itemNameLower === "barrier") {
        this.log(`[WARP] Slot warp ${currentMap.warpSlot} trống hoặc là viền kính (${item?.name || "empty"}) — mở lại /warps...`, "warn");
        try { createdBot.closeWindow(winNow); } catch (e) {}
        if (this.warpRetryCount < 3) {
          this.warpRetryCount++;
          await this.sleep(1800);
          if (this.bot === createdBot && this.isTokenValid(token) && this.navAbortSeq === myNavSeq) {
            this.dangThucThiVaoDao = false;
            this.vaoDao(token, { skipLobby: false, _isRetry: true }).catch(() => {});
          }
        }
        return;
      }

      const itemLabel = this.layTenItem(item) || item.name;
      this.log(`[WARP] Đang bấm slot ${currentMap.warpSlot} (${itemLabel}) cho [${currentMap.name}]...`);

      try {
        const preWarpPos = createdBot.entity.position.clone();
        await createdBot.clickWindow(currentMap.warpSlot, 0, 0);
        this.warpSelected = true;
        this.log(`Đã chọn warp cho [${currentMap.name}]. Chờ dịch chuyển & ổn định vị trí mới...`);

        // Chờ dịch chuyển hoàn tất VÀ ĐỨNG ỔN ĐỊNH 1.2s tại đảo mới trước khi thao tác tiếp!
        await this.waitForTeleportOrChunk(createdBot, preWarpPos, {
          token,
          navSeq: myNavSeq,
          minDist: 4.0,
          maxMs: 7500,
          minWaitMs: 1000,
          settleMs: 1200
        });
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

        if (createdBot.currentWindow) {
          try { createdBot.closeWindow(createdBot.currentWindow); } catch (e) {}
          await this.sleep(300);
        }
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

        const pos = createdBot.entity.position;
        const tx = currentMap.minePosition.x;
        const ty = currentMap.minePosition.y;
        const tz = currentMap.minePosition.z;
        const movedAfterClick = pos.distanceTo(preWarpPos);
        const kcTargetXZ = Math.hypot(pos.x - (tx + 0.5), pos.z - (tz + 0.5));
        const dyTarget = Math.abs(pos.y - ty);
        this.log(`Sau teleport ổn định: X=${pos.x.toFixed(1)} Y=${pos.y.toFixed(1)} Z=${pos.z.toFixed(1)} (cách đích ${kcTargetXZ.toFixed(1)}m, ΔY=${dyTarget.toFixed(1)}m)`);

        // Xác minh đã dịch chuyển ĐÚNG MAP: nếu không dịch chuyển hoặc bị sai tầng Y / sai vùng đảo -> tự warp lại đúng map!
        const wrongMap = currentMap.mode !== "idle" && (
          (movedAfterClick < 3.0 && (kcTargetXZ > 45 || dyTarget > 25)) ||
          dyTarget > 75 ||
          kcTargetXZ > 260
        );
        if (wrongMap) {
          if (this.warpRetryCount < 3) {
            this.warpRetryCount++;
            this.log(`[WARP] Phát hiện dịch chuyển sai map hoặc chưa tới đảo [${currentMap.name}] (cách đích ${kcTargetXZ.toFixed(0)}m, ΔY=${dyTarget.toFixed(0)}m) — thử warp lại lần ${this.warpRetryCount}/3 sau 2s...`, "warn");
            await this.sleep(2000);
            if (this.bot === createdBot && this.isTokenValid(token) && this.navAbortSeq === myNavSeq) {
              this.dangThucThiVaoDao = false;
              this.vaoDao(token, { skipLobby: false, _isRetry: true }).catch(() => {});
            }
            return;
          }
          this.log(`[WARP] Đã thử warp lại 3 lần vẫn lệch xa đích [${currentMap.name}] — vẫn thử tiếp tục di chuyển...`, "warn");
        } else {
          this.warpRetryCount = 0;
        }

        // Nếu đang ở chế độ Sảnh chờ / Test (idle): đứng yên tại sảnh Map, không đi đâu, không farm
        if (currentMap.mode === "idle") {
          this.bootPhase = "ready";
          this.setStatus("mining", `Sảnh chờ (${currentMap.name})`);
          this.log(`[TEST MODE] Đã vào sảnh [${currentMap.name}] — đứng chờ lệnh (không đào, không đánh quái).`, "success");
          this.startAntiAfk();
          this.setLowCpuMode(true, "Sảnh chờ");
          this._schedulePostEntryChecks(token, myNavSeq, 4000);
          return;
        }

        if (this.craftState.active || this.navAbortSeq !== myNavSeq) return;

        if (currentMap.mode === "combat") {
          await this.doiSangKiem(false);
          await this.sleep(300);
        }

        // Di chuyển tới tọa độ chỉ định sau khi đảo đã ổn định hoàn toàn
        await this.diDenViTriDao(token);
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.autoclickSent || this.combatActive || this.craftState.active || this.navAbortSeq !== myNavSeq) return;

        // Xác minh sau khi đi xong đã thực sự tới gần vị trí chỉ định (nếu vẫn quá xa do sai map -> tự warp lại thay vì đào bậy!)
        const afterWalk = createdBot.entity.position;
        const remXZ = Math.hypot(afterWalk.x - (tx + 0.5), afterWalk.z - (tz + 0.5));
        const remY = Math.abs(afterWalk.y - ty);
        if ((remXZ > 14 || remY > 8) && this.warpRetryCount < 3) {
          this.warpRetryCount++;
          this.log(`[WARP] Chưa tới được vị trí chỉ định [${currentMap.name}] (còn cách ${remXZ.toFixed(1)}m, ΔY=${remY.toFixed(1)}m) — thử warp lại lần ${this.warpRetryCount}/3...`, "warn");
          await this.sleep(2000);
          if (this.bot === createdBot && this.isTokenValid(token) && this.navAbortSeq === myNavSeq) {
            this.dangThucThiVaoDao = false;
            this.vaoDao(token, { skipLobby: false, _isRetry: true }).catch(() => {});
          }
          return;
        }

        // Chờ 550ms đứng yên ổn định tại tọa độ chỉ định rồi mới kích hoạt /autoclick hoặc Kill Aura
        await this.sleep(550);
        if (this.bot !== createdBot || !createdBot.entity || !this.isTokenValid(token) || this.navAbortSeq !== myNavSeq) return;

        if (currentMap.mode === "combat") {
          await this.batCheDoDanhQuai(token);
          this.bootPhase = "ready";
          this.startAntiAfk();
        } else {
          await this.guiAutoclickAnToan(token);
          this.bootPhase = "ready";
          this.startAutoTool();
          this.startAntiAfk();
        }

        // Check /ascension & /mastery tuần tự sau 4.5s khi mọi lệnh warp + autoclick đã xong hoàn toàn
        this._schedulePostEntryChecks(token, myNavSeq, 4500);
      } catch (err) {
        this.log(`LỖI WARP: ${err.message}`, "error");
      }
    });

    createdBot.on("windowClose", () => {
      if (this.bot !== createdBot) return;
      if (this.manualWindowBusy && !this.craftState.active && !this.dumpState.active && !this.missionState.active) {
        this.manualWindowBusy = false;
        this.activePvNumber = null;
      }
    });

    createdBot.on("kicked", (reason) => {
      if (this.bot !== createdBot) return;
      const reasonStr = typeof reason === "string" ? reason : JSON.stringify(reason);
      const cleanReason = xoaMaMau(trichXuatTextTuChat(reason) || reasonStr);
      this.lastError = `Bị kick: ${cleanReason.slice(0, 140)}`;
      this.log(`BỊ KICK${!this.loginStarted ? " (trước khi vào sảnh)" : ""}: ${cleanReason}`, "error");
      if (!this.loginStarted) {
        this.log("Gợi ý: Server đang chặn kết nối tạm thời (Anti-Bot/Cooldown) hoặc kén bản 26.1. Hãy thử đợi 1–2 phút hoặc đặt Phiên bản = 1.21.4 / 1.20.4 trong Cài đặt!", "warn");
      }
      this.emitState();
    });

    createdBot.on("error", (err) => {
      if (this.bot !== createdBot) return;
      this.lastError = err.message;
      this.log(`ERROR: ${err.message}`, "error");
      this.emitState();
    });

    createdBot.on("end", (reason) => {
      if (this.bot !== createdBot) return;
      const wasLoggedIn = this.loggedIn;
      const reasonText = String(reason || "socketClosed");
      this.pruneDistantChunks(true, createdBot);
      this.bot = null;
      this.lastInventory = null;
      this.clearAllTimers();
      this.log(`MẤT KẾT NỐI: ${reasonText}${!wasLoggedIn ? " (trước khi vào sảnh)" : ""}`, "warn");

      if (!this.shuttingDown) {
        if (!wasLoggedIn && /socketClosed|keepAliveError|ECONNRESET|timeout/i.test(reasonText)) {
          this.consecutivePreLoginCloses++;
          this.fallbackVersionIdx++;
          const nextVer = this._resolveConnectVersion(this.getConfig());
          this.lastError = `Mất kết nối (${reasonText}) trước khi vào sảnh — tự thử bản v${nextVer}`;
          if (this.consecutivePreLoginCloses === 1 || this.consecutivePreLoginCloses === 2) {
            this.log(`[AUTO-FIX] Phát hiện ${reasonText} khi bắt tay server → tự động chuyển sang bản Minecraft v${nextVer} ở lần kết nối tiếp theo!`, "info");
          } else if (this.consecutivePreLoginCloses >= 4) {
            this.log(`[CẢNH BÁO] Bị ${reasonText} liên tục ${this.consecutivePreLoginCloses} lần trước khi vào sảnh — rất có thể IP Cloud/VPS đang bị Anti-Bot của server chặn tạm thời (hãy thử gắn SOCKS5 Proxy cho acc này hoặc đợi 1–2 phút).`, "warn");
          }
        }
        if (this.account.autoReconnect !== false) {
          this._scheduleReconnect(token);
        } else {
          this.shuttingDown = true;
          this.setStatus("stopped", "Đã ngắt kết nối");
        }
      } else {
        this.setStatus("stopped", "Đã dừng");
      }
    });
  }

  _scheduleReconnect(token) {
    if (this.shuttingDown || token !== this.runToken) return;
    const baseDelay = this.getConfig().reconnectDelayMs;
    this.reconnectCount++;
    // Nếu bị kick ngay trước khi spawn -> giãn dần thời gian reconnect (12s -> 20s -> 30s) để tránh bị Anti-Bot server chặn IP vì spam kết nối!
    const jitterMs = Math.floor(Math.random() * 2500);
    const delayMs = (!this.loginStarted
      ? Math.min(35000, Math.max(baseDelay, 10000 + this.reconnectCount * 6000))
      : baseDelay) + jitterMs;
    this.setStatus("reconnecting", `Reconnect sau ${Math.round(delayMs / 1000)}s (#${this.reconnectCount})`);
    this.log(`Reconnect sau ${(delayMs / 1000).toFixed(1)}s...`, "warn");
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.shuttingDown && token === this.runToken) {
        this._connect();
      }
    }, delayMs);
  }

  stop() {
    this.shuttingDown = true;
    this.runToken++;
    this.resetState();
    if (this.bot) {
      const oldBot = this.bot;
      this.pruneDistantChunks(true, oldBot);
      this.bot = null;
      try { oldBot.quit("Stopped by user"); } catch (e) {}
      try { oldBot.end(); } catch (e) {}
    }
    this.lastInventory = null;
    this.startedAt = null;
    this.log("Đã dừng bot.", "info");
    this.setStatus("stopped", "Đã dừng");
  }

  async rewarp() {
    if (this.shuttingDown || !this.bot || !this.bot.entity) {
      this.log("Bot chưa online để warp lại.", "warn");
      return false;
    }
    return this.switchMapLive();
  }

  sendChat(message) {
    if (this.shuttingDown || !this.bot) {
      return false;
    }
    const text = String(message || "").trim();
    if (!text) return false;
    try {
      this.bot.chat(text);
      this.log(`[GỬI LỆNH/CHAT] ${text}`, "info");
      return true;
    } catch (e) {
      this.log(`Không gửi được chat: ${e.message}`, "error");
      return false;
    }
  }
}

module.exports = BotInstance;
