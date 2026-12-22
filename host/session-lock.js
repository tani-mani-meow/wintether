import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HOME } from "./config.js";

function sanitizeLockName(name) {
  const cleaned = String(name ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("A valid session lock name is required.");
  }
  return cleaned;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function isStaleLock(lockDir, ownerFile, staleMs) {
  try {
    const raw = await readFile(ownerFile, "utf8");
    let owner;
    try {
      owner = JSON.parse(raw);
    } catch {
      const info = await stat(lockDir).catch(() => null);
      return info ? Date.now() - info.mtimeMs > staleMs : true;
    }
    if (!owner || typeof owner !== "object") return true;
    if (!isPidAlive(owner.pid)) return true;
    if (typeof owner.acquiredAt === "number" && Number.isFinite(owner.acquiredAt)) {
      return Date.now() - owner.acquiredAt > staleMs;
    }
    const info = await stat(lockDir).catch(() => null);
    return info ? Date.now() - info.mtimeMs > staleMs : false;
  } catch (error) {
    if (error?.code === "ENOENT") {
      // Lock dir may have just been created and owner.json not yet written, or
      // just released. Only evict an ownerless directory once staleMs elapses.
      const info = await stat(lockDir).catch(() => null);
      if (!info) return false;
      return Date.now() - info.mtimeMs > staleMs;
    }
    return false;
  }
}

export async function acquireSessionLock(name, {
  home = HOME,
  signal,
  timeoutMs = 15_000,
  staleMs = 30_000,
} = {}) {
  signal?.throwIfAborted?.();
  const locksRoot = join(home, "locks");
  const lockDir = join(locksRoot, sanitizeLockName(name));
  const ownerFile = join(lockDir, "owner.json");
  const token = randomUUID();
  const deadline = Date.now() + Math.max(0, timeoutMs);

  await mkdir(locksRoot, { recursive: true });

  for (;;) {
    signal?.throwIfAborted?.();
    try {
      await mkdir(lockDir);
      try {
        await writeFile(ownerFile, JSON.stringify({
          pid: process.pid,
          acquiredAt: Date.now(),
          token,
        }), "utf8");
        signal?.throwIfAborted?.();
      } catch (error) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }

      let released = false;
      return {
        name,
        path: lockDir,
        async release() {
          if (released) return;
          released = true;
          try {
            const raw = await readFile(ownerFile, "utf8").catch(() => null);
            if (raw) {
              const owner = JSON.parse(raw);
              if (owner?.token && owner.token !== token) return;
            }
          } catch {}
          await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await isStaleLock(lockDir, ownerFile, staleMs)) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      signal?.throwIfAborted?.();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutError = new Error(`Timed out waiting for session lock "${name}".`);
        timeoutError.code = "LOCK_TIMEOUT";
        throw timeoutError;
      }
      await delay(Math.min(20, remaining), undefined, { signal });
    }
  }
}

export async function acquireSessionLocks(names, options = {}) {
  const sorted = [...new Set((names ?? []).filter(Boolean))].sort();
  const acquired = [];
  try {
    for (const name of sorted) {
      acquired.push(await acquireSessionLock(name, options));
    }
  } catch (error) {
    for (const lock of [...acquired].reverse()) {
      await lock.release().catch(() => {});
    }
    throw error;
  }
  return {
    names: sorted,
    async release() {
      for (const lock of [...acquired].reverse()) {
        await lock.release().catch(() => {});
      }
    },
  };
}
