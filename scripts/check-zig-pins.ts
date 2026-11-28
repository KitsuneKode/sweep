#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const WORKFLOW_FILES = [
  ".github/workflows/native-engine-release.yml",
  ".github/workflows/cli-binaries.yml",
] as const;

export interface NativeBuildPins {
  setupZigAction: string;
  zigVersion: string;
  cargoZigbuildVersion: string;
}

export interface NamedNativeBuildPins {
  file: string;
  pins: NativeBuildPins;
}

function indentation(line: string): number {
  return line.length - line.trimStart().length;
}

function onlyPin(values: string[], kind: string, label: string): string {
  if (values.length !== 1) {
    throw new Error(`${label}: expected exactly one ${kind}, found ${values.length}`);
  }
  return values[0]!;
}

export function extractNativeBuildPins(source: string, label = "workflow"): NativeBuildPins {
  const lines = source.split(/\r?\n/);
  const setupZigActions: string[] = [];
  const zigVersions: string[] = [];
  const cargoZigbuildVersions: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    const cargoZigbuild = /^\s*tool:\s*cargo-zigbuild@([^\s#]+)\s*(?:#.*)?$/.exec(line);
    if (cargoZigbuild) cargoZigbuildVersions.push(cargoZigbuild[1]!);

    const setupZig = /^(\s*)uses:\s+mlugg\/setup-zig@([^\s#]+)\s*(?:#.*)?$/.exec(line);
    if (!setupZig) continue;

    setupZigActions.push(setupZig[2]!);
    const usesIndent = setupZig[1]!.length;
    let zigVersion: string | undefined;

    for (let inner = index + 1; inner < lines.length; inner += 1) {
      const innerLine = lines[inner]!;
      if (innerLine.trim().length === 0) continue;
      const innerIndent = indentation(innerLine);
      if (innerIndent < usesIndent) break;
      if (innerIndent === usesIndent && !innerLine.trimStart().startsWith("with:")) break;

      const version = /^\s+version:\s*([^\s#]+)\s*(?:#.*)?$/.exec(innerLine);
      if (version) {
        zigVersion = version[1];
        break;
      }
    }

    if (!zigVersion) {
      throw new Error(`${label}: mlugg/setup-zig step is missing a with.version pin`);
    }
    zigVersions.push(zigVersion);
  }

  return {
    setupZigAction: onlyPin(setupZigActions, "mlugg/setup-zig action pin", label),
    zigVersion: onlyPin(zigVersions, "Zig version pin", label),
    cargoZigbuildVersion: onlyPin(cargoZigbuildVersions, "cargo-zigbuild version pin", label),
  };
}

export function assertSameNativeBuildPins(
  left: NamedNativeBuildPins,
  right: NamedNativeBuildPins,
): void {
  const mismatches: string[] = [];
  for (const key of ["setupZigAction", "zigVersion", "cargoZigbuildVersion"] as const) {
    if (left.pins[key] !== right.pins[key]) {
      mismatches.push(
        `${key}: ${left.file} has ${left.pins[key]}, ${right.file} has ${right.pins[key]}`,
      );
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`native build pins differ:\n${mismatches.join("\n")}`);
  }
}

export function checkNativeBuildPins(repoRoot: string = REPO_ROOT): NativeBuildPins {
  const extracted = WORKFLOW_FILES.map((file) => ({
    file,
    pins: extractNativeBuildPins(readFileSync(join(repoRoot, file), "utf8"), file),
  }));
  const first = extracted[0]!;
  for (const other of extracted.slice(1)) assertSameNativeBuildPins(first, other);
  return first.pins;
}

function main(): void {
  const pins = checkNativeBuildPins(REPO_ROOT);
  console.log(
    `native build pins agree: zig ${pins.zigVersion}, cargo-zigbuild ${pins.cargoZigbuildVersion}, setup-zig ${pins.setupZigAction}`,
  );
}

if (import.meta.main) main();
