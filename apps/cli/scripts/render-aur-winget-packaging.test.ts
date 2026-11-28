import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertStableReleaseVersion,
  extractAurPkgver,
  extractWingetPackageVersion,
  renderAurPkgbuild,
  renderAurSrcinfo,
  renderWingetManifests,
} from "../../../scripts/render-aur-winget-packaging.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const hex = (n: string) => n.repeat(64);

describe("render-aur-winget-packaging", () => {
  test("requires stable versions for AUR/winget channels", () => {
    expect(assertStableReleaseVersion("0.6.0")).toBe("0.6.0");
    expect(() => assertStableReleaseVersion("0.6.0-rc.1")).toThrow(/stable channel/);
  });

  test("renders AUR PKGBUILD and .SRCINFO with architecture-specific checksums", () => {
    const template = readFileSync(
      join(REPO_ROOT, "packaging/aur/sweep-cli-bin/PKGBUILD.tmpl"),
      "utf8",
    );
    const pkgbuild = renderAurPkgbuild(template, "0.6.0", {
      license: `${hex("a")}  LICENSE\n`,
      linuxX64: `${hex("b")}  sweep-linux-x64\n`,
      linuxArm64: `${hex("c")}  sweep-linux-arm64\n`,
    });

    expect(pkgbuild).toContain("pkgver=0.6.0");
    expect(pkgbuild).toContain(hex("b"));
    expect(pkgbuild).toContain(hex("c"));
    expect(pkgbuild).not.toContain("{{");
    expect(extractAurPkgver(pkgbuild)).toBe("0.6.0");

    const srcinfo = renderAurSrcinfo(pkgbuild);
    expect(srcinfo).toContain("pkgbase = sweep-cli-bin");
    expect(srcinfo).toContain("\tsha256sums_x86_64 = " + hex("b"));
    expect(srcinfo).toContain("\tsha256sums_aarch64 = " + hex("c"));
    expect(srcinfo).toContain("\npkgname = sweep-cli-bin\n");
  });

  test("renders winget portable x64 manifests from templates", () => {
    const templateDir = join(REPO_ROOT, "packaging/winget");
    const sum = hex("d");
    const rendered = renderWingetManifests(templateDir, "0.6.0", {
      winX64: `${sum}  sweep-win-x64.exe\n`,
    });

    expect(rendered.version).toContain('PackageVersion: "0.6.0"');
    expect(rendered.version).toContain("InstallerType: portable");
    expect(rendered.version).toContain(sum);
    expect(rendered.installer).toContain("sweep-win-x64.exe");
    expect(rendered.locale).toContain("PackageIdentifier: KitsuneKode.sweep");
    expect(extractWingetPackageVersion(rendered.version)).toBe("0.6.0");
    expect(rendered.version).not.toContain("{{");
  });

  test("adds arm64 blocks when arm64 portable zip checksum is present", () => {
    const templateDir = join(REPO_ROOT, "packaging/winget");
    const rendered = renderWingetManifests(templateDir, "0.6.0", {
      winX64: `${hex("1")}  sweep-win-x64.exe\n`,
      winArm64Zip: `${hex("2")}  sweep-win-arm64-portable.zip\n`,
    });
    expect(rendered.installer).toContain("Architecture: arm64");
    expect(rendered.installer).toContain("sweep-win-arm64-portable.zip");
    expect(rendered.installer).toContain(hex("2"));
  });
});
