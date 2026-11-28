import { describe, expect, test } from "bun:test";
import type { ScanCandidate, ScanPlan } from "@kitsunekode/sweep-protocol";
import {
  amendReviewedApplyMode,
  captureReviewedApply,
  captureReviewedApplyBinding,
  validateReviewedApplyBinding,
  type ReviewedApplyContext,
} from "./reviewed-apply.js";
import { createUiState } from "./state.js";

function candidate(id: string, riskTier: ScanCandidate["riskTier"]): ScanCandidate {
  return {
    id,
    path: `/work/${id}`,
    name: id,
    kind: "custom",
    estimatedBytes: 10,
    isSymlink: false,
    entryType: "directory",
    riskTier,
    reasons: [],
    selectedByDefault: false,
  };
}

function plan(): ScanPlan {
  const candidates = [
    candidate("safe", "safe"),
    candidate("caution", "caution"),
    candidate("danger", "dangerous"),
    candidate("blocked", "blocked"),
  ];
  return {
    protocolVersion: "1",
    targetDir: "/work",
    selectionPolicy: { mode: "default", includeDangerous: false },
    candidates,
    summary: {
      candidateCount: candidates.length,
      estimatedTotalBytes: 40,
      scannedDirs: 1,
      exact: true,
      selectedCount: 0,
      riskCounts: { safe: 1, caution: 1, dangerous: 1, blocked: 1 },
    },
    selectedCandidateIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
  };
}

describe("captureReviewedApply", () => {
  test("keeps only the ids the review named", () => {
    const source = plan();
    const captured = captureReviewedApply(source, createUiState(source), ["safe", "caution"]);
    expect(captured.selectedCandidateIds).toEqual(["safe", "caution"]);
    expect(captured.candidates.map((item) => item.id)).toEqual(["safe", "caution"]);
    expect(source.candidates).toHaveLength(4);
  });

  test("refuses a review that asked for a blocked id", () => {
    const source = plan();
    expect(() => captureReviewedApply(source, createUiState(source), ["safe", "blocked"])).toThrow(
      /review the queue again/,
    );
  });

  test("refuses duplicate ids instead of collapsing the reviewed order", () => {
    const source = plan();
    expect(() => captureReviewedApply(source, createUiState(source), ["safe", "safe"])).toThrow(
      /review the queue again/,
    );
  });
});

function reviewContext(overrides: Partial<ReviewedApplyContext> = {}): ReviewedApplyContext {
  return {
    scanGeneration: 7,
    engine: "rust",
    applyPolicy: { maxSizeGB: 5, forceLarge: false },
    dryRun: false,
    trash: false,
    overrideSizeLimit: false,
    ...overrides,
  };
}

function boundReview() {
  const source = plan();
  const state = createUiState(source);
  state.selectedIds = new Set(["safe", "caution"]);
  const context = reviewContext();
  const binding = captureReviewedApplyBinding(source, state, ["safe", "caution"], context);
  return { source, state, context, binding };
}

describe("reviewed apply binding", () => {
  test("validates the unchanged reviewed epoch", () => {
    const { state, context, binding } = boundReview();
    expect(validateReviewedApplyBinding(binding, state, context)).toBeUndefined();
    expect(binding.plan.selectedCandidateIds).toEqual(["safe", "caution"]);
    expect(binding.plan.targetDir).toBe("/work");
    expect(binding.engine).toBe("rust");
    expect(binding.scanGeneration).toBe(7);
  });

  test("caller-owned plan mutation neither rewrites nor revokes the owned review", () => {
    const { source, state, context, binding } = boundReview();
    source.candidates[0]!.path = "/unreviewed";
    source.candidates[0]!.riskTier = "dangerous";
    source.selectionPolicy.mode = "all";
    expect(validateReviewedApplyBinding(binding, state, context)).toBeUndefined();
    expect(binding.plan.candidates[0]!.path).toBe("/work/safe");
    expect(binding.plan.candidates[0]!.riskTier).toBe("safe");
    expect(binding.plan.selectionPolicy.mode).toBe("default");
  });

  test.each([
    [
      "a queue mutation",
      (state: ReturnType<typeof createUiState>) => {
        state.selectedIds.delete("caution");
      },
    ],
    [
      "a candidate identity mutation",
      (state: ReturnType<typeof createUiState>) => {
        state.candidates[0]!.path = "/work/replaced";
      },
    ],
    [
      "a config mutation",
      (state: ReturnType<typeof createUiState>) => {
        state.disabledPatterns.add("node_modules");
      },
    ],
    [
      "a scope change",
      (state: ReturnType<typeof createUiState>) => {
        state.scopeFilter = "apps/web";
      },
    ],
    [
      "a risk filter change",
      (state: ReturnType<typeof createUiState>) => {
        state.riskFilter = "dangerous";
      },
    ],
    [
      "a target change",
      (state: ReturnType<typeof createUiState>) => {
        state.targetDir = "/elsewhere";
      },
    ],
  ])("invalidates after %s", (_name, mutate) => {
    const { state, context, binding } = boundReview();
    mutate(state);
    expect(validateReviewedApplyBinding(binding, state, context)).toMatch(
      /scan, queue, target, or review context changed/,
    );
  });

  test.each([
    ["scan generation", reviewContext({ scanGeneration: 8 })],
    ["engine", reviewContext({ engine: "js" })],
    ["apply policy", reviewContext({ applyPolicy: { maxSizeGB: 6, forceLarge: false } })],
    ["dry-run mode", reviewContext({ dryRun: true })],
  ])("invalidates when the %s changes", (_name, changedContext) => {
    const { state, binding } = boundReview();
    expect(validateReviewedApplyBinding(binding, state, changedContext)).toBeTruthy();
  });

  test("an explicit in-dialog trash amendment remains confirmable", () => {
    const { state, context, binding } = boundReview();
    const amended = amendReviewedApplyMode(binding, { trash: true, overrideSizeLimit: false });
    expect(
      validateReviewedApplyBinding(amended, state, { ...context, trash: true }),
    ).toBeUndefined();
    expect(validateReviewedApplyBinding(binding, state, { ...context, trash: true })).toMatch(
      /mode changed/,
    );
  });

  test("mutation of the captured executable plan itself invalidates consent", () => {
    const { state, context, binding } = boundReview();
    binding.plan.selectedCandidateIds.push("danger");
    expect(validateReviewedApplyBinding(binding, state, context)).toMatch(/apply request changed/);
  });
});
