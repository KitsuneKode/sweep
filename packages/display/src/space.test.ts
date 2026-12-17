import { describe, expect, test } from "bun:test";
import type { SpaceReport } from "@kitsunekode/sweep-protocol";
import { SPACE_CATEGORY_IDS } from "@kitsunekode/sweep-protocol";
import { formatSpaceReport } from "./space.js";

function report(): SpaceReport {
  return {
    protocolVersion: "1",
    reportVersion: "1",
    readOnly: true,
    scope: "path",
    targetDir: "/tmp/example",
    redacted: false,
    createdAt: new Date(0).toISOString(),
    elapsedMs: 12,
    engine: "js",
    metric: "allocated",
    cached: false,
    coverage: {
      scannedDirs: 3,
      scannedFiles: 2,
      scannedNames: 5,
      skippedDirs: 0,
      skippedFiles: 0,
      permissionDeniedDirs: 0,
      crossDeviceSkippedDirs: 0,
      hardlinkDedupedInodes: 0,
      hardlinkDedupCapHit: false,
      cycleCapHit: false,
      complete: true,
      incompleteReasons: [],
      scopeExclusions: [],
      accountingCaveats: [],
    },
    categories: SPACE_CATEGORY_IDS.map((id) => ({
      id,
      label: id === "developer" ? "Developer" : id === "downloads" ? "Downloads" : id,
      allocatedBytes: id === "developer" ? 8192 : id === "downloads" ? 4096 : 0,
      apparentBytes: id === "developer" ? 8192 : id === "downloads" ? 4096 : 0,
      fileCount: id === "developer" || id === "downloads" ? 1 : 0,
      nameCount: id === "developer" || id === "downloads" ? 1 : 0,
      bytesKnown: true,
      actionability: "info_only" as const,
      insight: "Information only.",
      subgroups: [],
    })),
    actions: [],
  };
}

describe("formatSpaceReport", () => {
  test("states the read-only contract and names visible categories", () => {
    const text = formatSpaceReport(report(), { columns: 100 });
    expect(text).toContain("◆ sweep space");
    expect(text).toContain("Developer");
    expect(text).toContain("Downloads");
    expect(text).toContain("report only, nothing is queued or removed");
    expect(text).toContain("allocated bytes");
  });

  test("NO_COLOR keeps category identity through distinct glyphs and names the report engine", () => {
    const text = formatSpaceReport(report(), { columns: 100 });
    expect(text).toContain("D Developer 8.0 KiB");
    expect(text).toContain("W Downloads 4.0 KiB");
    expect(text).toContain("js engine");
    expect(text).not.toContain("● Developer");
  });

  test("quiet mode is a single machine-greppable summary", () => {
    const text = formatSpaceReport(report(), { quiet: true });
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text).toContain("sweep space:");
    expect(text).toContain("read-only");
  });
});
