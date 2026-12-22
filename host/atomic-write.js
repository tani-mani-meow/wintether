import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";

// Write via a unique sibling temp file + rename, so readers never observe a
// torn file and a crash mid-write leaves the previous version intact.
// Windows refuses to replace a destination that another process holds open
// (the tray reads the session heartbeat), so rename is retried briefly.
export function writeTextAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, { flag: "wx" });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        return;
      } catch (error) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || attempt >= 20) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeJsonAtomic(path, value) {
  writeTextAtomic(path, JSON.stringify(value, null, 2));
}
