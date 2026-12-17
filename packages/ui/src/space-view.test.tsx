import { afterEach, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import {
  SPACE_CATEGORY_IDS,
  SPACE_CATEGORY_LABELS,
  type SpaceCategory,
  type SpaceReport,
} from "@kitsunekode/sweep-protocol";
import { moveSpaceCursor, orderedSpaceCategories, spaceListCategories } from "./space-model.js";
import { SpaceApp } from "./space-runtime.js";
import type { SweepUiOutcome } from "./outcome.js";

let destroy: (() => void) | undefined;
afterEach(async () => {
  await act(async () => destroy?.());
  destroy = undefined;
});

const GiB = 1024 ** 3;
const bytes = [58.4, 42.1, 18.2, 9.7, 4.4, 31.6, 12.9, 56.5, 74.8, 22.4, 27.8];

function report(overrides: Partial<SpaceReport> = {}): SpaceReport {
  const categories: SpaceCategory[] = SPACE_CATEGORY_IDS.map((id, index) => ({
    id,
    label: SPACE_CATEGORY_LABELS[id],
    allocatedBytes: Math.round(bytes[index]! * GiB),
    apparentBytes: Math.round(bytes[index]! * GiB),
    fileCount: 1000 + index,
    nameCount: 1100 + index,
    bytesKnown: true,
    actionability: "info_only",
    insight: "information only",
    subgroups: [],
  }));
  return {
    protocolVersion: "1",
    reportVersion: "1",
    readOnly: true,
    scope: "home",
    targetDir: "/home/example",
    redacted: false,
    createdAt: new Date(0).toISOString(),
    elapsedMs: 900,
    engine: "js",
    metric: "allocated",
    cached: false,
    volume: {
      mountPoint: "/",
      fsType: "ext4",
      totalBytes: 512 * GiB,
      usedBytes: 357.8 * GiB,
      availableBytes: 154.2 * GiB,
      bytesBasis: "statvfs",
      accountingDomainComparable: true,
    },
    coverage: {
      scannedDirs: 100,
      scannedFiles: 14000,
      scannedNames: 14100,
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
    categories,
    actions: [],
    ...overrides,
  };
}

async function mount(width = 100, height = 28, spaceReport = report()) {
  const outcomes: SweepUiOutcome[] = [];
  const setup = await testRender(
    <SpaceApp
      targetDir="/home/example"
      scanner={async () => spaceReport}
      onDone={(outcome) => outcomes.push(outcome)}
      initialTheme="dark"
    />,
    { width, height },
  );
  destroy = () => setup.renderer.destroy();
  const paint = async () =>
    act(async () => {
      await setup.renderOnce();
      await setup.flush();
      await setup.renderOnce();
    });
  await paint();
  await paint();
  return { setup, outcomes, paint };
}

async function press(setup: Awaited<ReturnType<typeof mount>>["setup"], key: string) {
  await act(async () => {
    setup.mockInput.pressKey(key);
    await setup.flush();
    await setup.renderOnce();
  });
}

describe("SpaceView model", () => {
  test("keeps the fixed eleven-category taxonomy and grid navigation inside bounds", () => {
    const categories = orderedSpaceCategories(
      spaceListCategories(report(), undefined, "allocated"),
    );
    expect(categories.map((category) => category.id)).toEqual([...SPACE_CATEGORY_IDS]);
    expect(moveSpaceCursor(1, "left", 11, 3)).toBe(0);
    expect(moveSpaceCursor(1, "up", 11, 3)).toBe(0);
    expect(moveSpaceCursor(1, "down", 11, 3)).toBe(4);
    expect(moveSpaceCursor(9, "right", 11, 3)).toBe(10);
    expect(moveSpaceCursor(10, "right", 11, 3)).toBe(10);
    expect(moveSpaceCursor(10, "home", 11, 3)).toBe(0);
    expect(moveSpaceCursor(0, "end", 11, 3)).toBe(10);
  });
});

describe("SpaceView", () => {
  test.each([
    [80, 24],
    [100, 28],
    [120, 30],
    [64, 20],
    [48, 16],
  ])("renders all eleven read-only categories at %sx%s", async (width, height) => {
    const { setup } = await mount(width, height);
    const frame = setup.captureCharFrame();
    for (const label of Object.values(SPACE_CATEGORY_LABELS)) {
      expect(frame).toContain(label);
    }
    expect(frame).toContain("read-only");
    expect(frame).not.toContain("review queue");
    expect(frame).not.toContain("Confirm");
    expect(frame).not.toContain("Apply");
    for (const line of frame.split("\n")) expect([...line].length).toBeLessThanOrEqual(width);
  });

  test("destructive and handoff keys cannot reach an apply or queue path", async () => {
    const { setup, outcomes } = await mount();
    for (const key of ["c", "x", "d", "a", "s", "u", " ", "\x1b[13;5u"]) {
      await press(setup, key);
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("Confirm");
      expect(frame).not.toContain("review queue");
      expect(frame).not.toContain("Delete");
    }
    expect(setup.captureCharFrame()).toContain("read-only");
    expect(outcomes).toEqual([]);
  });

  test("enter opens only read-only details and esc unwinds the detail layer", async () => {
    const { setup, outcomes, paint } = await mount();
    await act(async () => {
      setup.mockInput.pressEnter();
      await setup.flush();
      await setup.renderOnce();
      await setup.renderOnce();
    });
    await paint();
    expect(setup.captureCharFrame()).toContain("details");
    expect(setup.captureCharFrame()).toContain("read-only information only");
    await act(async () => {
      setup.mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await setup.flush();
    });
    await paint();
    expect(setup.captureCharFrame()).not.toContain("read-only information only");
    expect(outcomes).toEqual([]);
  });

  test("the mouse wheel moves the category cursor", async () => {
    const { setup, paint } = await mount(100, 28);
    await act(async () => {
      await setup.mockMouse.scroll(20, 5, "down");
      await setup.flush();
      await setup.renderOnce();
      await setup.renderOnce();
    });
    await paint();
    expect(setup.captureCharFrame()).toContain(process.env.NO_COLOR ? "› P Photos" : "› ● Photos");
  });

  test("incomplete and non-local reports remain explanatory only and expose no action key", async () => {
    const partial = report();
    partial.coverage.complete = false;
    partial.coverage.incompleteReasons = ["permission_denied"];
    partial.coverage.accountingCaveats = ["non_local_filesystem"];
    const { setup } = await mount(100, 28, partial);
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Partial scan");
    expect(frame).not.toContain("review queue");
    expect(frame).not.toContain("cleanup action is available");
  });
});
