import Database from "better-sqlite3";
import { claimArchive } from "./archive/lock.js";
import { requirePipelineConfig } from "./config.js";
import { defaultDoctorEnv, renderDoctor, runDoctor } from "./doctor.js";
import { installMcp } from "./pipelineRuntime.js";

/** plaudport doctor [--install-mcp] [--claim-archive] */

const cfg = requirePipelineConfig();
const argv = process.argv.slice(2);
if (argv.some((a) => a !== "--install-mcp" && a !== "--claim-archive")) {
  console.error("Usage: plaudport doctor [--install-mcp] [--claim-archive]");
  process.exit(1);
}
if (argv.includes("--claim-archive")) {
  // Split layout only: make THIS Mac the archive's one writer. The owner is
  // asserting that no other PlaudPort writes this archive any more.
  try {
    const r = claimArchive(cfg.archiveRoot, cfg.stateDir);
    if (r === "busy") {
      console.error("archive busy: a pull on this Mac holds the lock; try again when it finishes");
      process.exit(3);
    }
    console.log(
      r.previous === "unreadable"
        ? "Archive claimed for this Mac (the previous claim could not be read).\n"
        : r.previous && r.previous.writerId !== r.claim.writerId
          ? `Archive claimed for this Mac (was: host ${r.previous.host}, since ${r.previous.claimedAt}).\n`
          : "Archive claimed for this Mac.\n",
    );
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
if (argv.includes("--install-mcp")) {
  const r = installMcp(cfg);
  console.log(r.detail + "\n");
  if (!r.ok) process.exit(1);
}
const native = () => {
  try {
    new Database(":memory:").prepare("SELECT 1").get();
    return true;
  } catch {
    return false;
  }
};
const result = runDoctor(defaultDoctorEnv(cfg, native));
console.log("PlaudPort doctor (P0 pull checks)\n");
console.log(renderDoctor(result));
process.exit(result.ok ? 0 : 1);
