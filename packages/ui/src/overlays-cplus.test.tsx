import { afterEach, describe, expect, test } from "bun:test";
import type { ScanCandidate, ScanPlan } from "@kitsunekode/sweep-protocol";
import { testRender as nativeTestRender } from "@opentui/react/test-utils";
import { KeyCodes } from "@opentui/core/testing";
import { act } from "react";
import { SweepApp } from "./app.js";

const testRender: typeof nativeTestRender = (node, options) =>
  nativeTestRender(node, { exitOnCtrlC: false, exitSignals: [], ...options });

const VIEWPORTS = [
  [60, 20],
  [80, 24],
  [100, 32],
  [120, 34],
  [200, 60],
] as const;

let teardown: (() => void) | null = null;
afterEach(async () => {
  await act(async () => teardown?.());
  teardown = null;
});

function candidate(
  overrides: Partial<ScanCandidate> & Pick<ScanCandidate, "id" | "name" | "path">,
): ScanCandidate {
  return {
    kind: "custom",
    estimatedBytes: 1024,
    isSymlink: false,
    entryType: "directory",
    riskTier: "safe",
    reasons: ["default-pattern"],
    selectedByDefault: false,
    ...overrides,
  };
}

function plan(): ScanPlan {
  const candidates = [
    candidate({
      id: "install",
      name: "node_modules",
      kind: "node_modules",
      path: "/tmp/sweep-cplus-overlays/app/node_modules",
      estimatedBytes: 151 * 1024 * 1024,
      selectedByDefault: true,
    }),
    candidate({
      id: "build",
      name: ".next",
      kind: ".next",
      path: "/tmp/sweep-cplus-overlays/app/.next",
      estimatedBytes: 40 * 1024 * 1024,
      riskTier: "caution",
    }),
    candidate({
      id: "cache",
      name: ".turbo",
      kind: ".turbo",
      path: "/tmp/sweep-cplus-overlays/api/.turbo",
      estimatedBytes: 7 * 1024 * 1024,
    }),
  ];
  return {
    protocolVersion: "1",
    targetDir: "/tmp/sweep-cplus-overlays",
    createdAt: new Date().toISOString(),
    selectionPolicy: { mode: "default", includeDangerous: false },
    candidates,
    selectedCandidateIds: ["install"],
    summary: {
      candidateCount: candidates.length,
      selectedCount: 1,
      estimatedTotalBytes: candidates.reduce((sum, c) => sum + c.estimatedBytes, 0),
      scannedDirs: 4,
      exact: true,
      riskCounts: { safe: 2, caution: 1, dangerous: 0, blocked: 0 },
    },
  };
}

const folders = {
  list: () => [
    { path: "/tmp", source: "up" as const },
    { path: "/tmp/sweep-cplus-overlays-sibling", source: "beside" as const, detail: "node" },
    { path: "/tmp/sweep-cplus-overlays/app", source: "inside" as const, detail: "node" },
  ],
  go: () => "staying here for the overlay test",
};

function expectFits(frame: string, width: number, height: number) {
  const lines = frame.replace(/\n$/, "").split("\n");
  expect(lines.length).toBeLessThanOrEqual(height);
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
}

async function mount(width: number, height: number) {
  const setup = await testRender(<SweepApp plan={plan()} onDone={() => {}} folders={folders} />, {
    width,
    height,
  });
  teardown = () => setup.renderer.destroy();
  await act(async () => {
    await setup.renderOnce();
    await setup.flush();
  });
  return setup;
}

async function press(setup: Awaited<ReturnType<typeof mount>>, key: string, ctrl = false) {
  await act(async () => {
    setup.mockInput.pressKey(key, ctrl ? { ctrl: true } : undefined);
    await setup.flush();
    await setup.renderOnce();
  });
  await act(async () => setup.renderOnce());
}

async function close(setup: Awaited<ReturnType<typeof mount>>) {
  await press(setup, "\x1b");
}

describe("Direction C+ overlays", () => {
  for (const [width, height] of VIEWPORTS) {
    test(`command palette groups actions with a one-row keycap footer at ${width}x${height}`, async () => {
      const setup = await mount(width, height);
      await press(setup, KeyCodes.F2);
      const frame = setup.captureCharFrame();
      expectFits(frame, width, height);
      expect(frame).toContain("Actions");
      expect(frame).toContain("Type an action or shortcut");
      expect(frame).toMatch(/\d+–\d+ of \d+/);
      expect(frame).toContain("QUEUE");
      expect(frame).toContain("NAVIGATE & VIEW");
      expect(frame).toContain("PgUp/Dn");
      expect(frame).toContain("page");
      expect(frame).not.toContain("Search actions");
      await close(setup);
      await act(async () => setup.renderer.destroy());
      teardown = null;
    });

    test(`inspect keeps the final path component, rebuild copy and footer inside ${width}x${height}`, async () => {
      const setup = await mount(width, height);
      await press(setup, "i");
      const frame = setup.captureCharFrame();
      expectFits(frame, width, height);
      expect(frame).toContain("Artifact details");
      expect(frame).toContain("rebuilds via");
      expect(frame).toContain("node_modules");
      expect(frame).toContain("review removal");
      expect(frame).toContain("esc");
      expect(frame).not.toContain("Review removal");
      expect(frame).not.toContain("Esc Close");
      await close(setup);
      await act(async () => setup.renderer.destroy());
      teardown = null;
    });

    test(`help uses keycaps, binary filter units and wrapped descriptions at ${width}x${height}`, async () => {
      const setup = await mount(width, height);
      await press(setup, "?");
      const frame = setup.captureCharFrame();
      expectFits(frame, width, height);
      expect(frame).toContain("Keyboard shortcuts");
      expect(frame).toContain("MOVE");
      expect(frame).toContain("QUEUE");
      if (width >= 100) {
        const moveLine = frame.split("\n").find((line) => line.includes("MOVE"));
        expect(moveLine).toContain("VIEW");
      }
      // The syntax footer is scrollable content on short screens; prove the
      // user can reach it rather than only asserting hidden JSX content.
      const seen = [frame];
      for (let i = 0; i < 12; i++) {
        await press(setup, "\x1b[6~");
        seen.push(setup.captureCharFrame());
      }
      const reachable = seen.join("\n");
      expect(reachable).toContain(">100MiB");
      expect(reachable).not.toContain(">100MB");
      expect(frame).not.toContain("[space]");
      await close(setup);
      await act(async () => setup.renderer.destroy());
      teardown = null;
    });

    test(`filter picker rings, tallies and footer fit ${width}x${height}`, async () => {
      const setup = await mount(width, height);
      await press(setup, "f");
      const frame = setup.captureCharFrame();
      expectFits(frame, width, height);
      expect(frame).toContain("Filter & sort");
      expect(frame).toContain("RISK");
      expect(frame).toContain("KIND");
      expect(frame).toContain("○");
      expect(frame).toContain("toggle");
      expect(frame).not.toContain("[x]");
      await act(async () => setup.renderer.destroy());
      teardown = null;
    });

    test(`folder jump keeps folder names whole and fits ${width}x${height}`, async () => {
      const setup = await mount(width, height);
      await press(setup, "o", true);
      const frame = setup.captureCharFrame();
      expectFits(frame, width, height);
      expect(frame).toContain("Switch folder");
      expect(frame).toContain("scan there");
      expect(frame).toContain("esc");
      expect(frame).toContain("parent");
      await act(async () => setup.renderer.destroy());
      teardown = null;
    });
  }

  test("NO_COLOR overlays retain their structure and keycaps", async () => {
    const previous = process.env.NO_COLOR;
    process.env.NO_COLOR = "1";
    try {
      const setup = await mount(100, 32);
      await press(setup, KeyCodes.F2);
      const frame = setup.captureCharFrame();
      expectFits(frame, 100, 32);
      expect(frame).toContain("Actions");
      expect(frame).toContain("QUEUE");
      expect(frame).toContain("PgUp/Dn");
      await act(async () => setup.renderer.destroy());
      teardown = null;
    } finally {
      if (previous === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previous;
    }
  });

  test("16-colour overlays retain their structure and keycaps", async () => {
    const previous = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
    try {
      const setup = await mount(100, 32);
      await press(setup, "i");
      const frame = setup.captureCharFrame();
      expectFits(frame, 100, 32);
      expect(frame).toContain("Artifact details");
      expect(frame).toContain("rebuilds via");
      expect(frame).toContain("review removal");
      await act(async () => setup.renderer.destroy());
      teardown = null;
    } finally {
      if (previous === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = previous;
    }
  });
});
