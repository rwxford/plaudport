import assert from "node:assert/strict";
import { statePathErrors } from "./archive/statePaths.js";
import { test } from "node:test";
import { parsePipelineSettings, type PipelineConfig } from "./config.js";
import { onBootVolume, renderDoctor, runDoctor, type DoctorEnv } from "./doctor.js";

// P0-PLAN T10 (FR21 partial; P0-D1/D2, W1, W2, R7).

const NOW = new Date("2026-11-05T12:00:00Z");
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (exp: number) => `${b64({ alg: "none" })}.${b64({ exp })}.sig`;

function env(over: Partial<DoctorEnv> = {}, cfgOver: Partial<PipelineConfig> = {}): DoctorEnv {
  const p = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: "/Volumes/Archive/plaud", PLAUDPORT_MCP_DIR: "/opt/pp/mcp" });
  assert.ok(p.ok);
  const cfg = { ...(p.ok ? p.config : ({} as PipelineConfig)), ...cfgOver };
  return {
    nodeVersion: "22.1.0",
    platform: "darwin",
    cfg,
    home: "/Users/owner",
    now: NOW,
    nativeSqliteOk: () => true,
    installedMcpVersion: () => cfg.mcpVersion,
    mcpEntry: () => "/opt/pp/mcp/node_modules/@plaud-ai/mcp/dist/index.js",
    readFile: (path) =>
      path === "/Users/owner/.plaud/tokens-mcp.json"
        ? JSON.stringify({ access_token: "x", refresh_token: jwt(NOW.getTime() / 1000 + 30 * 86400), expires_at: NOW.getTime() + 3600_000 })
        : null,
    freeBytes: () => 200e9,
    probeLock: () => ({ held: false, info: null, leftoverFile: false }),
    readClaim: () => null,
    probeArchiveLock: () => false,
    writerId: () => "me",
    statePathErrors: (root, stateDir, home) => statePathErrors(root, stateDir, home),
    stateEntryErrors: () => [],
    archiveEntryErrors: () => [],
    binding: () => "none",
    ...over,
  };
}
const find = (r: ReturnType<typeof runDoctor>, name: string) => r.checks.find((c) => c.name === name)!;

test("all green", () => {
  const r = runDoctor(env());
  assert.equal(r.ok, true);
  assert.ok(r.checks.every((c) => c.status === "ok"), renderDoctor(r));
});

test("old Node and a broken native build fail", () => {
  const r = runDoctor(env({ nodeVersion: "18.19.0", nativeSqliteOk: () => false }));
  assert.equal(find(r, "Node").status, "fail");
  assert.equal(find(r, "SQLite (better-sqlite3)").status, "fail");
  assert.equal(r.ok, false);
});

test("MCP: missing fails; a drifted version warns and says how to re-pin (W1)", () => {
  assert.equal(find(runDoctor(env({ installedMcpVersion: () => null })), "Plaud MCP").status, "fail");
  const drift = find(runDoctor(env({ installedMcpVersion: () => "0.3.9" })), "Plaud MCP");
  assert.equal(drift.status, "warn");
  assert.match(drift.detail, /installed 0\.3\.9, pinned 0\.3\.14.*--install-mcp/);
});

test("login: missing, expired refresh, and access-expired-but-refreshable", () => {
  assert.equal(find(runDoctor(env({ readFile: () => null })), "Plaud login").status, "fail");
  const expired = runDoctor(env({ readFile: () => JSON.stringify({ refresh_token: jwt(NOW.getTime() / 1000 - 60), expires_at: 0 }) }));
  assert.equal(find(expired, "Plaud login").status, "fail");
  const refreshable = runDoctor(env({ readFile: () => JSON.stringify({ refresh_token: jwt(NOW.getTime() / 1000 + 86400), expires_at: NOW.getTime() - 1 }) }));
  assert.equal(find(refreshable, "Plaud login").status, "ok");
  assert.match(find(refreshable, "Plaud login").detail, /refreshes automatically/);
  // Never prints the token itself.
  assert.doesNotMatch(renderDoctor(refreshable), /eyJ|\.sig/);
});

test("archive on the boot volume without a backup hint warns (FR14a)", () => {
  const r = runDoctor(env({}, { archiveRoot: "/Users/owner/plaud" }));
  assert.equal(find(r, "Archive root").status, "warn");
  const ok = runDoctor(env({}, { archiveRoot: "/Users/owner/plaud", backupHint: "Time Machine + B2" }));
  assert.equal(find(ok, "Archive root").status, "ok");
  assert.equal(onBootVolume("/Volumes/X/a", "darwin"), false);
  assert.equal(onBootVolume("/Users/a", "darwin"), true);
});

test("lock: a live held lock is reported with pid/host, never broken; a leftover file is harmless", () => {
  const held = find(runDoctor(env({ probeLock: () => ({ held: true, info: { pid: 4242, host: "mac", startedAt: "2026-11-05T11:00:00Z" }, leftoverFile: false }) })), "Archive lock");
  assert.equal(held.status, "warn");
  assert.match(held.detail, /pid 4242 on mac.*never force-broken/);
  const left = find(runDoctor(env({ probeLock: () => ({ held: false, info: null, leftoverFile: true }) })), "Archive lock");
  assert.equal(left.status, "ok");
  assert.match(left.detail, /harmless/);
});

test("low disk warns", () => {
  assert.equal(find(runDoctor(env({ freeBytes: () => 2e9 })), "Disk space").status, "warn");
});

// Split layout: PLAUDPORT_STATE_DIR outside a (possibly iCloud-synced) archive.
const SPLIT = {
  archiveRoot: "/Users/owner/Documents/PlaudPort Archive",
  stateDir: "/Users/owner/Library/Application Support/PlaudPort/state",
  splitState: true,
};

test("split layout: local state outside the archive is ok; the lock is probed where it lives", () => {
  const probed: string[] = [];
  const r = runDoctor(env({ probeLock: (_root, stateDir) => (probed.push(stateDir), { held: false, info: null, leftoverFile: false }) }, SPLIT));
  assert.equal(find(r, "Local state").status, "ok");
  assert.match(find(r, "Local state").detail, /outside the archive/);
  assert.equal(find(r, "Archive writer").status, "ok");
  assert.match(find(r, "Archive writer").detail, /unclaimed/);
  assert.deepEqual(probed, [SPLIT.stateDir]);
});

test("split layout: a state dir in a synced folder fails", () => {
  for (const stateDir of ["/Users/owner/Documents/pp-state", "/Users/owner/Library/Mobile Documents/com~apple~CloudDocs/pp", "/Users/owner/Desktop/pp"]) {
    assert.equal(find(runDoctor(env({}, { ...SPLIT, stateDir })), "Local state").status, "fail", stateDir);
  }
});

test("split layout: the archive's writer claim — this Mac ok, another writer fails", () => {
  const claim = { schema: 1 as const, writerId: "me", host: "this-mac", claimedAt: "2026-12-01T00:00:00Z" };
  assert.equal(find(runDoctor(env({ readClaim: () => claim }, SPLIT)), "Archive writer").status, "ok");
  const other = find(runDoctor(env({ readClaim: () => ({ ...claim, writerId: "other", host: "old-mac" }) }, SPLIT)), "Archive writer");
  assert.equal(other.status, "fail");
  assert.match(other.detail, /--claim-archive/);
});

test("legacy layout in a synced folder: fail — writers refuse it (pilot P4)", () => {
  const r = runDoctor(env({}, { archiveRoot: "/Users/owner/Documents/PlaudPort Archive", stateDir: "/Users/owner/Documents/PlaudPort Archive/.plaudport" }));
  assert.equal(find(r, "Local state").status, "fail");
  assert.match(find(r, "Local state").detail, /PLAUDPORT_STATE_DIR/);
  assert.equal(r.checks.find((c) => c.name === "Archive writer"), undefined);
});
