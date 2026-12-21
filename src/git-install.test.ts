import fs from "node:fs/promises";
import path from "node:path";
import { commitFixture, stalledGitRemote } from "../test/git-fixtures.js";
import { tempDir } from "../test/temp-dir.js";
import {
  installPlugin,
  repoNameFromSource,
  resolveCloneTimeoutMs,
  sanitizePluginName,
  uninstallPlugin,
  validateHermesPluginDirectory,
} from "./git-install.js";

describe("sanitizePluginName", () => {
  it("accepts boring repo names", () => {
    expect(sanitizePluginName("my-hermes_plugin.1")).toBe("my-hermes_plugin.1");
  });

  it("rejects traversal", () => {
    expect(() => sanitizePluginName("../bad")).toThrow(/letters/);
  });
});

describe("resolveCloneTimeoutMs", () => {
  it("defaults to 120 seconds and accepts operator overrides", () => {
    expect(resolveCloneTimeoutMs()).toBe(120_000);
    expect(resolveCloneTimeoutMs({ cliValue: "45000", envValue: "90000" })).toBe(45_000);
    expect(resolveCloneTimeoutMs({ envValue: "90000" })).toBe(90_000);
    expect(resolveCloneTimeoutMs({ cliValue: "2147483647" })).toBe(2_147_483_647);
  });

  it.each(["", "0", "-1", "1.5", "fast", "1e3", "2147483648", "9007199254740993"])("rejects invalid or overflowing timers: %s", (value) => {
    expect(() => resolveCloneTimeoutMs({ cliValue: value })).toThrow(/positive integer/);
    expect(() => resolveCloneTimeoutMs({ envValue: value })).toThrow(/positive integer/);
  });
});

describe("repoNameFromSource", () => {
  it("derives names from URLs and Windows paths", () => {
    expect(repoNameFromSource("https://github.com/example/plugin.git")).toBe("plugin");
    expect(repoNameFromSource("C:\\plugins\\plugin.git")).toBe("plugin");
  });
});

describe("plugin lifecycle", () => {
  beforeEach(async () => {
    const configDir = await tempDir("babelfish-git-config-");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(configDir, "gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([false, true])("cleans up a timed-out clone and preserves existing state (force=%s)", async (force) => {
    const installDir = await tempDir("babelfish-timeout-");
    const target = path.join(installDir, "plugin");
    const remote = await stalledGitRemote();
    const afterChange = vi.fn();
    const validate = vi.fn();
    if (force) {
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, "marker"), "kept");
    }
    await expect(installPlugin({
      installDir, source: remote.url,
      name: "plugin", force, timeoutMs: process.platform === "win32" ? 10_000 : 2_000,
      validate, afterChange,
    })).rejects.toThrow(/Git clone timed out/);
    expect(validate).not.toHaveBeenCalled();
    expect(afterChange).not.toHaveBeenCalled();
    expect(await fs.readdir(installDir)).toEqual(force ? ["plugin"] : []);
    if (force) expect(await fs.readFile(path.join(target, "marker"), "utf8")).toBe("kept");
    await remote.expectDisconnected();
  }, 20_000);

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])("rejects invalid programmatic timeout %s before creating staging", async (timeoutMs) => {
    const root = await tempDir("babelfish-timeout-invalid-");
    await expect(installPlugin({ installDir: path.join(root, "install"), source: "unused", timeoutMs }))
      .rejects.toThrow(/positive integer/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("rejects a duplicate install without leaving staging directories", async () => {
    const installDir = await tempDir("babelfish-duplicate-");
    const target = path.join(installDir, "existing");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "marker"), "kept");
    await expect(installPlugin({
      installDir, source: "unused", name: "existing",
    })).rejects.toThrow("already exists");
    expect(await fs.readdir(installDir)).toEqual(["existing"]);
    expect(await fs.readFile(path.join(target, "marker"), "utf8")).toBe("kept");
  });

  it("installs a bundle validated by its caller", async () => {
    const root = await tempDir("babelfish-install-");
    const installDir = path.join(root, "installed");
    const source = path.join(root, "source");
    await fs.mkdir(path.join(source, ".codex-plugin"), { recursive: true });
    await fs.writeFile(path.join(source, ".codex-plugin", "plugin.json"), "{}");
    await commitFixture(source);
    await expect(installPlugin({
      installDir,
      source,
      validate: async (target) => fs.access(path.join(target, ".codex-plugin", "plugin.json")),
    })).resolves.toMatchObject({ name: "source" });
  });

  it("keeps an existing plugin when a forced clone fails", async () => {
    const installDir = await tempDir("babelfish-install-");
    const target = path.join(installDir, "existing");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "marker"), "kept");

    await expect(
      installPlugin({
        installDir,
        source: path.join(installDir, "missing"),
        name: "existing",
        force: true,
      }),
    ).rejects.toThrow();

    await expect(fs.readFile(path.join(target, "marker"), "utf8")).resolves.toBe("kept");
  });

  it("keeps an existing plugin when the replacement is not a supported plugin", async () => {
    const root = await tempDir("babelfish-install-");
    const installDir = path.join(root, "installed");
    const source = path.join(root, "source");
    const target = path.join(installDir, "existing");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "marker"), "kept");
    await fs.mkdir(source);
    await fs.mkdir(path.join(source, "plugin.yaml"));
    await fs.mkdir(path.join(source, "__init__.py"));
    await fs.writeFile(path.join(source, "plugin.yaml", "marker"), "directory");
    await fs.writeFile(path.join(source, "__init__.py", "marker"), "directory");
    await commitFixture(source);

    await expect(
      installPlugin({ installDir, source, name: "existing", force: true, validate: validateHermesPluginDirectory }),
    ).rejects.toThrow("not a supported plugin");
    await expect(fs.readFile(path.join(target, "marker"), "utf8")).resolves.toBe("kept");
  });

  it("restores the previous plugin when regeneration fails", async () => {
    const root = await tempDir("babelfish-install-");
    const installDir = path.join(root, "installed");
    const source = path.join(root, "source");
    const target = path.join(installDir, "existing");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "marker"), "kept");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "plugin.yaml"), "name: replacement\n");
    await fs.writeFile(path.join(source, "__init__.py"), "def register(ctx): pass\n");
    await commitFixture(source);

    await expect(
      installPlugin({
        installDir,
        source,
        name: "existing",
        force: true,
        validate: validateHermesPluginDirectory,
        afterChange: async () => {
          throw new Error("regeneration failed");
        },
      }),
    ).rejects.toThrow("regeneration failed");
    await expect(fs.readFile(path.join(target, "marker"), "utf8")).resolves.toBe("kept");
  });

  it.each(["replace", "uninstall"])("preserves the backup when %s rollback fails", async (action) => {
    const root = await tempDir("babelfish-rollback-");
    const installDir = path.join(root, "installed");
    const target = path.join(installDir, "example");
    const source = path.join(root, "source");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "marker"), "original");
    if (action === "replace") {
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "marker"), "replacement");
      await commitFixture(source);
    }
    const rename = fs.rename;
    const failedRestore = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(from)) === "old") throw new Error("restore denied");
      return rename(from, to);
    });
    const options = {
      installDir, name: "example",
      afterChange: async () => { throw new Error("Backups retained at .babelfish-regenerate-fixture."); },
    };
    try {
      const change = action === "replace"
        ? installPlugin({ ...options, source, force: true })
        : uninstallPlugin(options);
      await expect(change).rejects.toThrow(/\.babelfish-regenerate-fixture.*restore denied.*\.babelfish-staging/);
      const staging = path.join(installDir, ".babelfish-staging");
      const [backup] = await fs.readdir(staging);
      expect(await fs.readFile(path.join(staging, backup, "old", "marker"), "utf8")).toBe("original");
    } finally {
      failedRestore.mockRestore();
    }
  }, 15_000);

  it("restores an uninstalled plugin when regeneration fails", async () => {
    const installDir = await tempDir("babelfish-install-");
    const target = path.join(installDir, "existing");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "marker"), "kept");

    await expect(
      uninstallPlugin({
        installDir,
        name: "existing",
        afterChange: async () => {
          throw new Error("regeneration failed");
        },
      }),
    ).rejects.toThrow("regeneration failed");
    await expect(fs.readFile(path.join(target, "marker"), "utf8")).resolves.toBe("kept");
  });
});
