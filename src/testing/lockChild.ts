/**
 * Child-process helper for lock.test.ts: the lock is an OS lock, so it has to be
 * exercised across real processes, not simulated in one.
 *
 *   hold  <root> [stateDir]       acquire once; print HELD (or BUSY, exit 3); wait to be killed
 *   hold-gc <root>                same, but DROP the reference and force GC before printing HELD
 *                                 (run with --expose-gc): the lock must survive collection
 *   write <root> <rel> <count>    spin until acquired; write <count> revisions + manifests; release
 *   hold-raw <db>                 take ONLY a raw BEGIN EXCLUSIVE on <db> — what an older PlaudPort
 *                                 (e.g. `main`) does with <archive>/.plaudport/lock.sqlite; print HELD
 *   machine-id <path> [gate]      initialize/read the machine id at <path>; with <gate>, print PAUSED
 *                                 just before publication and wait until <gate> exists; print ID <id>
 *   machine-id-slow-unlink <path> <gate>
 *                                 same, but pause when about to unlink <path> (recovering an empty id)
 */
import Database from "better-sqlite3";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { ArchiveLock, ensureMachineId, TEST_HOOKS } from "../archive/lock.js";
import { absDir } from "../archive/layout.js";
import { cleanupRecording, commitManifest, readRecording, withRevision, writeRevision } from "../archive/revision.js";

const [mode, root, rel, countArg] = process.argv.slice(2);

if (mode === "hold") {
  const lock = ArchiveLock.tryAcquire(root!, new Date(), rel || undefined); // rel = optional state dir here
  if (!lock) {
    process.stdout.write("BUSY\n");
    process.exit(3);
  }
  process.stdout.write("HELD\n");
  setInterval(() => {}, 1 << 30);
} else if (mode === "hold-gc") {
  (() => {
    if (!ArchiveLock.tryAcquire(root!)) {
      process.stdout.write("BUSY\n");
      process.exit(3);
    }
  })();
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error("run with --expose-gc");
  gc();
  await new Promise((r) => setTimeout(r, 50));
  gc();
  process.stdout.write("HELD\n");
  setInterval(() => {}, 1 << 30);
} else if (mode === "write") {
  const count = Number(countArg);
  let lock: ArchiveLock | null = null;
  while (!(lock = ArchiveLock.tryAcquire(root!))) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const dir = absDir(root!, rel!);
  for (let i = 0; i < count; i++) {
    const r = readRecording(dir);
    if (r.status !== "ok") throw new Error("expected a readable recording");
    const now = new Date();
    const entry = writeRevision(dir, { "meta.json": `{"writer":${process.pid},"i":${i}}` }, now);
    const m = withRevision(r.manifest, entry, 3);
    commitManifest(dir, m);
    cleanupRecording(dir, m, now);
  }
  lock.release();
  process.stdout.write("DONE\n");
} else if (mode === "hold-raw") {
  const db = new Database(root!, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  process.stdout.write("HELD\n");
  setInterval(() => db, 1 << 30);
} else if (mode === "machine-id") {
  const gate = rel;
  if (gate) {
    TEST_HOOKS.beforeMachineIdPublish = () => {
      process.stdout.write("PAUSED\n");
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(gate)) Atomics.wait(cell, 0, 0, 10);
    };
  }
  process.stdout.write(`ID ${ensureMachineId(root!)}\n`);
} else if (mode === "machine-id-slow-unlink") {
  const gate = rel!;
  const real = fs.unlinkSync;
  fs.unlinkSync = ((p: fs.PathLike) => {
    if (String(p) === root) {
      process.stdout.write("PAUSED\n");
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(gate)) Atomics.wait(cell, 0, 0, 10);
    }
    return real(p);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  process.stdout.write(`ID ${ensureMachineId(root!)}\n`);
} else {
  process.exit(2);
}
