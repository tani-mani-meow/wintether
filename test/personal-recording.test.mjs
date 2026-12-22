import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonalRecording } from "../host/personal-recording.js";

test("Personal recordings omit typed values and reject changes of origin", () => {
  const events = [];
  const origin = "https://example.test";
  const recording = new PersonalRecording(origin, origin + "/one?token=hidden#part",
    items => events.push(...items));
  recording.observe(origin + "/one", [{ ref: "p1:2", role: "password", name: "Password" }]);
  recording.capture("type", "p1:2", "unused secret");
  recording.setPaused(true);
  recording.capture("type", "p1:2");
  recording.setPaused(false);
  assert.throws(() => recording.observe("https://other.test", []), /different origin/);
  recording.capture("navigate", null, origin + "/two?parameter=hidden");
  assert.equal(recording.status().events, 3);
  assert.equal(events[0].url, origin + "/one");
  assert.deepEqual(events[1].target, { name: "Password", role: "textbox" });
  assert.equal(events[1].value, undefined);
  assert.equal(events[2].url, origin + "/two");
});
