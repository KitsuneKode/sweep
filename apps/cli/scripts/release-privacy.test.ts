import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readPackedTarball } from "./bundle-contract.js";
import { assertNativePayload, assertPublicBytes, cliPayloadFiles } from "./release-privacy.js";

test("reject credentials and personal build paths without quoting the match", () => {
  for (const value of [
    "npm_" + "x".repeat(36),
    "ghp_" + "x".repeat(36),
    "github_pat_" + "x".repeat(76),
    "//registry.npmjs.org/:_authToken=" + "x".repeat(16),
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    ["https://user", "example@host.invalid/"].join(":"),
    "/Users/fixture/.cargo/registry",
    "/home/fixture/.cargo/registry",
    "C:\\Users\\fixture\\.cargo\\registry",
    "/mnt/data/.t3/scratch/example",
  ]) {
    expect(() => assertPublicBytes(Buffer.from("\0" + value + "\0"))).toThrow(
      /^Refusing release payload containing (?:a possible credential|a private build path)$/,
    );
  }
  for (const value of [
    "/Users/Shared",
    "/home/runner/.cargo/",
    "/Users/runner/work/",
    "C:\\Users\\runneradmin\\.cargo\\",
  ]) {
    assertPublicBytes(Buffer.from(value));
  }
});

test("native package accepts only its manifest and one inspected executable", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-payload-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "package.json"), "{}");
    const binary = join(dir, "bin", "sweep-engine");
    const check = () => assertNativePayload(dir, "sweep-engine");
    writeFileSync(binary, "public");
    check();
    writeFileSync(binary, "\0/home/fixture/work\0");
    expect(check).toThrow(/private build path/);
    writeFileSync(binary, "public");
    writeFileSync(join(dir, "bin", ".env"), "");
    expect(check).toThrow(/layout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the packed CLI rejects extra files, duplicate names, links and unsafe bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-payload-"));
  const file = join(dir, "cli.tgz");
  function entry(name: string, value = "{}", type = "0"): Buffer {
    const data = Buffer.alloc(1024);
    data.write("package/" + name);
    data.write(value.length.toString(8).padStart(11, "0"), 124);
    data.write(type, 156);
    data.write(value, 512);
    return data;
  }
  const entries = [...cliPayloadFiles].map((name) => entry(name));
  function inspect(parts: Buffer[]) {
    writeFileSync(file, gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)])));
    return readPackedTarball(file);
  }
  try {
    expect(inspect(entries).entries.size).toBe(6);
    expect(() => inspect([...entries, entry(".env")])).toThrow(/Unexpected/);
    expect(() => inspect([...entries, entry("LICENSE")])).toThrow(/Unexpected/);
    expect(() => inspect([entry("LICENSE", "x", "2")])).toThrow(/Invalid/);
    expect(() => inspect([entry("README.md", "/home/fixture/.cargo/")])).toThrow(
      /private build path/,
    );
    expect(() => inspect(entries.slice(1))).toThrow(/Incomplete/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
