import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";

const lockGlobal = globalThis as typeof globalThis & {
  __saltboxJsonLockScope?: AsyncLocalStorage<true>;
};
const lockScope = (lockGlobal.__saltboxJsonLockScope ??= new AsyncLocalStorage<true>());

function jsonDataDir(): string {
  return process.env.SALTBOX_JSON_DATA_DIR?.trim() || path.join(process.cwd(), "data");
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reclaimDeadLock(lockPath: string): Promise<void> {
  const raw = await readFile(lockPath, "utf8").catch(() => "");
  const pid = Number(raw.trim().split(/\s+/)[0]);
  if (!pid || processAlive(pid)) return;
  await unlink(lockPath).catch(() => undefined);
}

/** Cross-process lock for JSON catalog and site-file commits. Reentrant in one async call chain. */
export async function withJsonFileLock<T>(run: () => Promise<T>): Promise<T> {
  if (lockScope.getStore()) return run();
  await mkdir(jsonDataDir(), { recursive: true });
  const lockPath = path.join(jsonDataDir(), ".inventory.lock");
  const token = randomUUID();
  const started = Date.now();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (!handle) {
    try {
      handle = await open(lockPath, "wx");
      await handle.writeFile(`${process.pid} ${token}\n`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await reclaimDeadLock(lockPath);
      const timeoutMs = Number(process.env.SALTBOX_JSON_LOCK_TIMEOUT_MS ?? 30_000);
      if (Date.now() - started > (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000)) {
        throw new Error("Timed out waiting for the inventory file lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await lockScope.run(true, run);
  } finally {
    await handle.close();
    const raw = await readFile(lockPath, "utf8").catch(() => "");
    if (raw.trim().split(/\s+/)[1] === token) {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}
