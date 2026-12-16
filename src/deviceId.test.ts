import assert from "node:assert/strict";
import { test } from "node:test";

// Codex review of 19b1e55, finding 1: after a mid-run switch from an expired
// Chrome session to a manual bearer, the outgoing x-device-id must not still be
// the Chrome session's. All requests are intercepted; every value is fictional.
const PERSONAL = "ws_fictionalPersonal";
const bearer = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, wid: PERSONAL, wtype: "0", ...claims })).toString("base64url")}.signature`;
delete process.env.PLAUD_USER_TOKEN;
delete process.env.PLAUD_COOKIE;

/** Run one scoped Plaud call and return the x-device-id it sent. */
async function sentDeviceId(): Promise<string | null> {
  const { resolvePersonalWorkspace } = await import("./uploadClient.js");
  let seen: string | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen = headers.get("x-device-id");
    return Response.json({ status: 0, data: { basic: { workspace_id: headers.get("x-scope-id") } } });
  }) as typeof fetch;
  try {
    await resolvePersonalWorkspace();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return seen;
}

test("a manual bearer without a device id does not inherit the previous session's id", async () => {
  const { refreshCachedCredentials } = await import("./config.js");
  // Started on the Chrome session.
  process.env.PLAUD_AUTH = bearer({ sub: "chrome" });
  process.env.PLAUD_DEVICE_ID = "fictional-chrome-device";
  refreshCachedCredentials();
  assert.equal(await sentDeviceId(), "fictional-chrome-device");

  // The reload hands over to a .env bearer with no device id; the reload
  // removes the losing file's PLAUD_DEVICE_ID from the environment.
  process.env.PLAUD_AUTH = bearer({ sub: "manual" });
  delete process.env.PLAUD_DEVICE_ID;
  refreshCachedCredentials();
  const after = await sentDeviceId();
  assert.ok(after, "a device id is still sent");
  assert.notEqual(after, "fictional-chrome-device", "the old session's id is dropped");
  // ...and the generated one is stable across further reloads.
  refreshCachedCredentials();
  assert.equal(await sentDeviceId(), after);
});

test("a manual bearer with its own device id sends that id", async () => {
  const { refreshCachedCredentials } = await import("./config.js");
  process.env.PLAUD_AUTH = bearer({ sub: "chrome" });
  process.env.PLAUD_DEVICE_ID = "fictional-chrome-device";
  refreshCachedCredentials();
  assert.equal(await sentDeviceId(), "fictional-chrome-device");

  process.env.PLAUD_AUTH = bearer({ sub: "manual" });
  process.env.PLAUD_DEVICE_ID = "fictional-manual-device";
  refreshCachedCredentials();
  assert.equal(await sentDeviceId(), "fictional-manual-device");
});
