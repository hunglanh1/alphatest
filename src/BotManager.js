const EventEmitter = require("events");
const BotInstance = require("./BotInstance");
const { DATA_DIR, createStorage, normalizeAccount } = require("./storage");

class BotManager extends EventEmitter {
  constructor(dataDir = null, opts = {}) {
    super();
    this.ownerUserId = opts.userId || null;
    this.ownerUsername = opts.username || null;
    this.store = dataDir
      ? createStorage(dataDir, opts)
      : createStorage(DATA_DIR, { useDefaultAccounts: true, seedString: process.env.ACCOUNTS_SEED || "" });
    this.settings = this.store.loadSettings();
    this.accounts = this.store.loadAccounts();
    this.statsMap = this.store.loadStats();
    this.dataUpdatedAt = typeof this.store.loadSyncMeta === "function"
      ? (this.store.loadSyncMeta().updatedAt || 0)
      : 0;
    if (this.dataUpdatedAt === 0 && this.accounts.length > 0 && typeof this.store.saveSyncMeta === "function") {
      this.dataUpdatedAt = Date.now();
      this.store.saveSyncMeta({ updatedAt: this.dataUpdatedAt });
    }
    this.statsSaveTimer = null;
    this.instances = new Map();
    this.globalLogs = [];
    this.maxGlobalLogs = 60;
    this._recentGlobalChat = new Map();
    this.pinnedIds = new Set();
    this.bulkLaunchCancel = false;

    for (const acc of this.accounts) {
      this._createInstance(acc);
    }
  }

  pruneAllBotsMemory() {
    let totalUnloaded = 0;
    for (const inst of this.instances.values()) {
      try {
        totalUnloaded += inst.pruneDistantChunks(false);
        if (inst.shuttingDown) inst.lastInventory = null;
      } catch (e) {}
    }
    return totalUnloaded;
  }

  setPinnedIds(ids = []) {
    this.pinnedIds = new Set(Array.isArray(ids) ? ids.map(String) : []);
    for (const [id, inst] of this.instances.entries()) {
      inst.isPinned = this.pinnedIds.has(id);
    }
  }

  _checkMemoryGuard() {
    if (process.env.RENDER !== "true") return;
    let rssMB = Math.round(process.memoryUsage().rss / 1048576);
    const maxMB = Number(process.env.MAX_RSS_MB) || 435;
    if (rssMB >= maxMB - 30) {
      this.pruneAllBotsMemory();
      if (typeof global.gc === "function") {
        try { global.gc(); } catch (e) {}
      }
      rssMB = Math.round(process.memoryUsage().rss / 1048576);
    }
    if (rssMB >= maxMB) {
      throw new Error(`RAM Render đang cao (${rssMB} MB / 512 MB)! Đã dọn rác & tạm dừng mở thêm acc để tránh sập web.`);
    }
  }

  _scheduleSaveStats() {
    if (this.statsSaveTimer) return;
    // Ghi stats bất đồng bộ mỗi 12s để KHÔNG làm nghẽn Event Loop & KHÔNG gây tăng ping khi chạy 20+ acc!
    this.statsSaveTimer = setTimeout(() => {
      this.statsSaveTimer = null;
      if (typeof this.store.saveStatsAsync === "function") {
        this.store.saveStatsAsync(this.statsMap).catch(() => {});
      } else {
        try { this.store.saveStats(this.statsMap); } catch (e) {}
      }
    }, 12000);
    if (this.statsSaveTimer.unref) this.statsSaveTimer.unref();
  }

  _createInstance(acc) {
    const savedStats = this.statsMap[acc.id] || null;
    const instance = new BotInstance(acc, () => this.settings, savedStats);
    instance.isPinned = this.pinnedIds.has(acc.id);
    instance.on("log", (entry) => {
      // Chỉ giữ & đẩy tin nhắn CHAT của các acc đã ghim (chặn 100% spam chat từ các acc không ghim!)
      if (entry && entry.level === "chat") {
        if (!this.pinnedIds.has(entry.accountId)) {
          return;
        }
        const now = Date.now();
        const key = String(entry.message || "");
        const prevAt = this._recentGlobalChat.get(key) || 0;
        if (now - prevAt < 1800) {
          return;
        }
        this._recentGlobalChat.set(key, now);
        if (this._recentGlobalChat.size > 80) {
          for (const [k, ts] of this._recentGlobalChat) {
            if (now - ts > 3000) this._recentGlobalChat.delete(k);
          }
        }
      }

      this.globalLogs.push(entry);
      if (this.globalLogs.length > this.maxGlobalLogs) {
        this.globalLogs.shift();
      }
      this.emit("log", entry);
    });
    instance.on("state", (state) => {
      this.emit("botState", state);
    });
    instance.on("stats", ({ accountId, stats }) => {
      this.statsMap[accountId] = stats;
      this._scheduleSaveStats();
    });
    this.instances.set(acc.id, instance);
    return instance;
  }

  _touchDataUpdated(ts = null, fromPeer = false) {
    const nextTs = ts && Number(ts) > 0 ? Number(ts) : Date.now();
    this.dataUpdatedAt = Math.max(this.dataUpdatedAt || 0, nextTs);
    if (typeof this.store.saveSyncMeta === "function") {
      try { this.store.saveSyncMeta({ updatedAt: this.dataUpdatedAt }); } catch (e) {}
    }
    if (!fromPeer) {
      this.emit("dataChanged", this.exportBackupSnapshot());
    }
  }

  exportBackupSnapshot() {
    return {
      version: 2,
      savedAt: this.dataUpdatedAt || 0,
      accounts: this.accounts.map(a => ({ ...a })),
      settings: this.settings,
      statsMap: this.statsMap
    };
  }

  importBackupSnapshot(snapshot, opts = {}) {
    if (!snapshot || typeof snapshot !== "object") {
      return { applied: false, restoredAccounts: 0, restoredSettings: false };
    }
    const onlyIfEmpty = opts.onlyIfEmpty === true;
    const preferNewer = opts.preferNewer === true;
    const fromPeer = opts.fromPeer === true;
    const incomingTs = Number(snapshot.savedAt) || 0;
    const incomingAccounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : null;
    const hasIncomingAccounts = Boolean(incomingAccounts && incomingAccounts.length > 0);

    if (preferNewer) {
      const localEmpty = this.accounts.length === 0 && (this.dataUpdatedAt || 0) === 0;
      const incomingIsNewer = incomingTs > (this.dataUpdatedAt || 0);
      if (!incomingIsNewer && !(localEmpty && hasIncomingAccounts)) {
        return { applied: false, restoredAccounts: 0, restoredSettings: false };
      }
      // Không cho phép bản rỗng hoàn toàn chưa từng sửa (savedAt=0) đè lên dữ liệu thật
      if (incomingTs === 0 && !hasIncomingAccounts && this.accounts.length > 0) {
        return { applied: false, restoredAccounts: 0, restoredSettings: false };
      }
    }

    let restoredAccounts = 0;
    let restoredSettings = false;

    if (snapshot.settings && typeof snapshot.settings === "object") {
      if (!onlyIfEmpty || this.accounts.length === 0 || preferNewer) {
        this.settings = this.store.saveSettings(snapshot.settings);
        restoredSettings = true;
        this.emit("settingsUpdated", this.settings);
      }
    }

    if (incomingAccounts !== null) {
      const allowAccountsApply = preferNewer
        ? (incomingTs > (this.dataUpdatedAt || 0) || (this.accounts.length === 0 && hasIncomingAccounts))
        : (!onlyIfEmpty ? true : (this.accounts.length === 0 && hasIncomingAccounts));

      if (allowAccountsApply) {
        const normalized = this.store.saveAccounts(incomingAccounts);
        const nextIdSet = new Set(normalized.map(a => a.id));

        // Chỉ dừng các bot bị xóa, giữ nguyên bot đang chạy nếu acc vẫn tồn tại!
        for (const [id, inst] of Array.from(this.instances.entries())) {
          if (!nextIdSet.has(id)) {
            try { inst.stop(); } catch (e) {}
            this.instances.delete(id);
          }
        }

        this.accounts = normalized;
        for (const acc of this.accounts) {
          const existingInst = this.instances.get(acc.id);
          if (existingInst) {
            existingInst.updateAccount(acc);
          } else {
            this._createInstance(acc);
          }
        }

        if (snapshot.statsMap && typeof snapshot.statsMap === "object" && !Array.isArray(snapshot.statsMap)) {
          for (const [accId, st] of Object.entries(snapshot.statsMap)) {
            if (!nextIdSet.has(accId) || !st || typeof st !== "object") continue;
            const cur = this.statsMap[accId];
            if (!cur) {
              this.statsMap[accId] = { ...st };
            } else {
              this.statsMap[accId] = {
                ...cur,
                ...st,
                blocksMined: Math.max(Number(cur.blocksMined) || 0, Number(st.blocksMined) || 0),
                kills: Math.max(Number(cur.kills) || 0, Number(st.kills) || 0)
              };
            }
          }
          this._scheduleSaveStats();
        }

        restoredAccounts = this.accounts.length;
        this.emit("accountsUpdated", this.getAccountsWithState());
      }
    }

    const applied = restoredAccounts > 0 || restoredSettings || (preferNewer && incomingTs > (this.dataUpdatedAt || 0));
    if (applied) {
      this._touchDataUpdated(incomingTs || Date.now(), fromPeer);
    }

    return { applied, restoredAccounts, restoredSettings };
  }

  getSettings() {
    return this.settings;
  }

  updateSettings(partial) {
    this.settings = this.store.saveSettings({
      ...this.settings,
      ...partial,
      server: { ...this.settings.server, ...(partial.server || {}) },
      autoTool: { ...this.settings.autoTool, ...(partial.autoTool || {}) },
      combat: { ...this.settings.combat, ...(partial.combat || {}) },
      autoStash: { ...this.settings.autoStash, ...(partial.autoStash || {}) },
      navigation: {
        ...this.settings.navigation,
        ...(partial.navigation || {})
      },
      maps: partial.maps ? partial.maps : this.settings.maps
    });
    this._touchDataUpdated();
    this.emit("settingsUpdated", this.settings);
    return this.settings;
  }

  upsertMap(mapData) {
    const id = String(mapData.id || `map_${Date.now()}`).trim();
    const clean = {
      id,
      name: String(mapData.name || id).trim(),
      mode: ["combat", "idle", "afk"].includes(mapData.mode) ? mapData.mode : "mine",
      warpSlot: Number(mapData.warpSlot) || 0,
      portalPosition: mapData.portalPosition || (this.settings.maps?.[id]?.portalPosition) || undefined,
      waypoints: Array.isArray(mapData.waypoints) ? mapData.waypoints : [],
      minePosition: {
        x: Number(mapData.minePosition?.x) || 0,
        y: Number(mapData.minePosition?.y) || 64,
        z: Number(mapData.minePosition?.z) || 0
      }
    };
    const nextMaps = { ...this.settings.maps, [id]: clean };
    this.updateSettings({ maps: nextMaps });
    return clean;
  }

  deleteMap(mapId) {
    const nextMaps = { ...this.settings.maps };
    if (Object.keys(nextMaps).length <= 1) {
      throw new Error("Phải giữ lại ít nhất 1 map.");
    }
    delete nextMaps[mapId];
    this.updateSettings({ maps: nextMaps });
    return true;
  }

  getAccountsWithState() {
    return this.accounts.map(acc => {
      const inst = this.instances.get(acc.id);
      const state = inst ? inst.getState() : null;
      return {
        ...acc,
        hasPassword: Boolean(acc.password),
        state
      };
    });
  }

  addAccount(data) {
    const username = String(data.username || "").trim();
    if (!username) throw new Error("Tên tài khoản (username) không được để trống.");

    const acc = normalizeAccount({
      ...data,
      id: `acc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    });
    this.accounts.push(acc);
    this.store.saveAccounts(this.accounts);
    this._createInstance(acc);
    this._touchDataUpdated();
    this.emit("accountsUpdated", this.getAccountsWithState());
    return acc;
  }

  bulkImportAccounts(linesText, defaultMapId = "3") {
    const lines = String(linesText || "")
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith("#"));

    const added = [];
    for (const line of lines) {
      // Định dạng hỗ trợ: username | username:password | username:password:mapId | username:password:mapId:proxy
      const parts = line.split(/[|,\t]/).length > 1
        ? line.split(/[|,\t]/).map(s => s.trim())
        : line.split(":").map(s => s.trim());

      const username = parts[0];
      if (!username) continue;
      const password = parts[1] || "";
      const mapId = (parts[2] && this.settings.maps[parts[2]]) ? parts[2] : defaultMapId;
      const proxy = parts.length > 3 ? parts.slice(3).join(":") : "";

      const acc = normalizeAccount({
        id: `acc_${Date.now()}_${added.length}_${Math.random().toString(36).slice(2, 6)}`,
        username,
        password,
        mapId,
        proxy,
        autoReconnect: true
      });
      this.accounts.push(acc);
      this._createInstance(acc);
      added.push(acc);
    }

    if (added.length > 0) {
      this.store.saveAccounts(this.accounts);
      this._touchDataUpdated();
      this.emit("accountsUpdated", this.getAccountsWithState());
    }
    return added;
  }

  updateAccount(id, patch) {
    const idx = this.accounts.findIndex(a => a.id === id);
    if (idx === -1) throw new Error("Không tìm thấy tài khoản.");

    const current = this.accounts[idx];
    const updated = normalizeAccount({
      ...current,
      ...patch,
      id: current.id
    });

    this.accounts[idx] = updated;
    this.store.saveAccounts(this.accounts);

    const inst = this.instances.get(id);
    if (inst) {
      inst.updateAccount(updated);
    }
    this._touchDataUpdated();
    this.emit("accountsUpdated", this.getAccountsWithState());
    return updated;
  }

  deleteAccount(id) {
    const idx = this.accounts.findIndex(a => a.id === id);
    if (idx === -1) throw new Error("Không tìm thấy tài khoản.");

    const inst = this.instances.get(id);
    if (inst) {
      inst.stop();
      this.instances.delete(id);
    }
    this.accounts.splice(idx, 1);
    this.store.saveAccounts(this.accounts);
    if (this.statsMap[id]) {
      delete this.statsMap[id];
      this._scheduleSaveStats();
    }
    this._touchDataUpdated();
    this.emit("accountsUpdated", this.getAccountsWithState());
    return true;
  }

  deleteMultipleAccounts(ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Error("Chưa chọn tài khoản nào để xóa.");
    }
    const idSet = new Set(ids);
    let deleted = 0;
    const remaining = [];
    for (const acc of this.accounts) {
      if (idSet.has(acc.id)) {
        const inst = this.instances.get(acc.id);
        if (inst) {
          inst.stop();
          this.instances.delete(acc.id);
        }
        if (this.statsMap[acc.id]) {
          delete this.statsMap[acc.id];
        }
        deleted++;
      } else {
        remaining.push(acc);
      }
    }
    this.accounts = remaining;
    this.store.saveAccounts(this.accounts);
    this._scheduleSaveStats();
    this._touchDataUpdated();
    this.emit("accountsUpdated", this.getAccountsWithState());
    return deleted;
  }

  startBot(id) {
    this._checkMemoryGuard();
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    inst.start();
    return inst.getState();
  }

  stopBot(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    inst.stop();
    return inst.getState();
  }

  async rewarpBot(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.rewarp();
  }

  scanBot(id, radius = 12) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.scanNearbyEntities(radius);
  }

  async checkBotMoney(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.checkMoneyViaCommand();
  }

  async checkBotPing(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.checkPing(false);
  }

  async checkAllBotsPing(ids = null) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : this.accounts.map(a => a.id);

    const results = [];
    const batchSize = 5;
    for (let i = 0; i < targetIds.length; i += batchSize) {
      const slice = targetIds.slice(i, i + batchSize);
      const batchRes = await Promise.all(slice.map(async (id) => {
        const inst = this.instances.get(id);
        if (!inst) return null;
        try {
          return await inst.checkPing(false);
        } catch (err) {
          return {
            id: inst.account.id,
            username: inst.account.username,
            pingMs: null,
            error: err.message
          };
        }
      }));
      for (const item of batchRes) {
        if (item) results.push(item);
      }
    }
    return {
      count: results.filter(r => typeof r.pingMs === "number").length,
      total: results.length,
      results
    };
  }

  getBotScoreboard(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.getScoreboardSnapshot();
  }

  getBotInventory(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.getInventorySnapshot();
  }

  getBotMastery(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.getMasterySnapshot();
  }

  async checkBotMastery(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.checkMasteryViaCommand();
  }

  async upgradeBotMastery(id, keyOrSlot, mode = "left") {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.upgradeMasteryViaCommand(keyOrSlot, mode);
  }

  async equipBotSlot(id, slot) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.equipSlot(slot);
  }

  getBotPv(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return { pv: inst.getCurrentPvSnapshot(), inventory: inst.getInventorySnapshot() };
  }

  async openBotPv(id, pvNumber) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.openPlayerVault(pvNumber);
  }

  closeBotPv(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.closePlayerVault();
  }

  async stashBotToPv(id, pvNumber, autoClose = false) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.stashInventoryToPv(pvNumber, autoClose);
  }

  async stashBotAutoPv(id, fromPv = 1, toPv = 4) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.stashInventoryAutoPv1To4(fromPv, toPv);
  }

  async shiftClickBotPv(id, slot) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.shiftClickWindowSlot(slot);
  }

  startBotCraft(id, type, options) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    if (!inst.bot || !inst.bot.entity || inst.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (inst.craftState.active) {
      throw new Error("Tài khoản đang chạy tác vụ Enchant/Reforge khác.");
    }
    inst.startCraftTask(type, options).catch(err => {
      inst.log(`[${type.toUpperCase()}] Lỗi không mong muốn: ${err.message}`, "error");
    });
    return { started: true, craft: inst.craftState };
  }

  stopBotCraft(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.stopCraftTask();
  }

  startBotDump(id, options = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    if (!inst.bot || !inst.bot.entity || inst.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (inst.dumpState.active) {
      throw new Error("Tài khoản đang thực hiện Gom đồ.");
    }
    if (inst.craftState.active) {
      throw new Error("Tài khoản đang chạy Auto Enchant/Reforge.");
    }
    inst.startGomDo(options).catch(err => {
      inst.log(`[GOM ĐỒ] Lỗi không mong muốn: ${err.message}`, "error");
    });
    return { started: true, dump: inst.dumpState };
  }

  stopBotDump(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.stopGomDo();
  }

  startMultipleDump(ids = [], options = {}) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : this.accounts.map(a => a.id);

    const started = [];
    const skipped = [];

    for (const id of targetIds) {
      const inst = this.instances.get(id);
      if (!inst || inst.shuttingDown || !inst.bot || !inst.bot.entity) {
        skipped.push({ id, username: inst?.account?.username || id, reason: "Chưa online" });
        continue;
      }
      if (inst.dumpState.active) {
        skipped.push({ id, username: inst.account.username, reason: "Đang Gom đồ" });
        continue;
      }
      if (inst.craftState.active) {
        skipped.push({ id, username: inst.account.username, reason: "Đang Craft" });
        continue;
      }
      started.push({ id, username: inst.account.username, inst });
    }

    // Chạy giãn cách nhẹ 900ms giữa các acc để không kẹt cổng AFK cùng 1 tick
    started.forEach((item, idx) => {
      setTimeout(() => {
        if (!item.inst.shuttingDown && item.inst.bot && item.inst.bot.entity && !item.inst.dumpState.active) {
          item.inst.startGomDo(options).catch(err => {
            item.inst.log(`[GOM ĐỒ] Lỗi không mong muốn: ${err.message}`, "error");
          });
        }
      }, idx * 900);
    });

    return {
      startedCount: started.length,
      startedUsers: started.map(x => x.username),
      skipped
    };
  }

  stopMultipleDump(ids = null) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : Array.from(this.instances.keys());
    let stopped = 0;
    for (const id of targetIds) {
      const inst = this.instances.get(id);
      if (inst && inst.dumpState.active) {
        inst.stopGomDo();
        stopped++;
      }
    }
    return stopped;
  }

  async scanBotMissions(id, options = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.scanGuildMissions(options, false);
  }

  startBotMissions(id, options = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    if (!inst.bot || !inst.bot.entity || inst.shuttingDown) {
      throw new Error("Tài khoản chưa online! Hãy bấm Chạy tài khoản trước.");
    }
    if (inst.missionState.active) {
      throw new Error("Tài khoản đang chạy chuỗi Nhiệm vụ.");
    }
    if (inst.craftState.active) {
      throw new Error("Tài khoản đang chạy Auto Enchant/Reforge.");
    }
    if (inst.dumpState.active) {
      throw new Error("Tài khoản đang Gom đồ.");
    }
    inst.startGuildMissions(options).catch(err => {
      inst.log(`[MISSION] Lỗi không mong muốn: ${err.message}`, "error");
    });
    return { started: true, mission: inst.missionState };
  }

  stopBotMissions(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.stopGuildMissions();
  }

  startMultipleMissions(ids = [], options = {}) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : this.accounts.map(a => a.id);

    const started = [];
    const skipped = [];

    for (const id of targetIds) {
      const inst = this.instances.get(id);
      if (!inst || inst.shuttingDown || !inst.bot || !inst.bot.entity) {
        skipped.push({ id, username: inst?.account?.username || id, reason: "Chưa online" });
        continue;
      }
      if (inst.missionState.active) {
        skipped.push({ id, username: inst.account.username, reason: "Đang làm nhiệm vụ" });
        continue;
      }
      if (inst.craftState.active || inst.dumpState.active) {
        skipped.push({ id, username: inst.account.username, reason: "Đang bận tác vụ khác" });
        continue;
      }
      started.push({ id, username: inst.account.username, inst });
    }

    if (started.length === 0) {
      throw new Error("Không có tài khoản Online hợp lệ nào để chạy Nhiệm vụ Guild!");
    }

    // Khởi chạy giãn nhẹ 800ms giữa mỗi acc để tránh giẫm lệnh /spawn cùng 1 tích tắc
    started.forEach((item, idx) => {
      setTimeout(() => {
        if (!item.inst.shuttingDown && item.inst.bot && item.inst.bot.entity && !item.inst.missionState.active) {
          item.inst.startGuildMissions(options).catch(err => {
            item.inst.log(`[MISSION] Lỗi không mong muốn: ${err.message}`, "error");
          });
        }
      }, idx * 800);
    });

    return {
      startedCount: started.length,
      startedUsers: started.map(x => x.username),
      skipped
    };
  }

  stopMultipleMissions(ids = null) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : Array.from(this.instances.keys());
    let stopped = 0;
    for (const id of targetIds) {
      const inst = this.instances.get(id);
      if (inst && inst.missionState.active) {
        inst.stopGuildMissions();
        stopped++;
      }
    }
    return stopped;
  }

  resetBotAfkPoints(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.resetAfkGiftPoints();
  }

  async checkBotAscension(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.checkAscensionViaCommand();
  }

  async checkAllOnlineAscension() {
    let checked = 0;
    for (const inst of this.instances.values()) {
      if (!inst.shuttingDown && inst.bot && inst.bot.entity && !inst.manualWindowBusy && !inst.craftState.active) {
        try {
          await inst.checkAscensionViaCommand();
          checked++;
        } catch (e) {}
      }
    }
    return checked;
  }

  getAllStats() {
    return this.accounts.map(acc => {
      const inst = this.instances.get(acc.id);
      const state = inst ? inst.getState() : null;
      return {
        id: acc.id,
        username: acc.username,
        mapId: acc.mapId,
        mapName: state?.mapName || acc.mapId,
        running: Boolean(state?.running),
        status: state?.status || "stopped",
        statusText: state?.statusText || "Đã dừng",
        stats: state?.stats || this.statsMap[acc.id] || {}
      };
    });
  }

  sendChat(id, message) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error("Không tìm thấy tài khoản.");
    return inst.sendChat(message);
  }

  broadcastChat(message, ids = null) {
    let count = 0;
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : Array.from(this.instances.keys());

    for (const id of targetIds) {
      const inst = this.instances.get(id);
      if (inst && !inst.shuttingDown && inst.bot) {
        if (inst.sendChat(message)) count++;
      }
    }
    return count;
  }

  async startMultiple(ids = null) {
    this.bulkStopCancel = true;
    this.bulkLaunchCancel = false;
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : this.accounts.map(a => a.id);

    const delayMs = Math.max(1200, Number(this.settings.server?.staggerDelayMs ?? 2500));
    let started = 0;

    for (let i = 0; i < targetIds.length; i++) {
      if (this.bulkLaunchCancel) break;
      try {
        this._checkMemoryGuard();
      } catch (memErr) {
        this.emit("log", {
          id: `mem_${Date.now()}`,
          timestamp: Date.now(),
          time: new Date().toLocaleTimeString("vi-VN", { hour12: false }),
          accountId: "system",
          username: "SYSTEM",
          level: "error",
          message: memErr.message
        });
        break;
      }
      const inst = this.instances.get(targetIds[i]);
      if (!inst || !inst.shuttingDown) continue;

      inst.start();
      started++;

      if (delayMs > 0 && i < targetIds.length - 1) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
    return started;
  }

  getRunningIds(ids = null) {
    const targetIds = Array.isArray(ids) && ids.length > 0
      ? ids
      : this.accounts.map(a => a.id);
    return targetIds.filter(id => {
      const inst = this.instances.get(id);
      return Boolean(inst && !inst.shuttingDown);
    });
  }

  async stopMultiple(ids = null, opts = {}) {
    this.bulkLaunchCancel = true;
    this.bulkStopCancel = false;
    const runningIds = this.getRunningIds(ids);
    const delayMs = opts.immediate
      ? 0
      : Math.max(0, Number(this.settings.server?.staggerDelayMs ?? 2500));

    let stopped = 0;
    for (let i = 0; i < runningIds.length; i++) {
      if (!opts.immediate && this.bulkStopCancel) break;
      const inst = this.instances.get(runningIds[i]);
      if (!inst || inst.shuttingDown) continue;

      inst.stop();
      stopped++;

      if (delayMs > 0 && i < runningIds.length - 1) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
    return stopped;
  }

  getLogs(accountId = null) {
    if (accountId === "pinned") {
      return this.globalLogs.filter(e => this.pinnedIds.has(e.accountId));
    }
    if (accountId && accountId !== "all") {
      const inst = this.instances.get(accountId);
      return inst ? inst.logs : [];
    }
    return this.globalLogs;
  }

  clearLogs(accountId = null) {
    if (accountId && accountId !== "all") {
      const inst = this.instances.get(accountId);
      if (inst) inst.logs = [];
    } else {
      this.globalLogs = [];
      for (const inst of this.instances.values()) {
        inst.logs = [];
      }
    }
  }

  shutdownAll() {
    this.stopMultiple(null, { immediate: true });
  }
}

module.exports = BotManager;
