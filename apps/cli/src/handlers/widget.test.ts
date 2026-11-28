import { describe, expect, test } from "bun:test";
import {
  boundedTerminalText,
  createWidgetScanCancellation,
  widgetDeadlineExceeded,
} from "./widget.js";

describe("widget output bounds and deadline handling", () => {
  test("bounds currentDir after terminal escaping while keeping ordinary paths intact", () => {
    expect(boundedTerminalText("demo/node_modules")).toBe("demo/node_modules");

    const raw = Array.from({ length: 5 }, () => "\n".repeat(220)).join("/");
    const bounded = boundedTerminalText(raw);
    expect(bounded).not.toContain("\n");
    expect(bounded).toContain("\\x0a");
    expect(bounded.length).toBe(4096);
  });

  test("deadline handling uses wall-clock elapsed time as well as the abort timer", () => {
    expect(widgetDeadlineExceeded(100, 45_000, false, 100 + 44_999)).toBe(false);
    expect(widgetDeadlineExceeded(100, 45_000, false, 100 + 45_000)).toBe(true);
    expect(widgetDeadlineExceeded(100, 45_000, true, 100)).toBe(true);
  });
});

test("signal cancellation clears the deadline timer so the first cause wins", async () => {
  const cancellation = createWidgetScanCancellation(20);
  try {
    cancellation.cancelFromSignal();
    expect(cancellation.signalCancelled).toBe(true);
    expect(cancellation.controller.signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cancellation.timedOut).toBe(false);
  } finally {
    cancellation.dispose();
  }
});
