import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import * as asar from "@electron/asar";
import plist from "plist";

interface CodexDesktopPackageJson {
  version?: string;
  codexBuildFlavor?: string;
  codexBuildNumber?: string;
}

interface CodexInfoPlist {
  CFBundleShortVersionString?: string;
}

type CodexDesktopLayout = "macos-app" | "windows-app" | "linux-app";

export interface CodexBundle {
  appPath: string;
  version: string;
  buildFlavor: string;
  buildNumber: string;
  webviewRoot: string;
  faviconHref: string | null;
  readIndexHtml: () => Promise<string>;
}

export interface CodexDesktopMetadata {
  appPath: string;
  appAsarPath: string;
  cliBinaryPath: string;
  layout: CodexDesktopLayout;
  version: string;
  buildFlavor: string;
  buildNumber: string;
}

export interface CodexDesktopWorkerScript {
  metadata: CodexDesktopMetadata;
  workerPath: string;
}

interface ResolvedCodexDesktopPaths {
  appPath: string;
  appAsarPath: string;
  packageJsonPath?: string;
  cliBinaryPath?: string;
  infoPlistPath?: string;
  layout: CodexDesktopLayout;
}

const execFileAsync = promisify(execFile);

export async function loadCodexBundle(appPath: string): Promise<CodexBundle> {
  const metadata = await loadCodexDesktopMetadata(appPath);
  const webviewRoot = await ensureWebviewCache(metadata.appAsarPath, metadata.version);
  const faviconHref = await resolveWebviewFaviconHref(webviewRoot);

  return {
    appPath: metadata.appPath,
    version: metadata.version,
    buildFlavor: metadata.buildFlavor,
    buildNumber: metadata.buildNumber,
    webviewRoot,
    faviconHref,
    readIndexHtml: async () => readFile(join(webviewRoot, "index.html"), "utf8"),
  };
}

export async function resolveDefaultCodexAppPath(): Promise<string> {
  const requestedAppPath = process.env.POCODEX_APP_PATH;
  if (requestedAppPath) {
    return (await resolveCodexDesktopPaths(requestedAppPath)).appPath;
  }

  const candidates = ["/Applications/Codex.app", ...(await discoverWindowsStoreCodexApps())];

  for (const candidate of candidates) {
    try {
      return (await resolveCodexDesktopPaths(candidate)).appPath;
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(
    [
      "Unable to locate a Codex desktop install automatically.",
      "Pass --app <path> to a macOS bundle like /Applications/Codex.app",
      "or, when running inside WSL, to a Windows install like",
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_...\\app.",
    ].join(" "),
  );
}

export async function loadCodexDesktopMetadata(appPath: string): Promise<CodexDesktopMetadata> {
  const paths = await resolveCodexDesktopPaths(appPath);
  const infoPlist = paths.infoPlistPath
    ? (plist.parse(await readFile(paths.infoPlistPath, "utf8")) as CodexInfoPlist)
    : {};
  const desktopPackage = await loadDesktopPackageJson(paths);
  const cliBinaryPath =
    paths.cliBinaryPath && (await isExecutable(paths.cliBinaryPath))
      ? paths.cliBinaryPath
      : paths.layout === "linux-app"
        ? await resolveCodexCliFromPath()
        : (paths.cliBinaryPath ?? "");

  return {
    appPath: paths.appPath,
    appAsarPath: paths.appAsarPath,
    cliBinaryPath,
    layout: paths.layout,
    version: desktopPackage.version ?? infoPlist.CFBundleShortVersionString ?? "unknown",
    buildFlavor: desktopPackage.codexBuildFlavor ?? "prod",
    buildNumber: desktopPackage.codexBuildNumber ?? "0",
  };
}

export async function ensureCodexCliBinary(appPath: string): Promise<string> {
  const metadata = await loadCodexDesktopMetadata(appPath);

  if (await isExecutable(metadata.cliBinaryPath)) {
    return metadata.cliBinaryPath;
  }

  const cliDirectory = join(cacheRootForVersion(metadata.version), "__cli", metadata.layout);
  const markerPath = join(cliDirectory, ".complete");
  const cliFilename = basename(metadata.cliBinaryPath);
  const cachedCliPath = join(cliDirectory, cliFilename);

  try {
    await stat(markerPath);
    await access(cachedCliPath, constants.X_OK);
    return cachedCliPath;
  } catch {
    // Continue and rebuild the staged executable.
  }

  const parentDirectory = dirname(cliDirectory);
  await mkdir(parentDirectory, { recursive: true });
  await rm(cliDirectory, { recursive: true, force: true });

  const tempDirectory = await mkdtemp(join(parentDirectory, "cli-"));
  const tempCliPath = join(tempDirectory, cliFilename);

  try {
    await copyFile(metadata.cliBinaryPath, tempCliPath);
    await chmod(tempCliPath, 0o755);
    await writeFile(markerPathFor(tempDirectory), "ok");
    await promoteCacheDirectory(tempDirectory, cliDirectory, markerPath);
  } catch (error) {
    await rm(tempDirectory, { recursive: true, force: true });
    throw new Error(`Failed to stage the bundled Codex CLI from ${metadata.cliBinaryPath}.`, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  return cachedCliPath;
}

export async function ensureCodexDesktopWorkerScript(
  appPath: string,
): Promise<CodexDesktopWorkerScript> {
  const metadata = await loadCodexDesktopMetadata(appPath);
  const workerPath = await ensureDesktopWorkerCache(metadata.appAsarPath, metadata.version);
  return {
    metadata,
    workerPath,
  };
}

async function ensureWebviewCache(appAsarPath: string, version: string): Promise<string> {
  const versionCacheRoot = cacheRootForVersion(version);
  const webviewDirectory = join(versionCacheRoot, "__webview");
  const markerPath = join(webviewDirectory, ".complete");
  const legacyMarkerPath = join(versionCacheRoot, ".complete");
  const legacyIndexPath = join(versionCacheRoot, "index.html");

  try {
    await stat(markerPath);
    return webviewDirectory;
  } catch {
    // continue and build the cache
  }

  try {
    await stat(legacyMarkerPath);
    await stat(legacyIndexPath);
    return versionCacheRoot;
  } catch {
    // continue and build the cache
  }

  await mkdir(versionCacheRoot, { recursive: true });
  const tempDirectory = await mkdtemp(join(versionCacheRoot, "webview-"));

  try {
    await extractAppDirectory(appAsarPath, "/webview/", tempDirectory);

    await writeFile(markerPathFor(tempDirectory), "ok");
    await promoteCacheDirectory(tempDirectory, webviewDirectory, markerPath);
  } catch (error) {
    await rm(tempDirectory, { recursive: true, force: true });
    throw error;
  }

  return webviewDirectory;
}

async function ensureDesktopWorkerCache(appAsarPath: string, version: string): Promise<string> {
  const cacheRoot = cacheRootForVersion(version);
  const workerDirectory = join(cacheRoot, "__desktop-worker");
  const markerPath = join(workerDirectory, ".complete");
  const workerPath = join(workerDirectory, "worker.js");
  const tslibPath = join(workerDirectory, "node_modules", "tslib", "tslib.js");

  try {
    await stat(markerPath);
    await stat(workerPath);
    await stat(tslibPath);
    return workerPath;
  } catch {
    // continue and build the cache
  }

  const parentDirectory = dirname(workerDirectory);
  await mkdir(parentDirectory, { recursive: true });
  await rm(workerDirectory, { recursive: true, force: true });

  const tempDirectory = await mkdtemp(join(parentDirectory, "worker-"));

  try {
    const buffer = await extractAppContentBuffer(appAsarPath, ".vite/build/worker.js");
    await writeFile(join(tempDirectory, "worker.js"), buffer);
    await extractAppDirectory(
      appAsarPath,
      "/node_modules/tslib/",
      join(tempDirectory, "node_modules", "tslib"),
    );
    await writeFile(markerPathFor(tempDirectory), "ok");
    await promoteCacheDirectory(tempDirectory, workerDirectory, markerPath);
  } catch (error) {
    await rm(tempDirectory, { recursive: true, force: true });
    throw new Error("Failed to extract Codex desktop worker.js.", {
      cause: error instanceof Error ? error : undefined,
    });
  }

  return workerPath;
}

async function resolveWebviewFaviconHref(webviewRoot: string): Promise<string | null> {
  const assetsDirectory = join(webviewRoot, "assets");
  const entries = await readdir(assetsDirectory, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    return null;
  }

  const faviconCandidate = entries.find(
    (entry) => entry.isFile() && /^app-.*\.(?:png|svg|ico)$/i.test(entry.name),
  );

  return faviconCandidate ? `./assets/${faviconCandidate.name}` : null;
}

function cacheRootForVersion(version: string): string {
  return join(homedir(), ".cache", "pocodex", version);
}

function markerPathFor(directory: string): string {
  return join(directory, ".complete");
}

async function loadDesktopPackageJson(
  paths: ResolvedCodexDesktopPaths,
): Promise<CodexDesktopPackageJson> {
  if (await isRegularFile(paths.appAsarPath)) {
    return JSON.parse(await extractAppContentText(paths.appAsarPath, "package.json"));
  }

  if (paths.packageJsonPath && (await pathExists(paths.packageJsonPath))) {
    return JSON.parse(await readFile(paths.packageJsonPath, "utf8"));
  }

  return JSON.parse(await extractAppContentText(paths.appAsarPath, "package.json"));
}

async function extractAppContentText(appAsarPath: string, filename: string): Promise<string> {
  const buffer = await extractAppContentBuffer(appAsarPath, filename);
  return buffer.toString("utf8");
}

async function extractAppContentBuffer(appAsarPath: string, filename: string): Promise<Buffer> {
  if (await isDirectory(appAsarPath)) {
    return readFile(join(appAsarPath, filename));
  }

  return asar.extractFile(appAsarPath, filename);
}

async function extractAppDirectory(
  appAsarPath: string,
  archivePrefix: string,
  destinationDirectory: string,
): Promise<void> {
  if (await isDirectory(appAsarPath)) {
    const sourceDirectory = join(appAsarPath, archivePrefix.slice(1));
    await copyDirectoryContents(sourceDirectory, destinationDirectory);
    return;
  }

  const archiveEntries = asar.listPackage(appAsarPath, { isPack: false });

  for (const archiveEntry of archiveEntries) {
    if (!archiveEntry.startsWith(archivePrefix)) {
      continue;
    }

    const relativePath = archiveEntry.slice(archivePrefix.length);
    if (!relativePath) {
      continue;
    }

    const entry = asar.statFile(appAsarPath, archiveEntry.slice(1), false);
    if ("files" in entry || "link" in entry) {
      continue;
    }

    const destinationPath = join(destinationDirectory, relativePath);
    await mkdir(dirname(destinationPath), { recursive: true });
    const buffer = asar.extractFile(appAsarPath, archiveEntry.slice(1));
    await writeFile(destinationPath, buffer);
  }
}

async function resolveCodexDesktopPaths(appPath: string): Promise<ResolvedCodexDesktopPaths> {
  const normalizedAppPath = normalizeCodexAppPath(appPath);
  const candidates = buildDesktopPathCandidates(normalizedAppPath);

  for (const candidate of candidates) {
    if (await isValidDesktopPathCandidate(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    [
      `Unable to locate a Codex desktop install from ${normalizedAppPath}.`,
      "Expected either a macOS bundle like /Applications/Codex.app",
      "a Windows install root like /mnt/c/Program Files/WindowsApps/OpenAI.Codex_.../app,",
      "or a Linux codex wrapper directory.",
    ].join(" "),
  );
}

function normalizeCodexAppPath(appPath: string): string {
  const trimmedPath = appPath.trim();
  if (trimmedPath.length === 0) {
    throw new Error("Codex app path cannot be empty.");
  }

  if (isWindowsAbsolutePath(trimmedPath)) {
    if (!isRunningInWsl()) {
      throw new Error(
        "Windows-style Codex app paths are supported when Pocodex is running inside WSL.",
      );
    }
    return resolve(convertWindowsPathToWsl(trimmedPath));
  }

  return resolve(trimmedPath);
}

function buildDesktopPathCandidates(appPath: string): ResolvedCodexDesktopPaths[] {
  const candidates: ResolvedCodexDesktopPaths[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: ResolvedCodexDesktopPaths) => {
    const key = `${candidate.layout}:${candidate.appPath}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(candidate);
  };

  const lowercaseBasename = basename(appPath).toLowerCase();
  if (lowercaseBasename === "codex" || lowercaseBasename === "codex.exe") {
    addCandidate(buildWindowsDesktopPaths(dirname(dirname(appPath))));
    addCandidate(buildMacDesktopPaths(dirname(dirname(dirname(appPath)))));
  }

  addCandidate(buildMacDesktopPaths(appPath));
  addCandidate(buildWindowsDesktopPaths(appPath));
  addCandidate(buildLinuxDesktopPaths(appPath));
  return candidates;
}

function buildMacDesktopPaths(appPath: string): ResolvedCodexDesktopPaths {
  return {
    appPath,
    appAsarPath: join(appPath, "Contents", "Resources", "app.asar"),
    cliBinaryPath: join(appPath, "Contents", "Resources", "codex"),
    infoPlistPath: join(appPath, "Contents", "Info.plist"),
    layout: "macos-app",
  };
}

function buildWindowsDesktopPaths(appPath: string): ResolvedCodexDesktopPaths {
  return {
    appPath,
    appAsarPath: join(appPath, "resources", "app.asar"),
    cliBinaryPath:
      process.platform === "win32"
        ? join(appPath, "resources", "codex.exe")
        : join(appPath, "resources", "codex"),
    layout: "windows-app",
  };
}

function buildLinuxDesktopPaths(appPath: string): ResolvedCodexDesktopPaths {
  return {
    appPath,
    appAsarPath: join(appPath, "resources", "app.asar"),
    packageJsonPath: join(appPath, "resources", "app.asar.unpacked", "package.json"),
    cliBinaryPath: join(appPath, "resources", "codex"),
    layout: "linux-app",
  };
}

async function isValidDesktopPathCandidate(candidate: ResolvedCodexDesktopPaths): Promise<boolean> {
  if (!(await pathExists(candidate.appAsarPath))) {
    return false;
  }

  if (candidate.infoPlistPath && !(await pathExists(candidate.infoPlistPath))) {
    return false;
  }

  if (
    candidate.packageJsonPath &&
    !(await pathExists(candidate.packageJsonPath)) &&
    !(await isRegularFile(candidate.appAsarPath))
  ) {
    return false;
  }

  if (candidate.cliBinaryPath && (await pathExists(candidate.cliBinaryPath))) {
    return true;
  }

  if (candidate.layout === "linux-app") {
    return (await resolveCodexCliFromPath().catch(() => null)) !== null;
  }

  return false;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function discoverWindowsStoreCodexApps(): Promise<string[]> {
  if (!isRunningInWsl()) {
    return [];
  }

  const discoveredByAppx = await discoverWindowsStoreCodexAppsFromAppx();
  if (discoveredByAppx.length > 0) {
    return discoveredByAppx;
  }

  const windowsAppsRoot = "/mnt/c/Program Files/WindowsApps";
  const entries = await readdir(windowsAppsRoot, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    return [];
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return entries
    .filter((entry) => entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name))
    .map((entry) => join(windowsAppsRoot, entry.name, "app"))
    .sort((left, right) => collator.compare(right, left));
}

async function discoverWindowsStoreCodexAppsFromAppx(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-Command",
      "(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation)",
    ]);

    const installLocations = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    return installLocations.map((installLocation) =>
      resolve(convertWindowsPathToWsl(`${installLocation}\\app`)),
    );
  } catch {
    return [];
  }
}

function isRunningInWsl(): boolean {
  return (
    process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)
  );
}

function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}

function convertWindowsPathToWsl(path: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  if (!match) {
    return path;
  }

  const driveLetter = match[1].toLowerCase();
  const relativePath = match[2].replaceAll("\\", "/");
  return `/mnt/${driveLetter}/${relativePath}`;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function copyDirectoryContents(
  sourceDirectory: string,
  destinationDirectory: string,
): Promise<void> {
  const entries = await readdir(sourceDirectory, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = join(sourceDirectory, entry.name);
    const destinationPath = join(destinationDirectory, entry.name);
    if (entry.isDirectory()) {
      await mkdir(destinationPath, { recursive: true });
      await copyDirectoryContents(sourcePath, destinationPath);
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    await mkdir(dirname(destinationPath), { recursive: true });
    await copyFile(sourcePath, destinationPath);
  }
}

async function resolveCodexCliFromPath(): Promise<string> {
  const pathValue = process.env.PATH;
  if (!pathValue) {
    throw new Error("Unable to locate a usable Codex CLI binary.");
  }

  const executableNames =
    process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];
  for (const directory of pathValue.split(delimiter).filter((entry) => entry.length > 0)) {
    for (const executableName of executableNames) {
      const candidate = join(directory, executableName);
      if (await isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  throw new Error("Unable to locate a usable Codex CLI binary.");
}

async function promoteCacheDirectory(
  tempDirectory: string,
  destinationDirectory: string,
  markerPath: string,
): Promise<void> {
  try {
    await rename(tempDirectory, destinationDirectory);
    return;
  } catch (error) {
    if (await pathExists(markerPath)) {
      await rm(tempDirectory, { recursive: true, force: true });
      return;
    }

    if (isRenameConflictError(error)) {
      await rm(destinationDirectory, { recursive: true, force: true });
      await rename(tempDirectory, destinationDirectory);
      return;
    }

    await rm(tempDirectory, { recursive: true, force: true });
    throw error;
  }
}

function isRenameConflictError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EEXIST" || error.code === "ENOTEMPTY")
  );
}
