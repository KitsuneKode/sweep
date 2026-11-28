import { afterEach, describe, expect, test } from "bun:test";
import type { ScanCandidate } from "@kitsunekode/sweep-protocol";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { rgbToAnsi16 } from "./ansi-color-depth.js";
import { buildProjectRows, buildProjects } from "./projects.js";
import { ProjectsView } from "./ProjectsView.js";
import { darkTheme, lightAnsi16Theme } from "./theme.js";

let teardown: (() => void) | undefined;
afterEach(async () => {
  await act(async () => teardown?.());
  teardown = undefined;
});

const now = Date.parse("2026-11-28T12:00:00Z");
const mib = 1024 * 1024;

function candidate(
  overrides: Partial<ScanCandidate> & Pick<ScanCandidate, "id" | "path" | "name">,
): ScanCandidate {
  return {
    kind: "custom",
    entryType: "directory",
    isSymlink: false,
    estimatedBytes: 10 * mib,
    riskTier: "safe",
    reasons: ["default-pattern"],
    selectedByDefault: false,
    projectActiveMs: now - 40 * 86_400_000,
    ...overrides,
  } as ScanCandidate;
}

async function renderProjects(
  candidates: ScanCandidate[],
  options: { width?: number; height?: number; filter?: string } = {},
) {
  const width = options.width ?? 120;
  const height = options.height ?? 32;
  const projects = buildProjects(candidates, new Set(), "/tmp/projects", now);
  const rows = options.filter ? [] : buildProjectRows(projects, new Set());
  const setup = await testRender(
    <ProjectsView
      tokens={darkTheme}
      width={width}
      height={height}
      target="/tmp/projects"
      rows={rows}
      cursor={0}
      now={now}
      scanning={false}
      sizedLabel=""
      reclaimableBytes={projects.reduce((sum, p) => sum + p.queueableBytes, 0)}
      idleBytes={32 * mib}
      projectCount={projects.length}
      selectedBytes={0}
      selectedCount={0}
      selectedIds={new Set()}
      diskFree={null}
      filter={options.filter ?? ""}
      searchFocused={Boolean(options.filter)}
      footer={<text content="" />}
      onFilterInput={() => {}}
      onFilterSubmit={() => {}}
      onRowPress={() => {}}
      onCursorDelta={() => {}}
    />,
    { width, height },
  );
  teardown = setup.renderer.destroy.bind(setup.renderer);
  await act(async () => setup.renderOnce());
  return setup.captureCharFrame();
}

describe("Direction C+ projects edge polish", () => {
  test("a zero-match search hides the unfiltered idle-queue suggestion and names the query", async () => {
    const frame = await renderProjects(
      [
        candidate({
          id: "safe",
          path: "/tmp/projects/app/node_modules",
          name: "node_modules",
          kind: "node_modules",
          projectRoot: "/tmp/projects/app",
        }),
      ],
      { filter: "zzqq", width: 100, height: 32 },
    );
    expect(frame).toContain('No projects match "zzqq"');
    expect(frame).toContain("esc clears the search");
    expect(frame).not.toContain("queue idle");
    expect(frame).not.toContain("32.0 MiB safe in projects idle");
  });

  test("risk badges switch to complete compact glyph-count form at narrow widths", async () => {
    const frame = await renderProjects(
      [
        candidate({
          id: "danger",
          path: "/tmp/projects/dangerous-app/dist",
          name: "dist",
          riskTier: "dangerous",
          projectRoot: "/tmp/projects/dangerous-app",
        }),
        candidate({
          id: "caution",
          path: "/tmp/projects/caution-app/.next",
          name: ".next",
          kind: ".next",
          riskTier: "caution",
          projectRoot: "/tmp/projects/caution-app",
        }),
      ],
      { width: 60, height: 20 },
    );
    expect(frame).toContain("✗1");
    expect(frame).toContain("!1");
    expect(frame).not.toContain("✗ 1 d");
    expect(frame).not.toContain("! 1 c");
  });

  test("wide terminals keep project names, worktree states and artifact kinds whole", async () => {
    const longRoot = "/tmp/projects/core-api-merged-worktree";
    for (const width of [120, 200] as const) {
      const frame = await renderProjects(
        [
          candidate({
            id: "safe",
            path: `${longRoot}/node_modules`,
            name: "node_modules",
            kind: "node_modules",
            projectRoot: longRoot,
          }),
          candidate({
            id: "worktree",
            path: "/tmp/projects/.worktrees/wt-merged-billing/node_modules",
            name: "node_modules",
            kind: "node_modules",
            projectRoot: "/tmp/projects/.worktrees/wt-merged-billing",
            worktreeOf: "/tmp/projects/core-api",
            worktreeState: "merged",
            projectActiveMs: now - 2 * 86_400_000,
          }),
          candidate({
            id: "danger",
            path: "/tmp/projects/other/dist",
            name: "dist",
            riskTier: "dangerous",
            projectRoot: "/tmp/projects/other",
          }),
        ],
        { width, height: width === 200 ? 60 : 34 },
      );
      expect(frame).toContain("core-api-merged-worktree");
      expect(frame).toContain("core-api · merged");
      expect(frame).toContain("node_modules");
      expect(frame).not.toContain("core…ree");
      expect(frame).not.toContain("core…ged");
      expect(frame).not.toContain("node_mo…");
    }
  });

  test("artifact kinds drop as whole metadata rather than clipping a kind mid-word", async () => {
    for (const width of [100, 120] as const) {
      const frame = await renderProjects(
        [
          candidate({
            id: "worktree",
            path: "/tmp/projects/.worktrees/wt-orphaned-experiment/node_modules",
            name: "node_modules",
            kind: "node_modules",
            projectRoot: "/tmp/projects/.worktrees/wt-orphaned-experiment",
            worktreeOf: "/tmp/projects/core-api",
            worktreeState: "upstream_gone",
          }),
        ],
        { width, height: width === 120 ? 34 : 32 },
      );
      expect(frame).toContain("branch missing");
      expect(frame).not.toContain("branch gone");
      expect(frame).not.toContain("node_mo…");
    }
  });

  test("16-colour light cost hues quantize to separate cyan and magenta, never accent blue", () => {
    const parse = (hex: string): [number, number, number] => [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
    ];
    expect(rgbToAnsi16(...parse(lightAnsi16Theme.costCache))).toBe(6);
    expect(rgbToAnsi16(...parse(lightAnsi16Theme.costInstall))).toBe(5);
    expect(rgbToAnsi16(...parse(lightAnsi16Theme.accent))).toBe(4);
  });
});
