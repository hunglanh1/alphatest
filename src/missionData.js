const { chuanHoaUnicode } = require("./craftData");

const DEFAULT_MISSION_CONFIG = {
  npcStandPos: { x: 10, y: 200, z: 8 },
  npcDirection: "east",
  npcKeyword: "guild mission",
  slots1Based: [13, 14, 15], // Ô 13, 14, 15 trên bảng 9x3 (index 12, 13, 14)
  checkIntervalSec: 45,
  maxMinutesPerMission: 20
};

function parseCompactNumber(raw) {
  if (raw == null) return 0;
  const s = String(raw).trim().toUpperCase().replace(/,/g, "");
  const m = s.match(/^([0-9]+(?:\.[0-9]+)?)([KMB])?$/);
  if (!m) {
    const digits = s.replace(/[^0-9]/g, "");
    return digits ? Number(digits) : 0;
  }
  let val = parseFloat(m[1]);
  if (m[2] === "K") val *= 1e3;
  else if (m[2] === "M") val *= 1e6;
  else if (m[2] === "B") val *= 1e9;
  return Math.round(val);
}

/**
 * Phân tích thông tin nhiệm vụ từ 1 ô vật phẩm trong GUI Guild Mission (ô 13, 14, 15)
 */
function parseGuildMissionSlot(serItem, slot1Based) {
  const base = {
    slot1Based,
    slotIndex: slot1Based - 1,
    empty: !serItem,
    title: serItem ? (serItem.displayName || serItem.name || `Ô ${slot1Based}`) : `(Ô ${slot1Based} trống)`,
    itemName: serItem ? serItem.name : null,
    lore: serItem && Array.isArray(serItem.lore) ? serItem.lore : [],
    type: "unknown", // enchant | reforge | mine | combat | afk | unknown
    typeLabel: "Chưa rõ",
    current: 0,
    target: 0,
    remaining: 0,
    percent: 0,
    completed: false,
    claimable: false,
    hintMapId: null,
    hintKeyword: ""
  };

  if (!serItem) return base;

  const titleNorm = chuanHoaUnicode(base.title || "");
  const loreNormLines = base.lore.map(l => chuanHoaUnicode(l || ""));
  const fullText = [titleNorm, ...loreNormLines].join("\n");
  const lower = fullText.toLowerCase();

  // 1. Nhận diện trạng thái hoàn thành / có thể nhận thưởng
  const hasDoneWord = /(hoàn\s*thành|hoan\s*thanh|đã\s*xong|da\s*xong|completed|complete\b|finished|claimed|nhận\s*thưởng|nhan\s*thuong|click\s*to\s*claim|bấm\s*để\s*nhận|bam\s*de\s*nhan|✔|✓)/i.test(fullText);
  const hasNotDoneWord = /(chưa\s*hoàn\s*thành|chua\s*hoan\s*thanh|in\s*progress|đang\s*làm|dang\s*lam|incomplete)/i.test(fullText);
  const isClaimable = /(nhận\s*thưởng|nhan\s*thuong|click\s*to\s*claim|bấm\s*để\s*nhận|bam\s*de\s*nhan|ready\s*to\s*claim)/i.test(fullText);

  // 2. Đọc tiến độ X / Y (ưu tiên các dòng có tiến độ / progress / dấu "/")
  let current = 0;
  let target = 0;
  const fracMatches = [...fullText.matchAll(/(\d[\d.,]*[kmb]?)\s*\/\s*(\d[\d.,]*[kmb]?)/gi)];
  if (fracMatches.length > 0) {
    // Chọn cặp tiến độ hợp lý nhất (tránh số 100% hoặc ngày tháng)
    let picked = fracMatches[0];
    for (const m of fracMatches) {
      const a = parseCompactNumber(m[1]);
      const b = parseCompactNumber(m[2]);
      if (b > 0 && a <= b * 2) {
        picked = m;
        break;
      }
    }
    current = parseCompactNumber(picked[1]);
    target = parseCompactNumber(picked[2]);
  } else {
    // Tìm số lượng mục tiêu dạng "Đào 500 ...", "Enchant 5 ...", "Giết 30 ...", "AFK 10 phút"
    const numMatch = fullText.match(/(?:đào|dao|mine|break|giết|giet|kill|slay|đánh|danh|enchant|phù\s*phép|reforge|cường\s*hóa|rèn|afk|treo)\s*(?:x\s*)?(\d[\d.,]*[kmb]?)/i);
    if (numMatch) {
      target = parseCompactNumber(numMatch[1]);
    }
  }

  let completed = false;
  if (target > 0 && current >= target) {
    completed = true;
  } else if (hasDoneWord && !hasNotDoneWord) {
    completed = true;
  }

  // 3. Phân loại nhiệm vụ tự động
  let type = "unknown";
  let typeLabel = "Khác / Tự chỉnh";
  let hintMapId = null;
  let hintKeyword = "";

  if (/(reforge|cường\s*hóa|cuong\s*hoa|tinh\s*luyện|tinh\s*luyen|anvil|rèn\s*lại|ren\s*lai|đập\s*đồ|dap\s*do)/i.test(lower)) {
    type = "reforge";
    typeLabel = "Auto Reforge";
  } else if (/(enchant|phù\s*phép|phu\s*phep|bùa\s*chú|bua\s*chu)/i.test(lower)) {
    type = "enchant";
    typeLabel = "Auto Enchant";
  } else if (/(online|trực\s*tuyến|truc\s*tuyen|afk|treo\s*máy|treo\s*may|playtime|play\s*for|thời\s*gian\s*chơi|thoi\s*gian\s*choi|thời\s*gian\s*online|thoi\s*gian\s*online|hoạt\s*động\s*\d+)/i.test(lower)) {
    type = "afk";
    typeLabel = "Online / AFK";
    hintMapId = "afk_zone";
  } else if (/(kill|giết|giet|slay|hunt|đánh\s*quái|danh\s*quai|tiêu\s*diệt|tieu\s*diet|mob|quái|quai|boss|halloween|zombie|skeleton|spider|creeper|blaze|slime|witch|wither|piglin|golem|vindicator|pillager|enderman)/i.test(lower)) {
    type = "combat";
    typeLabel = "Đánh quái";
    hintMapId = "map1_halloween";
    const mobMatch = lower.match(/(halloween|zombie|skeleton|spider|creeper|blaze|slime|witch|wither|piglin|golem|vindicator|pillager|enderman|boss)/i);
    if (mobMatch) hintKeyword = mobMatch[1];
  } else if (/(mine|đào|dao|break|khai\s*thác|khai\s*thac|phá\s*block|pha\s*block|block|quặng|quang|ore|stone|cobblestone|coal|iron|gold|diamond|emerald|obsidian|prismarine|quartz|deepslate|nether|wood|log|đá|than|sắt|vàng|kim\s*cương|ngọc)/i.test(lower)) {
    type = "mine";
    typeLabel = "Đào mỏ";
    if (/\bmap\s*6\b/i.test(lower)) hintMapId = "1";
    else if (/\bmap\s*7\b/i.test(lower)) hintMapId = "2";
    else if (/\bmap\s*8\b|steampunk/i.test(lower)) hintMapId = "3";
    else if (/\bmap\s*9\b/i.test(lower)) hintMapId = "2_direct";
  }

  const remaining = completed ? 0 : Math.max(target > 0 ? target - current : 1, 0);
  const percent = completed
    ? 100
    : (target > 0 ? Math.max(0, Math.min(100, Math.round((current / target) * 100))) : 0);

  return {
    ...base,
    type,
    typeLabel,
    current,
    target,
    remaining,
    percent,
    completed,
    claimable: isClaimable || (completed && /(claim|nhận|nhan)/i.test(lower)),
    hintMapId,
    hintKeyword
  };
}

module.exports = {
  DEFAULT_MISSION_CONFIG,
  parseGuildMissionSlot,
  parseCompactNumber
};
