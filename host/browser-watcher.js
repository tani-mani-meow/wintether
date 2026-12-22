
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config.js";
import { browserPreferences } from "./browser-policy.js";
import { listWatches, readWatch, storeRecord } from "./browser-library.js";
import { ManagedBrowser } from "./managed-browser.js";

export async function pollWatches({ only, checkWatch } = {}) {
  const paused = () => ["pause", "stop"].some(state => existsSync(join(HOME, state)));
  const permitted = () => !paused() && (only || browserPreferences().allowBackgroundWatches);
  if (!permitted()) return [];
  const due = (await listWatches()).filter(watch => only ? watch.id === only
    : watch.enabled !== false && watch.nextRun <= Date.now()).slice(0, 5);
  if (!due.length) return [];
  await mkdir(HOME, { recursive: true });
  const lock = join(HOME, "watcher-lock");
  try { await mkdir(lock); } catch (error) {
    if (error.code === "EEXIST") {
      try {
        const pid = Number(await readFile(join(lock, "pid"), "utf8"));
        if (!Number.isInteger(pid) || pid < 1) return [];
        process.kill(pid, 0);
      } catch (reason) {
        if (reason.code === "ESRCH" || (reason.code === "ENOENT" && Date.now() - (await stat(lock)).mtimeMs > 30000)) {
          await rm(lock, { recursive: true, force: true });
        }
      }
      return [];
    }
    throw error;
  }
  let browser;
  try {
    await writeFile(join(lock, "pid"), String(process.pid));
    browser = checkWatch ? undefined
      : await ManagedBrowser.launch({ mode: "temporary", headless: true, read_only: true });
    const page = browser ? (await browser.tabs())[0]?.page : undefined;
    const notifications = [];
    for (const watch of due) {
      if (!permitted()) break;
      // Respect deletions/edits performed by another client while a watch was waiting.
      const saved = await readWatch(watch.id);
      if (!saved || !only && (saved.enabled === false || saved.nextRun > Date.now())) continue;
      const updated = { id: saved.id, lastMatched: saved.lastMatched, lastRun: Date.now(),
        nextRun: Date.now() + saved.interval_minutes * 60000 };
      try {
        let visible;
        if (checkWatch) {
          visible = await checkWatch(saved);
        } else {
          await browser.run(page, "navigate", { url: saved.url });
          visible = false;
          try { await browser.wait(page, saved.text, 3000); visible = true; }
          catch (error) { if (error.name !== "TimeoutError") throw error; }
        }
        const matched = saved.condition === "appears" ? visible : !visible;
        updated.lastMatched = matched;
        delete updated.error;
        if (matched && !saved.lastMatched) notifications.push({ name: saved.name, text: saved.text, condition: saved.condition });
      } catch (error) { updated.error = error.message.slice(0, 500); }
      await storeRecord("watch-progress", updated);
    }
    return notifications;
  } finally {
    try { await browser?.close(); } finally { await rm(lock, { recursive: true, force: true }); }
  }
}
