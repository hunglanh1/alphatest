const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");
const { spawn, execFileSync } = require("child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CONFIG_FILE = path.join(ROOT_DIR, "local-sync.json");
const PEER_KEY_FILE = path.join(DATA_DIR, ".peer-sync-key");
const VBS_FILE = path.join(DATA_DIR, "luckyvn-autostart.vbs");
const STATUS_FILE = path.join(DATA_DIR, "tunnel-status.json");
const PID_FILE = path.join(DATA_DIR, "local-tunnel.pid");
const LOG_FILE = path.join(DATA_DIR, "local-tunnel.log");
const LOCAL_PORT = Number(process.env.PORT) || 3456;

if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
}

function getOrCreatePeerKey() {
  try {
    if (fs.existsSync(PEER_KEY_FILE)) {
      const existing = fs.readFileSync(PEER_KEY_FILE, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
  } catch (e) {}
  const generated = crypto.randomBytes(32).toString("hex");
  try { fs.writeFileSync(PEER_KEY_FILE, generated, "utf8"); } catch (e) {}
  return generated;
}

function logLine(msg) {
  const line = `[${new Date().toLocaleTimeString("vi-VN", { hour12: false })}] ${msg}`;
  try { console.log(line); } catch (e) {}
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 48 * 1024) {
      fs.writeFileSync(LOG_FILE, "", "utf8");
    }
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch (e) {}
}

function normalizeUrl(raw) {
  let u = String(raw || "").trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/+$/, "");
}

function readSyncConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const raw = fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "").trim();
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function writeSyncConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

function getLanIPs() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal) ips.push(net.address);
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

function isPidRunning(pid) {
  if (!pid || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

function killProcessesOnPort(port) {
  // Cách 1: netstat -ano (khớp mọi ngôn ngữ Windows, cả IPv4 0.0.0.0:3456 lẫn IPv6 [::]:3456)
  try {
    const out = execFileSync("netstat.exe", ["-ano", "-p", "TCP"], { windowsHide: true, encoding: "utf8" });
    const pids = new Set();
    const portRe = new RegExp(`:${Number(port)}\\s+\\S+\\s+\\S+\\s+(\\d+)\\s*$`, "i");
    for (const line of String(out || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!/^TCP\s+/i.test(trimmed)) continue;
      if (!/LISTENING|0\.0\.0\.0:0|\[::\]:0/i.test(trimmed)) continue;
      const m = trimmed.match(portRe);
      if (m) {
        const pid = Number(m[1]);
        if (pid > 0 && pid !== process.pid) pids.add(pid);
      }
    }
    for (const pid of pids) {
      try { execFileSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" }); } catch (e) {}
    }
  } catch (e) {}

  // Cách 2: PowerShell Get-NetTCPConnection (dự phòng chắc chắn 100% trên Windows 10/11)
  try {
    const psPort = `Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -and $_ -ne ${process.pid} } | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }`;
    execFileSync("powershell.exe", ["-NoProfile", "-Command", psPort], { windowsHide: true, stdio: "ignore" });
  } catch (e) {}
}

function killOldProjectRunners() {
  // Diệt mọi tiến trình node chạy autostart-manager.js, local-tunnel.js VÀ server.js cũ (tránh bản cũ giữ cổng 3456!)
  try {
    const psCmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ProcessId -ne ${process.pid} -and ($_.CommandLine -like '*autostart-manager.js*' -or $_.CommandLine -like '*local-tunnel.js*' -or $_.CommandLine -like '*server.js*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFileSync("powershell.exe", ["-NoProfile", "-Command", psCmd], { windowsHide: true, stdio: "ignore" });
  } catch (e) {}
  try {
    const psWmic = `Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne ${process.pid} } | ForEach-Object { try { $cl = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.Id)).CommandLine; if ($cl -and ($cl -like '*CLOUD-BACKEND-GITHUB*' -or $cl -like '*server.js*' -or $cl -like '*autostart-manager.js*')) { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } } catch {} }`;
    execFileSync("powershell.exe", ["-NoProfile", "-Command", psWmic], { windowsHide: true, stdio: "ignore" });
  } catch (e) {}
}

function stopRunningHidden() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const old = JSON.parse(fs.readFileSync(PID_FILE, "utf8").replace(/^\uFEFF/, ""));
      for (const pid of [old.tunnelPid, old.serverPid, old.runnerPid]) {
        if (pid && isPidRunning(pid)) {
          try { execFileSync("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" }); } catch (e) {}
        }
      }
      try { fs.unlinkSync(PID_FILE); } catch (e) {}
    }
  } catch (e) {}
  killOldProjectRunners();
  killProcessesOnPort(LOCAL_PORT);
  try {
    execFileSync("taskkill.exe", ["/F", "/IM", "cloudflared.exe"], { windowsHide: true, stdio: "ignore" });
  } catch (e) {}
  try {
    if (fs.existsSync(STATUS_FILE)) fs.unlinkSync(STATUS_FILE);
  } catch (e) {}
}

function askQuestion(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (ans) => {
      rl.close();
      resolve(ans);
    });
  });
}

// ==================== CHẾ ĐỘ CHẠY NGẦM (SERVER LOCAL + CLOUDFLARED + ĐỒNG BỘ IP) ====================
function runBackgroundDaemon() {
  stopRunningHidden();

  let currentPublicUrl = "";
  let serverProc = null;
  let tunnelProc = null;
  let shuttingDown = false;

  function writePidState() {
    try {
      fs.writeFileSync(PID_FILE, JSON.stringify({
        runnerPid: process.pid,
        serverPid: serverProc ? serverProc.pid : null,
        tunnelPid: tunnelProc ? tunnelProc.pid : null,
        updatedAt: Date.now()
      }, null, 2), "utf8");
    } catch (e) {}
  }

  function writeTunnelStatusFile() {
    const lanIps = getLanIPs();
    const cfg = readSyncConfig();
    const renderUrl = normalizeUrl(process.env.RENDER_SYNC_URL || cfg.renderUrl || "");
    try {
      fs.writeFileSync(STATUS_FILE, JSON.stringify({
        hostName: os.hostname(),
        alias: String(cfg.alias || "").trim(),
        lanIp: lanIps[0] || "",
        lanIps,
        publicUrl: currentPublicUrl,
        localPort: LOCAL_PORT,
        renderUrl,
        updatedAt: Date.now()
      }, null, 2), "utf8");
    } catch (e) {}
  }

  let lastUserSyncAt = 0;

  async function pushHostToRender() {
    writeTunnelStatusFile();
    const cfg = readSyncConfig();
    const renderUrl = normalizeUrl(process.env.RENDER_SYNC_URL || cfg.renderUrl || "");
    if (!renderUrl || !currentPublicUrl) return;
    const lanIps = getLanIPs();
    const peerKey = getOrCreatePeerKey();
    const payload = {
      hostName: os.hostname(),
      alias: String(cfg.alias || "").trim(),
      lanIp: lanIps[0] || "",
      lanIps,
      publicUrl: currentPublicUrl,
      localPort: LOCAL_PORT,
      peerKey
    };
    try {
      const res = await fetch(`${renderUrl}/api/local-host/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const regData = await res.json().catch(() => ({}));
        logLine(`[SYNC] OK ${payload.lanIp || os.hostname()} -> ${currentPublicUrl} (${renderUrl})`);
        // Đồng bộ tài khoản & dữ liệu ngay khi vừa kết nối hoặc khi Render vừa restart trống dữ liệu
        const needSync = lastUserSyncAt === 0 || regData.userCount === 0 || (Date.now() - lastUserSyncAt > 120000);
        if (needSync) {
          lastUserSyncAt = Date.now();
          fetch(`http://127.0.0.1:${LOCAL_PORT}/api/peer/trigger-sync`, {
            method: "POST",
            headers: { "x-peer-key": peerKey }
          }).catch(() => {});
        }
      }
    } catch (e) {
      logLine(`[SYNC] Loi ket noi ${renderUrl}: ${e.message}`);
    }
  }

  let serverPortBusyCount = 0;

  function startLocalServer() {
    if (shuttingDown) return;
    logLine(`[LOCAL] Khoi dong Local Server port ${LOCAL_PORT}...`);
    // Trên Local PC KHÔNG bật --optimize-for-size và KHÔNG ép LOW_MEMORY_MODE để tránh Stop-The-World GC làm tăng Ping!
    serverProc = spawn(
      process.execPath,
      [path.join(ROOT_DIR, "server.js")],
      {
        cwd: ROOT_DIR,
        windowsHide: true,
        env: { ...process.env, PORT: String(LOCAL_PORT), HOST: "0.0.0.0" },
        stdio: ["ignore", "ignore", "pipe"]
      }
    );
    let sawPortBusy = false;
    serverProc.stderr.on("data", (chunk) => {
      const txt = String(chunk || "").trim();
      if (txt.includes("EADDRINUSE")) sawPortBusy = true;
      if (txt) logLine(`[LOCAL-ERR] ${txt.slice(0, 200)}`);
    });
    writePidState();
    serverProc.on("exit", (code) => {
      if (shuttingDown) return;
      if (sawPortBusy) {
        serverPortBusyCount++;
        if (serverPortBusyCount <= 2) {
          logLine(`[LOCAL] Cong ${LOCAL_PORT} dang ban, giai phong va thu lai sau 3s...`);
          killProcessesOnPort(LOCAL_PORT);
          setTimeout(startLocalServer, 3000);
        } else {
          logLine(`[LOCAL] Cong ${LOCAL_PORT} da co may chu khac chay san -> tam dung tu khoi dong lai 30s.`);
          setTimeout(() => { serverPortBusyCount = 0; startLocalServer(); }, 30000);
        }
        return;
      }
      serverPortBusyCount = 0;
      logLine(`[LOCAL] Server dung (${code}), khoi dong lai sau 3s...`);
      setTimeout(startLocalServer, 3000);
    });
  }

  function startCloudflared() {
    if (shuttingDown) return;
    const localExe = path.join(ROOT_DIR, "cloudflared.exe");
    const bin = fs.existsSync(localExe) ? localExe : "cloudflared";
    logLine("[TUNNEL] Dang mo Cloudflare Tunnel chay ngam...");
    tunnelProc = spawn(bin, ["tunnel", "--url", `http://localhost:${LOCAL_PORT}`], {
      cwd: ROOT_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    writePidState();

    const onData = (chunk) => {
      const m = String(chunk || "").match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && m[0] && m[0] !== currentPublicUrl) {
        currentPublicUrl = m[0];
        logLine(`[READY] IP Local: ${getLanIPs()[0] || "127.0.0.1"} | Tunnel: ${currentPublicUrl}`);
        pushHostToRender();
      }
    };
    tunnelProc.stdout.on("data", onData);
    tunnelProc.stderr.on("data", onData);
    tunnelProc.on("error", (err) => logLine(`[TUNNEL] Loi: ${err.message}`));
    tunnelProc.on("exit", (code) => {
      if (shuttingDown) return;
      currentPublicUrl = "";
      writeTunnelStatusFile();
      logLine(`[TUNNEL] Ngat (${code}), ket noi lai sau 5s...`);
      setTimeout(startCloudflared, 5000);
    });
  }

  setInterval(() => pushHostToRender(), 40000).unref();

  const shutdown = () => {
    shuttingDown = true;
    try { if (tunnelProc) tunnelProc.kill(); } catch (e) {}
    try { if (serverProc) serverProc.kill(); } catch (e) {}
    try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch (e) {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  writePidState();
  startLocalServer();
  setTimeout(startCloudflared, 1500);
}

// ==================== TẠO FILE CHẠY NGẦM (TÍCH HỢP CLOUDFLARED) & CÀI STARTUP ====================
function generateHiddenAutostartVbs() {
  const escVbs = (s) => String(s).replace(/"/g, '""');
  const scriptPath = path.join(ROOT_DIR, "scripts", "autostart-manager.js");
  const nodePath = process.execPath;
  const vbs = [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.CurrentDirectory = "${escVbs(ROOT_DIR)}"`,
    `' Chay ngam 100% (0 = Hidden): Local Server + Cloudflared Tunnel + Dong bo IP len Render`,
    `WshShell.Run """${escVbs(nodePath)}"" ""${escVbs(scriptPath)}"" --run", 0, False`
  ].join("\r\n") + "\r\n";
  fs.writeFileSync(VBS_FILE, vbs, "utf8");
  return VBS_FILE;
}

function createStartupShortcut(vbsPath) {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error("Khong tim thay APPDATA");
  const startupDir = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  if (!fs.existsSync(startupDir)) fs.mkdirSync(startupDir, { recursive: true });
  const lnkPath = path.join(startupDir, "LUCKYVN-Local-Server.lnk");
  const tmpVbs = path.join(DATA_DIR, "_mk_lnk.vbs");
  const escVbs = (s) => String(s).replace(/"/g, '""');
  const code = [
    'Set ws = CreateObject("WScript.Shell")',
    `Set sc = ws.CreateShortcut("${escVbs(lnkPath)}")`,
    'sc.TargetPath = "wscript.exe"',
    `sc.Arguments = """${escVbs(vbsPath)}"""`,
    `sc.WorkingDirectory = "${escVbs(ROOT_DIR)}"`,
    'sc.WindowStyle = 7',
    'sc.Description = "LUCKYVN Local Server + Cloudflared (Chay ngam khi mo may)"',
    'sc.Save'
  ].join("\r\n");
  fs.writeFileSync(tmpVbs, code, "utf8");
  try {
    execFileSync("cscript.exe", ["//Nologo", tmpVbs], { windowsHide: true, stdio: "pipe" });
  } finally {
    try { fs.unlinkSync(tmpVbs); } catch (e) {}
  }
  return lnkPath;
}

function setRegistryAutoRun(vbsPath) {
  execFileSync(
    "reg.exe",
    [
      "add",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "/v",
      "LUCKYVNLocalServer",
      "/t",
      "REG_SZ",
      "/d",
      `wscript.exe "${vbsPath}"`,
      "/f"
    ],
    { windowsHide: true, stdio: "pipe" }
  );
}

function uninstallAutostart() {
  stopRunningHidden();
  const appData = process.env.APPDATA || "";
  if (appData) {
    const lnkPath = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "LUCKYVN-Local-Server.lnk");
    if (fs.existsSync(lnkPath)) {
      try { fs.unlinkSync(lnkPath); } catch (e) {}
    }
  }
  try {
    execFileSync(
      "reg.exe",
      ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "LUCKYVNLocalServer", "/f"],
      { windowsHide: true, stdio: "ignore" }
    );
  } catch (e) {}
  try { if (fs.existsSync(VBS_FILE)) fs.unlinkSync(VBS_FILE); } catch (e) {}
  console.log("✅ Da go tu dong khoi dong cung Windows va tat tien trinh chay ngam!");
}

async function runInstallerInteractive() {
  console.log("============================================================");
  console.log("  LUCKYVN MANAGER - CAI DAT CHAY NGAM + CLOUDFLARED TUNNEL");
  console.log("============================================================");
  console.log("  [1] Cai dat tu dong chay ngam khi mo may & bat ngay (Mac dinh)");
  console.log("  [2] Chi tat tien trinh dang chay ngam");
  console.log("  [3] Go bo tu dong khoi dong cung Windows");
  console.log("============================================================\n");

  const choice = String(await askQuestion("Chon [1 / 2 / 3] (Enter = 1): ")).trim() || "1";
  if (choice === "2") {
    stopRunningHidden();
    console.log("✅ Da tat May chu Local & Cloudflared dang chay ngam!");
    return;
  }
  if (choice === "3") {
    uninstallAutostart();
    return;
  }

  const cfg = readSyncConfig();
  let renderUrl = normalizeUrl(cfg.renderUrl || "");
  if (renderUrl) {
    writeSyncConfig({ renderUrl, alias: cfg.alias || "" });
    console.log(`[1/3] Link web Render da luu: ${renderUrl}`);
  } else {
    const inp = await askQuestion("[1/3] Nhap link web Render (vd: https://luckyvnmanager-jybh.onrender.com): ");
    renderUrl = normalizeUrl(inp);
    if (renderUrl) {
      writeSyncConfig({ renderUrl, alias: "" });
      console.log(`      -> Da luu: ${renderUrl}`);
    }
  }

  console.log("[2/3] Dang tao file chay ngam tich hop Cloudflared & cai vao Startup + Registry...");
  const vbsPath = generateHiddenAutostartVbs();
  try {
    const lnk = createStartupShortcut(vbsPath);
    console.log(`      ✅ Startup: ${lnk}`);
  } catch (e) {
    console.log(`      ⚠ Startup: ${e.message}`);
  }
  try {
    setRegistryAutoRun(vbsPath);
    console.log("      ✅ Registry: HKCU\\...\\Run\\LUCKYVNLocalServer");
  } catch (e) {
    console.log(`      ⚠ Registry: ${e.message}`);
  }

  console.log("[3/3] Dang bat chay ngam Local Server + Cloudflared ngay bay gio (khong hien CMD)...");
  const child = spawn("wscript.exe", [vbsPath], {
    cwd: ROOT_DIR,
    detached: true,
    windowsHide: true,
    stdio: "ignore"
  });
  child.unref();

  console.log("\n============================================================");
  console.log("  ✅ HOAN TAT! Local Server + Cloudflared dang chay ngam!");
  console.log(`  - IP Local PC      : ${getLanIPs()[0] || "127.0.0.1"} (cho ~5s se tu dong bo len web Render)`);
  console.log(`  - File chay ngam   : ${vbsPath}`);
  console.log("  - Khi mo may Windows: TU DONG CHAY NGAM, khong hien cua so CMD.");
  console.log("============================================================\n");
}

if (process.argv.includes("--run")) {
  runBackgroundDaemon();
} else if (process.argv.includes("--restart")) {
  stopRunningHidden();
  // Chờ 900ms để Windows giải phóng hoàn toàn cổng 3456 trước khi bật bản mới
  setTimeout(() => {
    killProcessesOnPort(LOCAL_PORT);
    const vbsPath = generateHiddenAutostartVbs();
    const child = spawn("wscript.exe", [vbsPath], {
      cwd: ROOT_DIR,
      detached: true,
      windowsHide: true,
      stdio: "ignore"
    });
    child.unref();
    console.log("✅ Da tat ban cu va khoi dong lai May chu Local + Cloudflared voi ban moi nhat!");
  }, 900);
} else if (process.argv.includes("--stop")) {
  stopRunningHidden();
  console.log("✅ Da tat May chu Local chay ngam!");
} else if (process.argv.includes("--uninstall")) {
  uninstallAutostart();
} else {
  runInstallerInteractive().catch((err) => {
    console.error("[LOI]", err.message || err);
    process.exit(1);
  });
}
