const DEFAULT_SETTINGS = {
  server: {
    host: "mc.luckyvn.com",
    port: 25565,
    version: "1.20.4",
    auth: "offline",
    lobbyCommand: "/boxmining",
    warpCommand: "/warps",
    autoclickCommand: "/autoclick",
    reconnectDelayMs: 6000,
    staggerDelayMs: 2500,
    autoAscensionMinutes: 5,
    lowCpuMode: true
  },

  maps: {
    "1": {
      id: "1",
      name: "Map 6 - Trực tiếp tại đảo Map 6",
      mode: "mine",
      warpSlot: 15,
      waypoints: [],
      minePosition: { x: 152, y: 105, z: -108 }
    },
    "2": {
      id: "2",
      name: "Map 7 - Trực tiếp tại đảo Map 7",
      mode: "mine",
      warpSlot: 16,
      waypoints: [],
      minePosition: { x: 22, y: 65, z: 20 }
    },
    "3": {
      id: "3",
      name: "Map 8 - Ascension 3 (Steampunk)",
      mode: "mine",
      warpSlot: 19,
      waypoints: [],
      minePosition: { x: -139, y: 73, z: 56 }
    },
    "2_direct": {
      id: "2_direct",
      name: "Map 9 - Trực tiếp tại đảo Map 9",
      mode: "mine",
      warpSlot: 20,
      waypoints: [],
      minePosition: { x: -12, y: 63, z: -14 }
    },
    "map1_mine": {
      id: "map1_mine",
      name: "Map 1 - Up Pre / Farm khối (29.4, 200, -36.4)",
      mode: "mine",
      warpSlot: 10,
      waypoints: [],
      minePosition: { x: 29.4, y: 200, z: -36.4 }
    },
    "map1_halloween": {
      id: "map1_halloween",
      name: "Map 1 - Đánh quái [HALLOWEEN] (47, 200, 11)",
      mode: "combat",
      warpSlot: 10,
      waypoints: [],
      minePosition: { x: 47, y: 200, z: 11 }
    },
    "map1_test": {
      id: "map1_test",
      name: "Map 1 TEST",
      mode: "idle",
      warpSlot: 10,
      waypoints: [],
      minePosition: { x: 0, y: 200, z: 0 }
    },
    "afk_zone": {
      id: "afk_zone",
      name: "AFK - Khu AFK (5024, 49, 5000)",
      mode: "afk",
      warpSlot: 0,
      portalPosition: { x: 0.3, y: 200, z: 17.3 },
      waypoints: [],
      minePosition: { x: 5024, y: 49, z: 5000 }
    }
  },

  autoTool: {
    enabled: true,
    checkIntervalMs: 200,
    switchCooldownMs: 250,
    hotbarOnly: false,
    avoidLowDurability: true,
    minDurabilityLeft: 5,
    customBlockTools: {}
  },

  combat: {
    enabled: true,
    targetTag: "[HALLOWEEN]",
    weaponSlot: 0,
    weaponKeyword: "",
    attackRange: 4.2,
    attackIntervalMs: 500,
    multiTarget: true,
    maxTargetsPerHit: 6,
    multiHitDelayMs: 15,
    sweepAttack: true,
    sweepRadius: 3.5,
    sweepCooldownMs: 625,
    sweepClusterCenter: true,
    lookAtTarget: true,
    chaseMobs: false,
    chaseRange: 10,
    maxDriftDistance: 2,
    rewarpDistance: 25
  },

  autoStash: {
    enabled: true,
    fromPv: 1,
    toPv: 4,
    minEmptyMainSlots: 0,
    checkIntervalMs: 5000,
    cooldownMs: 30000
  },

  navigation: {
    preferPaths: false,
    avoidTallObstacles: false,
    autoSprint: true
  }
};

const DEFAULT_ACCOUNTS = [
  {
    id: "acc_default_1",
    username: "Heung610",
    password: "",
    mapId: "3",
    auth: "offline",
    host: "",
    port: null,
    version: "",
    proxy: "",
    autoReconnect: true,
    note: "Tài khoản mẫu từ bot-v3.txt"
  }
];

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

module.exports = {
  DEFAULT_SETTINGS,
  DEFAULT_ACCOUNTS,
  clone
};
