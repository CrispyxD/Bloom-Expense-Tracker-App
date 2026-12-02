import { describe, expect, it } from "vitest";
import manifest from "./manifest";

describe("Bloom web app manifest", () => {
  it("defines an installable standalone application", () => {
    const result = manifest();

    expect(result.name).toBe("Bloom Expense Tracker");
    expect(result.start_url).toBe("/");
    expect(result.scope).toBe("/");
    expect(result.display).toBe("standalone");
    expect(result.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: "192x192", type: "image/png" }),
        expect.objectContaining({ sizes: "512x512", type: "image/png" }),
      ]),
    );
  });
});
