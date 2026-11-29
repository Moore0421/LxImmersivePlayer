const { execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const LX_PROCESS = "lx-music-desktop";
const FLUENT_PROCESS = "LxFluentBar";
const LX_API = "http://127.0.0.1:23330";
const FLUENT_BAR_PATH = "C:\\Users\\GIGABYTE\\AppData\\Local\\LxMusicFlyout\\LxFluentBar.exe";

function runPowerShell(command, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout },
      (error, stdout) => resolve(error ? "" : String(stdout || "").trim())
    );
  });
}

async function isProcessRunning(name) {
  const out = await runPowerShell(
    `if (Get-Process -Name '${name}' -ErrorAction SilentlyContinue) { Write-Output 'yes' }`,
    10000
  );
  return out.split(/\r?\n/).some((line) => line.trim().toLowerCase() === "yes");
}

async function getProcessPath(name) {
  const out = await runPowerShell(
    `$p = Get-Process -Name '${name}' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1; if ($p) { Write-Output $p.Path }`,
    10000
  );
  return out.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
}

async function isLxApiReady() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(LX_API + "/status", { signal: controller.signal, cache: "no-store" });
    clearTimeout(timer);
    return res.ok;
  } catch (_) {
    return false;
  }
}

function firstExistingFile(candidates) {
  const seen = new Set();
  for (const raw of candidates) {
    if (!raw) continue;
    const value = String(raw).trim().replace(/^"|"$/g, "");
    if (!value || seen.has(value)) continue;
    seen.add(value);
    try {
      if (fs.existsSync(value) && fs.statSync(value).isFile()) return value;
    } catch (_) {}
  }
  return "";
}

async function findLxMusicPath(cachedPath = "") {
  const candidates = [];
  if (cachedPath) candidates.push(cachedPath);
  if (process.env.LX_MUSIC_PATH) candidates.push(process.env.LX_MUSIC_PATH);

  const runningPath = await getProcessPath(LX_PROCESS);
  if (runningPath) candidates.push(runningPath);

  const scheme = await runPowerShell(
    `try { (Get-Item 'HKCU:\\Software\\Classes\\lxmusic\\shell\\open\\command' -ErrorAction Stop).GetValue('') } catch {}`,
    10000
  );
  const schemeMatch = scheme.match(/"?([A-Za-z]:\\[^"]+?\.exe)"?/i);
  if (schemeMatch) candidates.push(schemeMatch[1]);

  const local = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  candidates.push(
    path.join(programFiles, "lx-music-desktop", "lx-music-desktop.exe"),
    path.join(programFilesX86, "lx-music-desktop", "lx-music-desktop.exe"),
    path.join(local, "Programs", "lx-music-desktop", "lx-music-desktop.exe"),
    path.join(local, "lx-music-desktop", "lx-music-desktop.exe"),
    path.join(process.env.APPDATA || "", "lx-music-desktop", "lx-music-desktop.exe")
  );

  const registry = await runPowerShell(
    `$keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); ` +
    `Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '洛雪|lx.?music' } | ForEach-Object { $_.DisplayIcon; $_.InstallLocation }`,
    15000
  );
  for (const line of registry.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/"?([A-Za-z]:\\[^",]+?\.exe)"?/i);
    if (match) {
      candidates.push(match[1]);
    } else if (/^[A-Za-z]:\\/.test(trimmed)) {
      candidates.push(path.join(trimmed.replace(/"/g, ""), "lx-music-desktop.exe"));
    }
  }

  return firstExistingFile(candidates);
}

function launchLxMinimized(exe) {
  const escaped = String(exe).replace(/'/g, "''");
  const workDir = String(path.dirname(exe)).replace(/'/g, "''");
  const command = `Start-Process -FilePath '${escaped}' -WorkingDirectory '${workDir}' -WindowStyle Minimized`;
  const child = execFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    { windowsHide: true },
    () => {}
  );
  child.unref();
}

async function minimizeLxWindow() {
  const command = [
    `$sig='[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);';`,
    `$w=Add-Type -MemberDefinition $sig -Name 'W' -Namespace 'N' -PassThru;`,
    `$p=Get-Process -Name '${LX_PROCESS}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1;`,
    `if ($p) { $w::ShowWindowAsync($p.MainWindowHandle, 7) | Out-Null; Write-Output 'ok' }`
  ].join(" ");
  return runPowerShell(command, 8000);
}

async function ensureFluentBar() {
  if (await isProcessRunning(FLUENT_PROCESS)) return false;
  const candidates = [
    FLUENT_BAR_PATH,
    path.join(process.env.LOCALAPPDATA || "", "LxMusicFlyout", "LxFluentBar.exe")
  ];
  const exe = candidates.find((candidate) => {
    try { return fs.existsSync(candidate); } catch (_) { return false; }
  });
  if (!exe) return false;
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    detached: true,
    stdio: "ignore",
    windowsHide: false
  });
  child.unref();
  return true;
}

module.exports = {
  LX_PROCESS,
  FLUENT_PROCESS,
  LX_API,
  FLUENT_BAR_PATH,
  isProcessRunning,
  getProcessPath,
  isLxApiReady,
  findLxMusicPath,
  launchLxMinimized,
  minimizeLxWindow,
  ensureFluentBar
};
