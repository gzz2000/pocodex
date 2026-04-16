import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const asarMock = vi.hoisted(() => ({
  extractFile: vi.fn<(appAsarPath: string, filename: string) => Buffer>(
    (_appAsarPath: string, _filename: string) => Buffer.alloc(0),
  ),
  listPackage: vi.fn<(appAsarPath: string, options: { isPack: boolean }) => string[]>(
    (_appAsarPath: string, _options: { isPack: boolean }) => [],
  ),
  statFile:
    vi.fn<(appAsarPath: string, filename: string, followLinks: boolean) => { size: number }>(),
}));
vi.mock("@electron/asar", () => asarMock);

import {
  ensureCodexCliBinary,
  loadCodexBundle,
  loadCodexDesktopMetadata,
  resolveDefaultCodexAppPath,
} from "../src/lib/codex-bundle.js";

describe("codex-bundle", () => {
  const tempDirs: string[] = [];
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const originalPocodexAppPath = process.env.POCODEX_APP_PATH;

  beforeEach(() => {
    asarMock.extractFile.mockImplementation((_appAsarPath, filename) => {
      if (filename === "package.json") {
        return Buffer.from(
          JSON.stringify({
            version: "26.313.5234.0",
            codexBuildFlavor: "prod",
            codexBuildNumber: "5234",
          }),
          "utf8",
        );
      }

      throw new Error(`Unexpected asar extract for ${filename}`);
    });
    asarMock.listPackage.mockReturnValue([]);
    asarMock.statFile.mockReset();
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    if (originalPocodexAppPath === undefined) {
      delete process.env.POCODEX_APP_PATH;
    } else {
      process.env.POCODEX_APP_PATH = originalPocodexAppPath;
    }

    await Promise.all(
      tempDirs.splice(0).map(async (directory) => {
        await rm(directory, { recursive: true, force: true });
      }),
    );
  });

  it("loads metadata from a Windows-style app layout", async () => {
    const appPath = await createWindowsInstallLayout();

    await expect(loadCodexDesktopMetadata(appPath)).resolves.toEqual({
      appPath,
      appAsarPath: join(appPath, "resources", "app.asar"),
      cliBinaryPath: join(appPath, "resources", "codex"),
      layout: "windows-app",
      version: "26.313.5234.0",
      buildFlavor: "prod",
      buildNumber: "5234",
    });
  });

  it("returns an executable bundled cli path", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "pocodex-home-"));
    tempDirs.push(homeDirectory);
    process.env.HOME = homeDirectory;

    const appPath = await createWindowsInstallLayout();
    const sourceCliPath = join(appPath, "resources", "codex");
    await chmod(sourceCliPath, 0o644);

    const stagedCliPath = await ensureCodexCliBinary(appPath);

    await expect(readFile(stagedCliPath, "utf8")).resolves.toBe("#!/bin/sh\nexit 0\n");
    await expect(access(stagedCliPath, constants.X_OK)).resolves.toBeUndefined();
    expect(
      stagedCliPath === sourceCliPath || ((await stat(stagedCliPath)).mode & 0o111) !== 0,
    ).toBe(true);
  });

  it("stores the extracted webview in a dedicated cache directory", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "pocodex-home-"));
    tempDirs.push(homeDirectory);
    process.env.HOME = homeDirectory;

    const appPath = await createWindowsInstallLayout();
    const versionCacheRoot = join(homeDirectory, ".cache", "pocodex", "26.313.5234.0");
    await mkdir(join(versionCacheRoot, "__cli", "windows-app"), { recursive: true });
    await writeFile(join(versionCacheRoot, "__cli", "windows-app", "codex"), "cached", "utf8");

    asarMock.listPackage.mockReturnValue(["/webview/index.html", "/webview/assets/app-test.png"]);
    asarMock.statFile.mockReturnValue({ size: 1 });
    asarMock.extractFile.mockImplementation((_appAsarPath, filename) => {
      if (filename === "package.json") {
        return Buffer.from(
          JSON.stringify({
            version: "26.313.5234.0",
            codexBuildFlavor: "prod",
            codexBuildNumber: "5234",
          }),
          "utf8",
        );
      }
      if (filename === "webview/index.html") {
        return Buffer.from("<html>codex</html>", "utf8");
      }
      if (filename === "webview/assets/app-test.png") {
        return Buffer.from("png");
      }

      throw new Error(`Unexpected asar extract for ${filename}`);
    });

    const bundle = await loadCodexBundle(appPath);

    expect(bundle.webviewRoot).toBe(join(versionCacheRoot, "__webview"));
    expect(bundle.faviconHref).toBe("./assets/app-test.png");
    await expect(bundle.readIndexHtml()).resolves.toBe("<html>codex</html>");
    await expect(
      readFile(join(versionCacheRoot, "__cli", "windows-app", "codex"), "utf8"),
    ).resolves.toBe("cached");
  });

  it("resolves POCODEX_APP_PATH when it points at the bundled cli", async () => {
    const appPath = await createWindowsInstallLayout();
    process.env.POCODEX_APP_PATH = join(appPath, "resources", "codex");

    await expect(resolveDefaultCodexAppPath()).resolves.toBe(appPath);
  });

  it("loads metadata from a Linux wrapper layout with a PATH codex cli", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "pocodex-home-"));
    tempDirs.push(homeDirectory);
    process.env.HOME = homeDirectory;

    const appPath = await createLinuxInstallLayout();
    const cliDirectory = await mkdtemp(join(tmpdir(), "pocodex-cli-"));
    tempDirs.push(cliDirectory);
    const cliPath = join(cliDirectory, "codex");
    await writeFile(cliPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(cliPath, 0o755);
    process.env.PATH = `${cliDirectory}:${originalPath ?? ""}`;

    await expect(loadCodexDesktopMetadata(appPath)).resolves.toEqual({
      appPath,
      appAsarPath: join(appPath, "resources", "app.asar"),
      cliBinaryPath: cliPath,
      layout: "linux-app",
      version: "26.318.11754",
      buildFlavor: "prod",
      buildNumber: "1100",
    });
  });

  it("reads the webview from a directory-backed Linux app.asar", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "pocodex-home-"));
    tempDirs.push(homeDirectory);
    process.env.HOME = homeDirectory;

    const appPath = await createLinuxInstallLayout();
    const cliDirectory = await mkdtemp(join(tmpdir(), "pocodex-cli-"));
    tempDirs.push(cliDirectory);
    const cliPath = join(cliDirectory, "codex");
    await writeFile(cliPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(cliPath, 0o755);
    process.env.PATH = `${cliDirectory}:${originalPath ?? ""}`;

    const bundle = await loadCodexBundle(appPath);

    await expect(bundle.readIndexHtml()).resolves.toBe("<html>linux codex</html>");
    expect(bundle.faviconHref).toBe("./assets/app-linux.png");
  });

  it("prefers packed app.asar metadata over unpacked Linux metadata", async () => {
    const appPath = await createPackedLinuxInstallLayout();
    const cliDirectory = await mkdtemp(join(tmpdir(), "pocodex-cli-"));
    tempDirs.push(cliDirectory);
    const cliPath = join(cliDirectory, "codex");
    await writeFile(cliPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(cliPath, 0o755);
    process.env.PATH = `${cliDirectory}:${originalPath ?? ""}`;

    asarMock.extractFile.mockImplementation((_appAsarPath, filename) => {
      if (filename === "package.json") {
        return Buffer.from(
          JSON.stringify({
            version: "26.400.9999.0",
            codexBuildFlavor: "prod",
            codexBuildNumber: "9999",
          }),
          "utf8",
        );
      }

      throw new Error(`Unexpected asar extract for ${filename}`);
    });

    await expect(loadCodexDesktopMetadata(appPath)).resolves.toEqual({
      appPath,
      appAsarPath: join(appPath, "resources", "app.asar"),
      cliBinaryPath: cliPath,
      layout: "linux-app",
      version: "26.400.9999.0",
      buildFlavor: "prod",
      buildNumber: "9999",
    });
  });

  async function createWindowsInstallLayout(): Promise<string> {
    const rootDirectory = await mkdtemp(join(tmpdir(), "pocodex-codex-app-"));
    tempDirs.push(rootDirectory);

    const appPath = join(rootDirectory, "app");
    const resourcesDirectory = join(appPath, "resources");
    await mkdir(resourcesDirectory, { recursive: true });
    await writeFile(join(resourcesDirectory, "app.asar"), "");
    await writeFile(join(resourcesDirectory, "codex"), "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(join(resourcesDirectory, "codex"), 0o755);
    return appPath;
  }

  async function createLinuxInstallLayout(): Promise<string> {
    const rootDirectory = await mkdtemp(join(tmpdir(), "pocodex-linux-codex-app-"));
    tempDirs.push(rootDirectory);

    const appPath = join(rootDirectory, "codex-app");
    const resourcesDirectory = join(appPath, "resources");
    const unpackedDirectory = join(resourcesDirectory, "app.asar.unpacked");
    await mkdir(join(unpackedDirectory, ".vite", "build"), { recursive: true });
    await mkdir(join(unpackedDirectory, "node_modules", "tslib"), { recursive: true });
    await mkdir(join(unpackedDirectory, "webview", "assets"), { recursive: true });
    await mkdir(resourcesDirectory, { recursive: true });
    await writeFile(
      join(unpackedDirectory, "package.json"),
      JSON.stringify({
        version: "26.318.11754",
        codexBuildFlavor: "prod",
        codexBuildNumber: "1100",
      }),
    );
    await writeFile(join(unpackedDirectory, ".vite", "build", "worker.js"), "worker");
    await writeFile(join(unpackedDirectory, "node_modules", "tslib", "tslib.js"), "tslib");
    await writeFile(join(unpackedDirectory, "webview", "index.html"), "<html>linux codex</html>");
    await writeFile(join(unpackedDirectory, "webview", "assets", "app-linux.png"), "png");
    await symlink("app.asar.unpacked", join(resourcesDirectory, "app.asar"));
    return appPath;
  }

  async function createPackedLinuxInstallLayout(): Promise<string> {
    const rootDirectory = await mkdtemp(join(tmpdir(), "pocodex-linux-codex-packed-app-"));
    tempDirs.push(rootDirectory);

    const appPath = join(rootDirectory, "codex-app");
    const resourcesDirectory = join(appPath, "resources");
    const unpackedDirectory = join(resourcesDirectory, "app.asar.unpacked");
    await mkdir(unpackedDirectory, { recursive: true });
    await mkdir(resourcesDirectory, { recursive: true });
    await writeFile(
      join(unpackedDirectory, "package.json"),
      JSON.stringify({
        version: "26.318.11754",
        codexBuildFlavor: "prod",
        codexBuildNumber: "1100",
      }),
    );
    await writeFile(join(resourcesDirectory, "app.asar"), "packed asar placeholder", "utf8");
    return appPath;
  }
});
