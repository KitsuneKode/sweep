import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_REPORT_SCHEMA } from "@kitsunekode/sweep-protocol";
import { scanSpace } from "./space.js";
import { assertSafeReadOnlyRoot } from "./guardrails.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-space-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fixture(): void {
  mkdirSync(join(root, "Downloads", "node_modules"), { recursive: true });
  mkdirSync(join(root, "project", "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, "Pictures"), { recursive: true });
  mkdirSync(join(root, ".cache", "tool"), { recursive: true });
  mkdirSync(join(root, ".git", "objects"), { recursive: true });
  writeFileSync(join(root, "Downloads", "node_modules", "installer.bin"), Buffer.alloc(128, 1));
  writeFileSync(join(root, "project", "node_modules", "pkg", "index.js"), Buffer.alloc(256, 2));
  writeFileSync(join(root, "Pictures", "photo.jpg"), Buffer.alloc(64, 3));
  writeFileSync(join(root, ".cache", "tool", "blob"), Buffer.alloc(32, 4));
  writeFileSync(join(root, ".git", "objects", "ab"), Buffer.alloc(16, 5));
  writeFileSync(join(root, "notes.pdf"), Buffer.alloc(24, 6));
}

function category(report: Awaited<ReturnType<typeof scanSpace>>, id: string) {
  const found = report.categories.find((item) => item.id === id);
  expect(found).toBeDefined();
  return found!;
}

describe("scanSpace", () => {
  test.skipIf(process.platform !== "linux")(
    "produces an 11-category schema-valid read-only report with no paths or actions",
    async () => {
      fixture();
      const report = await scanSpace(root);
      expect(report.readOnly).toBe(true);
      expect(report.actions).toEqual([]);
      expect(report.categories).toHaveLength(11);
      expect(new Set(report.categories.map((item) => item.id)).size).toBe(11);
      expect(report.coverage.complete).toBe(true);
      expect(report.coverage.scannedFiles).toBe(6);
      expect(category(report, "developer").fileCount).toBe(2);
      expect(category(report, "downloads").fileCount).toBe(1);
      expect(category(report, "photos").fileCount).toBe(1);
      expect(category(report, "caches").fileCount).toBe(1);
      expect(category(report, "documents").fileCount).toBe(1);
      // Only the explicit targetDir names the scan root; categories never carry
      // actionable per-file paths or candidate identity.
      expect(JSON.stringify(report.categories)).not.toContain(root);
      expect(JSON.stringify(report.categories)).not.toContain("selectedCandidateIds");

      const ajv = new Ajv2020({ allErrors: false, strict: false, validateFormats: false });
      const validate = ajv.compile(SPACE_REPORT_SCHEMA);
      expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "personal folders win over artifact names inside them",
    async () => {
      fixture();
      const report = await scanSpace(root);
      expect(category(report, "downloads").fileCount).toBe(1);
      // One .git object plus one project node_modules file are developer; the
      // node_modules inside Downloads stays personal and is not counted here.
      expect(category(report, "developer").fileCount).toBe(2);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "hardlinked file content is allocated once but apparent per name",
    async () => {
      mkdirSync(join(root, "project", "node_modules"), { recursive: true });
      const first = join(root, "project", "node_modules", "first.bin");
      const second = join(root, "project", "node_modules", "second.bin");
      writeFileSync(first, Buffer.alloc(8192, 7));
      linkSync(first, second);

      const report = await scanSpace(root);
      const developer = category(report, "developer");
      expect(developer.apparentBytes).toBeGreaterThanOrEqual(16_384);
      expect(developer.allocatedBytes!).toBeLessThan(developer.apparentBytes!);
      expect(report.coverage.hardlinkDedupedInodes).toBe(1);
      expect(report.coverage.hardlinkDedupCapHit).toBe(false);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "accepts the low-memory resource profile and leaves the scanned tree byte-identical",
    async () => {
      fixture();
      const before = [
        ...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: false, dot: true }),
      ].sort();
      const beforeBytes = before.map((rel) => {
        try {
          return [rel, Bun.file(join(root, rel)).size];
        } catch {
          return [rel, -1];
        }
      });
      const report = await scanSpace(root, { resourceProfile: "low-memory" });
      const after = [
        ...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: false, dot: true }),
      ].sort();
      const afterBytes = after.map((rel) => {
        try {
          return [rel, Bun.file(join(root, rel)).size];
        } catch {
          return [rel, -1];
        }
      });
      expect(after).toEqual(before);
      expect(afterBytes).toEqual(beforeBytes);
      expect(report.coverage.complete).toBe(true);
      expect(report.actions).toEqual([]);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "permission-denied directories are counted as incomplete coverage",
    async () => {
      const denied = join(root, "denied");
      mkdirSync(denied);
      writeFileSync(join(denied, "secret.txt"), "secret");
      chmodSync(denied, 0o000);
      try {
        const report = await scanSpace(root);
        expect(report.coverage.complete).toBe(false);
        expect(report.coverage.permissionDeniedDirs).toBe(1);
        expect(report.coverage.skippedDirs).toBe(1);
        expect(report.coverage.incompleteReasons).toContain("unreadable_entries");
      } finally {
        chmodSync(denied, 0o700);
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "read-only root validation refuses virtual filesystem roots",
    () => {
      expect(() => assertSafeReadOnlyRoot("/proc")).toThrow("virtual filesystem");
      expect(() => assertSafeReadOnlyRoot(root)).not.toThrow();
    },
  );

  test.skipIf(process.platform === "linux")("fails closed on unqualified platforms", async () => {
    await expect(scanSpace(root)).rejects.toThrow("cannot qualify this mount");
    expect(() => assertSafeReadOnlyRoot(root)).toThrow("available only on Linux");
  });
});
