import { afterEach, describe, expect, test } from "bun:test";
import type { ScanPlan } from "@kitsunekode/sweep-protocol";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { SweepApp } from "./app.js";
import { noMatchWording } from "./EmptyNotice.js";
import { cellWidth } from "./text-cells.js";

const plan: ScanPlan = {
  protocolVersion: "1",
  targetDir: "/tmp/sweep-ui",
  selectionPolicy: { mode: "default", includeDangerous: false },
  candidates: [
    {
      id: "a",
      name: "node_modules",
      path: "/tmp/sweep-ui/web/node_modules",
      kind: "node_modules",
      estimatedBytes: 1024,
      isSymlink: false,
      entryType: "directory",
      riskTier: "safe",
      reasons: ["default-pattern"],
      selectedByDefault: true,
    },
  ],
  summary: {
    candidateCount: 1,
    estimatedTotalBytes: 1024,
    scannedDirs: 1,
    exact: false,
    selectedCount: 1,
    riskCounts: { safe: 1, caution: 0, dangerous: 0, blocked: 0 },
  },
  selectedCandidateIds: ["a"],
  createdAt: "2026-01-01T00:00:00.000Z",
};

let teardown: (() => void) | null = null;
afterEach(() => {
  teardown?.();
  teardown = null;
});

async function search(width: number, height: number, query: string) {
  const setup = await testRender(
    <SweepApp init={{ startUnselected: false }} plan={plan} onDone={() => {}} />,
    { width, height },
  );
  teardown = () => setup.renderer.destroy();
  const settle = async () => {
    await act(async () => {
      await setup.renderOnce();
      await setup.flush();
    });
  };
  await settle();
  for (const key of `/${query}`) {
    await act(async () => {
      setup.mockInput.pressKey(key);
      await setup.flush();
    });
  }
  await settle();
  return { setup, settle };
}

const HINTS = ["esc clears the filter. / to search.", "esc clears the filter", "esc clears"];

/** Whole lines only: overlapping labels leave a row that is neither. */
function expectNotice(frame: string, size: string) {
  const rows = frame.split("\n").map((row) => row.trim());
  const notice = rows.filter((row) => /No artifacts|No matches/.test(row));
  expect(notice, size).toHaveLength(1);
  expect(notice[0], size).toMatch(/No (artifacts match( ".*")?\.|matches)$/);
  for (const row of rows.filter((text) => /esc clears|filter\./.test(text))) {
    expect(
      HINTS.some((hint) => row.endsWith(hint)),
      `${size}: ${row}`,
    ).toBe(true);
  }
}

describe("the no-results notice", () => {
  for (const [width, height] of [
    [24, 10],
    [40, 12],
    [60, 20],
    [80, 24],
    [120, 32],
  ] as const) {
    for (const query of ["zzz", "a-long-search-that-matches-nothing-at-all", "日本語zz"]) {
      test(`${width}x${height} keeps its lines apart for ${query}`, async () => {
        const { setup } = await search(width, height, query);
        expectNotice(setup.captureCharFrame(), `${width}x${height}`);
      });
    }
  }

  test("shrinking the terminal keeps the lines apart", async () => {
    const { setup, settle } = await search(100, 30, "zzz");
    for (const [width, height] of [
      [40, 12],
      [60, 20],
      [40, 12],
    ] as const) {
      await act(async () => setup.resize(width, height));
      await settle();
      expectNotice(setup.captureCharFrame(), `${width}x${height}`);
    }
  });

  test("the query gives way before the sentence", () => {
    expect(noMatchWording("artifacts", "zzz", 60)).toBe('No artifacts match "zzz".');
    for (let width = 1; width < 70; width++) {
      const text = noMatchWording("artifacts", "日本語 🧹 something much longer", width);
      expect(cellWidth(text)).toBeLessThanOrEqual(width);
    }
  });
});
