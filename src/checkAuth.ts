import { getDeviceId } from "./config.js";
import { unwrapValue } from "./env.js";
import { readTokenExpiry } from "./jwt.js";
import { resolvePersonalWorkspace, UploadError } from "./uploadClient.js";

/**
 * Check whether your Plaud credentials work, without uploading anything.
 *
 *   npm run check:auth
 *
 * Checks that the login names your Personal workspace and that Plaud confirms
 * it — the same check every import makes first. Read-only: nothing is created.
 *
 * Prints a fingerprint of the values it loaded — length and first/last few
 * characters — so you can compare against what DevTools shows without pasting
 * the credential anywhere.
 */

function wrapperWarning(name: string, raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^<.*>$/s.test(v)) return `${name} is wrapped in < > — placeholder brackets got copied with the value.`;
  if (/^".*"$/s.test(v) || /^'.*'$/s.test(v)) return `${name} is wrapped in quotes.`;
  return null;
}

function fingerprint(value: string): string {
  if (!value) return "(not set)";
  if (value.length <= 8) return `${value.length} chars (too short to be right)`;
  return `${value.length} chars, ${value.slice(0, 4)}…${value.slice(-4)}`;
}

async function main() {
  const auth = unwrapValue(process.env.PLAUD_AUTH ?? "");
  const rawAuth = process.env.PLAUD_AUTH ?? "";

  console.log("\nCredentials as this tool loaded them:\n");
  console.log(`  PLAUD_AUTH        ${rawAuth ? fingerprint(auth) : "(not set)"}`);
  console.log(`  PLAUD_DEVICE_ID   ${process.env.PLAUD_DEVICE_ID ? fingerprint(process.env.PLAUD_DEVICE_ID.trim()) : `(not set — using ${getDeviceId()})`}`);
  console.log(`  PLAUD_COOKIE      ${process.env.PLAUD_COOKIE ? "set" : "(not set)"}`);
  // Plaud's v4 web app (2026-12) no longer sends x-pld-user; uploads do not use it.

  if (rawAuth.trim() !== rawAuth) {
    console.log("\n  NOTE: PLAUD_AUTH had leading/trailing whitespace, which was trimmed.");
  }
  for (const [name, raw] of [
    ["PLAUD_AUTH", process.env.PLAUD_AUTH],
    ["PLAUD_COOKIE", process.env.PLAUD_COOKIE],
  ] as const) {
    const warning = wrapperWarning(name, raw ?? "");
    if (warning) console.log(`\n  NOTE: ${warning} Stripped automatically, but worth fixing in .env.`);
  }

  const expiry = auth ? readTokenExpiry(auth) : null;
  if (expiry) {
    console.log(
      `\n  PLAUD_AUTH ${expiry.expired ? "EXPIRED" : "expires"} ${expiry.relative}` +
        ` (${expiry.expiresAt.toISOString().replace("T", " ").slice(0, 16)} UTC)`,
    );
    if (expiry.expired) {
      console.log("  Copy a fresh `authorization` value from DevTools — Plaud's lasts about a day.");
    }
  }

  console.log("\nCompare the first/last characters and the length against DevTools:");
  console.log("  web.plaud.ai → Network → any api.plaud.ai/file-app/ request → Request Headers → Authorization\n");

  try {
    await resolvePersonalWorkspace();
    console.log("Authenticated. This login is for your Personal workspace, and Plaud confirmed it; imports will go there.");
    console.log("Nothing was created — this check only reads your workspace profile.");
  } catch (e) {
    if (e instanceof UploadError) {
      console.error(`Not working yet: ${e.message}`);
      if (e.hint) console.error(e.hint);
      console.error("\nIf the fingerprint above matches DevTools exactly, the bearer is not the problem.");
      console.error("Chrome's sanitized HAR export removes Authorization and Cookie, so a capture can");
      console.error("look credential-free when it was not.");
      process.exit(1);
    }
    throw e;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
