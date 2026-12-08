import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DetectedDefaultBrowser {
  name: string;
  executablePath: string;
  isKnownNonChromium: boolean;
  userDataDir: string | null;
  userProfileLocked: boolean;
}

const NON_CHROMIUM_PATTERN =
  /\b(firefox|zen|librewolf|waterfox|floorp|palemoon|safari|epiphany|falkon|midori|konqueror|iexplore|tor)\b/i;

function isKnownNonChromium(name: string, executablePath: string): boolean {
  const base = path.basename(executablePath, path.extname(executablePath));
  return NON_CHROMIUM_PATTERN.test(name) || NON_CHROMIUM_PATTERN.test(base);
}

function detectUserDataDir(name: string, executablePath: string): string | null {
  if (process.platform === "win32") {
    // Most Chromium browsers on Windows follow <Vendor>/<Browser>/Application/<browser>.exe
    // with profile data at the sibling <Vendor>/<Browser>/User Data.
    const exeDir = path.dirname(executablePath);
    if (path.basename(exeDir).toLowerCase() === "application") {
      const siblingUserData = path.resolve(exeDir, "..", "User Data");
      if (fs.existsSync(siblingUserData)) {
        return siblingUserData;
      }
    }

    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;
    const lower = name.toLowerCase();
    const candidates: string[] = [];

    if (lower.includes("opera") && appData) {
      candidates.push(path.join(appData, "Opera Software", "Opera Stable"));
    }
    if (lower.includes("chrome") && localAppData) {
      candidates.push(path.join(localAppData, "Google", "Chrome", "User Data"));
    }
    if (lower.includes("edge") && localAppData) {
      candidates.push(path.join(localAppData, "Microsoft", "Edge", "User Data"));
    }
    if (lower.includes("brave") && localAppData) {
      candidates.push(path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"));
    }
    if (lower.includes("vivaldi") && localAppData) {
      candidates.push(path.join(localAppData, "Vivaldi", "User Data"));
    }

    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }

  const home = os.homedir();
  const lower = `${name} ${executablePath}`.toLowerCase();

  if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    const macMap: Array<[RegExp, string]> = [
      [/helium/i, path.join(appSupport, "net.imput.helium")],
      [/google chrome/i, path.join(appSupport, "Google", "Chrome")],
      [/microsoft edge/i, path.join(appSupport, "Microsoft Edge")],
      [/brave/i, path.join(appSupport, "BraveSoftware", "Brave-Browser")],
      [/vivaldi/i, path.join(appSupport, "Vivaldi")],
      [/arc/i, path.join(appSupport, "Arc", "User Data")],
      [/opera/i, path.join(appSupport, "com.operasoftware.Opera")],
      [/chromium/i, path.join(appSupport, "Chromium")],
    ];
    for (const [pattern, dir] of macMap) {
      if (pattern.test(lower) && fs.existsSync(dir)) return dir;
    }
    return null;
  }

  const configRoot = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  const linuxMap: Array<[RegExp, string]> = [
    [/helium/i, path.join(configRoot, "helium")],
    [/google-chrome/i, path.join(configRoot, "google-chrome")],
    [/brave/i, path.join(configRoot, "BraveSoftware", "Brave-Browser")],
    [/microsoft-edge/i, path.join(configRoot, "microsoft-edge")],
    [/vivaldi/i, path.join(configRoot, "vivaldi")],
    [/opera/i, path.join(configRoot, "opera")],
    [/chromium/i, path.join(configRoot, "chromium")],
  ];
  for (const [pattern, dir] of linuxMap) {
    if (pattern.test(lower) && fs.existsSync(dir)) return dir;
  }
  return null;
}

export function isProfileDirLocked(userDataDir: string | null): boolean {
  if (!userDataDir || !fs.existsSync(userDataDir)) return false;

  if (process.platform === "win32") {
    const lockfile = path.join(userDataDir, "lockfile");
    if (!fs.existsSync(lockfile)) return false;
    try {
      const fd = fs.openSync(lockfile, "r+");
      fs.closeSync(fd);
      return false;
    } catch {
      return true;
    }
  }

  const singletonLock = path.join(userDataDir, "SingletonLock");
  try {
    const target = fs.readlinkSync(singletonLock);
    const pidMatch = target.match(/-(\d+)$/);
    if (!pidMatch?.[1]) return true;
    const pid = Number(pidMatch[1]);
    if (!Number.isFinite(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function buildDetectedBrowser(name: string, executablePath: string): DetectedDefaultBrowser {
  const nonChromium = isKnownNonChromium(name, executablePath);
  const userDataDir = nonChromium ? null : detectUserDataDir(name, executablePath);
  return {
    name,
    executablePath,
    isKnownNonChromium: nonChromium,
    userDataDir,
    userProfileLocked: isProfileDirLocked(userDataDir),
  };
}

function cleanWindowsProgIdName(progId: string, executablePath: string): string {
  const stripped = progId
    .replace(/\.[A-Z0-9]{10,}$/i, "")
    .replace(/(HTM|HTML|URL|Stable)$/i, "")
    .trim();
  if (stripped.length >= 2) {
    return stripped;
  }
  return path.basename(executablePath, path.extname(executablePath));
}

function extractWindowsExecutable(commandLine: string): string | null {
  const trimmed = commandLine.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1);
    if (endQuote > 1) {
      return trimmed.slice(1, endQuote);
    }
  }

  const exeMatch = trimmed.match(/^(.+?\.exe)\b/i);
  if (exeMatch?.[1]) {
    return exeMatch[1].trim();
  }

  return trimmed.split(/\s+/)[0] ?? null;
}

function queryWindowsRegistryValue(keyPath: string, valueFlag: string[]): string | null {
  try {
    const output = execFileSync("reg.exe", ["query", keyPath, ...valueFlag], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = output.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function detectWindowsDefaultBrowser(): DetectedDefaultBrowser | null {
  const progId = queryWindowsRegistryValue(
    "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
    ["/v", "ProgId"],
  );
  if (!progId) return null;

  const command =
    queryWindowsRegistryValue(`HKCR\\${progId}\\shell\\open\\command`, ["/ve"]) ??
    queryWindowsRegistryValue(`HKCU\\SOFTWARE\\Classes\\${progId}\\shell\\open\\command`, ["/ve"]) ??
    queryWindowsRegistryValue(`HKLM\\SOFTWARE\\Classes\\${progId}\\shell\\open\\command`, ["/ve"]);
  if (!command) return null;

  const executablePath = extractWindowsExecutable(command);
  if (!executablePath || !fs.existsSync(executablePath)) return null;

  const name = cleanWindowsProgIdName(progId, executablePath);
  return buildDetectedBrowser(name, executablePath);
}

function detectMacDefaultBrowser(): DetectedDefaultBrowser | null {
  try {
    const plistPath = path.join(
      os.homedir(),
      "Library",
      "Preferences",
      "com.apple.LaunchServices",
      "com.apple.launchservices.secure.plist",
    );
    if (!fs.existsSync(plistPath)) return null;

    const jsonText = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(jsonText) as {
      LSHandlers?: Array<{
        LSHandlerURLScheme?: string;
        LSHandlerRoleAll?: string;
      }>;
    };

    const handler =
      parsed.LSHandlers?.find((h) => h.LSHandlerURLScheme?.toLowerCase() === "https") ??
      parsed.LSHandlers?.find((h) => h.LSHandlerURLScheme?.toLowerCase() === "http");
    const bundleId = handler?.LSHandlerRoleAll;
    if (!bundleId) return null;

    const mdfindOut = execFileSync(
      "mdfind",
      [`kMDItemCFBundleIdentifier == '${bundleId.replace(/'/g, "")}'`],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const appPath = mdfindOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.endsWith(".app") && fs.existsSync(line));
    if (!appPath) return null;

    const infoPlist = path.join(appPath, "Contents", "Info.plist");
    const execName = execFileSync(
      "plutil",
      ["-extract", "CFBundleExecutable", "raw", "-o", "-", infoPlist],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!execName) return null;

    const executablePath = path.join(appPath, "Contents", "MacOS", execName);
    if (!fs.existsSync(executablePath)) return null;

    const name = path.basename(appPath, ".app");
    return buildDetectedBrowser(name, executablePath);
  } catch {
    return null;
  }
}

function resolveLinuxCommand(cmd: string): string | null {
  if (path.isAbsolute(cmd)) {
    return fs.existsSync(cmd) ? cmd : null;
  }
  try {
    const resolved = execFileSync("which", [cmd], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolved && fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function detectLinuxDefaultBrowser(): DetectedDefaultBrowser | null {
  try {
    const desktopFile = execFileSync("xdg-settings", ["get", "default-web-browser"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!desktopFile) return null;

    const searchDirs = [
      path.join(os.homedir(), ".local", "share", "applications"),
      "/usr/local/share/applications",
      "/usr/share/applications",
      "/var/lib/flatpak/exports/share/applications",
    ];

    let desktopPath: string | null = null;
    for (const dir of searchDirs) {
      const candidate = path.join(dir, desktopFile);
      if (fs.existsSync(candidate)) {
        desktopPath = candidate;
        break;
      }
    }
    if (!desktopPath) return null;

    const content = fs.readFileSync(desktopPath, "utf8");
    const execLine = content.match(/^Exec=(.+)$/m)?.[1]?.trim();
    if (!execLine) return null;

    const cleaned = execLine.replace(/^env\s+(?:\S+=\S+\s+)*/i, "").trim();
    const firstToken = cleaned.startsWith('"')
      ? cleaned.slice(1, cleaned.indexOf('"', 1))
      : cleaned.split(/\s+/)[0];
    if (!firstToken) return null;

    const executablePath = resolveLinuxCommand(firstToken);
    if (!executablePath) return null;

    const desktopName =
      content.match(/^Name=(.+)$/m)?.[1]?.trim() ?? desktopFile.replace(/\.desktop$/i, "");
    return buildDetectedBrowser(desktopName, executablePath);
  } catch {
    return null;
  }
}

/**
 * Detects the OS-configured default web browser (Windows, macOS, Linux).
 * Returns null if detection fails or no executable can be resolved.
 */
export function detectDefaultBrowser(): DetectedDefaultBrowser | null {
  if (process.platform === "win32") {
    return detectWindowsDefaultBrowser();
  }
  if (process.platform === "darwin") {
    return detectMacDefaultBrowser();
  }
  return detectLinuxDefaultBrowser();
}
