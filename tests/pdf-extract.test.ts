import { describe, it, expect } from "vitest";
import { deflateSync } from "node:zlib";
import { extractPdfText } from "../src/tools/download.js";

/**
 * Builds a minimal synthetic PDF byte stream containing a single FlateDecode
 * content stream with Tj/TJ text-showing operators, enough to exercise
 * extractPdfText's stream-finding, inflate, and text-scraping logic without
 * needing a real PDF file on disk.
 */
function fakePdfWithContentStream(contentStreamText: string): Uint8Array {
  const compressed = deflateSync(Buffer.from(contentStreamText, "latin1"));
  const header = Buffer.from(
    `1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    "latin1"
  );
  const footer = Buffer.from("\nendstream\nendobj\n", "latin1");
  return new Uint8Array(Buffer.concat([header, compressed, footer]));
}

describe("extractPdfText", () => {
  it("extracts text from Tj operators", async () => {
    const pdf = fakePdfWithContentStream("BT /F1 12 Tf (Hello world) Tj ET");
    const text = await extractPdfText(pdf);
    expect(text).toContain("Hello world");
  });

  it("extracts and unescapes text with escaped parens", async () => {
    const pdf = fakePdfWithContentStream("BT (Section 1 \\(intro\\)) Tj ET");
    const text = await extractPdfText(pdf);
    expect(text).toContain("Section 1 (intro)");
  });

  it("does not lose /FlateDecode when a nested dict precedes stream", async () => {
    const compressed = deflateSync(Buffer.from("BT (Nested dict case) Tj ET", "latin1"));
    const header = Buffer.from(
      `1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode /DecodeParms << /Predictor 1 >> >>\nstream\n`,
      "latin1"
    );
    const footer = Buffer.from("\nendstream\nendobj\n", "latin1");
    const pdf = new Uint8Array(Buffer.concat([header, compressed, footer]));
    const text = await extractPdfText(pdf);
    expect(text).toContain("Nested dict case");
  });

  it("concatenates TJ array kerning fragments without inserting spaces between them", async () => {
    // Real PDFs commonly split a word into per-glyph or per-pair fragments
    // inside a TJ array for kerning, e.g. "Word" -> [(W)-20(o)-15(r)-10(d)].
    // These must be joined directly, not space-separated ("W o r d").
    const pdf = fakePdfWithContentStream("BT [(W)-20(o)-15(r)-10(d)] TJ ET");
    const text = await extractPdfText(pdf);
    expect(text).toContain("Word");
    expect(text).not.toContain("W o r d");
  });

  it("still separates distinct Tj/TJ operators from each other", async () => {
    const pdf = fakePdfWithContentStream("BT (Hello) Tj [(w)-20(o)-15(r)-10(l)-10(d)] TJ ET");
    const text = await extractPdfText(pdf);
    expect(text).toContain("Hello");
    expect(text).toContain("world");
  });

  it("returns null for a PDF with no text operators (e.g. scanned/image-only)", async () => {
    const pdf = fakePdfWithContentStream("q 0 0 100 100 re f Q");
    const text = await extractPdfText(pdf);
    expect(text).toBeNull();
  });

  it("returns null for garbage input instead of throwing", async () => {
    const text = await extractPdfText(new Uint8Array([1, 2, 3, 4]));
    expect(text).toBeNull();
  });
});
