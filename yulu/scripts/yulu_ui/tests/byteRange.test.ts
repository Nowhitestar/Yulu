import { describe, expect, it } from "vitest";
import { parseByteRange } from "../src/staticFile.js";

// Media players stream recordings with range requests. A Content-Length that
// promises more bytes than are sent leaves them waiting forever.
describe("parseByteRange", () => {
  it("serves the whole file without a usable range", () => {
    expect(parseByteRange(null, 100)).toBeNull();
    expect(parseByteRange("items=0-5", 100)).toBeNull();
    expect(parseByteRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseByteRange("bytes=-", 100)).toBeNull();
  });

  it("answers open, closed and suffix ranges within the file", () => {
    expect(parseByteRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseByteRange("bytes=-30", 100)).toEqual({ start: 70, end: 99 });
    expect(parseByteRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  });

  it("clamps a range that runs past the end", () => {
    expect(parseByteRange("bytes=90-999999", 100)).toEqual({ start: 90, end: 99 });
  });

  it("refuses a range that starts past the end", () => {
    expect(parseByteRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=50-10", 100)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-", 0)).toBe("unsatisfiable");
  });
});
