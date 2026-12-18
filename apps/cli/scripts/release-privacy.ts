import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// These checks operate on distribution bytes, including string literals in native executables.
// Never interpolate the match, a build path or an unexpected filename into public CI logs.
export function assertPublicBytes(bytes: Buffer): void {
  const text = bytes.toString("latin1");
  if (
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text) ||
    /(?:npm_[A-Za-z0-9]{36,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/.test(text) ||
    /(?:_authToken|_auth|_password)\s*=\s*["']?[\w+/=-]{8,}/i.test(text) ||
    /https?:\/\/[^\s/:@]{1,100}:[^\s/@]{1,200}@/.test(text)
  )
    throw new Error("Refusing release payload containing a possible credential");
  // Hosted builders use generic accounts. /Users/Shared is a protected root in Sweep itself.
  if (
    /\/(?:home|Users)\/(?!runner\/|Shared\/)[\w .@'\x80-\xff-]{1,100}\//.test(text) ||
    /[a-z]:[\\/]Users[\\/](?!runneradmin[\\/]|Public[\\/])[\w .@'\x80-\xff-]{1,100}[\\/]/i.test(
      text,
    ) ||
    /[\\/]\.t3[\\/]scratch[\\/]/.test(text)
  )
    throw new Error("Refusing release payload containing a private build path");
}

export function assertNativePayload(dir: string, binaryName: string): void {
  const bin = join(dir, "bin");
  if (
    !lstatSync(dir).isDirectory() ||
    !lstatSync(bin).isDirectory() ||
    readdirSync(dir).length !== 2 ||
    readdirSync(bin).length !== 1
  ) {
    throw new Error("Unexpected native package layout");
  }
  for (const file of [join(dir, "package.json"), join(bin, binaryName)]) {
    if (!lstatSync(file).isFile()) throw new Error("Expected regular native package files");
    assertPublicBytes(readFileSync(file));
  }
}

export const cliPayloadFiles = new Set([
  "package.json",
  "README.md",
  "LICENSE",
  "dist/sweep.js",
  "dist/sweep-ui.js",
  "dist/sweep-lib.js",
]);
