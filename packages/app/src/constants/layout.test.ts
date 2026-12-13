import { afterEach, describe, expect, it, vi } from "vitest";
import { isCompactViewportWidth } from "../shell-layout/viewport-model";

describe("isCompactViewportWidth", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the viewport threshold outside VS Code", () => {
    expect(isCompactViewportWidth(599)).toBe(true);
    expect(isCompactViewportWidth(600)).toBe(false);
  });

  it("always uses wide layout inside VS Code", () => {
    vi.stubGlobal("window", { paseoVscode: {} });
    expect(isCompactViewportWidth(320)).toBe(false);
    expect(isCompactViewportWidth(600)).toBe(false);
  });
});
