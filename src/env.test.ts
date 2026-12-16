import { parseEnv, unwrapValue, mergeEnvironment, chromeCredentialsWin, selectSessionCredentials } from "./env.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("parses plain assignments", () => {
  assert.deepEqual(parseEnv("FOO=bar\nBAZ=qux"), { FOO: "bar", BAZ: "qux" });
});

test("ignores comments and blank lines", () => {
  assert.deepEqual(parseEnv("# a comment\n\nFOO=bar\n   \n# another"), { FOO: "bar" });
});

test("handles quotes and an `export` prefix", () => {
  assert.deepEqual(parseEnv(`export FOO="bar baz"\nBAZ='single'`), { FOO: "bar baz", BAZ: "single" });
});

test("keeps characters that appear in real tokens", () => {
  // Tokens carry =, -, _, . and / — none of which may be treated as delimiters
  // beyond the first equals sign. (Deliberately not JWT-shaped: the secret
  // check would flag a realistic-looking one, and rightly so.)
  const token = "AAAA.BBBB-CCCC_DDDD/EEEE==";
  assert.deepEqual(parseEnv(`PLAUD_USER_TOKEN=${token}`), { PLAUD_USER_TOKEN: token });
});

test("strips a trailing comment only when unquoted", () => {
  assert.deepEqual(parseEnv("FOO=bar # trailing"), { FOO: "bar" });
  assert.deepEqual(parseEnv('FOO="bar # not a comment"'), { FOO: "bar # not a comment" });
});

test("skips malformed lines rather than inventing keys", () => {
  assert.deepEqual(parseEnv("just-a-line\n=novalue\n9BAD=x\nGOOD=y"), { GOOD: "y" });
});

test("an empty value is kept, since it means 'not filled in'", () => {
  assert.deepEqual(parseEnv("PLAUD_TOKEN="), { PLAUD_TOKEN: "" });
});

test("unwrapValue strips placeholder brackets and quotes", () => {
  // The real case: "<paste it here>" reads as part of the instruction, so the
  // brackets get copied with the value and the API rejects the header.
  assert.equal(unwrapValue("<Bearer eyJabc>"), "Bearer eyJabc");
  assert.equal(unwrapValue('"Bearer eyJabc"'), "Bearer eyJabc");
  assert.equal(unwrapValue("  Bearer eyJabc  "), "Bearer eyJabc");
  assert.equal(unwrapValue("`token`"), "token");
});

test("unwrapValue leaves legitimate values alone", () => {
  assert.equal(unwrapValue("Bearer eyJabc"), "Bearer eyJabc");
  // Angle brackets that are not a matching pair must survive untouched.
  assert.equal(unwrapValue("abc>def"), "abc>def");
  assert.equal(unwrapValue("<notclosed"), "<notclosed");
  assert.equal(unwrapValue(""), "");
});


test("current Chrome credentials override local credentials, but explicit shell values win", () => {
  const result = mergeEnvironment({ PLAUD_AUTH: "shell-value", PLAUD_DEVICE_ID: "" },
    { PLAUD_AUTH: "stale-value", PLAUD_DEVICE_ID: "old-device", FOO: "keep" },
    { PLAUD_AUTH: "chrome-value", PLAUD_USER_TOKEN: "chrome-user", PLAUD_DEVICE_ID: "chrome-device", FOO: "ignore", PLAUD_COOKIE: "ignore" });
  assert.deepEqual(result, { PLAUD_AUTH: "shell-value", PLAUD_DEVICE_ID: "chrome-device", FOO: "keep", PLAUD_USER_TOKEN: "chrome-user" });
});

// Fictional unsigned JWTs: only the exp claim matters here.
const jwt = (expSeconds: number) =>
  ["e30", Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url"), "sig"].join(".");

test("an expired Chrome bearer yields to an unexpired one set by hand in .env", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const past = jwt(now / 1000 - 3600), future = jwt(now / 1000 + 3600);
  const local = { PLAUD_AUTH: `Bearer ${future}`, PLAUD_DEVICE_ID: "local-device" };
  const chrome = { PLAUD_AUTH: `Bearer ${past}`, PLAUD_DEVICE_ID: "chrome-device", PLAUD_USER_TOKEN: "chrome-user" };
  assert.equal(chromeCredentialsWin(local, chrome, now), false);
  const merged = mergeEnvironment({}, local, chrome, now);
  // The three keys move together: no Chrome device id alongside the local bearer.
  assert.deepEqual(merged, local);
  // A current Chrome bearer still wins, and so does an expired one when .env's is expired too.
  assert.equal(chromeCredentialsWin(local, { ...chrome, PLAUD_AUTH: `Bearer ${future}` }, now), true);
  assert.equal(chromeCredentialsWin({ PLAUD_AUTH: past }, chrome, now), true);
  assert.equal(chromeCredentialsWin({}, chrome, now), true);
});

test("startup and refresh pair the bearer and device id from the same source (Codex #4)", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const past = jwt(now / 1000 - 3600), future = jwt(now / 1000 + 3600);
  // set:auth wrote a fresh bearer to .env but no device id; Chrome's bearer expired.
  const local = { PLAUD_AUTH: future };
  const chrome = { PLAUD_AUTH: past, PLAUD_DEVICE_ID: "chrome-device" };
  const selected = selectSessionCredentials(local, chrome, now);
  assert.deepEqual(selected, { PLAUD_AUTH: future }, "no Chrome device id borrowed for the local bearer");
  const merged = mergeEnvironment({}, local, chrome, now);
  assert.equal(merged.PLAUD_AUTH, future);
  assert.equal(merged.PLAUD_DEVICE_ID, undefined);
});
