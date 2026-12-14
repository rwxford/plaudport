/**
 * A refusal to use a state or archive path that is unsafe (synced, claimed,
 * a symlink, or bound to another archive). Its own module so the low-level
 * fs primitives can raise it without importing the path checks.
 */
export class StateDirError extends Error {
  /** True when the refusal is because another writer claims the archive (CLI exit 3, "busy"). */
  readonly claimed: boolean;
  constructor(message: string, opts: { claimed?: boolean } = {}) {
    super(message);
    this.name = "StateDirError";
    this.claimed = !!opts.claimed;
  }
}
