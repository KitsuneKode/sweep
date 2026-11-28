import { describe, expect, test } from "bun:test";
import {
  assertSameNativeBuildPins,
  checkNativeBuildPins,
  extractNativeBuildPins,
} from "../../scripts/check-zig-pins.js";

const WORKFLOW = `
steps:
  - name: Setup Zig for glibc 2.17 floor
    if: matrix.zigbuild
    uses: mlugg/setup-zig@d1434d08867e3ee9daa34448df10607b98908d29 # v2.2.1
    with:
      version: 0.17.1

  - name: Install cargo-zigbuild
    if: matrix.zigbuild
    uses: taiki-e/install-action@073e1fd0bc889c9aee68dbaaa927cde1b5653a83 # v2.90.11
    with:
      tool: cargo-zigbuild@0.24.1
`;

describe("native build pin validation", () => {
  test("extracts the Zig and cargo-zigbuild pins from a workflow step", () => {
    expect(extractNativeBuildPins(WORKFLOW, "fixture")).toEqual({
      setupZigAction: "d1434d08867e3ee9daa34448df10607b98908d29",
      zigVersion: "0.17.1",
      cargoZigbuildVersion: "0.24.1",
    });
  });

  test("rejects divergent pins across the release workflows", () => {
    const left = {
      file: "left.yml",
      pins: extractNativeBuildPins(WORKFLOW, "left.yml"),
    };
    const right = {
      file: "right.yml",
      pins: extractNativeBuildPins(WORKFLOW.replace("0.17.1", "0.18.0"), "right.yml"),
    };

    expect(() => assertSameNativeBuildPins(left, right)).toThrow(
      /zigVersion: left\.yml has 0\.17\.1, right\.yml has 0\.18\.0/,
    );
  });

  test("both native release workflows currently pin zig 0.17.1 and cargo-zigbuild 0.24.1", () => {
    expect(checkNativeBuildPins()).toEqual({
      setupZigAction: "d1434d08867e3ee9daa34448df10607b98908d29",
      zigVersion: "0.17.1",
      cargoZigbuildVersion: "0.24.1",
    });
  });
});
