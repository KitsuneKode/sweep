/**
 * ADVERSARIAL REPRO — scratch diagnostic tests for the in-session apply
 * lifecycle. Each test encodes what the UI *should* do; a RED result is a
 * confirmed break. Same-drain bursts are two pressKey calls inside one act()
 * with no render/flush between — both keys dispatch against the same
 * committed React snapshot, exactly like coalesced stdin bytes.
 */
import { afterEach, describe, expect, test, spyOn } from "bun:test";
import type { ScanPlan } from "@kitsunekode/sweep-protocol";
import { testRender as nativeTestRender } from "@opentui/react/test-utils";
import { act, useState } from "react";
import { SweepApp, UiErrorBoundary, type SweepUiOutcome } from "./app.js";
import type { UiApplyRequest, UiApplyResult } from "./outcome.js";
import type { UiScanControl } from "./streaming.js";
import { requestUiApplyCancellation } from "./runtime.js";
import { UiOperationSession } from "./operation-session.js";
import { BoxRenderable } from "@opentui/core";

// Match production signal ownership: renderer teardown must follow an app
// outcome, not a key or process signal handled by the cancellation bridge.
const testRender: typeof nativeTestRender = (node, options) =>
  nativeTestRender(node, {
    exitOnCtrlC: false,
    exitSignals: [],
    ...options,
  });

function createPlan(): ScanPlan {
  return {
    protocolVersion: "1",
    targetDir: "/tmp/sweep-ui",
    selectionPolicy: { mode: "default", includeDangerous: false },
    candidates: [
      {
        id: "cand_safe",
        path: "/tmp/sweep-ui/node_modules",
        name: "node_modules",
        kind: "node_modules",
        estimatedBytes: 1024,
        isSymlink: false,
        entryType: "directory",
        riskTier: "safe",
        reasons: ["default-pattern"],
        selectedByDefault: true,
      },
      {
        id: "cand_caution",
        path: "/tmp/sweep-ui/dist",
        name: "dist",
        kind: "build",
        estimatedBytes: 4096,
        isSymlink: false,
        entryType: "directory",
        riskTier: "caution",
        reasons: ["build-output"],
        selectedByDefault: false,
      },
    ],
    summary: {
      candidateCount: 2,
      estimatedTotalBytes: 5120,
      scannedDirs: 3,
      exact: false,
      selectedCount: 1,
      riskCounts: { safe: 1, caution: 1, dangerous: 0, blocked: 0 },
    },
    selectedCandidateIds: ["cand_safe"],
    createdAt: new Date().toISOString(),
  };
}

let teardown: (() => void) | null = null;
afterEach(async () => {
  await act(async () => {
    teardown?.();
    teardown = null;
  });
});

interface ApplyCall extends Omit<UiApplyRequest, "engine"> {
  resolved?: boolean;
}

/**
 * Mounts the app with a controllable in-session apply channel. `applyCalls`
 * records every request; each call returns a promise the test resolves or
 * rejects when it wants the apply to finish.
 */
async function mountWithApply(
  onDone: (outcome: SweepUiOutcome) => void,
  applyPolicy?: UiScanControl["applyPolicy"],
  fixturePlan: ScanPlan = createPlan(),
  initialView?: "projects" | "folders",
  initiallyScanning = false,
) {
  const applyCalls: ApplyCall[] = [];
  const applyResolvers: ((result: UiApplyResult) => void)[] = [];
  const applyRejecters: ((error: unknown) => void)[] = [];
  let scanStarts = 0;
  let hooksRef: Parameters<UiScanControl["start"]>[0] | undefined;
  const control: UiScanControl = {
    ...(applyPolicy ? { applyPolicy } : {}),
    start: (hooks) => {
      scanStarts += 1;
      hooksRef = hooks;
      return Promise.resolve();
    },
    syncPatterns: () => {},
    setEngine: () => true,
    apply: (request) => {
      applyCalls.push(request);
      return new Promise<UiApplyResult>((resolve, reject) => {
        applyResolvers.push(resolve);
        applyRejecters.push(reject);
      });
    },
  };
  const operations = new UiOperationSession();
  let failView!: () => void;
  function CrashProbe() {
    const [failed, setFailed] = useState(false);
    failView = () => setFailed(true);
    if (failed) throw new Error("Injected view failure");
    return null;
  }
  let updatePolicy!: (policy: NonNullable<UiScanControl["applyPolicy"]>) => void;
  function ControlledApp() {
    const [scan, setScan] = useState(control);
    updatePolicy = (policy) => setScan({ ...control, applyPolicy: policy });
    return (
      <SweepApp
        init={{ startUnselected: false }}
        {...(initialView ? { initialView } : {})}
        plan={fixturePlan}
        scan={scan}
        {...(initiallyScanning ? { initiallyScanning: true } : {})}
        operations={operations}
        onDone={onDone}
      />
    );
  }
  const setup = await testRender(
    <UiErrorBoundary
      onError={(error) => {
        operations.viewFailed(error);
        void operations.close({ type: "abort" }).then(onDone);
      }}
    >
      <CrashProbe />
      <ControlledApp />
    </UiErrorBoundary>,
    {
      width: 120,
      height: 32,
      exitOnCtrlC: false,
    },
  );
  teardown = () => setup.renderer.destroy();
  await act(async () => {
    await setup.renderOnce();
  });
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await setup.renderOnce();
      });
    }
  };
  /** Open the single-row confirm for whatever row the cursor sits on, armed. */
  const openSingleConfirm = async () => {
    await act(async () => {
      setup.mockInput.pressKey("x");
      await setup.flush();
    });
    await settle();
  };
  return {
    setup,
    failView,
    updatePolicy,
    settle,
    openSingleConfirm,
    applyCalls,
    applyResolvers,
    applyRejecters,
    scanControl: {
      get starts() {
        return scanStarts;
      },
      get hooks() {
        return hooksRef;
      },
    },
  };
}

describe("adversarial: same-drain bursts on the confirm dialog", () => {
  test("elapsed time without a committed confirm never escalates a single row to the queue", async () => {
    const plan = createPlan();
    plan.selectedCandidateIds = plan.candidates.map((c) => c.id);
    const { setup, settle, applyCalls } = await mountWithApply(() => {}, undefined, plan);
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      await act(async () => {
        setup.mockInput.pressKey("x");
        now += 200; // Simulate a delayed frame; React has not committed the dialog.
        setup.mockInput.pressKey("y");
        expect(applyCalls).toHaveLength(0);
        await setup.flush();
      });
    } finally {
      clock.mockRestore();
    }
    await settle();
    expect(applyCalls).toHaveLength(0);
    await act(async () => setup.mockInput.pressKey("y"));
    await settle();
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_caution"]);
  });

  test("n then y in one drain must NOT apply the dismissed single row", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    await openSingleConfirm();
    expect(setup.captureCharFrame()).toContain("delete");

    await act(async () => {
      setup.mockInput.pressKey("n");
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();

    // The user dismissed. Nothing may apply, in-session or via exit-apply.
    expect(applyCalls.length).toBe(0);
    expect(outcomes).toEqual([]);
  });

  test("y then y in one drain starts exactly ONE apply", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();

    expect(applyCalls.length).toBe(1);
  });

  test("t then y in one drain must apply with the NEW trash mode, not the old", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();

    // t flips the dialog's mode chip to "move to trash"; y must honour it.
    await act(async () => {
      setup.mockInput.pressKey("t");
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();

    expect(applyCalls.length).toBe(1);
    expect(applyCalls[0]!.trash).toBe(true);
  });

  test("y then ctrl+C in one drain aborts the in-flight apply, it does not exit-abort", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      setup.mockInput.pressCtrlC();
      await setup.flush();
    });
    await settle();

    // Correct behaviour: the apply's AbortSignal fires (abortApply), the
    // session stays, no abort outcome is emitted.
    expect(applyCalls.length).toBe(1);
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
  });

  test("y then r in one drain must not start a rescan while an apply is in flight", async () => {
    const { setup, settle, openSingleConfirm, applyCalls, scanControl } = await mountWithApply(
      () => {},
    );
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      setup.mockInput.pressKey("r");
      await setup.flush();
    });
    await settle();

    expect(applyCalls.length).toBe(1);
    // A rescan while the engine is deleting the listed tree is undefined
    // territory - the apply gate must have won.
    expect(scanControl.starts).toBe(0);
  });

  test("y then i in one drain must not open inspect over an in-flight apply", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      setup.mockInput.pressKey("i");
      await setup.flush();
    });
    await settle();

    expect(applyCalls.length).toBe(1);
    // Inspect is a modal the keymap cannot dismiss while applying (esc hits
    // the applying early-return before the inspect branch) - if it opened,
    // the user is trapped behind it until the apply lands.
    expect(setup.captureCharFrame()).not.toContain("artifact detail");
  });
});

describe("adversarial: same-drain bursts on the queue confirm", () => {
  test("n then y in one drain must NOT apply the dismissed queue", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle } = await mountWithApply((o) => outcomes.push(o));
    await act(async () => {
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settle();
    expect(setup.captureCharFrame()).toContain("delete");

    await act(async () => {
      setup.mockInput.pressKey("n");
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();

    expect(outcomes).toEqual([]);
  });

  test("queue apply stays in session and Ctrl+C stops it in the same drain", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, applyCalls } = await mountWithApply((o) => outcomes.push(o));
    await act(async () => {
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settle();

    await act(async () => {
      setup.mockInput.pressKey("y");
      setup.mockInput.pressCtrlC();
      await setup.flush();
    });
    await settle();

    expect(outcomes).toEqual([]);
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(setup.captureCharFrame()).toContain("Stopping");
  });
});

describe("adversarial: committed applying state", () => {
  test("shrinking confirmation cannot authorize deletion until its review is readable again", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();
    await act(async () => {
      setup.resize(30, 8);
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(0);
    await act(async () => {
      setup.resize(120, 32);
      await setup.flush();
    });
    await settle();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_caution"]);
  });
  test("single-item confirmation stays compact instead of filling the terminal", async () => {
    const { setup, openSingleConfirm } = await mountWithApply(() => {});
    await openSingleConfirm();
    const pending = [...setup.renderer.root.getChildren()];
    let height = 0;
    while (pending.length) {
      const node = pending.pop()!;
      if (node instanceof BoxRenderable && node.title?.trim() === "Delete 1 item")
        height = node.height;
      pending.push(...node.getChildren());
    }
    expect(height).toBeGreaterThan(0);
    expect(height).toBeLessThanOrEqual(18);
  });

  test("long-path review keeps confirmation controls visible and permits keyboard scrolling", async () => {
    const fixture = createPlan();
    fixture.candidates[0]!.path = `/tmp/sweep-ui/${"long-component/".repeat(70)}tail-marker/node_modules`;
    fixture.candidates = [fixture.candidates[0]!];
    const { setup, settle, openSingleConfirm } = await mountWithApply(() => {}, undefined, fixture);
    await openSingleConfirm();
    expect(setup.captureCharFrame()).toContain(" y Delete ");
    expect(setup.captureCharFrame()).toContain(" n / Esc Cancel ");
    await act(async () => {
      for (let i = 0; i < 5; i++) setup.mockInput.pressKey("\x1b[6~");
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("tail-marker");
    expect(setup.captureCharFrame()).toContain(" y Delete ");
    expect(setup.captureCharFrame()).toContain(" n / Esc Cancel ");
  });

  test("confirmation owns the reviewed paths and metadata instead of live caller objects", async () => {
    const fixture = createPlan();
    const { setup, settle, applyCalls } = await mountWithApply(() => {}, undefined, fixture);
    await act(async () => {
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    fixture.candidates[0]!.path = "/tmp/sweep-ui/unreviewed/target";
    fixture.candidates[0]!.reasons.push("changed-after-review");
    fixture.selectionPolicy.mode = "all";
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_safe"]);
    expect(applyCalls[0]!.plan.candidates).toHaveLength(1);
    expect(applyCalls[0]!.plan.candidates[0]!.path).toBe("/tmp/sweep-ui/node_modules");
    expect(applyCalls[0]!.plan.candidates[0]!.reasons).toEqual(["default-pattern"]);
    expect(applyCalls[0]!.plan.selectionPolicy.mode).toBe("default");
  });

  test("mouse review and confirmation apply only the queue and ignore right-clicks", async () => {
    const { setup, settle, applyCalls } = await mountWithApply(() => {});
    const clickLabel = async (label: string, button: 0 | 2 = 0) => {
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes(label));
      expect(y).toBeGreaterThanOrEqual(0);
      const x = lines[y]!.indexOf(label) + 2;
      await act(async () => {
        await setup.mockMouse.click(x, y, button);
        await setup.flush();
      });
      await settle();
    };
    await clickLabel("Review queue");
    expect(setup.captureCharFrame()).toContain("Permanently delete 1 item");
    expect(applyCalls).toHaveLength(0);
    await clickLabel("y Delete", 2);
    expect(applyCalls).toHaveLength(0);
    await clickLabel("y Delete");
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_safe"]);
    expect(applyCalls[0]!.plan.candidates).toHaveLength(1);
  });
  test("once applying commits, every mutating key is ignored until the apply lands", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls.length).toBe(1);

    for (const key of ["down", "x", "enter", "a", "t", "i", "r", "q"]) {
      await act(async () => {
        if (key === "down") setup.mockInput.pressArrow("down");
        else if (key === "enter") setup.mockInput.pressKey("\x1b[13;5u");
        else setup.mockInput.pressKey(key);
        await setup.flush();
      });
    }
    await settle();

    expect(applyCalls.length).toBe(1);
    expect(outcomes).toEqual([]);
    expect(setup.captureCharFrame()).toContain("applying");
    expect(setup.captureCharFrame()).not.toContain("artifact detail");
  });

  test("in-flight apply shows elapsed time and backend completion counts", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("0 / 1 removals completed");
    expect(setup.captureCharFrame()).toContain("counting targets");
    await act(async () => {
      applyCalls[0]!.onProgress?.({
        stage: "applying",
        selectedCount: 1,
        deletedCount: 0,
        estimatedBytesFreed: 0,
        elapsedMs: 2000,
        removedEntries: 1234,
        activePath: "/tmp/sweep-ui/node_modules",
      });
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("1,234 entries removed inside this item");
    expect(setup.captureCharFrame()).toContain("0% of items");
    await act(async () => {
      applyCalls[0]!.onProgress?.({
        stage: "applying",
        selectedCount: 1,
        deletedCount: 1,
        estimatedBytesFreed: 1024,
        elapsedMs: 4300,
        activePath: "/tmp/sweep-ui/node_modules",
      });
      await setup.renderOnce();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("1 / 1 removals completed");
    expect(setup.captureCharFrame()).toContain("4.3s");
    expect(setup.captureCharFrame()).toContain("99% of items");
    expect(setup.captureCharFrame()).toContain("report pending");
  });

  test("preparation has its own percentage and stopping stays responsive", async () => {
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply(() => {});
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    await act(async () => {
      applyCalls[0]!.onProgress?.({
        stage: "preparing",
        selectedCount: 1,
        deletedCount: 0,
        estimatedBytesFreed: 0,
        elapsedMs: 2500,
        preparationPhase: "sizing",
        preparedCount: 1,
        preparingCount: 2,
      });
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("Size check · 50%");
    await act(async () => {
      setup.mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 35));
      await setup.flush();
    });
    await settle();
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(setup.captureCharFrame()).toContain("Stopping");
  });

  test("terminal signals request cancellation without closing an active apply", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    expect(requestUiApplyCancellation()).toBe(false);
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    await act(async () => {
      expect(requestUiApplyCancellation()).toBe(true);
    });
    await settle();
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
    expect(setup.captureCharFrame()).toContain("Stopping");
  });

  test("terminal close waits for the interrupted report before ending the session", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
      (outcome) => outcomes.push(outcome),
    );
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    await act(async () => {
      expect(requestUiApplyCancellation(true)).toBe(true);
    });
    await settle();
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
    const id = applyCalls[0]!.plan.selectedCandidateIds[0]!;
    await act(async () => {
      applyResolvers[0]!({
        report: {
          protocolVersion: "1",
          targetDir: "/tmp/sweep-ui",
          selectedCandidateIds: [id],
          deletedCount: 0,
          failedCount: 0,
          totalBytesFreed: 0,
          failedPaths: [],
          interrupted: true,
          outcomes: [{ candidateId: id, status: "unattempted" }],
        },
        interrupted: true,
      });
      await setup.flush();
    });
    await settle();
    expect(outcomes).toEqual([
      {
        type: "done",
        deletedCount: 0,
        movedCount: 0,
        failedCount: 0,
        unattemptedCount: 1,
        interrupted: true,
        unknownOutcome: false,
      },
    ]);
  });

  test("clicking stop requests cancellation without dismissing the apply", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    const lines = setup.captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("click to stop"));
    expect(y).toBeGreaterThanOrEqual(0);
    const x = lines[y]!.indexOf("Esc / Ctrl+C");
    expect(x).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await setup.mockMouse.click(x, y);
      await setup.flush();
    });
    await settle();
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
    expect(setup.captureCharFrame()).toContain("Stopping");
  });

  test("missing final report blocks destructive retries until a rescan", async () => {
    const { setup, settle, openSingleConfirm, applyRejecters, applyCalls } = await mountWithApply(
      () => {},
    );
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    await act(async () => {
      applyRejecters[0]!(new Error("engine pipe closed"));
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("INCOMPLETE");
    await act(async () => {
      setup.mockInput.pressKey("x");
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(1);
    expect(setup.captureCharFrame()).not.toContain("confirm");
  });

  test("ctrl+C while applying aborts the signal and keeps the session alive", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, applyCalls } = await mountWithApply((o) =>
      outcomes.push(o),
    );
    await openSingleConfirm();

    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    await act(async () => {
      setup.mockInput.pressCtrlC();
      await setup.flush();
    });
    await settle();

    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
  });
});

describe("adversarial: apply resolution state surgery", () => {
  test("reviewed global queue preserves the browsed folder and never includes its unselected item", async () => {
    const plan = createPlan();
    plan.candidates[0]!.path = "/tmp/sweep-ui/one/node_modules";
    plan.candidates[1]!.path = "/tmp/sweep-ui/two/dist";
    const { setup, settle, applyCalls, applyResolvers } = await mountWithApply(
      () => {},
      undefined,
      plan,
    );
    const lines = setup.captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("two/") && line.indexOf("two/") < 38);
    expect(y).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await setup.mockMouse.click(lines[y]!.indexOf("two/") + 1, y);
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("Viewing: two");
    await act(async () => {
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("1 queued item is outside the current view");
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_safe"]);
    expect(applyCalls[0]!.plan.candidates.map((item) => item.path)).toEqual([
      "/tmp/sweep-ui/one/node_modules",
    ]);
    await act(async () => {
      applyResolvers[0]!({
        report: {
          protocolVersion: "1",
          targetDir: plan.targetDir,
          selectedCandidateIds: ["cand_safe"],
          deletedCount: 1,
          failedCount: 0,
          totalBytesFreed: 1024,
          failedPaths: [],
          outcomes: [{ candidateId: "cand_safe", status: "deleted" }],
        },
        interrupted: false,
      });
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("Viewing: two");
    expect(setup.captureCharFrame()).toContain("dist");
    expect(setup.captureCharFrame()).toContain("1 found");
  });
  test("successive link removals with the same name use different candidate ids", async () => {
    const plan = createPlan();
    plan.candidates = ["first", "second"].map((group) => ({
      ...plan.candidates[0]!,
      id: `cand_${group}`,
      path: `/tmp/sweep-ui/${group}/target`,
      name: "target",
      kind: "target" as const,
      entryType: "symlink" as const,
      isSymlink: true,
      riskTier: "caution" as const,
      estimatedBytes: 78,
    }));
    plan.selectedCandidateIds = plan.candidates.map((candidate) => candidate.id);
    const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
      () => {},
      undefined,
      plan,
    );
    const completed = new Set<string>();
    for (let attempt = 0; attempt < 2; attempt++) {
      await openSingleConfirm();
      expect(setup.captureCharFrame()).toContain("symbolic link");
      await act(async () => {
        setup.mockInput.pressKey("y");
        await setup.flush();
      });
      await settle();
      expect(applyCalls).toHaveLength(attempt + 1);
      const request = applyCalls[attempt]!.plan;
      expect(request.selectedCandidateIds).toHaveLength(1);
      const id = request.selectedCandidateIds[0]!;
      expect(completed.has(id)).toBe(false);
      completed.add(id);
      const candidate = request.candidates.find((entry) => entry.id === id)!;
      await act(async () => {
        applyResolvers[attempt]!({
          report: {
            protocolVersion: "1",
            targetDir: plan.targetDir,
            selectedCandidateIds: [id],
            deletedCount: 1,
            failedCount: 0,
            totalBytesFreed: 78,
            failedPaths: [],
            outcomes: [{ candidateId: id, status: "deleted" }],
          },
          interrupted: false,
        });
        await setup.flush();
      });
      await settle();
      const frame = setup.captureCharFrame();
      expect(frame).toContain(`${1 - attempt} found`);
      // Zero counts are left out of the notice; the removed path is named.
      if (1 - attempt > 0) expect(frame).toContain(`${1 - attempt} still queued`);
      else expect(frame).not.toContain("still queued");
      expect(frame).toContain(`removed ${candidate.path.replace(`${plan.targetDir}/`, "")}`);
    }
    expect(completed).toEqual(new Set(plan.selectedCandidateIds));
  });

  test("resolved apply removes the row, clears the modal, restores input", async () => {
    const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
      () => {},
    );
    await openSingleConfirm();
    expect(setup.captureCharFrame()).toMatch(/Only \S+/);
    expect(setup.captureCharFrame()).toContain("1 other queued item stays queued");
    await act(async () => {
      setup.mockInput.pressKey("\x1b[13;5u");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(0);
    expect(setup.captureCharFrame()).toContain("Press y to confirm");
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();

    const appliedId = applyCalls[0]!.plan.selectedCandidateIds[0]!;
    await act(async () => {
      applyResolvers[0]!({
        report: {
          protocolVersion: "1",
          targetDir: "/tmp/sweep-ui",
          selectedCandidateIds: [appliedId],
          deletedCount: 1,
          failedCount: 0,
          totalBytesFreed: 1024,
          failedPaths: [],
          outcomes: [{ candidateId: appliedId, status: "deleted" }],
        },
        interrupted: false,
      });
      await setup.flush();
    });
    await settle();

    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Removing");
    // The applied row is gone from the list (its name survives only inside
    // the "removed X" notice); the summary recomputed to one candidate.
    expect(frame).toContain("1 found");
    expect(frame).toContain("✓ removed");
    expect(frame).toContain("1 still queued");
    // Input works again: a second single apply can be requested.
    await act(async () => {
      setup.mockInput.pressKey("x");
      await setup.flush();
    });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settle();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls.length).toBe(2);
  });
});

test("known pre-delete refusal preserves the complete scan and queued selection", async () => {
  const { setup, settle, openSingleConfirm, applyRejecters, applyCalls } = await mountWithApply(
    () => {},
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  await act(async () => {
    applyRejecters[0]!(
      Object.assign(new Error("Selection exceeds 10 GiB limit; use --force-large --yes."), {
        applyOutcome: "not_started",
        refusalCode: "size_limit_exceeded",
      }),
    );
    await setup.flush();
  });
  await settle();
  const frame = setup.captureCharFrame();
  expect(frame).not.toContain("INCOMPLETE");
  expect(frame).toContain("1 queued");
  expect(frame).toContain("Nothing removed");
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(2);
});

test("unknown tracked-status refusal in TUI preserves scan, queue, and clear notice", async () => {
  const unknownPlan: ScanPlan = {
    protocolVersion: "1",
    targetDir: "/tmp/sweep-ui-unknown",
    selectionPolicy: { mode: "default", includeDangerous: false },
    candidates: [
      {
        id: "cand_unknown",
        path: "/tmp/sweep-ui-unknown/node_modules",
        name: "node_modules",
        kind: "node_modules",
        estimatedBytes: 2048,
        isSymlink: false,
        entryType: "directory",
        riskTier: "dangerous",
        reasons: ["default-pattern", "tracked-status-unknown"],
        selectedByDefault: false,
      },
    ],
    summary: {
      candidateCount: 1,
      estimatedTotalBytes: 2048,
      scannedDirs: 2,
      exact: false,
      selectedCount: 0,
      riskCounts: { safe: 0, caution: 0, dangerous: 1, blocked: 0 },
    },
    selectedCandidateIds: [],
    createdAt: new Date().toISOString(),
  };
  const outcomes: SweepUiOutcome[] = [];
  const { setup, settle, applyCalls, applyRejecters } = await mountWithApply(
    (outcome) => outcomes.push(outcome),
    undefined,
    unknownPlan,
    "folders",
  );
  await act(async () => {
    setup.mockInput.pressKey("x");
    await setup.flush();
  });
  await settle();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(1);
  expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_unknown"]);
  await act(async () => {
    applyRejecters[0]!(
      Object.assign(
        new Error(
          "1 queued item(s) could not be checked for git-tracked files (e.g. /tmp/sweep-ui-unknown/node_modules). Sweep refuses to remove repository items whose tracked status is unknown; nothing was removed.",
        ),
        {
          name: "ApplyRefusedError",
          applyOutcome: "not_started",
          refusalCode: "tracked_status_unknown",
        },
      ),
    );
    await setup.flush();
  });
  await settle();
  const frame = setup.captureCharFrame();
  expect(frame).not.toContain("INCOMPLETE");
  expect(frame).toContain("Nothing removed");
  expect(frame).toContain("could not be checked for git-tracked files");
  expect(outcomes).toHaveLength(0);
});

test("confirmation exposes the ceiling and explicit override instructions", async () => {
  const { setup, openSingleConfirm } = await mountWithApply(() => {}, {
    maxSizeGB: 0,
    forceLarge: false,
  });
  await openSingleConfirm();
  const frame = setup.captureCharFrame();
  expect(frame).toContain("Size ceiling: 0 GiB");
  expect(frame).toContain("Override size ceiling");
  expect(frame).toContain("Over the limit");
});

test("size-ceiling override is explicit, captured in a burst and reset for the next review", async () => {
  const { setup, settle, openSingleConfirm, applyCalls, applyRejecters } = await mountWithApply(
    () => {},
    {
      maxSizeGB: 0.000001,
      forceLarge: false,
    },
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("f");
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(1);
  expect(applyCalls[0]!.overrideSizeLimit).toBe(true);
  expect(applyCalls[0]!.plan.selectedCandidateIds).toEqual(["cand_caution"]);
  await act(async () => {
    applyRejecters[0]!(
      Object.assign(new Error("Another apply holds the lock"), {
        applyOutcome: "not_started",
        refusalCode: "apply_busy",
      }),
    );
    await setup.flush();
  });
  await settle();
  await openSingleConfirm();
  expect(setup.captureCharFrame()).toContain("Override size ceiling");
  expect(setup.captureCharFrame()).not.toContain("overridden for this review");
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(2);
  expect(applyCalls[1]!.overrideSizeLimit).toBeUndefined();
});

test("uncapped confirmation remains explicit without inventing an over-limit refusal", async () => {
  const { setup, openSingleConfirm } = await mountWithApply(() => {}, {
    maxSizeGB: null,
    forceLarge: false,
  });
  await openSingleConfirm();
  const frame = setup.captureCharFrame();
  expect(frame).not.toContain("Override size ceiling");
  expect(frame).not.toContain("Over the limit");
  expect(frame).toContain("Permanently delete");
});

test("pausing activity during apply keeps its scope and leaves cancellation responsive", async () => {
  const outcomes: SweepUiOutcome[] = [];
  const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
    (outcome) => outcomes.push(outcome),
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(1);
  const request = applyCalls[0]!;
  const ids = [...request.plan.selectedCandidateIds];
  await act(async () => {
    setup.mockInput.pressKey("m");
    setup.mockInput.pressKey("m");
    await setup.flush();
  });
  await settle();
  expect(applyCalls).toHaveLength(1);
  expect(request.plan.selectedCandidateIds).toEqual(ids);
  expect(request.signal.aborted).toBe(false);
  expect(outcomes).toEqual([]);
  await act(async () => {
    setup.mockInput.pressKey("m");
    setup.mockInput.pressCtrlC();
    await setup.flush();
  });
  await settle();
  expect(request.signal.aborted).toBe(true);
  expect(outcomes).toEqual([]);
  await act(async () => {
    applyResolvers[0]!({
      interrupted: true,
      report: {
        protocolVersion: "1",
        targetDir: request.plan.targetDir,
        selectedCandidateIds: ids,
        deletedCount: 0,
        failedCount: 0,
        totalBytesFreed: 0,
        failedPaths: [],
        outcomes: ids.map((candidateId) => ({ candidateId, status: "unattempted" as const })),
      },
    });
    await setup.flush();
  });
  await settle();
  expect(setup.captureCharFrame()).toContain("1 not attempted");
  expect(applyCalls).toHaveLength(1);
});

test("quitting after a trusted apply reports the session result rather than abort", async () => {
  const outcomes: SweepUiOutcome[] = [];
  const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
    (o) => outcomes.push(o),
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  const id = applyCalls[0]!.plan.selectedCandidateIds[0]!;
  await act(async () => {
    applyResolvers[0]!({
      report: {
        protocolVersion: "1",
        targetDir: "/tmp/sweep-ui",
        selectedCandidateIds: [id],
        deletedCount: 1,
        failedCount: 0,
        totalBytesFreed: 1024,
        failedPaths: [],
        outcomes: [{ candidateId: id, status: "deleted" }],
      },
      interrupted: false,
    });
    await setup.flush();
  });
  await settle();
  await act(async () => {
    setup.mockInput.pressKey("q");
    await setup.flush();
  });
  await settle();
  expect(outcomes).toEqual([
    {
      type: "done",
      deletedCount: 1,
      movedCount: 0,
      failedCount: 0,
      unattemptedCount: 0,
      interrupted: false,
      unknownOutcome: false,
    },
  ]);
});

test("terminal close while idle preserves completed session results", async () => {
  const outcomes: SweepUiOutcome[] = [];
  const { setup, settle, openSingleConfirm, applyCalls, applyResolvers } = await mountWithApply(
    (outcome) => outcomes.push(outcome),
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  const id = applyCalls[0]!.plan.selectedCandidateIds[0]!;
  await act(async () => {
    applyResolvers[0]!({
      report: {
        protocolVersion: "1",
        targetDir: "/tmp/sweep-ui",
        selectedCandidateIds: [id],
        deletedCount: 1,
        failedCount: 0,
        totalBytesFreed: 1024,
        failedPaths: [],
        outcomes: [{ candidateId: id, status: "deleted" }],
      },
      interrupted: false,
    });
    await setup.flush();
  });
  await settle();
  await act(async () => {
    expect(requestUiApplyCancellation(true)).toBe(true);
  });
  expect(outcomes[0]).toMatchObject({ type: "done", deletedCount: 1, unknownOutcome: false });
});

test("quitting after a lost apply report retains the unknown outcome", async () => {
  const outcomes: SweepUiOutcome[] = [];
  const { setup, settle, openSingleConfirm, applyRejecters } = await mountWithApply((o) =>
    outcomes.push(o),
  );
  await openSingleConfirm();
  await act(async () => {
    setup.mockInput.pressKey("y");
    await setup.flush();
  });
  await settle();
  await act(async () => {
    applyRejecters[0]!(new Error("lost report"));
    await setup.flush();
  });
  await settle();
  await act(async () => {
    setup.mockInput.pressKey("q");
    await setup.flush();
  });
  await settle();
  expect(outcomes[0]).toMatchObject({ type: "done", deletedCount: 0, unknownOutcome: true });
});

describe("apply receipts survive rendering failures", () => {
  test("a failed view cancels and drains the active apply without losing its receipt", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, failView, applyCalls, applyResolvers } =
      await mountWithApply((outcome) => outcomes.push(outcome));
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    expect(applyCalls).toHaveLength(1);
    await act(async () => {
      failView();
    });
    await settle();
    expect(applyCalls[0]!.signal.aborted).toBe(true);
    expect(outcomes).toEqual([]);
    const request = applyCalls[0]!;
    await act(async () => {
      applyResolvers[0]!({
        interrupted: true,
        report: {
          protocolVersion: "1",
          targetDir: request.plan.targetDir,
          selectedCandidateIds: request.plan.selectedCandidateIds,
          deletedCount: 1,
          failedCount: 0,
          totalBytesFreed: 1024,
          failedPaths: [],
          outcomes: [{ candidateId: request.plan.selectedCandidateIds[0]!, status: "deleted" }],
        },
      });
    });
    await settle();
    expect(outcomes).toEqual([
      {
        type: "done",
        deletedCount: 1,
        movedCount: 0,
        failedCount: 0,
        unattemptedCount: 0,
        interrupted: true,
        unknownOutcome: false,
        viewError: "Injected view failure",
      },
    ]);
  });

  test("a view failure after a completed apply preserves known outcomes", async () => {
    const outcomes: SweepUiOutcome[] = [];
    const { setup, settle, openSingleConfirm, failView, applyCalls, applyResolvers } =
      await mountWithApply((outcome) => outcomes.push(outcome));
    await openSingleConfirm();
    await act(async () => {
      setup.mockInput.pressKey("y");
      await setup.flush();
    });
    await settle();
    const request = applyCalls[0]!;
    await act(async () => {
      applyResolvers[0]!({
        interrupted: false,
        report: {
          protocolVersion: "1",
          targetDir: request.plan.targetDir,
          selectedCandidateIds: request.plan.selectedCandidateIds,
          deletedCount: 1,
          failedCount: 0,
          totalBytesFreed: 1024,
          failedPaths: [],
          outcomes: [{ candidateId: request.plan.selectedCandidateIds[0]!, status: "deleted" }],
        },
      });
    });
    await settle();
    await act(async () => {
      failView();
    });
    await settle();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      type: "done",
      deletedCount: 1,
      unknownOutcome: false,
      interrupted: false,
      viewError: "Injected view failure",
    });
  });
});

describe("reviewed apply epoch invalidation", () => {
  const completeInitialScan = async (
    scanControl: { hooks?: Parameters<UiScanControl["start"]>[0] | undefined },
    fixture: ScanPlan,
    settle: () => Promise<void>,
  ) => {
    await act(async () => {
      scanControl.hooks?.onDone({ scannedDirs: 3, skippedDirs: 0, plan: fixture });
    });
    await settle();
  };

  test("a policy-only update invalidates an open confirmation before the next key", async () => {
    const { setup, settle, openSingleConfirm, updatePolicy, applyCalls } = await mountWithApply(
      () => {},
      { maxSizeGB: 5, forceLarge: false },
    );
    await openSingleConfirm();
    expect(setup.captureCharFrame()).toContain("Delete 1 item");
    await act(async () => updatePolicy({ maxSizeGB: 6, forceLarge: false }));
    await settle();
    expect(setup.captureCharFrame()).not.toContain("Delete 1 item");
    expect(setup.captureCharFrame()).toContain("review the queue again");
    expect(applyCalls).toHaveLength(0);
  });

  test("a live queue mutation after review revokes the queued confirmation", async () => {
    const fixture = createPlan();
    const { setup, settle, scanControl, applyCalls } = await mountWithApply(
      () => {},
      undefined,
      fixture,
      undefined,
      true,
    );
    await completeInitialScan(scanControl, fixture, settle);

    await act(async () => {
      setup.mockInput.pressKey("[13;5u");
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("Delete 1 item");

    await act(async () => {
      scanControl.hooks?.onBatch([
        {
          id: "late_cache",
          path: "/tmp/sweep-ui/.cache",
          name: ".cache",
          kind: "custom",
          estimatedBytes: 2048,
          isSymlink: false,
          entryType: "directory",
          riskTier: "safe",
          reasons: ["late-scan-row"],
          selectedByDefault: true,
        },
      ]);
    });
    await settle();

    expect(applyCalls).toHaveLength(0);
    expect(setup.captureCharFrame()).toContain("review the queue again");
    expect(setup.captureCharFrame()).not.toContain("Delete 1 item");
  });

  test("a candidate identity replacement after review revokes the single-item confirmation", async () => {
    const fixture = createPlan();
    const { setup, settle, scanControl, applyCalls } = await mountWithApply(
      () => {},
      undefined,
      fixture,
      undefined,
      true,
    );
    await completeInitialScan(scanControl, fixture, settle);

    await act(async () => {
      setup.mockInput.pressKey("x");
      await setup.flush();
    });
    await settle();

    await act(async () => {
      scanControl.hooks?.onBatch([
        {
          ...fixture.candidates[0]!,
          path: "/tmp/sweep-ui/replaced-node_modules",
          estimatedBytes: 999_999,
        },
      ]);
    });
    await settle();

    expect(applyCalls).toHaveLength(0);
    expect(setup.captureCharFrame()).toContain("review the queue again");
    expect(setup.captureCharFrame()).not.toContain("Delete 1 item");
  });
});

describe("a failed removal follows through", () => {
  test("the reason stays on the item's row after the notice is gone", async () => {
    const { setup, settle, applyCalls, applyResolvers } = await mountWithApply(
      () => {},
      undefined,
      createPlan(),
      "projects",
    );
    const press = async (key: string) => {
      await act(async () => {
        if (key === "enter") setup.mockInput.pressEnter();
        else setup.mockInput.pressKey(key);
        await setup.flush();
      });
      await settle();
    };
    await press("a");
    await press("c");
    await press("y");
    expect(applyCalls).toHaveLength(1);
    const ids = applyCalls[0]!.plan.selectedCandidateIds;
    const failedCandidate = applyCalls[0]!.plan.candidates.find((c) => c.id === ids[0])!;
    await act(async () => {
      applyResolvers[0]!({
        report: {
          protocolVersion: "1",
          targetDir: "/tmp/sweep-ui",
          selectedCandidateIds: ids,
          deletedCount: ids.length - 1,
          failedCount: 1,
          totalBytesFreed: 0,
          failedPaths: [{ path: failedCandidate.path, error: "EACCES: permission denied" }],
          outcomes: ids.map((candidateId, index) => ({
            candidateId,
            status: index === 0 ? "failed" : "deleted",
          })),
        },
        interrupted: false,
      } as UiApplyResult);
      await setup.flush();
    });
    await settle();
    expect(setup.captureCharFrame()).toContain("1 failed: EACCES");
    await press("enter");
    expect(setup.captureCharFrame()).toContain("✗ EACCES: permission denied");
  });
});
