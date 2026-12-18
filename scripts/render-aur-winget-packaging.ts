#!/usr/bin/env bun
/**
 * Render AUR PKGBUILD/.SRCINFO and winget manifest sets from release checksum sidecars.
 *
 * Usage:
 *   bun run scripts/render-aur-winget-packaging.ts aur \
 *     --version 0.6.0 --dist-dir dist-bin --license-sha256-file dist-bin/LICENSE.sha256 \
 *     --template packaging/aur/sweep-cli-bin/PKGBUILD.tmpl \
 *     --pkgbuild-out packaging/aur/sweep-cli-bin/PKGBUILD \
 *     --srcinfo-out packaging/aur/sweep-cli-bin/.SRCINFO [--reject-downgrade]
 *
 *   bun run scripts/render-aur-winget-packaging.ts winget \
 *     --version 0.6.0 --dist-dir dist-bin --template-dir packaging/winget \
 *     --out-dir /tmp/winget-sweep/0.6.0 [--reject-downgrade]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  assertNotDowngrade,
  assertStableOrReleaseVersion,
  compareSemver,
  parseSha256File,
} from "../apps/cli/scripts/render-packaging.js";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function assertStableReleaseVersion(version: string): string {
  const clean = assertStableOrReleaseVersion(version);
  if (!SEMVER_RE.test(clean)) {
    throw new Error(
      `AUR/winget stable channel requires a release version without prerelease: ${version}`,
    );
  }
  return clean;
}

export function extractAurPkgver(pkgbuild: string): string | null {
  const match = /^pkgver=(.+)$/m.exec(pkgbuild);
  return match?.[1]?.trim() ?? null;
}

export function extractWingetPackageVersion(manifestYaml: string): string | null {
  const match = /^PackageVersion:\s*"?([^"\n]+)"?\s*$/m.exec(manifestYaml);
  return match?.[1]?.trim() ?? null;
}

function replaceTemplateTokens(template: string, tokens: Record<string, string>): string {
  let rendered = template;
  for (const [token, value] of Object.entries(tokens)) {
    if (rendered.includes(token)) {
      rendered = rendered.replaceAll(token, value);
    }
  }
  const remaining = rendered.match(/\{\{[^}]+\}\}/g);
  if (remaining) {
    throw new Error(`Template has unresolved placeholders: ${remaining.join(", ")}`);
  }
  return rendered;
}

export interface AurChecksums {
  license: string;
  linuxX64: string;
  linuxArm64: string;
}

export function renderAurPkgbuild(
  template: string,
  version: string,
  checksums: AurChecksums,
): string {
  const cleanVersion = assertStableReleaseVersion(version);
  return replaceTemplateTokens(template, {
    "{{VERSION}}": cleanVersion,
    "{{SHA256_LICENSE}}": parseSha256File(checksums.license, "LICENSE"),
    "{{SHA256_LINUX_X64}}": parseSha256File(checksums.linuxX64, "sweep-linux-x64"),
    "{{SHA256_LINUX_ARM64}}": parseSha256File(checksums.linuxArm64, "sweep-linux-arm64"),
  });
}

/** Parse array assignments like `arch=('x86_64' 'aarch64')` from a sourced PKGBUILD fragment. */
function parseBashArray(source: string, key: string): string[] {
  const re = new RegExp(`^${key}=\\(([^)]*)\\)$`, "m");
  const match = re.exec(source);
  if (!match?.[1]) return [];
  const inner = match[1];
  const values: string[] = [];
  for (const part of inner.match(/'[^']*'|"[^"]*"/g) ?? []) {
    values.push(part.slice(1, -1));
  }
  return values;
}

function parseBashScalar(source: string, key: string): string {
  const match = new RegExp(`^${key}=(.+)$`, "m").exec(source);
  return match?.[1]?.trim().replace(/^['"]|['"]$/g, "") ?? "";
}

/** Emit `.SRCINFO` in the order makepkg prints fields (no makepkg required). */
export function renderAurSrcinfo(pkgbuild: string): string {
  const pkgname = parseBashScalar(pkgbuild, "pkgname");
  const pkgdesc = parseBashScalar(pkgbuild, "pkgdesc");
  const pkgver = parseBashScalar(pkgbuild, "pkgver");
  const pkgrel = parseBashScalar(pkgbuild, "pkgrel");
  const url = parseBashScalar(pkgbuild, "url");
  const arch = parseBashArray(pkgbuild, "arch");
  const license = parseBashArray(pkgbuild, "license");
  const provides = parseBashArray(pkgbuild, "provides");
  const conflicts = parseBashArray(pkgbuild, "conflicts");
  const options = parseBashArray(pkgbuild, "options");
  const source = parseBashArray(pkgbuild, "source");
  const sha256sums = parseBashArray(pkgbuild, "sha256sums");
  const sourceX86_64 = parseBashArray(pkgbuild, "source_x86_64");
  const sha256sumsX86_64 = parseBashArray(pkgbuild, "sha256sums_x86_64");
  const sourceAarch64 = parseBashArray(pkgbuild, "source_aarch64");
  const sha256sumsAarch64 = parseBashArray(pkgbuild, "sha256sums_aarch64");

  const field = (key: string, values: string[]) => {
    for (const value of values) {
      lines.push(`\t${key} = ${value}`);
    }
  };

  const lines: string[] = [`pkgbase = ${pkgname}`];
  field("pkgdesc", [pkgdesc]);
  field("pkgver", [pkgver]);
  field("pkgrel", [pkgrel]);
  field("url", [url]);
  field("arch", arch);
  field("license", license);
  field("provides", provides);
  field("conflicts", conflicts);
  field("options", options);
  field("source", source);
  field("sha256sums", sha256sums);
  field("source_x86_64", sourceX86_64);
  field("sha256sums_x86_64", sha256sumsX86_64);
  field("source_aarch64", sourceAarch64);
  field("sha256sums_aarch64", sha256sumsAarch64);
  lines.push("", `pkgname = ${pkgname}`);
  return `${lines.join("\n")}\n`;
}

export interface WingetChecksumInputs {
  winX64: string;
  winX64Zip?: string;
  winArm64?: string;
  winArm64Zip?: string;
}

function wingetArm64InstallerBlock(version: string, digest: string, useZip: boolean): string {
  const url = useZip
    ? `https://github.com/KitsuneKode/sweep/releases/download/v${version}/sweep-win-arm64-portable.zip`
    : `https://github.com/KitsuneKode/sweep/releases/download/v${version}/sweep-win-arm64.exe`;
  if (useZip) {
    return `  - Architecture: arm64
    InstallerUrl: ${url}
    InstallerSha256: "${digest}"
    InstallerType: zip
    NestedInstallerType: portable
    NestedInstallerFiles:
      - RelativeFilePath: sweep.exe
        PortableCommandAlias: sweep`;
  }
  return `  - Architecture: arm64
    InstallerUrl: ${url}
    InstallerSha256: "${digest}"`;
}

function wingetArm64VersionBlock(version: string, digest: string, useZip: boolean): string {
  const url = useZip
    ? `https://github.com/KitsuneKode/sweep/releases/download/v${version}/sweep-win-arm64-portable.zip`
    : `https://github.com/KitsuneKode/sweep/releases/download/v${version}/sweep-win-arm64.exe`;
  if (useZip) {
    return `  - Architecture: arm64
    InstallerType: zip
    InstallerUrl: ${url}
    InstallerSha256: "${digest}"
    NestedInstallerType: portable
    NestedInstallerFiles:
      - RelativeFilePath: sweep.exe
        PortableCommandAlias: sweep`;
  }
  return `  - Architecture: arm64
    InstallerType: portable
    InstallerUrl: ${url}
    InstallerSha256: "${digest}"`;
}

export function renderWingetManifests(
  templateDir: string,
  version: string,
  checksums: WingetChecksumInputs,
): { version: string; installer: string; locale: string } {
  const cleanVersion = assertStableReleaseVersion(version);

  const winX64Portable = parseSha256File(checksums.winX64, "sweep-win-x64.exe");
  const useX64Zip = Boolean(checksums.winX64Zip);
  const winX64Digest = useX64Zip
    ? parseSha256File(checksums.winX64Zip!, "sweep-win-x64-portable.zip")
    : winX64Portable;

  let arm64InstallerBlock = "";
  let arm64VersionBlock = "";
  if (checksums.winArm64Zip) {
    const digest = parseSha256File(checksums.winArm64Zip, "sweep-win-arm64-portable.zip");
    arm64InstallerBlock = wingetArm64InstallerBlock(cleanVersion, digest, true);
    arm64VersionBlock = wingetArm64VersionBlock(cleanVersion, digest, true);
  } else if (checksums.winArm64) {
    const digest = parseSha256File(checksums.winArm64, "sweep-win-arm64.exe");
    arm64InstallerBlock = wingetArm64InstallerBlock(cleanVersion, digest, false);
    arm64VersionBlock = wingetArm64VersionBlock(cleanVersion, digest, false);
  }

  const tokens = {
    "{{VERSION}}": cleanVersion,
    "{{SHA256_WIN_X64}}": winX64Portable,
    "{{SHA256_WIN_X64_ZIP}}": winX64Digest,
    "{{ARM64_INSTALLER_BLOCK}}": arm64InstallerBlock ? `\n${arm64InstallerBlock}` : "",
    "{{ARM64_VERSION_INSTALLER_BLOCK}}": arm64VersionBlock ? `\n${arm64VersionBlock}` : "",
    "{{RELEASE_DATE}}": new Date().toISOString().slice(0, 10),
  };

  const readTemplate = (name: string) => readFileSync(join(templateDir, name), "utf8");

  if (useX64Zip) {
    // Zip-specific token names remain in installer/version templates when sidecars exist.
    return {
      version: replaceTemplateTokens(readTemplate("KitsuneKode.sweep.yaml.tmpl"), {
        ...tokens,
        "{{SHA256_WIN_X64}}": winX64Digest,
      }),
      installer: replaceTemplateTokens(readTemplate("KitsuneKode.sweep.installer.yaml.tmpl"), {
        ...tokens,
        "{{SHA256_WIN_X64}}": winX64Digest,
      }),
      locale: replaceTemplateTokens(
        readTemplate("KitsuneKode.sweep.locale.en-US.yaml.tmpl"),
        tokens,
      ),
    };
  }

  return {
    version: replaceTemplateTokens(readTemplate("KitsuneKode.sweep.yaml.tmpl"), tokens),
    installer: replaceTemplateTokens(readTemplate("KitsuneKode.sweep.installer.yaml.tmpl"), tokens),
    locale: replaceTemplateTokens(readTemplate("KitsuneKode.sweep.locale.en-US.yaml.tmpl"), tokens),
  };
}

export function sha256FileHex(path: string): string {
  const data = readFileSync(path);
  return createHash("sha256").update(data).digest("hex");
}

function readDistSha256(distDir: string, name: string): string | undefined {
  const path = join(distDir, `${name}.sha256`);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

type CliMode = "aur" | "winget";

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
  const mode = argv[0];
  if (mode !== "aur" && mode !== "winget") {
    throw new Error(`Expected mode "aur" or "winget", got ${JSON.stringify(mode)}`);
  }
  const args: Record<string, string | boolean> = { mode };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--reject-downgrade") args.rejectDowngrade = true;
    else if (arg?.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[++i] ?? "";
      args[key] = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv.slice(2));
  const mode = args.mode as CliMode;
  const version = String(args.version ?? "");
  const distDir = resolve(String(args["dist-dir"] ?? ""));
  const rejectDowngrade = args.rejectDowngrade === true;

  if (!version || !distDir) {
    throw new Error("--version and --dist-dir are required");
  }

  if (mode === "aur") {
    const template = resolve(String(args.template ?? ""));
    const pkgbuildOut = resolve(String(args["pkgbuild-out"] ?? ""));
    const srcinfoOut = resolve(String(args["srcinfo-out"] ?? ""));
    const licenseShaPath = resolve(
      String(args["license-sha256-file"] ?? join(distDir, "LICENSE.sha256")),
    );
    if (!template || !pkgbuildOut || !srcinfoOut) {
      throw new Error("--template, --pkgbuild-out, and --srcinfo-out are required for aur mode");
    }

    if (rejectDowngrade && existsSync(pkgbuildOut)) {
      const existing = extractAurPkgver(readFileSync(pkgbuildOut, "utf8"));
      assertNotDowngrade(assertStableReleaseVersion(version), existing, "AUR");
    }

    const licenseDigest =
      licenseShaPath.endsWith(".sha256") && existsSync(licenseShaPath)
        ? readFileSync(licenseShaPath, "utf8")
        : `${sha256FileHex(licenseShaPath.replace(/\.sha256$/, ""))}  LICENSE\n`;

    const templateContent = readFileSync(template, "utf8");
    const pkgbuild = renderAurPkgbuild(templateContent, version, {
      license: licenseDigest,
      linuxX64: readFileSync(join(distDir, "sweep-linux-x64.sha256"), "utf8"),
      linuxArm64: readFileSync(join(distDir, "sweep-linux-arm64.sha256"), "utf8"),
    });
    const srcinfo = renderAurSrcinfo(pkgbuild);
    mkdirSync(dirname(pkgbuildOut), { recursive: true });
    writeFileSync(pkgbuildOut, pkgbuild);
    writeFileSync(srcinfoOut, srcinfo);
    console.log(`rendered AUR sweep-cli-bin ${version} -> ${pkgbuildOut}`);
  } else {
    const templateDir = resolve(String(args["template-dir"] ?? ""));
    const outDir = resolve(String(args["out-dir"] ?? ""));
    if (!templateDir || !outDir) {
      throw new Error("--template-dir and --out-dir are required for winget mode");
    }

    const versionPath = join(outDir, "KitsuneKode.sweep.yaml");
    if (rejectDowngrade && existsSync(versionPath)) {
      const existing = extractWingetPackageVersion(readFileSync(versionPath, "utf8"));
      assertNotDowngrade(assertStableReleaseVersion(version), existing, "winget");
    }

    const winX64 = readFileSync(join(distDir, "sweep-win-x64.exe.sha256"), "utf8");
    const wingetChecksums: WingetChecksumInputs = { winX64 };
    const winX64Zip = readDistSha256(distDir, "sweep-win-x64-portable.zip");
    const winArm64 = readDistSha256(distDir, "sweep-win-arm64.exe");
    const winArm64Zip = readDistSha256(distDir, "sweep-win-arm64-portable.zip");
    if (winX64Zip) wingetChecksums.winX64Zip = winX64Zip;
    if (winArm64) wingetChecksums.winArm64 = winArm64;
    if (winArm64Zip) wingetChecksums.winArm64Zip = winArm64Zip;
    const manifests = renderWingetManifests(templateDir, version, wingetChecksums);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "KitsuneKode.sweep.yaml"), manifests.version);
    writeFileSync(join(outDir, "KitsuneKode.sweep.installer.yaml"), manifests.installer);
    writeFileSync(join(outDir, "KitsuneKode.sweep.locale.en-US.yaml"), manifests.locale);
    console.log(`rendered winget manifests for ${version} -> ${outDir}`);
  }
}

export { compareSemver };
