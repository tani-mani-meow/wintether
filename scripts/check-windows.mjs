import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("The integration tests require Windows.");
const [mode = "all"] = process.argv.slice(2);
if (!["all", "browsers", "permissions", "recording"].includes(mode)) {
  throw new Error("Choose all, browsers, permissions or recording.");
}
const env = { ...process.env, WINTETHER_TEST_WINDOWS: "1", WINTETHER_TEST_NATIVE_PAGE_DATA: "1" };
const root = fileURLToPath(new URL("../", import.meta.url));

function run(args, overrides = {}) {
  const result = spawnSync(process.execPath, ["--test", ...args], {
    cwd: root, env: { ...env, ...overrides }, stdio: "inherit", windowsHide: true,
  });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`Tests exited with status ${result.status}.`);
}

const managedOnly = ["--test-name-pattern=Managed Chromium", "test/wintether.test.mjs"];
switch (mode) {
  case "all":
    run(["test/*.test.mjs"]);
    break;
  case "browsers":
    for (const browser of ["chrome", "opera", "msedge"]) {
      for (const profile of ["temporary", "dedicated"]) {
        console.log(`Testing ${browser} with a ${profile} profile`);
        run(managedOnly, { WINTETHER_TEST_MANAGED_BROWSER: browser, WINTETHER_TEST_MANAGED_MODE: profile });
      }
    }
    break;
  case "permissions":
    run(["--test-name-pattern=Managed Chromium|Windows and extension-free", "test/wintether.test.mjs"]);
    break;
  case "recording":
    run(managedOnly);
    break;
}
