import { afterEach, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ConfirmOverlay } from "./ConfirmOverlay.js";
import { darkTheme } from "./theme.js";

let teardown: (() => void) | null = null;
afterEach(async () => {
  await act(async () => {
    teardown?.();
    teardown = null;
  });
});

describe("confirm overlay width regressions", () => {
  test.each([60, 80, 100, 120])(
    "keeps target names plus hidden and blocked counts legible at %i columns",
    async (width) => {
      const setup = await testRender(
        <ConfirmOverlay
          tokens={darkTheme}
          selectedCount={5}
          selectedBytes={5120}
          dangerousCount={1}
          blockedCount={2}
          previewPaths={["app/node_modules", "app/dist", "app/target"]}
          onConfirm={() => {}}
          onCancel={() => {}}
          onToggleTrash={() => {}}
        />,
        { width, height: 36, exitOnCtrlC: false, exitSignals: [] },
      );
      teardown = () => setup.renderer.destroy();
      await act(async () => {
        await setup.renderOnce();
      });
      const frame = setup.captureCharFrame();
      expect(frame).toContain("app/node_modules");
      expect(frame).toContain("app/dist");
      expect(frame).toContain("app/target");
      expect(frame).toContain("…and 2 more");
      expect(frame).toContain("2 blocked items stay protected");
      expect(frame).toContain("y Delete");
    },
  );
});
