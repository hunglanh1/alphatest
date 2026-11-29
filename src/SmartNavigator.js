const { Vec3 } = require("vec3");
const minecraftData = require("minecraft-data");
const { Movements, goals } = require("mineflayer-pathfinder");

const NAV_MC_DATA_CACHE = new Map();
function getNavMcData(version) {
  if (!version) return null;
  let d = NAV_MC_DATA_CACHE.get(version);
  if (!d) {
    d = minecraftData(version);
    NAV_MC_DATA_CACHE.set(version, d);
  }
  return d;
}
function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

const HAZARD_BLOCKS = new Set([
  "lava", "flowing_lava", "fire", "soul_fire", "cactus", "magma_block",
  "sweet_berry_bush", "wither_rose", "campfire", "soul_campfire",
  "powder_snow", "cobweb", "pointed_dripstone"
]);

const NON_PASSABLE_THIN = [
  "_fence", "_wall", "iron_bars", "glass_pane", "_pane"
];

// Các khối bàn/trạm tương tác (Smithing Table, Anvil, Enchanting Table, Chest...) -> tuyệt đối KHÔNG trèo lên nóc, phải đi vòng qua!
const AVOID_CLIMB_BLOCKS = new Set([
  "smithing_table", "crafting_table", "enchanting_table", "anvil",
  "chipped_anvil", "damaged_anvil", "furnace", "blast_furnace", "smoker",
  "chest", "trapped_chest", "ender_chest", "barrel", "lectern",
  "cartography_table", "fletching_table", "loom", "stonecutter",
  "grindstone", "brewing_stand", "cauldron", "water_cauldron",
  "lava_cauldron", "composter", "beehive", "bee_nest", "beacon",
  "hopper", "dispenser", "dropper", "jukebox", "note_block",
  "respawn_anchor", "lodestone", "bell", "spawner", "barrier"
]);

// Các khối trang trí / thấp có thể đi xuyên qua hoặc bước qua mà KHÔNG cần nhảy & KHÔNG coi là vật cản
// Lưu ý: KHÔNG đưa "head"/"skull" vào đây vì player_head có hitbox cứng cao 0.5 block (từ mud/dirt_path bước lên bị hụt 0.625 > 0.6!)
const WALK_THROUGH_PATTERNS = [
  "_carpet", "moss_carpet", "_pressure_plate", "_button", "torch",
  "_sign", "_banner", "rail", "lily_pad", "flower", "tulip", "poppy",
  "dandelion", "orchid", "allium", "bluet", "daisy", "cornflower",
  "lily_of_the_valley", "peony", "rose_bush", "sunflower", "lilac",
  "pink_petals", "leaf_litter", "short_grass", "tall_grass", "fern",
  "dead_bush", "sapling", "mushroom", "vine", "lever", "repeater",
  "comparator", "redstone_wire", "tripwire", "string", "candle",
  "amethyst_bud", "amethyst_cluster", "coral", "kelp", "seagrass",
  "sprouts", "roots", "fungus", "glow_lichen", "sculk_vein",
  "hanging_roots", "flower_pot", "lantern",
  "item_frame", "painting", "sugar_cane", "bamboo_sapling", "wheat",
  "carrots", "potatoes", "beetroots", "nether_wart", "sweet_berry"
];

const LOW_STEP_PATTERNS = [
  "_slab", "_stairs", "_trapdoor", "daylight_detector", "_bed", "snow", "head", "skull"
];

class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(node) {
    this.items.push(node);
    this._up(this.items.length - 1);
  }
  pop() {
    if (this.items.length === 0) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      this._down(0);
    }
    return top;
  }
  _up(i) {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].f <= this.items[i].f) break;
      [this.items[p], this.items[i]] = [this.items[i], this.items[p]];
      i = p;
    }
  }
  _down(i) {
    const n = this.items.length;
    while (true) {
      let s = i;
      const l = (i << 1) + 1;
      const r = l + 1;
      if (l < n && this.items[l].f < this.items[s].f) s = l;
      if (r < n && this.items[r].f < this.items[s].f) s = r;
      if (s === i) break;
      [this.items[i], this.items[s]] = [this.items[s], this.items[i]];
      i = s;
    }
  }
}

class SmartNavigator {
  constructor(botInstance) {
    this.owner = botInstance;
  }

  get bot() {
    return this.owner.bot;
  }

  log(msg, level = "info") {
    this.owner.log(msg, level);
  }

  sleep(ms) {
    return this.owner.sleep(ms);
  }

  getNavConfig() {
    const settings = this.owner.getSettings ? this.owner.getSettings() : {};
    const nav = settings.navigation || {};
    return {
      preferPaths: false,
      avoidTallObstacles: false,
      autoSprint: nav.autoSprint !== false
    };
  }

  // ==================== PHÂN TÍCH ĐỊA HÌNH ====================
  isWater(block) {
    if (!block || !block.name) return false;
    return block.name === "water" || block.name === "flowing_water";
  }

  isHazard(block) {
    if (!block || !block.name) return false;
    return HAZARD_BLOCKS.has(block.name);
  }

  isAvoidClimbStation(block) {
    if (!block || !block.name) return false;
    const n = String(block.name).toLowerCase();
    return AVOID_CLIMB_BLOCKS.has(n) || n.endsWith("_shulker_box");
  }

  isTallFenceOrWall(block) {
    if (!block || !block.name) return false;
    const n = block.name;
    if (n.endsWith("_fence_gate")) {
      return !(block._properties && block._properties.open === true);
    }
    return NON_PASSABLE_THIN.some(suffix => n.endsWith(suffix));
  }

  /**
   * Đo chiều cao hộp va chạm thực tế của 1 block:
   * - 0: đi xuyên qua
   * - <= 0.6: tự bước qua mượt KHÔNG cần nhảy (thảm, slab đáy, cầu thang, tuyết mỏng...)
   * - ~1.0: cao bằng 1 block đất (nhảy 1 nhịp)
   * - >= 1.5: hàng rào / tường / bàn tương tác (tuyệt đối đi vòng qua!)
   */
  getBlockHeight(block) {
    if (!block || !block.name) return 0;
    const n = String(block.name).toLowerCase();
    if (n === "air" || n === "cave_air" || n === "void_air") return 0;
    if (this.isWater(block)) return 0;
    if (this.isTallFenceOrWall(block)) return 1.5;

    if (WALK_THROUGH_PATTERNS.some(p => n.includes(p))) {
      return n.includes("carpet") || n.includes("pressure_plate") || n.includes("lily_pad") ? 0.0625 : 0;
    }

    const props = typeof block.getProperties === "function" ? block.getProperties() : (block._properties || {});

    if (n.endsWith("_stairs")) {
      // Cầu thang úp ngược (half === "top") có mặt trên cao đúng 1.0 block (không phải 0.5!)
      if (props.half === "top") return 1.0;
      return 0.5;
    }
    if (n.endsWith("_slab")) {
      const t = props.type;
      if (t === "double" || t === "top") return 1.0;
      return 0.5;
    }
    if (n === "snow") {
      const layers = Number(props.layers) || 1;
      // Tuyết 1 lớp không có va chạm; 2..8 lớp có chiều cao (layers - 1) * 0.125
      if (layers <= 1) return 0;
      return Math.min(1.0, (layers - 1) * 0.125);
    }
    if (n.endsWith("_trapdoor")) {
      // Cửa sập dựng đứng (open === true) hoặc gắn mép trên (half === "top") cao đúng 1.0 block (thường dùng làm lan can viền bệ!)
      if (props.open === true || props.open === "true" || props.half === "top") return 1.0;
      return 0.1875;
    }
    if (n === "dirt_path" || n === "grass_path" || n === "farmland") return 0.9375;
    if (n === "soul_sand" || n === "mud") return 0.875;
    if (n.includes("head") || n.includes("skull")) return 0.5;

    if (Array.isArray(block.shapes)) {
      if (block.shapes.length === 0) return 0;
      let maxY = 0;
      for (const s of block.shapes) {
        if (Array.isArray(s) && s.length >= 5 && typeof s[4] === "number" && s[4] > maxY) {
          maxY = s[4];
        }
      }
      if (maxY > 0) return maxY;
    }

    if (block.boundingBox === "empty") return 0;
    if (LOW_STEP_PATTERNS.some(p => n.includes(p))) return 0.5;
    return block.boundingBox === "block" ? 1.0 : 0;
  }

  isSolid(block) {
    if (!block || !block.name) return false;
    if (this.isWater(block)) return false;
    return this.getBlockHeight(block) > 0.6;
  }

  isPassable(block, allowWater = false) {
    if (!block || !block.name) return true;
    if (this.isHazard(block)) return false;
    if (this.isWater(block)) return allowWater;
    if (this.isTallFenceOrWall(block)) return false;
    if (this.isAvoidClimbStation(block)) return false;
    const n = String(block.name).toLowerCase();
    // Cầu thang & slab là MẶT SÀN (floor ở y-1), KHÔNG được coi là ô trống ở chân (feet) để tránh A* chui xuống đi dọc rãnh bậc thang!
    if (n.endsWith("_stairs") || n.endsWith("_slab")) return false;
    return this.getBlockHeight(block) <= 0.6;
  }

  isWalkableFloor(block, allowWater = false) {
    if (!block || !block.name) return false;
    if (this.isHazard(block)) return false;
    if (this.isTallFenceOrWall(block)) return false;
    if (this.isAvoidClimbStation(block)) return false; // Không bao giờ nhảy lên nóc bàn Smithing/Anvil/Chest!
    if (this.isWater(block)) return allowWater;
    const h = this.getBlockHeight(block);
    return h >= 0.45 && h <= 1.05;
  }

  getBlockCached(cache, x, y, z) {
    const key = `${x},${y},${z}`;
    if (cache.has(key)) return cache.get(key);
    const b = this.bot ? this.bot.blockAt(new Vec3(x, y, z)) : null;
    cache.set(key, b);
    return b;
  }

  canStandAt(cache, x, y, z, allowWater = false) {
    const floor = this.getBlockCached(cache, x, y - 1, z);
    const feet = this.getBlockCached(cache, x, y, z);
    const head = this.getBlockCached(cache, x, y + 1, z);
    if (this.isHazard(floor) || this.isHazard(feet) || this.isHazard(head)) return false;
    // Cho phép đứng trên thảm trải phía trên đèn/dây ẩn (miễn không phải nước/rào/bàn)
    const feetIsCarpet = Boolean(feet && feet.name && String(feet.name).toLowerCase().includes("carpet"));
    const floorOk = this.isWalkableFloor(floor, allowWater) || (feetIsCarpet && !this.isTallFenceOrWall(floor) && !this.isAvoidClimbStation(floor) && (allowWater || !this.isWater(floor)));
    if (!floorOk) return false;
    if (!this.isPassable(feet, allowWater)) return false;
    if (this.isTallFenceOrWall(head) || this.isAvoidClimbStation(head) || this.getBlockHeight(head) > 0.25) return false;
    if (this.isWater(head)) return false;
    return true;
  }

  getObstacleHeightAt(cache, x, baseY, z, allowWater = false) {
    const b0 = this.getBlockCached(cache, x, baseY, z);
    if (this.isTallFenceOrWall(b0) || this.isAvoidClimbStation(b0)) return 2;
    const h0 = this.getBlockHeight(b0);
    if (h0 <= 0.6 && !this.isHazard(b0) && (allowWater || !this.isWater(b0))) {
      const b1 = this.getBlockCached(cache, x, baseY + 1, z);
      if (this.isTallFenceOrWall(b1) || this.isAvoidClimbStation(b1) || this.getBlockHeight(b1) > 0.25) return 2;
      return 0;
    }
    const b1 = this.getBlockCached(cache, x, baseY + 1, z);
    const b2 = this.getBlockCached(cache, x, baseY + 2, z);
    if (this.isTallFenceOrWall(b1) || this.isAvoidClimbStation(b1) || this.getBlockHeight(b1) > 0.6 || this.getBlockHeight(b2) > 0.25) {
      return 2;
    }
    return 1;
  }

  computeTerrainCost(cache, x, y, z, allowWater, minSafeY = null) {
    // Đi thẳng trực tiếp tới đích: KHÔNG chạy theo đường mòn / cầu thang / rãnh bậc thang,
    // và KHÔNG né vật thể thấp dưới đất nếu đi qua được!
    let mult = 1.0;
    const floor = this.getBlockCached(cache, x, y - 1, z);
    const feet = this.getBlockCached(cache, x, y, z);

    if (this.isWater(floor) || this.isWater(feet)) {
      mult += allowWater ? 0.25 : 5.0;
    }

    // Nếu ô này là rãnh bậc thang lõm (floor là _stairs có tường phẳng cao hơn kẹp 2 bên) -> cộng nhẹ phí để không chạy dọc theo rãnh,
    // nhưng vẫn băng ngang qua bình thường nếu đường thẳng đi cắt ngang qua nó!
    const floorName = String(floor?.name || "").toLowerCase();
    if (floorName.endsWith("_stairs")) {
      mult += 0.35;
    }

    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    let nearHazards = 0;
    let nearDropEdge = 0;
    for (const [dx, dz] of dirs) {
      const nbFloor = this.getBlockCached(cache, x + dx, y - 1, z + dz);
      const nbFeet = this.getBlockCached(cache, x + dx, y, z + dz);
      if (this.isHazard(nbFloor) || this.isHazard(nbFeet)) nearHazards++;
      if (!allowWater && (this.isWater(nbFloor) || this.isWater(nbFeet))) nearDropEdge++;
      if (minSafeY != null && !this.isSolid(nbFloor) && !this.canStandAt(cache, x + dx, y, z + dz, allowWater)) {
        nearDropEdge++;
      }
    }

    mult += nearHazards * 1.5 + nearDropEdge * 0.6;
    return mult;
  }

  /**
   * Kiểm tra đoạn thẳng nối từ điểm A đến điểm B có đi thẳng qua được không (cho phép bước/nhảy qua bậc 1 block & vật thể thấp dưới đất,
   * chỉ chặn khi gặp tường >= 2 block, hàng rào, bàn tương tác, dung nham/lửa, nước hoặc hố sâu).
   */
  hasStraightWalkableLine(cache, a, b, allowWater = false, minSafeY = null, blockedSet = null) {
    const ax = a.x + 0.5;
    const az = a.z + 0.5;
    const bx = b.x + 0.5;
    const bz = b.z + 0.5;
    const dist = Math.hypot(bx - ax, bz - az);
    if (dist <= 0.8) return true;
    if (dist > 28) return false;

    const dirX = (bx - ax) / dist;
    const dirZ = (bz - az) / dist;
    const rightX = -dirZ;
    const rightZ = dirX;

    const steps = Math.max(2, Math.ceil(dist / 0.45));
    let curY = a.y;

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const px = ax + (bx - ax) * t;
      const pz = az + (bz - az) * t;

      // Kiểm tra tâm đường đi để cập nhật độ cao bước (cho phép bước lên +1 hoặc xuống -2 tự nhiên trên đường thẳng)
      const cx = Math.floor(px);
      const cz = Math.floor(pz);
      if (blockedSet && blockedSet.has(`${cx},${cz}`)) return false;

      let nextY = null;
      const candOffsets = minSafeY != null ? [0, 1, -1] : [0, 1, -1, -2];
      for (const dy of candOffsets) {
        const cy = curY + dy;
        if (minSafeY != null && curY >= minSafeY && cy < minSafeY) continue;
        if (this.canStandAt(cache, cx, cy, cz, allowWater)) {
          nextY = cy;
          break;
        }
      }
      if (nextY === null) return false;

      // Nếu bước lên +1, đảm bảo không đụng trần & không phải tường/rào/bàn
      if (nextY > curY) {
        const ceilNow = this.getBlockCached(cache, cx, nextY + 1, cz);
        const obsH = this.getObstacleHeightAt(cache, cx, curY, cz, allowWater);
        if (obsH >= 2 || this.getBlockHeight(ceilNow) > 0.25) return false;
      }

      // Kiểm tra 2 bên vai (±0.26m) để không đâm vào tường/bàn/rào nằm sát đường thẳng
      for (const side of [-0.26, 0.26]) {
        const sx = Math.floor(px + rightX * side);
        const sz = Math.floor(pz + rightZ * side);
        if (sx === cx && sz === cz) continue;
        if (blockedSet && blockedSet.has(`${sx},${sz}`)) return false;
        const obsS = this.getObstacleHeightAt(cache, sx, nextY, sz, allowWater);
        if (obsS >= 2) return false;
        const sf = this.getBlockCached(cache, sx, nextY, sz);
        if (this.isHazard(sf) || (!allowWater && this.isWater(sf))) return false;
        if (minSafeY != null && nextY >= minSafeY) {
          const sFloor = this.getBlockCached(cache, sx, nextY - 1, sz);
          if (!this.isWalkableFloor(sFloor, allowWater)) return false;
        }
      }

      curY = nextY;
    }

    return Math.abs(curY - b.y) <= 1;
  }

  /**
   * Làm mượt lộ trình A* (String-Pulling): rút gọn toàn bộ đường bậc thang ziczac thành các đoạn THẲNG TẮP!
   * Nhường Event Loop định kỳ (setImmediate) để không bao giờ chặn gói keep_alive gây tăng ping khi nhiều bot cùng di chuyển.
   */
  async smoothPath(startNode, rawPath, cache, allowWater = false, minSafeY = null, blockedSet = null) {
    if (!Array.isArray(rawPath) || rawPath.length <= 2) return rawPath || [];
    const smoothed = [];
    let anchor = startNode;
    let idx = 0;
    let iters = 0;

    while (idx < rawPath.length) {
      let farthest = idx;
      const maxLook = Math.min(rawPath.length - 1, idx + 24);
      for (let j = maxLook; j > idx; j--) {
        if (this.hasStraightWalkableLine(cache, anchor, rawPath[j], allowWater, minSafeY, blockedSet)) {
          farthest = j;
          break;
        }
      }
      const chosen = rawPath[farthest];
      smoothed.push(chosen);
      anchor = chosen;
      idx = farthest + 1;
      if (++iters % 6 === 0) await yieldEventLoop();
    }

    return smoothed;
  }

  // ==================== THUẬT TOÁN A* 3D NHẬN DIỆN ĐỊA HÌNH & ĐƯỜNG MÒN (NON-BLOCKING) ====================
  async findSmartPath(startPos, goalPos, opts = {}) {
    if (!this.bot || !this.bot.world) return null;

    const preferPaths = opts.preferPaths !== false;
    const allowWater = Boolean(opts.allowWater);
    const minSafeY = typeof opts.minSafeY === "number" ? opts.minSafeY : null;
    const maxNodes = opts.maxNodes || 4200;
    const blockedSet = opts.blockedSet || new Set();

    const cache = new Map();
    const sx = Math.floor(startPos.x);
    // +0.52 giúp khi đang đứng trên rãnh cầu thang/slab cao 0.5 (vd Y=100.5) sẽ quy về đúng mặt sàn Y=101 thay vì tụt xuống rãnh Y=100!
    let sy = Math.floor(startPos.y + 0.52);
    const sz = Math.floor(startPos.z);

    if (!this.canStandAt(cache, sx, sy, sz, allowWater)) {
      for (const dy of [-1, 1, -2]) {
        if (this.canStandAt(cache, sx, sy + dy, sz, allowWater)) {
          sy += dy;
          break;
        }
      }
    }

    const gx = Math.floor(goalPos.x);
    const gy = Math.floor(goalPos.y + 0.52);
    const gz = Math.floor(goalPos.z);

    const keyOf = (x, y, z) => `${x},${y},${z}`;
    const heuristic = (x, y, z) => {
      const dx = Math.abs(x - gx);
      const dz = Math.abs(z - gz);
      const dy = Math.abs(y - gy);
      // Khoảng cách thẳng Euclid (ưu tiên tuyệt đối đường thẳng ngắn nhất, không bẻ vòng!)
      return Math.hypot(dx, dz) + dy * 1.15;
    };

    const open = new MinHeap();
    const gScore = new Map();
    const cameFrom = new Map();
    const closed = new Set();

    const startKey = keyOf(sx, sy, sz);
    gScore.set(startKey, 0);
    open.push({ x: sx, y: sy, z: sz, key: startKey, g: 0, f: heuristic(sx, sy, sz) });

    let bestPartial = { x: sx, y: sy, z: sz, key: startKey, dist: Math.hypot(sx - gx, sy - gy, sz - gz) };
    let expanded = 0;

    const DIRS = [
      [1, 0, 1.0], [-1, 0, 1.0], [0, 1, 1.0], [0, -1, 1.0],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]
    ];

    while (open.size > 0 && expanded < maxNodes) {
      const cur = open.pop();
      if (closed.has(cur.key)) continue;
      closed.add(cur.key);
      expanded++;
      // Nhường Event Loop mỗi 90 node để gói keep_alive luôn trả lời tức thì -> giữ ping ổn định mượt lúc di chuyển!
      if (expanded % 90 === 0) {
        await yieldEventLoop();
        if (!this.bot || !this.bot.world) return null;
      }

      const dGoalXZ = Math.hypot(cur.x - gx, cur.z - gz);
      const dGoalY = Math.abs(cur.y - gy);
      const dGoal3D = Math.hypot(cur.x - gx, cur.y - gy, cur.z - gz);

      if (dGoal3D < bestPartial.dist) {
        bestPartial = { x: cur.x, y: cur.y, z: cur.z, key: cur.key, dist: dGoal3D };
      }

      if (dGoalXZ <= 0.5 && dGoalY <= 1) {
        bestPartial = { x: cur.x, y: cur.y, z: cur.z, key: cur.key, dist: 0 };
        break;
      }

      for (const [dx, dz, baseStep] of DIRS) {
        const nx = cur.x + dx;
        const nz = cur.z + dz;
        const isDiag = dx !== 0 && dz !== 0;

        if (isDiag) {
          const b1 = this.getBlockCached(cache, cur.x + dx, cur.y, cur.z);
          const b2 = this.getBlockCached(cache, cur.x, cur.y, cur.z + dz);
          const h1 = this.getBlockCached(cache, cur.x + dx, cur.y + 1, cur.z);
          const h2 = this.getBlockCached(cache, cur.x, cur.y + 1, cur.z + dz);
          const b1Name = String(b1?.name || "").toLowerCase();
          const b2Name = String(b2?.name || "").toLowerCase();
          // CẤM cắt góc chéo qua cạnh cầu thang/slab/khối vuông đặt cạnh nhau (dễ kẹt vai ở khe giao nhau!)
          const cornerTooTight =
            b1Name.endsWith("_stairs") || b2Name.endsWith("_stairs") ||
            this.getBlockHeight(b1) > 0.35 || this.getBlockHeight(b2) > 0.35;
          if (
            cornerTooTight ||
            !this.isPassable(b1, allowWater) || !this.isPassable(b2, allowWater) ||
            this.getBlockHeight(h1) > 0.25 || this.getBlockHeight(h2) > 0.25 ||
            blockedSet.has(`${cur.x + dx},${cur.z}`) || blockedSet.has(`${cur.x},${cur.z + dz}`)
          ) {
            continue;
          }
          if (minSafeY != null && cur.y >= minSafeY) {
            const f1 = this.getBlockCached(cache, cur.x + dx, cur.y - 1, cur.z);
            const f2 = this.getBlockCached(cache, cur.x, cur.y - 1, cur.z + dz);
            if (!this.isWalkableFloor(f1, allowWater) || !this.isWalkableFloor(f2, allowWater)) {
              continue;
            }
          }
        }

        let targetY = null;
        let stepPenalty = 0;

        if (this.canStandAt(cache, nx, cur.y, nz, allowWater)) {
          targetY = cur.y;
        } else if (!isDiag && this.canStandAt(cache, nx, cur.y + 1, nz, allowWater)) {
          const ceilNow = this.getBlockCached(cache, cur.x, cur.y + 2, cur.z);
          const obsH = this.getObstacleHeightAt(cache, nx, cur.y, nz, allowWater);
          if (obsH <= 1 && this.getBlockHeight(ceilNow) <= 0.25) {
            targetY = cur.y + 1;
            stepPenalty = 0.6;
          }
        } else {
          const passFeet = this.isPassable(this.getBlockCached(cache, nx, cur.y, nz), allowWater);
          const passHead = this.getBlockHeight(this.getBlockCached(cache, nx, cur.y + 1, nz)) <= 0.25;
          if (passFeet && passHead) {
            // Cho phép nhảy xuống bậc từ -1 đến -6 (khi không khóa minSafeY) để bước xuống dễ dàng khỏi bệ spawn tròn trên cao ở Map 8/9!
            // Phạt tăng dần theo độ sâu để A* luôn ưu tiên cầu thang/dốc nhẹ (-1/-2) trước khi nhảy cao.
            const dropLevels = minSafeY != null ? [-1, -2, -3] : [-1, -2, -3, -4, -5, -6];
            for (const drop of dropLevels) {
              const candY = cur.y + drop;
              if (minSafeY != null && cur.y >= minSafeY && candY < minSafeY) {
                continue;
              }
              if (this.canStandAt(cache, nx, candY, nz, allowWater)) {
                targetY = candY;
                stepPenalty = drop === -1 ? 0.45 : Math.abs(drop) * 0.8;
                break;
              }
            }
          }
        }

        if (targetY === null) continue;
        const nKey = keyOf(nx, targetY, nz);
        if (closed.has(nKey) || blockedSet.has(`${nx},${nz}`)) continue;

        const terrainMult = this.computeTerrainCost(cache, nx, targetY, nz, allowWater, minSafeY);
        const tentativeG = cur.g + baseStep * terrainMult + stepPenalty;

        if (tentativeG < (gScore.get(nKey) ?? Infinity)) {
          gScore.set(nKey, tentativeG);
          cameFrom.set(nKey, cur);
          open.push({
            x: nx, y: targetY, z: nz, key: nKey,
            g: tentativeG,
            f: tentativeG + heuristic(nx, targetY, nz)
          });
        }
      }
    }

    const path = [];
    let traceKey = bestPartial.key;
    let traceNode = bestPartial;
    while (traceNode && traceKey !== startKey) {
      path.push({ x: traceNode.x, y: traceNode.y, z: traceNode.z });
      traceNode = cameFrom.get(traceKey);
      traceKey = traceNode ? traceNode.key : null;
    }
    path.reverse();

    const smoothedPath = await this.smoothPath({ x: sx, y: sy, z: sz }, path, cache, allowWater, minSafeY, blockedSet);

    return {
      path: smoothedPath,
      reachedGoal: bestPartial.dist <= 1.2,
      expanded
    };
  }

  /**
   * Chỉ kiểm tra ĐÚNG 1 ô ngay trước mặt KHI bot bị chạm ngang (isCollidedHorizontally)
   * để phân biệt: bậc 1 khối (nhảy kiểu Auto-Jump Minecraft) vs tường cao >= 2 khối (né sang bên).
   */
  _laTuongCaoTu2KhoiTruocMat(activeBot = this.bot) {
    if (!activeBot || !activeBot.entity || !activeBot.world) return false;
    const p = activeBot.entity.position;
    const yaw = activeBot.entity.yaw;
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    const standY = Math.floor(p.y + 0.25);
    const fx = Math.floor(p.x + dirX * 0.72);
    const fz = Math.floor(p.z + dirZ * 0.72);
    const bFoot = activeBot.blockAt(new Vec3(fx, standY, fz));
    const bHead = activeBot.blockAt(new Vec3(fx, standY + 1, fz));
    if (this.isTallFenceOrWall(bFoot)) return true;
    if (bHead && bHead.boundingBox === "block" && this.getBlockHeight(bHead) > 0.25) return true;
    return false;
  }

  _chonBenNeTuong2Khoi(activeBot = this.bot, lastSide = null) {
    if (!activeBot || !activeBot.entity || !activeBot.world) return lastSide || "right";
    const p = activeBot.entity.position;
    const yaw = activeBot.entity.yaw;
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    const rightX = -dirZ;
    const rightZ = dirX;
    const standY = Math.floor(p.y + 0.25);

    const isSideTallBlocked = (sign) => {
      const sx = Math.floor(p.x + rightX * (sign * 1.0) + dirX * 0.55);
      const sz = Math.floor(p.z + rightZ * (sign * 1.0) + dirZ * 0.55);
      const bf = activeBot.blockAt(new Vec3(sx, standY, sz));
      const bh = activeBot.blockAt(new Vec3(sx, standY + 1, sz));
      return this.isTallFenceOrWall(bf) || Boolean(bh && bh.boundingBox === "block" && this.getBlockHeight(bh) > 0.25);
    };

    const leftBlocked = isSideTallBlocked(-1);
    const rightBlocked = isSideTallBlocked(1);
    if (!rightBlocked && leftBlocked) return "right";
    if (!leftBlocked && rightBlocked) return "left";
    return lastSide || "right";
  }

  // ==================== ĐI THẲNG TỚI TỌA ĐỘ + AUTO-JUMP MINECRAFT (CHỈ NÉ TƯỜNG >= 2 KHỐI) ====================
  async navigateTo(tx, ty, tz, token, opts = {}) {
    const activeBot = this.bot;
    if (!activeBot || !activeBot.entity || !this.owner.isTokenValid(token)) return false;
    if (typeof this.owner.setLowCpuMode === "function") {
      this.owner.setLowCpuMode(false);
    }
    try { activeBot.physicsEnabled = true; } catch (e) {}

    const startNavSeq = this.owner.navAbortSeq || 0;
    const isCancelled = () => (
      (this.owner.navAbortSeq || 0) !== startNavSeq ||
      (typeof opts.shouldCancel === "function" ? Boolean(opts.shouldCancel()) : false)
    );
    if (isCancelled()) return false;

    const navCfg = this.getNavConfig();
    const minSafeY = typeof opts.minSafeY === "number" ? opts.minSafeY : null;
    const tag = opts.logTag || "MOVE";
    const destX = Number.isInteger(Number(tx)) ? Number(tx) + 0.5 : Number(tx);
    const destZ = Number.isInteger(Number(tz)) ? Number(tz) + 0.5 : Number(tz);

    const calcDist = () => {
      if (!activeBot || !activeBot.entity) return { kcXZ: 999, dy: 999, kc3D: 999 };
      const p = activeBot.entity.position;
      const dx = p.x - destX;
      const dy = Math.abs(p.y - ty);
      const dz = p.z - destZ;
      return {
        kcXZ: Math.hypot(dx, dz),
        dy,
        kc3D: Math.hypot(dx, dy, dz)
      };
    };

    const startDist = calcDist();
    this.log(`[${tag}] Đi thẳng tới (${tx}, ${ty}, ${tz}) — khoảng cách: ${startDist.kc3D.toFixed(1)}m...`);

    // Chờ tối đa 2.5s nếu chunk dưới chân vừa mới warp chưa kịp gửi tới (tránh physics.js bỏ qua tick vì blockAt == null)
    const chunkWaitEnd = Date.now() + 2500;
    while (Date.now() < chunkWaitEnd && activeBot.entity && !isCancelled() && this.owner.isTokenValid(token)) {
      if (activeBot.blockAt(activeBot.entity.position) != null) break;
      await this.sleep(80);
    }

    const deadline = Date.now() + (opts.timeoutMs || 90000);
    const stopRadius = opts.skipFinalAlign ? 0.85 : 0.65;

    // Bật chạy nhanh 1 LẦN khi bắt đầu di chuyển (không spam), và TẮT chạy nhanh ngay khi tới nơi hoặc đứng im!
    const sprintMinDist = opts.disableSprint ? Infinity : (minSafeY != null ? 2.2 : 1.35);
    let sprintEngaged = false;
    let sprintReleased = false;
    if (navCfg.autoSprint && !opts.disableSprint && startDist.kcXZ > sprintMinDist && !activeBot.entity.isInWater) {
      activeBot.setControlState("sprint", true);
      sprintEngaged = true;
    }

    let avoidSide = null;
    let avoidUntil = 0;

    try {
      while (Date.now() < deadline && this.owner.isTokenValid(token) && !isCancelled() && this.bot === activeBot) {
        const curD = calcDist();
        if (curD.kcXZ <= stopRadius && curD.dy <= 1.25) break;

        const p = activeBot.entity.position;
        // Xoay thẳng mượt về tọa độ đích (0.28 rad/nhịp, đồng bộ chuẩn lastSentYaw)
        const desiredYaw = Math.atan2(-(destX - p.x), -(destZ - p.z));
        let diffYaw = desiredYaw - activeBot.entity.yaw;
        while (diffYaw > Math.PI) diffYaw -= Math.PI * 2;
        while (diffYaw < -Math.PI) diffYaw += Math.PI * 2;

        if (Math.abs(diffYaw) > 0.04) {
          const maxStepYaw = 0.28;
          const clampedYaw = activeBot.entity.yaw + Math.max(-maxStepYaw, Math.min(maxStepYaw, diffYaw));
          try { await activeBot.look(clampedYaw, 0, true); } catch (e) {}
        }

        const inWaterNow = Boolean(activeBot.entity.isInWater);
        const collided = Boolean(activeBot.entity.isCollidedHorizontally);
        const now = Date.now();

        // Tắt chạy nhanh 1 lần khi áp sát đích hoặc xuống nước
        if (sprintEngaged && !sprintReleased && (inWaterNow || curD.kcXZ <= sprintMinDist)) {
          activeBot.setControlState("sprint", false);
          sprintReleased = true;
        }

        // Chuẩn Auto-Jump của Minecraft (không quét block khi đang đi thoáng!):
        // - Chạm ngang + block trước mặt cao >= 2 khối -> né sang bên thoáng (không nhảy đâm tường)
        // - Chạm ngang + bậc 1 khối -> bật jump tự nhảy kiểu Minecraft
        let hitTallWall = false;
        if (collided) {
          hitTallWall = this._laTuongCaoTu2KhoiTruocMat(activeBot);
          if (hitTallWall) {
            avoidSide = this._chonBenNeTuong2Khoi(activeBot, avoidSide);
            avoidUntil = now + 450;
          }
        }

        const dodgingTallWall = Boolean(avoidSide && now < avoidUntil);
        activeBot.setControlState("forward", true);
        activeBot.setControlState("back", false);
        activeBot.setControlState("left", Boolean(dodgingTallWall && avoidSide === "left"));
        activeBot.setControlState("right", Boolean(dodgingTallWall && avoidSide === "right"));
        activeBot.setControlState("sneak", false);

        const vanillaAutoJump = !opts.disableJump && activeBot.entity.onGround && collided && !hitTallWall;
        activeBot.setControlState("jump", Boolean(inWaterNow || vanillaAutoJump));

        await this.sleep(55);
      }
    } finally {
      // Đảm bảo LUÔN tắt chạy nhanh khi đã tới nơi / dừng di chuyển!
      try { activeBot.setControlState("sprint", false); } catch (e) {}
      if (!opts.skipFinalAlign) {
        try { activeBot.clearControlStates(); } catch (e) {}
      }
    }

    if (!opts.skipFinalAlign) {
      if (!this.owner.isTokenValid(token) || isCancelled() || this.bot !== activeBot) return false;
      await this.owner.canChinhChinhXacViTri(tx, ty, tz, token, opts.alignMs || 6000, opts.tolerance || 0.28);
    } else {
      if (!this.owner.isTokenValid(token) || isCancelled() || this.bot !== activeBot) return false;
    }
    return true;
  }

  /**
   * Kiểm tra ô đích (nx, ny, nz) của A* có thực sự là bậc 1 block hợp lệ để nhảy lên không (không phải bàn/rào/tường).
   */
  _coTheNhayLenO(nx, ny, nz) {
    if (!this.bot || !this.bot.world) return false;
    const floor = this.bot.blockAt(new Vec3(nx, ny - 1, nz));
    const feet = this.bot.blockAt(new Vec3(nx, ny, nz));
    const head = this.bot.blockAt(new Vec3(nx, ny + 1, nz));
    if (!floor || this.isTallFenceOrWall(floor) || this.isAvoidClimbStation(floor) || this.isHazard(floor)) return false;
    if (this.isTallFenceOrWall(feet) || this.isAvoidClimbStation(feet) || this.getBlockHeight(feet) > 0.6) return false;
    if (this.isTallFenceOrWall(head) || this.isAvoidClimbStation(head) || this.getBlockHeight(head) > 0.25) return false;
    return true;
  }

  /**
   * Đo chiều cao va chạm thực tế theo hướng tiếp cận của bot:
   * - Cầu thang (half=bottom) chỉ cao 0.5 khi bot đi THUẬN chiều mặt thấp lên mặt cao (dot > 0.65).
   * - Đi vào LƯNG hoặc CẠNH NGANG cầu thang (vd chỗ block vuông đặt cạnh cầu thang) -> thực tế đụng mặt đứng 1.0 block!
   */
  _getDirectionalBlockHeight(block, dirX, dirZ, forceStairTall = false) {
    if (!block || !block.name) return 0;
    const n = String(block.name).toLowerCase();
    if (n.endsWith("_stairs")) {
      const props = typeof block.getProperties === "function" ? block.getProperties() : (block._properties || {});
      if (forceStairTall || props.half === "top") return 1.0;
      const facing = props.facing;
      let ax = 0;
      let az = 0;
      if (facing === "north") az = -1;
      else if (facing === "south") az = 1;
      else if (facing === "east") ax = 1;
      else if (facing === "west") ax = -1;
      // Chỉ coi là bậc thấp 0.5 nếu đi thẳng thuận hướng bậc cầu thang; đâm vào lưng/cạnh ngang là tường cao 1.0!
      const dot = dirX * ax + dirZ * az;
      return dot > 0.65 ? 0.5 : 1.0;
    }
    return this.getBlockHeight(block);
  }

  /**
   * Khi bot đang đụng ngang (isCollidedHorizontally) mà không thể nhảy (vd 1 bên vai vướng mép block vuông đặt cạnh cầu thang):
   * Kiểm tra vai trái vs vai phải xem bên nào đang bị vướng để lách tức thì sang bên thoáng / về phía tâm node!
   */
  _chonHuongLachVai(node, allowWater = false) {
    if (!this.bot || !this.bot.entity || !this.bot.world) return null;
    const p = this.bot.entity.position;
    const yaw = this.bot.entity.yaw;
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    // Trong Mineflayer: yaw=0 nhìn hướng -Z (North); bên phải (strafe right) là +X = (-dirZ, dirX), bên trái (strafe left) là -X = (dirZ, -dirX)
    const rightX = -dirZ;
    const rightZ = dirX;
    const standY = Math.floor(p.y + 0.25);

    const isSideBlocked = (sideSign) => {
      for (const dist of [0.36, 0.58]) {
        const sx = Math.floor(p.x + dirX * dist + rightX * (sideSign * 0.31));
        const sz = Math.floor(p.z + dirZ * dist + rightZ * (sideSign * 0.31));
        const bFoot = this.bot.blockAt(new Vec3(sx, standY, sz));
        const bHead = this.bot.blockAt(new Vec3(sx, standY + 1, sz));
        const hFoot = this._getDirectionalBlockHeight(bFoot, dirX, dirZ, false);
        const hHead = this.getBlockHeight(bHead);
        if (
          this.isTallFenceOrWall(bFoot) || this.isAvoidClimbStation(bFoot) ||
          this.isTallFenceOrWall(bHead) || this.isAvoidClimbStation(bHead) ||
          hFoot > 0.6 || hHead > 0.25 || (!allowWater && this.isWater(bFoot))
        ) {
          return true;
        }
      }
      return false;
    };

    const leftBlocked = isSideBlocked(-1);
    const rightBlocked = isSideBlocked(1);
    if (leftBlocked && !rightBlocked) return "right";
    if (rightBlocked && !leftBlocked) return "left";

    // Nếu cả 2 hoặc không rõ bên nào, ưu tiên lách về phía tâm ô đích (node.x + 0.5, node.z + 0.5)
    if (node) {
      const toNodeX = (node.x + 0.5) - p.x;
      const toNodeZ = (node.z + 0.5) - p.z;
      const lateralDot = toNodeX * rightX + toNodeZ * rightZ;
      if (Math.abs(lateralDot) > 0.04) {
        return lateralDot > 0 ? "right" : "left";
      }
    }
    return null;
  }

  /**
   * CHỈ trả về true khi phía trước (quét 3 tia đúng bề rộng vai 0.6m => ±0.30m) có khối cao vượt ngưỡng tự bước 0.60 block
   * và nằm trong tầm nhảy 1 block đất (0.605 < stepRise <= 1.25), KHÔNG nhảy trên thảm/slab/đi thuận cầu thang hay bàn/tường!
   */
  _coBac1BlockTruocMat(allowWater = false, wider = false) {
    if (!this.bot || !this.bot.entity || !this.bot.world) return false;
    const p = this.bot.entity.position;
    const yaw = this.bot.entity.yaw;
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    // Vector ngang vuông góc với hướng nhìn để kiểm tra 2 bên vai (hitbox người chơi rộng 0.6m => bán kính 0.30m)
    const rightX = -dirZ;
    const rightZ = dirX;

    // QUAN TRỌNG: cộng +0.25 trước Math.floor để khi đứng trên mud (0.875), soul_sand (0.875), dirt_path (0.9375)
    // vẫn ra ĐÚNG tầng Y mặt đường thay vì tụt xuống tầng âm dưới lòng đất!
    const standY = Math.floor(p.y + 0.25);
    const myX = Math.floor(p.x);
    const myZ = Math.floor(p.z);

    const dists = wider ? [0.35, 0.56, 0.82] : [0.40, 0.66, 0.92];
    const sideOffsets = [0, -0.30, 0.30];
    const checked = new Set();

    for (const dist of dists) {
      for (const side of sideOffsets) {
        const cx = Math.floor(p.x + dirX * dist + rightX * side);
        const cz = Math.floor(p.z + dirZ * dist + rightZ * side);
        if (cx === myX && cz === myZ) continue;
        const ck = `${cx},${cz}`;
        if (checked.has(ck)) continue;
        checked.add(ck);

        const bFoot = this.bot.blockAt(new Vec3(cx, standY, cz));
        const bHead = this.bot.blockAt(new Vec3(cx, standY + 1, cz));
        const bAbove = this.bot.blockAt(new Vec3(cx, standY + 2, cz));

        if (this.isTallFenceOrWall(bFoot) || this.isAvoidClimbStation(bFoot) || this.isHazard(bFoot)) continue;

        const footH = this._getDirectionalBlockHeight(bFoot, dirX, dirZ, wider);
        const headH = this.getBlockHeight(bHead);
        const aboveH = this.getBlockHeight(bAbove);

        // Nếu phía trên bFoot bị tường/bàn/rào chắn đầu -> không thể nhảy lên ô này
        if (this.isTallFenceOrWall(bHead) || this.isAvoidClimbStation(bHead) || headH > 0.6) continue;
        if (this.isTallFenceOrWall(bAbove) || this.isAvoidClimbStation(bAbove) || aboveH > 0.25) continue;

        // Tính đúng độ cao mặt trên thực tế (kể cả trường hợp block len có phủ thêm tấm thảm 0.0625 ở tầng trên!)
        const topSurfaceY = footH > 0.6
          ? standY + footH + (headH <= 0.6 ? headH : 0)
          : standY + footH;
        const stepRise = topSurfaceY - p.y;

        // Minecraft tự bước mượt <= 0.60 block; nhảy 1 nhịp vượt tối đa ~1.25 block
        // (từ mud 0.875 lên wool 1.0 là 1.125; lên wool+carpet là 1.1875; từ mud lên player_head 0.5 là 0.625)
        if (stepRise > 0.605 && stepRise <= 1.25) {
          return true;
        }
      }
    }
    return false;
  }

  async _fallbackPathfinder(tx, ty, tz, token, isCancelled, allowWater, minSafeY = null) {
    const activeBot = this.bot;
    if (!activeBot || !activeBot.entity) return;
    if (typeof this.owner.ensurePathfinderLoaded === "function") {
      this.owner.ensurePathfinderLoaded(activeBot);
    }
    if (!activeBot.pathfinder) return;
    try {
      const mcData = getNavMcData(activeBot.version);
      const move = new Movements(activeBot, mcData);
      const navCfg = this.getNavConfig();
      move.allowSprinting = Boolean(navCfg.autoSprint && minSafeY == null);
      move.allowParkour = false;
      move.canDig = false;
      move.allow1by1towers = false;
      move.scafoldingBlocks = [];
      move.maxDropDown = minSafeY != null ? 0 : 6;
      move.liquidCost = allowWater ? 1 : 200;
      activeBot.pathfinder.setMovements(move);
      activeBot.pathfinder.setGoal(new goals.GoalBlock(tx, ty, tz));

      let ticks = 0;
      let lastPos = activeBot.entity.position.clone();
      let stuck = 0;
      while (activeBot.entity && this.owner.isTokenValid(token) && !isCancelled() && ticks < 160) {
        const kcXZ = Math.hypot(activeBot.entity.position.x - (tx + 0.5), activeBot.entity.position.z - (tz + 0.5));
        const dy = Math.abs(activeBot.entity.position.y - ty);
        if (kcXZ <= 0.65 && dy <= 0.8) break;
        await this.sleep(250);
        ticks++;
        if (activeBot.entity.position.distanceTo(lastPos) < 0.08) {
          stuck++;
          if (stuck >= 20) break;
        } else {
          stuck = 0;
          lastPos = activeBot.entity.position.clone();
        }
      }
    } catch (e) {
    } finally {
      try { if (activeBot.pathfinder) activeBot.pathfinder.setGoal(null); } catch (e) {}
      try { activeBot.clearControlStates(); } catch (e) {}
    }
  }
}

module.exports = SmartNavigator;
