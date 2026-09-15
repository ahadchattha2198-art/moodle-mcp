import { describe, it, expect } from "vitest";
import { paginateText } from "../src/tools/download.js";

describe("paginateText", () => {
  it("returns the whole text unchanged when it fits in one chunk", () => {
    const text = "short file contents";
    const result = paginateText(text, "notes.txt", 0);
    expect(result).toBe(text);
  });

  it("adds a continuation hint with the next offset when text is longer than one chunk", () => {
    const text = "x".repeat(6500);
    const result = paginateText(text, "big.pdf", 0);
    expect(result).toContain("x".repeat(6000));
    expect(result).toContain('offset=6000');
    expect(result).toContain("500 more characters");
  });

  it("resumes from the given offset and reaches the end without a continuation hint", () => {
    const text = "x".repeat(6500);
    const firstPage = paginateText(text, "big.pdf", 0);
    const nextOffsetMatch = firstPage.match(/offset=(\d+)/);
    expect(nextOffsetMatch).not.toBeNull();
    const nextOffset = Number(nextOffsetMatch![1]);

    const secondPage = paginateText(text, "big.pdf", nextOffset);
    expect(secondPage).toContain("[end of file]");
    expect(secondPage).not.toContain("offset=");
  });

  it("walking the full chain of offsets reconstructs the original text", () => {
    const text = Array.from({ length: 20000 }, (_, i) => String(i % 10)).join("");
    let offset = 0;
    let reconstructed = "";
    for (let guard = 0; guard < 10; guard++) {
      const page = paginateText(text, "long.pdf", offset);
      const match = page.match(/offset=(\d+)/);
      const footerStart = page.indexOf("\n\n[");
      const chunk = footerStart === -1 ? page : page.slice(0, footerStart);
      reconstructed += chunk;
      if (!match) break;
      offset = Number(match[1]);
    }
    expect(reconstructed).toBe(text);
  });

  it("clamps an out-of-range offset instead of throwing", () => {
    const text = "hello world";
    const result = paginateText(text, "f.txt", 9999);
    expect(result).toContain("[end of file]");
  });

  it("strips control characters (e.g. raw NUL from misdecoded PDF font data) but keeps tab/newline/CR", () => {
    const nul = String.fromCharCode(0);
    const del = String.fromCharCode(0x7f);
    const text = `before${nul}after\twith\ntab\rand\nnewlines${del}end`;
    const result = paginateText(text, "f.pdf", 0);
    expect(result).not.toContain(nul);
    expect(result).not.toContain(del);
    expect(result).toContain("beforeafter\twith\ntab\rand\nnewlinesend");
  });

  it("sanitizes before slicing so offsets stay consistent across paginated calls", () => {
    const nul = String.fromCharCode(0);
    const text = nul.repeat(3) + "x".repeat(6500);
    const firstPage = paginateText(text, "f.pdf", 0);
    expect(firstPage.startsWith("x")).toBe(true);
    const nextOffsetMatch = firstPage.match(/offset=(\d+)/);
    expect(nextOffsetMatch).not.toBeNull();
    const secondPage = paginateText(text, "f.pdf", Number(nextOffsetMatch![1]));
    expect(secondPage).toContain("[end of file]");
  });
});
