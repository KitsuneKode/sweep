import { describe, expect, test } from "bun:test";
import { contrastRatio } from "./contrast";
import {
  darkWebTokens,
  lightWebTokens,
  semanticTokenNames,
  surfaceTokenNames,
  type WebThemeTokens,
} from "./theme-tokens";

function checkTheme(name: string, tokens: WebThemeTokens) {
  for (const surfaceName of surfaceTokenNames) {
    const surface = tokens[surfaceName];
    for (const tokenName of semanticTokenNames) {
      const ratio = contrastRatio(tokens[tokenName], surface);
      expect(
        ratio,
        `${name}: ${tokenName} on ${surfaceName} is ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const surfaceName of surfaceTokenNames) {
    const ratio = contrastRatio(tokens.focusRing, tokens[surfaceName]);
    expect(
      ratio,
      `${name}: focus ring on ${surfaceName} is ${ratio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(3);
  }
  expect(contrastRatio(tokens.accentInk, tokens.accent)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(tokens.selectionInk, tokens.selection)).toBeGreaterThanOrEqual(4.5);
}

describe("Direction C+ web tokens", () => {
  test("dark semantic text and category colors meet AA on every painted surface", () => {
    checkTheme("dark", darkWebTokens);
  });

  test("light semantic text and category colors meet AA on every painted surface", () => {
    checkTheme("light", lightWebTokens);
  });

  test("rebuild cost and whole disk hues keep their terminal token values", () => {
    expect(darkWebTokens.accent).toBe("#60a5fa");
    expect(lightWebTokens.accent).toBe("#1d4ed8");
    expect(darkWebTokens.costCache).toBe("#55d7be");
    expect(darkWebTokens.costInstall).toBe("#ad9efd");
    expect(darkWebTokens.costBuild).toBe("#fb984a");
    expect(darkWebTokens.costCustom).toBe("#ea85d3");
    expect(darkWebTokens.diskOther).toBe("#dbae7b");
    expect(lightWebTokens.diskOther).toBe("#7a5526");
  });
});
