import { describe, expect, spyOn, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import {
  PROTOCOL_VERSION,
  type ScanCandidate,
  type StatusSummary,
} from "@kitsunekode/sweep-protocol";
import { createProgressiveScanRenderer } from "./progressive.js";
import {
  formatDeletionProgress,
  formatScanReport,
  truncateMiddle,
  formatBytes,
  formatDeletionStatus,
  formatRiskBadge,
  groupCandidatesByKind,
  riskBadgeLabel,
  printDeletionProgress,
  printStatusSummary,
} from "@kitsunekode/sweep-display";

function candidate(
  overrides: Partial<ScanCandidate> & Pick<ScanCandidate, "id" | "name" | "kind">,
): ScanCandidate {
  return {
    path: `/tmp/${overrides.name}`,
    estimatedBytes: 1024,
    isSymlink: false,
    entryType: "directory",
    riskTier: "safe",
    reasons: ["default-pattern"],
    selectedByDefault: true,
    ...overrides,
  };
}

describe("display formatters", () => {
  test("progressive candidate lines distinguish partial sizing from known sizes", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const out = spyOn(process.stdout, "write").mockReturnValue(true);
    const renderer = createProgressiveScanRenderer();
    try {
      renderer.onCandidate(
        candidate({ id: "partial", name: "dist", kind: "dist", bytesKnown: false }),
      );
      renderer.onCandidate(
        candidate({ id: "known", name: "target", kind: "target", bytesKnown: true }),
      );
      renderer.onCandidate(
        candidate({
          id: "pending",
          name: "node_modules",
          kind: "node_modules",
          estimatedBytes: 0,
          bytesKnown: false,
        }),
      );
      expect(String(log.mock.calls[0]?.[0])).toContain("~1.0 KiB");
      expect(String(log.mock.calls[1]?.[0])).toContain("1.0 KiB");
      expect(String(log.mock.calls[1]?.[0])).not.toContain("~");
      expect(String(log.mock.calls[2]?.[0])).toContain("~0 B");
    } finally {
      renderer.stopSpinner();
      log.mockRestore();
      out.mockRestore();
    }
  });
  test("deletion progress leaves stdout exclusively for results", () => {
    const out = spyOn(process.stdout, "write").mockReturnValue(true);
    const err = spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      printDeletionProgress(1, 4, "/tmp/owned/dist");
      expect(out).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalled();
      expect(String(err.mock.calls[0]?.[0])).toContain("/tmp/owned/dist");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
  test("byte labels use binary units and handle invalid and fractional values", () => {
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GiB");
    expect(formatBytes(0.5)).toBe("1 B");
    expect(formatBytes(NaN)).toBe("unknown");
    expect(formatBytes(Infinity)).toBe("unknown");
  });
  test("formatRiskBadge maps tiers to stable labels and styling", () => {
    expect(riskBadgeLabel("safe")).toBe("safe");
    expect(riskBadgeLabel("caution")).toBe("warning");
    expect(riskBadgeLabel("dangerous")).toBe("dangerous");

    expect(formatRiskBadge("safe")).toContain("safe");
    expect(formatRiskBadge("caution")).toContain("warning");
    expect(formatRiskBadge("dangerous")).toContain("dangerous");
    expect(formatRiskBadge("blocked")).toContain("blocked");
  });

  test("groupCandidatesByKind groups candidates and totals bytes", () => {
    const groups = groupCandidatesByKind([
      candidate({ id: "a", name: "node_modules", kind: "node_modules", estimatedBytes: 100 }),
      candidate({ id: "b", name: "dist", kind: "dist", estimatedBytes: 200 }),
      candidate({ id: "c", name: "other-dist", kind: "dist", estimatedBytes: 50 }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups.find((group) => group.kind === "node_modules")?.entries).toHaveLength(1);
    expect(groups.find((group) => group.kind === "dist")?.totalBytes).toBe(250);
  });

  test("formatDeletionProgress renders current progress", () => {
    expect(formatDeletionProgress(2, 5, "/tmp/x")).toContain("2/5");
    expect(formatDeletionProgress(2, 5, "/tmp/x")).toContain("/tmp/x");
  });

  test("formatDeletionStatus keeps the tally and shrinks a long path", () => {
    const line = formatDeletionStatus({
      current: 1,
      total: 4,
      path: "/home/dev/monorepo/apps/web/node_modules",
      verb: "deleting",
      itemBytes: 1024,
      runningBytes: 4096,
      elapsedMs: 2400,
      columns: 48,
    });
    expect(line.startsWith("deleting [1/4] ")).toBe(true);
    expect(line).toContain("~4.0 KiB removed");
    expect(line).not.toContain("freed");
    expect(line).toContain("2.4s");
    expect(line.length).toBeLessThanOrEqual(48);
    expect(line).toContain("…");
  });
});

describe("scan report", () => {
  const plain = (lines: string[]) => lines.map((line) => Bun.stripANSI(line));
  const plan = (candidates: ScanCandidate[], selected: string[]) =>
    ({
      protocolVersion: 1,
      targetDir: "/work",
      candidates,
      selectedCandidateIds: selected,
      summary: {
        scannedDirs: 40,
        exact: true,
        riskCounts: {
          safe: candidates.filter((c) => c.riskTier === "safe").length,
          caution: candidates.filter((c) => c.riskTier === "caution").length,
          dangerous: candidates.filter((c) => c.riskTier === "dangerous").length,
          blocked: candidates.filter((c) => c.riskTier === "blocked").length,
        },
      },
    }) as unknown as import("@kitsunekode/sweep-protocol").ScanPlan;

  test("leads with what would be reclaimed, then the largest group first", () => {
    const lines = plain(
      formatScanReport(
        plan(
          [
            candidate({ id: "a", name: ".turbo", kind: ".turbo", path: "/work/a/.turbo" }),
            candidate({
              id: "b",
              name: "node_modules",
              kind: "node_modules",
              path: "/work/app/node_modules",
              estimatedBytes: 4096,
            }),
          ],
          ["a", "b"],
        ),
        "/work",
        { columns: 80, disk: null },
      ),
    );
    const headline = lines.find((line) => line.includes("to reclaim"));
    expect(headline).toContain("5.0 KiB to reclaim");
    expect(headline).toContain("2 of 2 selected");
    const groupOrder = lines.filter((line) => /^ (node_modules|\.turbo) /.test(line));
    expect(groupOrder[0]).toStartWith(" node_modules");
    // Rows read relative to the scan target.
    expect(lines.some((line) => line.includes("● app/node_modules"))).toBe(true);
    expect(lines.some((line) => line.includes("/work/"))).toBe(false);
  });

  test("a long group folds its tail into one counted line, and says why items stay", () => {
    const many = Array.from({ length: 9 }, (_, index) =>
      candidate({
        id: `t${index}`,
        name: "target",
        kind: "target",
        path: `/work/p${index}/target`,
        estimatedBytes: 1000 + index,
      }),
    );
    const risky = candidate({
      id: "r",
      name: "target",
      kind: "target",
      path: "/work/notes/target",
      riskTier: "dangerous",
      selectedByDefault: false,
    });
    const tracked = candidate({
      id: "g",
      name: "target",
      kind: "target",
      path: "/work/kept/target",
      riskTier: "blocked",
      reasons: ["git-tracked"],
      selectedByDefault: false,
    });
    const lines = plain(
      formatScanReport(
        plan(
          [...many, risky, tracked],
          many.map((c) => c.id),
        ),
        "/work",
        { columns: 80, disk: null },
      ),
    );
    expect(lines.some((line) => line.includes("+ 5 more"))).toBe(true);
    // Selected rows lead; the largest selected row is first.
    expect(lines.find((line) => line.includes("●"))).toContain("p8/target");
    expect(lines.some((line) => line.includes("1 left for you to decide"))).toBe(true);
    expect(lines.some((line) => line.includes("1 blocked"))).toBe(true);
  });

  test("advice: warns about projects worked on today and suggests --idle for idle ones", () => {
    const now = Date.parse("2026-10-26T12:00:00Z");
    const day = 86_400_000;
    const lines = plain(
      formatScanReport(
        plan(
          [
            candidate({
              id: "hot",
              name: "target",
              kind: "target",
              path: "/work/app/target",
              estimatedBytes: 4096,
              projectActiveMs: now - 3_600_000,
            }),
            candidate({
              id: "old",
              name: "node_modules",
              kind: "node_modules",
              path: "/work/legacy/node_modules",
              estimatedBytes: 2048,
              projectActiveMs: now - 90 * day,
            }),
          ],
          ["hot", "old"],
        ),
        "/work",
        { columns: 100, disk: { free: 10 * 1024 ** 3, total: 200 * 1024 ** 3 }, now },
      ),
    );
    const text = lines.join("\n");
    expect(text).toContain("4.0 KiB of that is in projects worked on today (app)");
    expect(text).toContain("2.0 KiB is in projects idle 30+ days");
    expect(text).toContain("sweep --idle 30d");
    expect(text).toContain("10.0 GiB free of 200.0 GiB");
    expect(text).toContain("idle 3mo");
    expect(text).toContain("idle 1h");
  });

  test("unprovable project activity renders as unknown idle and is not suggested as idle", () => {
    const now = Date.parse("2026-10-26T12:00:00Z");
    const lines = plain(
      formatScanReport(
        plan(
          [
            candidate({
              id: "unk",
              name: "node_modules",
              kind: "node_modules",
              path: "/work/huge/node_modules",
              projectRoot: "/work/huge",
              estimatedBytes: 4096,
            }),
          ],
          ["unk"],
        ),
        "/work",
        { columns: 100, disk: null, now },
      ),
    );
    const text = lines.join("\n");
    expect(text).toContain("idle ?");
    expect(text).not.toContain("projects idle 30+ days");
  });

  test("cloud-sync candidates keep selection and print an informational notice", () => {
    const lines = plain(
      formatScanReport(
        plan(
          [
            candidate({
              id: "cs",
              name: "node_modules",
              kind: "node_modules",
              path: "/work/Dropbox/app/node_modules",
              reasons: ["default-pattern", "cloud-sync"],
            }),
          ],
          ["cs"],
        ),
        "/work",
        { columns: 100, disk: null },
      ),
    );
    const text = lines.join("\n");
    expect(text).toContain("1 of 1 selected");
    expect(text).toContain("cloud-synced");
    expect(text).toContain("1 candidate is inside a cloud-synced folder");
  });

  test("an empty scan says so plainly", () => {
    const lines = plain(formatScanReport(plan([], []), "/work", { columns: 80, disk: null }));
    expect(lines.some((line) => line.includes("Nothing to clean."))).toBe(true);
    expect(lines.some((line) => line.includes("to reclaim"))).toBe(false);
  });

  test("truncateMiddle keeps both ends of a long path", () => {
    expect(truncateMiddle("apps/web/node_modules", 40)).toBe("apps/web/node_modules");
    const cut = truncateMiddle("a/very/long/monorepo/path/to/packages/web/node_modules", 24);
    expect(cut).toHaveLength(24);
    expect(cut).toContain("…");
    expect(cut.endsWith("node_modules")).toBe(true);
  });

  test("scan report surfaces honest 'about X freed' and disk gain when hardlinks inflate apparent bytes", () => {
    const p = plan(
      [
        candidate({
          id: "a",
          name: "node_modules",
          kind: "node_modules",
          path: "/work/a/node_modules",
          estimatedBytes: 10 * 1024 * 1024,
          uniqueBytes: 1024 * 1024,
        }),
        candidate({
          id: "b",
          name: "node_modules",
          kind: "node_modules",
          path: "/work/b/node_modules",
          estimatedBytes: 10 * 1024 * 1024,
          uniqueBytes: 1024 * 1024,
        }),
      ],
      ["a", "b"],
    );
    p.summary.uniqueTotalBytes = 2 * 1024 * 1024;
    const lines = plain(
      formatScanReport(p, "/work", {
        columns: 110,
        disk: { free: 100 * 1024 * 1024, total: 200 * 1024 * 1024 },
      }),
    );
    const text = lines.join("\n");
    expect(text).toContain("about 2.0 MiB freed");
    expect(text).toContain("20.0 MiB apparent · shared hardlinks");
    expect(text).toContain("up to 102.0 MiB free");
  });

  test("scan report falls back to apparent with qualifier when uniqueBytesPartial is set", () => {
    const p = plan(
      [
        candidate({
          id: "a",
          name: "node_modules",
          kind: "node_modules",
          path: "/work/a/node_modules",
          estimatedBytes: 10 * 1024 * 1024,
          uniqueBytes: 1024 * 1024,
        }),
        candidate({
          id: "b",
          name: "node_modules",
          kind: "node_modules",
          path: "/work/b/node_modules",
          estimatedBytes: 10 * 1024 * 1024,
          uniqueBytes: 1024 * 1024,
        }),
      ],
      ["a", "b"],
    );
    p.summary.uniqueTotalBytes = 2 * 1024 * 1024;
    p.summary.uniqueBytesPartial = true;
    const lines = plain(
      formatScanReport(p, "/work", {
        columns: 110,
        disk: { free: 100 * 1024 * 1024, total: 200 * 1024 * 1024 },
      }),
    );
    const text = lines.join("\n");
    expect(text).not.toContain("about 2.0 MiB freed");
    expect(text).toContain("20.0 MiB");
    expect(text).toContain("shared hardlinks not fully counted");
    expect(text).toContain("up to 120.0 MiB free");
  });

  test("status summary falls back to apparent with qualifier when uniqueBytesPartial is set", () => {
    const logged: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    try {
      printStatusSummary({
        protocolVersion: "1",
        targetDir: "/work",
        createdAt: "2026-01-01T00:00:00.000Z",
        scannedDirs: 10,
        skippedDirs: 0,
        bytesPartial: false,
        partialByteCount: 0,
        complete: true,
        reclaimableBytes: 20 * 1024 * 1024,
        uniqueReclaimableBytes: 2 * 1024 * 1024,
        uniqueBytesPartial: true,
        safeBytes: 20 * 1024 * 1024,
        cautionBytes: 0,
        protectedCount: 0,
        protectedBytes: 0,
        idle: {
          days: 30,
          windowMs: 30 * 86_400_000,
          windowLabel: "30+ days",
          projects: 0,
          bytes: 0,
          kinds: [],
        },
        finishedWorktrees: { projects: 0, bytes: 0, kinds: [], items: [] },
        branchMissingWorktrees: { projects: 0, bytes: 0 },
        kinds: [{ kind: "node_modules", bytes: 20 * 1024 * 1024, count: 2 }],
        projects: [],
      });
    } finally {
      spy.mockRestore();
    }
    const text = plain(logged).join("\n");
    expect(text).not.toContain("about 2.0 MiB freed");
    expect(text).toContain("20.0 MiB you could free");
    expect(text).toContain("shared hardlinks not fully counted");
  });
});

function captureStatus(status: StatusSummary): string {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(stripVTControlCharacters(args.map(String).join(" ")));
  };
  try {
    printStatusSummary(status);
  } finally {
    console.log = orig;
  }
  return lines.join("\n");
}

function baseStatus(overrides: Partial<StatusSummary> = {}): StatusSummary {
  return {
    protocolVersion: PROTOCOL_VERSION,
    targetDir: "/work",
    createdAt: "2026-11-28T00:00:00.000Z",
    scannedDirs: 10,
    skippedDirs: 0,
    bytesPartial: false,
    partialByteCount: 0,
    complete: true,
    reclaimableBytes: 0,
    safeBytes: 0,
    cautionBytes: 0,
    protectedCount: 0,
    protectedBytes: 0,
    idle: {
      days: 30,
      windowMs: 30 * 86_400_000,
      windowLabel: "30+ days",
      projects: 0,
      bytes: 0,
      kinds: [],
    },
    finishedWorktrees: {
      projects: 0,
      bytes: 0,
      kinds: [],
      items: [],
    },
    branchMissingWorktrees: {
      projects: 0,
      bytes: 0,
    },
    kinds: [],
    projects: [],
    ...overrides,
  };
}

describe("printStatusSummary", () => {
  test("distinguishes guarded-only trees from truly empty trees and keeps coverage warnings", () => {
    const empty = captureStatus(baseStatus());
    expect(empty).toContain("Nothing to free here.");

    const guardedOnly = captureStatus(
      baseStatus({
        protectedCount: 2,
        protectedBytes: 4096,
        skippedDirs: 1,
        complete: false,
      }),
    );
    expect(guardedOnly).toContain("Nothing automatically reclaimable here.");
    expect(guardedOnly).toContain("2 guarded item(s) found (4.0 KiB)");
    expect(guardedOnly).toContain("incomplete scan: 1 folder could not be read");
    const guardedPartial = captureStatus(
      baseStatus({
        protectedCount: 1,
        protectedBytes: 4096,
        protectedBytesPartial: true,
        complete: false,
      }),
    );
    expect(guardedPartial).toContain("1 guarded item(s) found (~4.0 KiB)");
  });

  test("renders partial bytes on affected subtotals, exact sub-day idle duration, and worktree parity", () => {
    const output = captureStatus(
      baseStatus({
        skippedDirs: 2,
        bytesPartial: true,
        partialByteCount: 2,
        complete: false,
        reclaimableBytes: 12_288,
        safeBytes: 12_288,
        kinds: [
          { kind: "node_modules", bytes: 8192, count: 2, bytesPartial: true },
          { kind: "target", bytes: 4096, count: 1 },
        ],
        idle: {
          days: 0.5,
          windowMs: 12 * 3_600_000,
          windowLabel: "12+ hours",
          projects: 1,
          bytes: 4096,
          bytesPartial: true,
          kinds: [{ kind: "node_modules", bytes: 4096, count: 1, bytesPartial: true }],
        },
        finishedWorktrees: {
          projects: 1,
          bytes: 4096,
          bytesPartial: true,
          kinds: [{ kind: "node_modules", bytes: 4096, count: 1, bytesPartial: true }],
          items: [
            {
              name: "done-wt",
              path: "/work/app/.worktrees/done-wt",
              bytes: 4096,
              bytesPartial: true,
              idleDays: 3,
              idleMs: 3 * 86_400_000,
              worktreeOf: "/work/app",
              worktreeState: "merged",
            },
          ],
        },
        branchMissingWorktrees: {
          projects: 1,
          bytes: 4096,
          bytesPartial: true,
        },
        projects: [
          {
            name: "gone-wt",
            path: "/work/app/.worktrees/gone-wt",
            bytes: 4096,
            bytesPartial: true,
            idleDays: 0,
            idleMs: 14 * 3_600_000,
            worktreeOf: "/work/app",
            worktreeState: "upstream_gone",
          },
          {
            name: "exact-proj",
            path: "/work/exact-proj",
            bytes: 4096,
            idleDays: 40,
            idleMs: 40 * 86_400_000,
          },
        ],
      }),
    );
    expect(output).toContain("~12.0 KiB you could free");
    expect(output).toContain("~4.0 KiB in 1 finished worktree");
    expect(output).toContain("~4.0 KiB in 1 project idle 12+ hours");
    expect(output).toContain("1 worktree with tracking branch missing (~4.0 KiB) · check git");
    expect(output).toContain(
      "incomplete scan: 2 folders could not be read · 2 items partially sized",
    );
    expect(output).toContain("node_modules   ~8.0 KiB  2 items");
    expect(output).toContain("target          4.0 KiB  1 item");
    expect(output).toContain("Finished worktrees");
    expect(output).toContain("done-wt (app · merged)   ~4.0 KiB");
    expect(output).toContain("Idle 12+ hours");
    expect(output).toContain("gone-wt (app · branch missing)   ~4.0 KiB");
    expect(output).toContain("exact-proj                        4.0 KiB");
    expect(output).toContain("14 hours");

    const mixedOutput = captureStatus(
      baseStatus({
        bytesPartial: true,
        partialByteCount: 1,
        complete: false,
        reclaimableBytes: 8192,
        safeBytes: 8192,
        protectedCount: 1,
        protectedBytes: 2048,
        protectedBytesPartial: true,
        kinds: [{ kind: "node_modules", bytes: 8192, count: 2, bytesPartial: true }],
        idle: {
          days: 30,
          windowMs: 30 * 86_400_000,
          windowLabel: "30+ days",
          projects: 1,
          bytes: 4096,
          bytesPartial: true,
          kinds: [{ kind: "node_modules", bytes: 4096, count: 1, bytesPartial: true }],
        },
        finishedWorktrees: {
          projects: 1,
          bytes: 4096,
          kinds: [{ kind: "node_modules", bytes: 4096, count: 1 }],
          items: [],
        },
      }),
    );
    expect(mixedOutput).toContain("4.0 KiB in 1 finished worktree");
    expect(mixedOutput).not.toContain("~4.0 KiB in 1 finished worktree");
    expect(mixedOutput).toContain("~4.0 KiB in 1 project idle 30+ days");
    expect(mixedOutput).toContain("1 guarded item(s) found (~2.0 KiB)");
  });
});
