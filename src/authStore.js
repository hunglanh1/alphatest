const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "..", "data");

const USERS_FILE = path.join(DATA_DIR, "users.json");
const SECRET_FILE = path.join(DATA_DIR, ".auth-secret");
const PEER_KEY_FILE = path.join(DATA_DIR, ".peer-sync-key");
const USERS_DATA_ROOT = path.join(DATA_DIR, "users");

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = filePath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function getSigningSecret() {
  const envSecret = String(process.env.AUTH_SECRET || "").trim();
  if (envSecret) return envSecret;

  ensureDir(DATA_DIR);
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const existing = fs.readFileSync(SECRET_FILE, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
  } catch (e) {}

  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(SECRET_FILE, generated, { encoding: "utf8", mode: 0o600 });
  } catch (e) {}
  return generated;
}

const SIGNING_SECRET = getSigningSecret();

function makeStableUserId(usernameLower) {
  const safe = usernameLower.replace(/[^a-z0-9]/g, "_").slice(0, 20) || "user";
  const digest = crypto.createHash("sha256").update(usernameLower).digest("hex").slice(0, 8);
  return `usr_${safe}_${digest}`;
}

function hashPassword(password, saltHex = null) {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash: derived };
}

function verifyPassword(password, salt, expectedHashHex) {
  if (!salt || !expectedHashHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHashHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (e) {
    return false;
  }
}

function loadUsersRaw() {
  ensureDir(DATA_DIR);
  try {
    if (!fs.existsSync(USERS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.users)) return parsed.users;
    return [];
  } catch (e) {
    console.error("[AUTH] Lỗi đọc users.json:", e.message);
    return [];
  }
}

function saveUsersRaw(users) {
  writeJsonAtomic(USERS_FILE, { users });
}

function seedUsersFromEnv() {
  const users = loadUsersRaw();
  let changed = false;

  // 1. Seed từ USERS_SEED (định dạng: user1:pass1;user2:pass2)
  const rawSeed = String(process.env.USERS_SEED || "").trim();
  if (rawSeed) {
    const entries = rawSeed.split(/[\r\n;]+/).map(s => s.trim()).filter(Boolean);
    for (const entry of entries) {
      const idx = entry.indexOf(":");
      if (idx <= 0) continue;
      const username = entry.slice(0, idx).trim();
      const password = entry.slice(idx + 1).trim();
      if (!USERNAME_RE.test(username) || password.length < 4) continue;
      const usernameLower = username.toLowerCase();
      if (users.some(u => u.usernameLower === usernameLower)) continue;

      const { salt, hash } = hashPassword(password);
      const id = makeStableUserId(usernameLower);
      users.push({
        id,
        username,
        usernameLower,
        salt,
        hash,
        createdAt: Date.now()
      });
      ensureDir(path.join(USERS_DATA_ROOT, id));
      changed = true;
    }
  }

  // 2. Tương thích ngược: nếu người dùng đang đặt WEB_PASSWORD trên Render mà chưa tạo USERS_SEED
  const legacyPass = String(process.env.WEB_PASSWORD || "").trim();
  if (legacyPass && users.length === 0 && legacyPass.length >= 4) {
    const usernameLower = "admin";
    const { salt, hash } = hashPassword(legacyPass);
    const id = makeStableUserId(usernameLower);
    users.push({
      id,
      username: "admin",
      usernameLower,
      salt,
      hash,
      createdAt: Date.now()
    });
    ensureDir(path.join(USERS_DATA_ROOT, id));
    changed = true;
  }

  if (changed) {
    saveUsersRaw(users);
  }
  return users;
}

let usersCache = seedUsersFromEnv();

function reloadUsers() {
  usersCache = loadUsersRaw();
  return usersCache;
}

function signToken(user, remember = true) {
  const ttlMs = remember ? 90 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const payload = {
    uid: user.id,
    u: user.username,
    iat: Date.now(),
    exp: Date.now() + ttlMs
  };
  const bodyB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", SIGNING_SECRET)
    .update(bodyB64)
    .digest("base64url");
  return `${bodyB64}.${sigB64}`;
}

function verifyToken(token) {
  const raw = String(token || "").trim();
  if (!raw) return null;
  const dotIdx = raw.indexOf(".");
  if (dotIdx <= 0) return null;

  const bodyB64 = raw.slice(0, dotIdx);
  const sigB64 = raw.slice(dotIdx + 1);
  if (!bodyB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac("sha256", SIGNING_SECRET)
    .update(bodyB64)
    .digest("base64url");

  try {
    const a = Buffer.from(sigB64, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  } catch (e) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }

  if (!payload || !payload.uid || !payload.exp || Date.now() > payload.exp) {
    return null;
  }

  const found = usersCache.find(u => u.id === payload.uid);
  if (!found) return null;

  return {
    id: found.id,
    username: found.username,
    usernameLower: found.usernameLower
  };
}

function registerUser(rawUsername, rawPassword, remember = true) {
  const username = String(rawUsername || "").trim();
  const password = String(rawPassword || "");

  if (!USERNAME_RE.test(username)) {
    throw new Error("Tên đăng nhập phải dài 3–32 ký tự và chỉ gồm chữ cái, số, dấu gạch dưới (_), chấm (.), gạch ngang (-).");
  }
  if (password.length < 4 || password.length > 128) {
    throw new Error("Mật khẩu phải từ 4 đến 128 ký tự.");
  }

  const usernameLower = username.toLowerCase();
  if (usersCache.some(u => u.usernameLower === usernameLower)) {
    throw new Error(`Tên đăng nhập "${username}" đã tồn tại! Hãy chọn tên khác hoặc chuyển sang tab Đăng nhập.`);
  }

  const { salt, hash } = hashPassword(password);
  const id = makeStableUserId(usernameLower);
  const record = {
    id,
    username,
    usernameLower,
    salt,
    hash,
    createdAt: Date.now()
  };

  usersCache.push(record);
  saveUsersRaw(usersCache);
  ensureDir(path.join(USERS_DATA_ROOT, id));

  const publicUser = { id: record.id, username: record.username, usernameLower: record.usernameLower };
  return {
    token: signToken(publicUser, remember),
    user: publicUser
  };
}

function loginUser(rawUsername, rawPassword, remember = true) {
  const username = String(rawUsername || "").trim();
  const password = String(rawPassword || "");
  if (!username || !password) {
    throw new Error("Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.");
  }

  const usernameLower = username.toLowerCase();
  const record = usersCache.find(u => u.usernameLower === usernameLower);
  if (!record) {
    const err = new Error("Tài khoản chưa tồn tại trên máy chủ này!");
    err.code = "USER_NOT_FOUND";
    throw err;
  }
  if (!verifyPassword(password, record.salt, record.hash)) {
    throw new Error("Sai tên đăng nhập hoặc mật khẩu!");
  }

  const publicUser = { id: record.id, username: record.username, usernameLower: record.usernameLower };
  return {
    token: signToken(publicUser, remember),
    user: publicUser,
    restored: false
  };
}

/**
 * Đăng nhập bình thường; nếu máy chủ Cloud (như Render Free) vừa bị xóa ổ đĩa tạm (/tmp) làm mất users.json
 * nhưng trình duyệt vẫn có bản sao lưu cục bộ cho đúng tên tài khoản đó -> tự động khôi phục tài khoản!
 */
function loginOrRestoreUser(rawUsername, rawPassword, remember = true, allowRestore = false) {
  try {
    return loginUser(rawUsername, rawPassword, remember);
  } catch (err) {
    if (err.code === "USER_NOT_FOUND" && allowRestore) {
      const reg = registerUser(rawUsername, rawPassword, remember);
      return { ...reg, restored: true };
    }
    throw err;
  }
}

function getUserDataDir(userId) {
  const safeId = String(userId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) throw new Error("Invalid userId");
  const dir = path.join(USERS_DATA_ROOT, safeId);
  ensureDir(dir);
  return dir;
}

function listUsers() {
  return usersCache.map(u => ({
    id: u.id,
    username: u.username,
    usernameLower: u.usernameLower
  }));
}

function getUserCount() {
  return usersCache.length;
}

function getOrCreatePeerKey() {
  const envKey = String(process.env.PEER_SYNC_KEY || "").trim();
  if (envKey.length >= 16) return envKey;
  ensureDir(DATA_DIR);
  try {
    if (fs.existsSync(PEER_KEY_FILE)) {
      const existing = fs.readFileSync(PEER_KEY_FILE, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
  } catch (e) {}
  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(PEER_KEY_FILE, generated, { encoding: "utf8", mode: 0o600 });
  } catch (e) {}
  return generated;
}

function exportUserRecord(userIdOrUsername) {
  const key = String(userIdOrUsername || "").trim();
  if (!key) return null;
  const lower = key.toLowerCase();
  const found = usersCache.find(u => u.id === key || u.usernameLower === lower);
  if (!found) return null;
  return {
    id: found.id,
    username: found.username,
    usernameLower: found.usernameLower,
    salt: found.salt,
    hash: found.hash,
    createdAt: found.createdAt || Date.now()
  };
}

function listUserRecordsRaw() {
  return usersCache.map(u => ({
    id: u.id,
    username: u.username,
    usernameLower: u.usernameLower,
    salt: u.salt,
    hash: u.hash,
    createdAt: u.createdAt || Date.now()
  }));
}

function upsertUserRecord(rec) {
  if (!rec || typeof rec !== "object") throw new Error("Invalid user record");
  const username = String(rec.username || "").trim();
  if (!USERNAME_RE.test(username)) throw new Error("Invalid username");
  const salt = String(rec.salt || "").trim();
  const hash = String(rec.hash || "").trim();
  if (!salt || !hash) throw new Error("Missing credentials hash");

  const usernameLower = username.toLowerCase();
  const id = makeStableUserId(usernameLower);
  const existingIdx = usersCache.findIndex(u => u.usernameLower === usernameLower || u.id === id);
  const clean = {
    id,
    username,
    usernameLower,
    salt,
    hash,
    createdAt: Number(rec.createdAt) || Date.now()
  };

  if (existingIdx >= 0) {
    usersCache[existingIdx] = clean;
  } else {
    usersCache.push(clean);
  }
  saveUsersRaw(usersCache);
  ensureDir(path.join(USERS_DATA_ROOT, id));
  return { id: clean.id, username: clean.username, usernameLower: clean.usernameLower };
}

function verifyCredentialsRaw(rawUsername, rawPassword) {
  const username = String(rawUsername || "").trim();
  const password = String(rawPassword || "");
  if (!username || !password) return { found: false, valid: false, record: null, user: null };
  const lower = username.toLowerCase();
  const record = usersCache.find(u => u.usernameLower === lower);
  if (!record) return { found: false, valid: false, record: null, user: null };
  const valid = verifyPassword(password, record.salt, record.hash);
  return {
    found: true,
    valid,
    record: valid ? exportUserRecord(record.id) : null,
    user: valid ? { id: record.id, username: record.username, usernameLower: record.usernameLower } : null
  };
}

function makePeerHashProof(record, ts = Date.now()) {
  if (!record || !record.hash || !record.usernameLower) return "";
  return crypto
    .createHmac("sha256", String(record.hash))
    .update(`${record.usernameLower}:${ts}`)
    .digest("hex");
}

function verifyPeerHashProof(record, ts, proof) {
  if (!record || !record.hash || !record.usernameLower || !proof) return false;
  const numTs = Number(ts);
  if (!Number.isFinite(numTs) || Math.abs(Date.now() - numTs) > 5 * 60 * 1000) return false;
  const expected = makePeerHashProof(record, numTs);
  try {
    const a = Buffer.from(String(proof), "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

module.exports = {
  DATA_DIR,
  registerUser,
  loginUser,
  loginOrRestoreUser,
  signToken,
  verifyToken,
  getUserDataDir,
  listUsers,
  getUserCount,
  reloadUsers,
  getOrCreatePeerKey,
  exportUserRecord,
  listUserRecordsRaw,
  upsertUserRecord,
  verifyCredentialsRaw,
  makePeerHashProof,
  verifyPeerHashProof
};
