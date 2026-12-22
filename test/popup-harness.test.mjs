import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");

test("popup harness framing selftest covers split/combined/delayed/disconnect and dispose", async () => {
  const { stdout } = await exec(process.execPath,
    [join(root, "scripts", "check-popup.mjs"), "--framing-selftest"], { cwd: root });
  assert.match(stdout, /ok - split message across chunks/);
  assert.match(stdout, /ok - combined messages in one chunk/);
  assert.match(stdout, /ok - message arriving before waitFor is buffered, delayed message still resolves/);
  assert.match(stdout, /ok - timeout reports step, expected event and last safe status/);
  assert.match(stdout, /ok - disconnect rejects pending waiters/);
  assert.match(stdout, /ok - dispose is idempotent/);
  assert.match(stdout, /check-popup framing selftest passed/);
});
