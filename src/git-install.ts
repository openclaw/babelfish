import fs from "node:fs/promises";
import path from "node:path";
import { spawnShellCommand, terminateShellProcessTree } from "./shell-command.js";

const GIT_CLONE_TIMEOUT_MS = 120_000;
const MAX_CLONE_OUTPUT_BYTES = 1024 * 1024;

function validateCloneTimeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error("clone timeout must be a positive integer number of milliseconds (at most 2147483647)");
  }
  return value;
}

export function resolveCloneTimeoutMs(options: {
  cliValue?: string;
  envValue?: string;
} = {}): number {
  const raw = options.cliValue ?? options.envValue;
  if (raw === undefined) {
    return GIT_CLONE_TIMEOUT_MS;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error("clone timeout must be a positive integer number of milliseconds");
  }
  return validateCloneTimeoutMs(Number(raw));
}

async function cloneRepository(source: string, target: string, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawnShellCommand(["git", "clone", "--depth", "1", "--", source, target], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let failure: Error | undefined;
    const stderr: Buffer[] = [];
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      terminateShellProcessTree(child, process.platform, "SIGKILL");
    };
    const timer = setTimeout(() => {
      stop(new Error(`Git clone timed out after ${timeoutMs}ms; increase --clone-timeout-ms or OPENCLAW_BABELFISH_CLONE_TIMEOUT_MS for a slow remote.`));
    }, timeoutMs);
    for (const stream of ["stdout", "stderr"] as const) {
      let bytes = 0;
      child[stream]!.on("data", (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > MAX_CLONE_OUTPUT_BYTES) {
          stop(new Error(`Git clone ${stream} exceeded the ${MAX_CLONE_OUTPUT_BYTES}-byte output limit`));
        } else if (stream === "stderr") {
          stderr.push(chunk);
        }
      });
    }
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) {
        reject(failure);
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || `Git clone exited with ${code ?? signal}`));
      }
    });
  });
}

export type InstallPluginParams = {
  installDir: string;
  source: string;
  name?: string;
  force?: boolean;
  timeoutMs?: number;
  validate?: (target: string) => Promise<void>;
  afterChange?: () => Promise<void>;
};

export type UninstallPluginParams = {
  installDir: string;
  name: string;
  afterChange?: () => Promise<void>;
};

export function repoNameFromSource(source: string): string {
  const clean = source.trim().replace(/[#?].*$/, "").replace(/[\\/]+$/, "");
  const last = clean.split(/[\\/:]/).filter(Boolean).at(-1) ?? "plugin";
  return last.replace(/\.git$/, "");
}

export function sanitizePluginName(name: string): string {
  const clean = name.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(clean) || clean === "." || clean === "..") {
    throw new Error("Plugin name must contain only letters, numbers, dot, underscore, or dash.");
  }
  return clean;
}

async function statIfPresent(target: string) {
  try {
    return await fs.stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function validateHermesPluginDirectory(target: string): Promise<void> {
  const required = ["plugin.yaml", "__init__.py"];
  const missing = [];
  for (const file of required) {
    const marker = path.join(target, file);
    if (!(await statIfPresent(marker))?.isFile()) {
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Repository is not a supported plugin; missing ${missing.join(", ")}.`);
  }
}

async function changePlugin(
  target: string,
  hasPrevious: boolean,
  stage: ((directory: string) => Promise<void>) | undefined,
  afterChange: (() => Promise<void>) | undefined,
): Promise<void> {
  const parent = path.join(path.dirname(target), ".babelfish-staging");
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, `${path.basename(target)}.`));
  const staged = path.join(root, "new");
  const backup = path.join(root, "old");
  let retain = false;
  try {
    await stage?.(staged);
    if (hasPrevious) await fs.rename(target, backup);
    let installed = false;
    try {
      if (stage) {
        await fs.rename(staged, target);
        installed = true;
      }
      await afterChange?.();
    } catch (error) {
      try {
        if (installed) await fs.rm(target, { recursive: true, force: true });
        if (hasPrevious) await fs.rename(backup, target);
      } catch (rollback) {
        retain = hasPrevious;
        const recovery = retain ? ` Previous plugin retained at ${backup}.` : "";
        throw new AggregateError([error, rollback],
          `${String(error)} Plugin rollback failed: ${String(rollback)}.${recovery}`);
      }
      throw error;
    }
  } finally {
    if (!retain) {
      try {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
        await fs.rmdir(parent).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
        });
      } catch (error) {
        console.warn(`Babelfish could not clean staging directory ${root}: ${String(error)}`);
      }
    }
  }
}

export async function installPlugin({
  installDir,
  source,
  name,
  force = false,
  timeoutMs = GIT_CLONE_TIMEOUT_MS,
  validate,
  afterChange,
}: InstallPluginParams): Promise<{ name: string; path: string }> {
  if (!source.trim()) {
    throw new Error("source required");
  }

  validateCloneTimeoutMs(timeoutMs);
  const pluginName = sanitizePluginName(name ?? repoNameFromSource(source));
  const target = path.join(installDir, pluginName);
  const replacing = (await statIfPresent(target)) !== undefined;
  if (replacing && !force) {
    throw new Error(`Plugin '${pluginName}' already exists. Pass force=true to reinstall.`);
  }
  await changePlugin(target, replacing, async (staged) => {
    await cloneRepository(source, staged, timeoutMs);
    await validate?.(staged);
  }, afterChange);
  return { name: pluginName, path: target };
}

export async function uninstallPlugin({
  installDir,
  name,
  afterChange,
}: UninstallPluginParams): Promise<{ name: string; path: string }> {
  const pluginName = sanitizePluginName(name);
  const target = path.join(installDir, pluginName);
  if (!(await statIfPresent(target))) {
    throw new Error(`Plugin '${pluginName}' is not installed.`);
  }
  await changePlugin(target, true, undefined, afterChange);
  return { name: pluginName, path: target };
}
