import assert from "node:assert/strict";
import test from "node:test";
import { collectCapped, cookieValuesResult, isPrivateHost, videoClip } from "../host/wintether-tools.js";

test("isPrivateHost blocks literal loopback, private, link-local and reserved hosts", () => {
  for (const host of [
    "localhost", "app.localhost", "127.0.0.1", "127.5.0.9", "10.0.0.1", "172.16.0.1",
    "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.0.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "[::1]", "::1", "::", "fe80::1",
    "febf::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:10.0.0.1", "999.1.1.1",
  ]) assert.equal(isPrivateHost(host), true, host);
});

test("isPrivateHost allows public hosts and addresses just outside private ranges", () => {
  for (const host of [
    "example.com", "cdn.example.com", "localhost.example.com", "8.8.8.8",
    "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1",
    "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "",
  ]) assert.equal(isPrivateHost(host), false, host);
});

function streamOf(chunks, onCancel) {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
    cancel() { onCancel?.(); },
  });
}

test("collectCapped concatenates a body at or under the cap", async () => {
  const body = streamOf([Buffer.from("ab"), Buffer.from("cde")]);
  assert.deepEqual(await collectCapped(body, 5), Buffer.from("abcde"));
  assert.deepEqual(await collectCapped(streamOf([]), 5), Buffer.alloc(0));
});

test("collectCapped refuses over the cap during the read and cancels the stream", async () => {
  let cancelled = false;
  const body = streamOf([Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4)], () => { cancelled = true; });
  await assert.rejects(collectCapped(body, 8), error => error.code === "media_too_large");
  assert.equal(cancelled, true);
});

test("videoClip keeps a fully visible rect and clamps partial overflow to the viewport", () => {
  assert.deepEqual(videoClip({ x: 10, y: 20, width: 100, height: 50 }, { width: 800, height: 600 }),
    { x: 10, y: 20, width: 100, height: 50 });
  assert.deepEqual(videoClip({ x: -10, y: -5, width: 100, height: 50 }, { width: 800, height: 600 }),
    { x: 0, y: 0, width: 90, height: 45 });
  assert.deepEqual(videoClip({ x: 700, y: 550, width: 200, height: 100 }, { width: 800, height: 600 }),
    { x: 700, y: 550, width: 100, height: 50 });
});

test("videoClip returns null for invisible or malformed rects", () => {
  const viewport = { width: 800, height: 600 };
  assert.equal(videoClip({ x: 900, y: 0, width: 100, height: 50 }, viewport), null);
  assert.equal(videoClip({ x: 0, y: 0, width: 0, height: 50 }, viewport), null);
  assert.equal(videoClip(null, viewport), null);
  assert.equal(videoClip({ x: 0, y: 0, width: 10, height: 10 }, { width: Number.NaN, height: 600 }), null);
  assert.equal(videoClip({ x: "10", y: 0, width: 10, height: 10 }, viewport), null);
});

test("cookieValuesResult flags CDP HttpOnly inclusion and never invents values", () => {
  const rows = [{ name: "visible", value: "fixture-value", truncated: false, http_only: true }];
  const result = cookieValuesResult(rows);
  assert.deepEqual(result.cookies, rows);
  assert.equal(result.httpOnly, "included");
  assert.match(result.note, /HttpOnly/);
  assert.match(result.note, /CDP/);
  const legacy = cookieValuesResult([{ name: "visible", value: "v", truncated: false }]);
  assert.equal(legacy.httpOnly, "unknown");
  assert.match(legacy.note, /never invented/);
  assert.deepEqual(cookieValuesResult([]).cookies, []);
});
