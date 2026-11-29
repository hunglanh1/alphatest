const ITEM_CATEGORIES = [
  { id: "Sword", label: "Sword (Kiếm)" },
  { id: "Bow", label: "Bow (Cung)" },
  { id: "WAND", label: "WAND (Gậy phép)" },
  { id: "Armor", label: "Armor (Giáp)" },
  { id: "Offhand", label: "Offhand (Tay phụ)" },
  { id: "Tool", label: "Tool (Cúp / Dụng cụ)" },
  { id: "Axe", label: "Axe (Rìu)" },
  { id: "Hoe", label: "Hoe (Cuốc)" },
  { id: "Shovel", label: "Shovel (Xẻng)" }
];

const ROMAN_LEVELS = ["I", "II", "III", "IV", "V", "VI"];

const ENCHANT_LIST = [
  { id: "fire_aspect", name: "Fire Aspect", aliases: ["fire aspect", "fire_aspect"], maxLevel: 6, categories: ["Sword"] },
  { id: "shockwave", name: "Shockwave", aliases: ["shockwave"], maxLevel: 3, categories: ["Sword"] },
  { id: "greedy", name: "Greedy", aliases: ["greedy"], maxLevel: 3, categories: ["Sword"] },
  { id: "multi_shot", name: "Multi Shot", aliases: ["multi shot", "multishot", "multi_shot"], maxLevel: 2, categories: ["Bow"] },
  { id: "flame", name: "Flame", aliases: ["flame"], maxLevel: 6, categories: ["Bow"] },
  { id: "mystic_balance", name: "Mystic Balance", aliases: ["mystic balance", "mystic_balance"], maxLevel: 3, categories: ["WAND"] },
  { id: "spell_haste", name: "Spell Haste", aliases: ["spell haste", "spell_haste", "spell hastemystic balance"], maxLevel: 5, categories: ["WAND"] },
  { id: "mana_leech", name: "Mana Leech", aliases: ["mana leech", "mana_leech"], maxLevel: 4, categories: ["WAND"] },
  { id: "protection", name: "Protection", aliases: ["protection"], maxLevel: 4, categories: ["Armor"] },
  { id: "thorns", name: "Thorns", aliases: ["thorns"], maxLevel: 3, categories: ["Armor"] },
  { id: "soul_tether", name: "Soul Tether", aliases: ["soul tether", "soul_tether"], maxLevel: 3, categories: ["Offhand"] },
  { id: "wealthy", name: "Wealthy", aliases: ["wealthy"], maxLevel: 6, categories: ["Tool", "Axe", "Hoe", "Shovel"] }
];

const REFORGE_LIST = [
  // Sword
  { id: "ferocious", name: "Ferocious", categories: ["Sword"] },
  { id: "savage", name: "Savage", categories: ["Sword"] },
  { id: "precise", name: "Precise", categories: ["Sword"] },
  { id: "clean", name: "Clean", categories: ["Sword"] },
  { id: "keen", name: "Keen", categories: ["Sword"] },
  { id: "brutal", name: "Brutal", categories: ["Sword"] },
  // Bow
  { id: "accurate", name: "Accurate", categories: ["Bow"] },
  { id: "reckless", name: "Reckless", categories: ["Bow"] },
  { id: "focused", name: "Focused", categories: ["Bow"] },
  { id: "fine", name: "Fine", categories: ["Bow"] },
  { id: "firm", name: "Firm", categories: ["Bow"] },
  // Armor, Offhand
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
  // Tool, Axe, Hoe, Shovel
  { id: "fortunate", name: "Fortunate", categories: ["Tool", "Axe", "Hoe", "Shovel"] },
  { id: "swift", name: "Swift", categories: ["Tool", "Axe", "Hoe", "Shovel"] },
  // WAND
  { id: "soaked", name: "Soaked", categories: ["WAND"] },
  { id: "scorching", name: "Scorching", categories: ["WAND"] },
  { id: "charged", name: "Charged", categories: ["WAND"] },
  { id: "earthen", name: "Earthen", categories: ["WAND"] },
  { id: "gusty", name: "Gusty", categories: ["WAND"] },
  { id: "radiat", name: "Radiat", aliases: ["radiat", "radiant"], categories: ["WAND"] },
  { id: "sinister", name: "Sinister", categories: ["WAND"] }
];

const REFORGE_TIERS = [
  { id: "common", name: "Common", aliases: ["common", "1 in 10", "1/10"], rate: "1 in 10", rank: 1, color: "#94a3b8" },
  { id: "uncommon", name: "Uncommon", aliases: ["uncommon", "1 in 16", "1/16"], rate: "1 in 16", rank: 2, color: "#4ade80" },
  { id: "rare", name: "Rare", aliases: ["rare", "1 in 31", "1/31"], rate: "1 in 31", rank: 3, color: "#60a5fa" },
  { id: "epic", name: "Epic", aliases: ["epic", "1 in 135", "1/135"], rate: "1 in 135", rank: 4, color: "#c084fc" },
  { id: "legendary", name: "Legendary", aliases: ["legendary", "legend", "1 in 1000", "1 in 1,000", "1/1000"], rate: "1 in 1000", rank: 5, color: "#fbbf24" },
  { id: "mythical", name: "Mythical", aliases: ["mythical", "mythic", "1 in 9000", "1 in 9,000", "1/9000"], rate: "1 in 9000", rank: 6, color: "#f472b6" },
  { id: "divine", name: "Divine", aliases: ["divine", "1 in 70000", "1 in 70,000", "1/70000"], rate: "1 in 70000", rank: 7, color: "#22d3ee" },
  { id: "secret", name: "Secret", aliases: ["secret", "1 in 700000", "1 in 700,000", "1/700000"], rate: "1 in 700000", rank: 8, color: "#f87171" }
];

const SMALL_CAPS_MAP = {
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g",
  "ʜ": "h", "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n",
  "ᴏ": "o", "ᴘ": "p", "ǫ": "q", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u",
  "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z"
};

function chuanHoaUnicode(str) {
  if (!str) return "";
  let out = String(str)
    .replace(/§[0-9a-fk-orx]/gi, "")
    .replace(/&#[0-9a-f]{6}/gi, "")
    .replace(/&[0-9a-fk-orx]/gi, "");
  out = out.replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/g, ch => SMALL_CAPS_MAP[ch] || ch);
  try {
    out = out.normalize("NFKD");
  } catch (e) {}
  return out;
}

const DEFAULT_STATIONS = {
  enchant: {
    mapId: "map1_halloween",
    warpSlot: 10,
    standPos: { x: 109, y: 200, z: 55 },
    tablePos: { x: 109, y: 200, z: 57 },
    itemSlot1Based: 23,
    actionSlot1Based: 41,
    rollDelayMs: 650,
    maxRolls: 0
  },
  reforge: {
    mapId: "map2_reforge",
    warpSlot: 11,
    standPos: { x: 22, y: 65, z: 31 },
    tablePos: { x: 22, y: 65, z: 33 },
    itemSlot1Based: 23,
    actionSlot1Based: 41,
    rollDelayMs: 650,
    maxRolls: 0
  }
};

function romanToNumber(str) {
  if (!str) return 0;
  const s = String(str).trim().toUpperCase();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const map = { I: 1, V: 5, X: 10, L: 50, C: 100 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = map[s[i]] || 0;
    const nxt = map[s[i + 1]] || 0;
    total += cur < nxt ? -cur : cur;
  }
  return total;
}

function numberToRoman(n) {
  const idx = Number(n) - 1;
  return ROMAN_LEVELS[idx] || String(n);
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchItemCategory(serializedItem, category) {
  if (!serializedItem) return false;
  const id = String(serializedItem.name || "").toLowerCase();
  const text = `${serializedItem.displayName || ""} ${(serializedItem.lore || []).join(" ")}`.toLowerCase();

  switch (category) {
    case "Sword":
      return id.endsWith("_sword") || /\b(sword|kiếm|kiem|blade|katana)\b/i.test(text);
    case "Bow":
      return id === "bow" || id === "crossbow" || /\b(bow|cung)\b/i.test(text);
    case "WAND":
      return /\b(wand|staff|gậy|trượng|scepter|rod)\b/i.test(text) || id === "blaze_rod" || id === "stick" || id === "breeze_rod";
    case "Armor":
      return id.endsWith("_helmet") || id.endsWith("_chestplate") || id.endsWith("_leggings") || id.endsWith("_boots") || id === "elytra" || /\b(armor|helmet|chestplate|leggings|boots|mũ|áo|quần|giày)\b/i.test(text);
    case "Offhand":
      return id === "shield" || id === "totem_of_undying" || /\b(offhand|off-hand|tay phụ|shield|talisman|orb|charm|totem)\b/i.test(text);
    case "Tool":
      return id.endsWith("_pickaxe") || id.endsWith("_axe") || id.endsWith("_hoe") || id.endsWith("_shovel") || id === "shears" || /\b(pickaxe|tool|cúp)\b/i.test(text);
    case "Axe":
      return id.endsWith("_axe") || /\b(axe|rìu)\b/i.test(text);
    case "Hoe":
      return id.endsWith("_hoe") || /\b(hoe|cuốc)\b/i.test(text);
    case "Shovel":
      return id.endsWith("_shovel") || /\b(shovel|spade|xẻng)\b/i.test(text);
    default:
      return true;
  }
}

/**
 * Đọc toàn bộ Enchant trên vật phẩm (cả vanilla item.enchants lẫn custom enchants trong lore)
 * Trả về Map: enchantId -> maxLevelFound (1..6)
 */
function parseEnchantsOnItem(serializedItem) {
  const found = {};
  if (!serializedItem) return found;

  const vanilla = Array.isArray(serializedItem.enchants) ? serializedItem.enchants : [];
  const lines = [
    chuanHoaUnicode(serializedItem.displayName || ""),
    ...(Array.isArray(serializedItem.lore) ? serializedItem.lore.map(l => chuanHoaUnicode(l)) : [])
  ].filter(Boolean);

  for (const def of ENCHANT_LIST) {
    let bestLvl = 0;

    // 1. Check vanilla enchants
    for (const ve of vanilla) {
      const vn = String(ve.name || "").toLowerCase().replace(/^minecraft:/, "");
      if (def.aliases.some(a => a.replace(/\s+/g, "_") === vn || a === vn)) {
        bestLvl = Math.max(bestLvl, Number(ve.lvl) || 1);
      }
    }

    // 2. Check lore & displayName lines
    for (const line of lines) {
      for (const alias of def.aliases) {
        const re = new RegExp(`(?:^|[^a-zA-Z])${escapeRegex(alias)}(?:\\s+(VI|IV|V|III|II|I|[1-6]))?(?:$|[^a-zA-Z0-9])`, "i");
        const m = line.match(re);
        if (m) {
          const lvl = m[1] ? romanToNumber(m[1]) : 1;
          bestLvl = Math.max(bestLvl, lvl || 1);
        }
      }
    }

    if (bestLvl > 0) {
      found[def.id] = bestLvl;
    }
  }

  return found;
}

/**
 * Kiểm tra xem item đã đạt danh sách Enchant mục tiêu chưa.
 * targets: [{ id: "fire_aspect", minLevel: 6 }]
 * matchMode: "any" (đạt 1 trong các dòng) | "all" (đạt tất cả dòng)
 * exactLevel: false (>= minLevel) | true (=== minLevel)
 */
function checkEnchantTargets(serializedItem, targets = [], matchMode = "any", exactLevel = false) {
  const found = parseEnchantsOnItem(serializedItem);
  const validTargets = (targets || []).filter(t => t && t.id);
  if (validTargets.length === 0) return { matched: false, found, matchedList: [] };

  const matchedList = [];
  for (const t of validTargets) {
    const cur = found[t.id] || 0;
    const req = Number(t.minLevel) || 1;
    const ok = exactLevel ? (cur === req) : (cur >= req);
    if (ok) {
      matchedList.push({ id: t.id, level: cur });
    }
  }

  const matched = matchMode === "all"
    ? matchedList.length === validTargets.length
    : matchedList.length > 0;

  return { matched, found, matchedList };
}

/**
 * Đọc dòng Reforge & Cấp bậc (Rarity Tier) hiện tại từ displayName + lore + tin nhắn chat vừa roll
 * Hỗ trợ chữ in hoa nhỏ (Small-Caps Unicode như ꜰᴇʀᴏᴄɪᴏᴜꜱ, ʟᴇɢᴇɴᴅᴀʀʏ), chữ in đậm Unicode, và nhiều từ khóa trùng.
 */
function parseReforgeOnItem(serializedItem, extraText = "") {
  if (!serializedItem) {
    return { reforgeId: null, reforgeName: null, allReforgeIds: [], tierId: null, tierName: null, tierRank: 0, allTierIds: [] };
  }

  const displayName = chuanHoaUnicode(serializedItem.displayName || "");
  const loreLines = Array.isArray(serializedItem.lore) ? serializedItem.lore.map(l => chuanHoaUnicode(l)) : [];
  const loreText = loreLines.join("\n");
  const customDataNorm = chuanHoaUnicode(serializedItem.customDataText || "");
  const chatNorm = chuanHoaUnicode(extraText || "");

  // Các dòng ưu tiên cao nhất: dòng có chữ "reforge" / "cường hóa" / "rèn", tên item, custom_data (NBT/PDC) hoặc chat/nút ô 41
  const reforgePriorityLines = loreLines.filter(l => /reforge|cường\s*hóa|cuong\s*hoa|rèn|rarity|tier|phẩm/i.test(l));
  const priorityText = [displayName, ...reforgePriorityLines, customDataNorm, chatNorm].filter(Boolean).join("\n");
  const fullText = [displayName, loreText, customDataNorm, chatNorm].filter(Boolean).join("\n");

  const matchReforgeIn = (text) => {
    const matched = [];
    if (!text) return matched;
    for (const rf of REFORGE_LIST) {
      const names = rf.aliases || [rf.name.toLowerCase()];
      for (const alias of names) {
        const re = new RegExp(`(?:^|[^a-zA-Z])${escapeRegex(alias)}(?:$|[^a-zA-Z])`, "i");
        if (re.test(text)) {
          matched.push(rf);
          break;
        }
      }
    }
    return matched;
  };

  // Ưu tiên khớp ở tên vật phẩm / dòng Reforge / chat trước để tránh từ mô tả lore (vd "Clean", "Bright") che mất dòng Reforge thật
  const prioReforges = matchReforgeIn(priorityText);
  const allReforges = matchReforgeIn(fullText);
  const orderedReforges = [
    ...prioReforges,
    ...allReforges.filter(r => !prioReforges.some(p => p.id === r.id))
  ];
  const primaryReforge = orderedReforges[0] || null;

  // Kiểm tra cấp bậc từ bậc hiếm nhất (Secret -> Common) để "uncommon" không khớp nhầm "common"
  const tiersHighToLow = [...REFORGE_TIERS].sort((a, b) => b.rank - a.rank);
  const matchTiersIn = (text) => {
    const found = [];
    if (!text) return found;
    // Xóa tạm "uncommon" khi kiểm tra "common"
    for (const tier of tiersHighToLow) {
      const aliases = tier.aliases || [tier.name.toLowerCase()];
      for (const alias of aliases) {
        const re = new RegExp(`(?:^|[^a-zA-Z])${escapeRegex(alias)}(?:$|[^a-zA-Z])`, "i");
        if (re.test(text)) {
          found.push(tier);
          break;
        }
      }
    }
    return found;
  };

  const prioTiers = matchTiersIn(priorityText);
  const allTiers = matchTiersIn(fullText);
  // Luôn ưu tiên sắp xếp theo cấp bậc CAO NHẤT trước (Secret -> Common) để luôn giữ cấp cao nhất
  const mergedTiers = [
    ...prioTiers,
    ...allTiers.filter(t => !prioTiers.some(p => p.id === t.id))
  ].sort((a, b) => b.rank - a.rank);
  const primaryTier = mergedTiers[0] || null;

  return {
    reforgeId: primaryReforge ? primaryReforge.id : null,
    reforgeName: primaryReforge ? primaryReforge.name : null,
    allReforgeIds: orderedReforges.map(r => r.id),
    tierId: primaryTier ? primaryTier.id : null,
    tierName: primaryTier ? primaryTier.name : null,
    tierRank: primaryTier ? primaryTier.rank : 0,
    allTierIds: mergedTiers.map(t => t.id)
  };
}

/**
 * Kiểm tra xem item đã đạt mục tiêu Reforge chưa.
 * targetReforges: mảng id dòng reforge (rỗng = chấp nhận bất kỳ dòng nào)
 * targetTiers: mảng id các cấp bậc được chọn cùng lúc (vd ["rare", "epic"]) — rỗng = bất kỳ cấp nào
 * keepHigherTier: true = nếu ra cấp CAO HƠN các cấp đã chọn (vd chọn Epic nhưng ra Legendary/Mythical/Divine/Secret) thì vẫn giữ lại & dừng ngay!
 */
function checkReforgeTargets(serializedItem, targetReforges = [], targetTiers = [], extraText = "", keepHigherTier = true) {
  const parsed = parseReforgeOnItem(serializedItem, extraText);
  const wantReforges = Array.isArray(targetReforges) ? targetReforges.filter(Boolean) : [];

  let wantTiers = [];
  if (Array.isArray(targetTiers)) {
    wantTiers = targetTiers.filter(Boolean);
  } else if (typeof targetTiers === "string" && targetTiers.trim()) {
    const minObj = REFORGE_TIERS.find(t => t.id === targetTiers.trim());
    if (minObj) {
      wantTiers = REFORGE_TIERS.filter(t => t.rank >= minObj.rank).map(t => t.id);
    }
  }

  // Khớp dòng Reforge nếu BẤT KỲ dòng nào đọc được nằm trong danh sách người dùng chọn
  const matchedReforgeId = wantReforges.length === 0
    ? parsed.reforgeId
    : (parsed.allReforgeIds.find(id => wantReforges.includes(id)) || null);

  const reforgeOk = wantReforges.length === 0
    ? Boolean(parsed.reforgeId || wantTiers.length > 0)
    : Boolean(matchedReforgeId);

  // Tìm cấp bậc cao nhất đọc được trên vật phẩm
  const wantTierObjs = wantTiers
    .map(id => REFORGE_TIERS.find(t => t.id === id))
    .filter(Boolean);
  const minWantRank = wantTierObjs.length > 0 ? Math.min(...wantTierObjs.map(t => t.rank)) : 0;

  // Khớp cấp bậc:
  // - Nếu không chọn cấp -> luôn đạt
  // - Nếu cấp cao nhất nằm trong danh sách cấp đã chọn -> đạt
  // - Nếu bật keepHigherTier và cấp cao nhất LỚN HƠN cấp thấp nhất/cao nhất đã chọn -> giữ lại cấp cao nhất & dừng ngay!
  let matchedTierId = null;
  let keptHigherTier = false;
  if (wantTiers.length === 0) {
    matchedTierId = parsed.tierId;
  } else if (parsed.tierId && wantTiers.includes(parsed.tierId)) {
    matchedTierId = parsed.tierId;
  } else if (keepHigherTier && parsed.tierRank > 0 && parsed.tierRank >= minWantRank) {
    matchedTierId = parsed.tierId;
    keptHigherTier = true;
  } else {
    matchedTierId = parsed.allTierIds.find(id => wantTiers.includes(id)) || null;
  }

  const tierOk = wantTiers.length === 0 ? true : Boolean(matchedTierId);
  const matched = reforgeOk && tierOk && (wantReforges.length > 0 || wantTiers.length > 0);

  const matchedReforgeObj = matchedReforgeId ? REFORGE_LIST.find(r => r.id === matchedReforgeId) : null;
  const matchedTierObj = matchedTierId ? REFORGE_TIERS.find(t => t.id === matchedTierId) : null;
  const displayParsed = {
    ...parsed,
    reforgeId: matchedReforgeObj ? matchedReforgeObj.id : parsed.reforgeId,
    reforgeName: matchedReforgeObj ? matchedReforgeObj.name : parsed.reforgeName,
    tierId: matchedTierObj ? matchedTierObj.id : parsed.tierId,
    tierName: matchedTierObj ? matchedTierObj.name : parsed.tierName,
    tierRank: matchedTierObj ? matchedTierObj.rank : parsed.tierRank,
    keptHigherTier
  };

  return { matched, parsed: displayParsed };
}

module.exports = {
  ITEM_CATEGORIES,
  ROMAN_LEVELS,
  ENCHANT_LIST,
  REFORGE_LIST,
  REFORGE_TIERS,
  DEFAULT_STATIONS,
  chuanHoaUnicode,
  romanToNumber,
  numberToRoman,
  matchItemCategory,
  parseEnchantsOnItem,
  checkEnchantTargets,
  parseReforgeOnItem,
  checkReforgeTargets
};
