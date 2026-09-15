import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MoodleClient } from "../moodle-client.js";

const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-yaml",
  "application/yaml",
]);

function isTextMime(mime: string): boolean {
  return mime.startsWith("text/") || TEXT_MIMES.has(mime);
}

/**
 * Strip control characters (keeping \t \n \r) from extracted text. PDF text
 * extraction decodes raw stream bytes as latin1, so a misread CID/Type0 font
 * glyph (or genuinely corrupt data) can leave a raw NUL or other control
 * byte in the output — harmless as "text" but observed to break something
 * downstream in the connector transport (a JSON parse failure at a fixed,
 * reproducible byte offset that went away once these were stripped).
 */
function sanitizeText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isControl =
      (code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f);
    if (!isControl) out += text[i];
  }
  return out;
}

// Claude's remote-connector relay appears to hard-cap individual SSE
// messages at roughly 14KB of raw JSON — a response past that point gets
// truncated mid-string and fails to parse entirely on the client side.
// Cap each returned chunk well under that, accounting for JSON
// string-escaping overhead (newlines etc. expand when escaped) and the
// surrounding envelope (filename header, MCP protocol wrapper).
const CHUNK_CHARS = 6000;

/**
 * Slice extracted text into one CHUNK_CHARS-sized page starting at `offset`,
 * with a footer telling the caller how to fetch the next page (or, on the
 * first page, how much of the file this represents) when there's more.
 */
export function paginateText(rawText: string, filename: string, offset: number): string {
  const text = sanitizeText(rawText);
  const start = Math.min(Math.max(offset, 0), text.length);
  const end = Math.min(start + CHUNK_CHARS, text.length);
  const chunk = text.slice(start, end);
  const remaining = text.length - end;

  if (remaining <= 0) {
    return start > 0 ? `${chunk}\n\n[end of file]` : chunk;
  }

  return (
    chunk +
    `\n\n[...${remaining} more characters in "${filename}". ` +
    `Call moodle_download_file again with the same fileId and offset=${end} to keep reading.]`
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return btoa(s);
}

interface ZipEntry {
  name: string;
  offset: number;       // local file header offset
  compressedSize: number;
  uncompressedSize: number;
  compression: number;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
}

function parseZipEntries(bytes: Uint8Array): ZipEntry[] | null {
  // Find end-of-central-directory record (signature 0x06054b50)
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (bytes[i] === 0x50 && bytes[i+1] === 0x4b && bytes[i+2] === 0x05 && bytes[i+3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const cdOffset = readUint32LE(bytes, eocdOffset + 16);
  const cdSize = readUint32LE(bytes, eocdOffset + 12);
  const numEntries = readUint16LE(bytes, eocdOffset + 8);

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < numEntries && pos < cdEnd; i++) {
    // Central directory entry signature: 0x02014b50
    if (bytes[pos] !== 0x50 || bytes[pos+1] !== 0x4b || bytes[pos+2] !== 0x01 || bytes[pos+3] !== 0x02) break;

    const compression = readUint16LE(bytes, pos + 10);
    const compressedSize = readUint32LE(bytes, pos + 20);
    const uncompressedSize = readUint32LE(bytes, pos + 24);
    const nameLen = readUint16LE(bytes, pos + 28);
    const extraLen = readUint16LE(bytes, pos + 30);
    const commentLen = readUint16LE(bytes, pos + 32);
    const localOffset = readUint32LE(bytes, pos + 42);

    const name = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(pos + 46, pos + 46 + nameLen));

    entries.push({ name, offset: localOffset, compressedSize, uncompressedSize, compression });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function extractZipEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array | null {
  // Local file header: signature 0x04034b50
  const pos = entry.offset;
  if (bytes[pos] !== 0x50 || bytes[pos+1] !== 0x4b || bytes[pos+2] !== 0x03 || bytes[pos+3] !== 0x04) return null;

  const nameLen = readUint16LE(bytes, pos + 26);
  const extraLen = readUint16LE(bytes, pos + 28);
  const dataStart = pos + 30 + nameLen + extraLen;

  const compressed = bytes.slice(dataStart, dataStart + entry.compressedSize);

  if (entry.compression === 0) {
    // Stored (no compression)
    return compressed;
  }

  if (entry.compression === 8) {
    // Deflate — use DecompressionStream (available in Cloudflare Workers & modern browsers)
    try {
      // Synchronous approach isn't possible with streams, so we use a workaround:
      // Return null and let the caller handle it gracefully
      // (async extraction would require restructuring; for now stored entries cover XML in most office files)
      return null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Strip XML/HTML tags and decode common entities, returning plain text.
 */
function stripXmlTags(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, " ")          // remove all tags
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x[0-9a-fA-F]+;/g, " ")
    .replace(/&#\d+;/g, " ")
    .replace(/\s{2,}/g, " ")           // collapse whitespace
    .trim();
}

async function extractOfficeTextAsync(bytes: Uint8Array, mime: string): Promise<string | null> {
  try {
    const isPptx = mime.includes("presentationml") || mime.includes("pptx");
    const isDocx = mime.includes("wordprocessingml") || mime.includes("docx");

    if (!isPptx && !isDocx) return null;

    const entries = parseZipEntries(bytes);
    if (!entries) return null;

    const texts: string[] = [];

    for (const entry of entries) {
      const name = entry.name.toLowerCase();

      const isRelevant = isDocx
        ? name.startsWith("word/") && name.endsWith(".xml") && !name.includes("_rels") && !name.includes("[content")
        : name.startsWith("ppt/slides/slide") && name.endsWith(".xml");

      if (!isRelevant) continue;

      let xmlBytes: Uint8Array | null = null;

      if (entry.compression === 0) {
        xmlBytes = extractZipEntry(bytes, entry);
      } else if (entry.compression === 8) {
        // Deflate — use DecompressionStream
        try {
          const pos = entry.offset;
          const nameLen = readUint16LE(bytes, pos + 26);
          const extraLen = readUint16LE(bytes, pos + 28);
          const dataStart = pos + 30 + nameLen + extraLen;
          const compressed = bytes.slice(dataStart, dataStart + entry.compressedSize);

          const ds = new DecompressionStream("deflate-raw");
          const writer = ds.writable.getWriter();
          const reader = ds.readable.getReader();

          writer.write(compressed);
          writer.close();

          const chunks: Uint8Array[] = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }

          const total = chunks.reduce((sum, c) => sum + c.length, 0);
          const result = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
          }
          xmlBytes = result;
        } catch {
          continue;
        }
      }

      if (!xmlBytes) continue;

      const xml = new TextDecoder("utf-8", { fatal: false }).decode(xmlBytes);
      const text = stripXmlTags(xml);
      if (text.trim()) texts.push(text.trim());
    }

    if (texts.length === 0) return null;
    return texts.join("\n\n");
  } catch {
    return null;
  }
}

/**
 * Inflate a zlib-wrapped (FlateDecode) stream. PDF's /FlateDecode is standard
 * zlib format (2-byte header + deflate + adler32), matching the "deflate"
 * DecompressionStream format (not "deflate-raw", which is headerless).
 */
async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    // .slice() (rather than writing `bytes` directly) narrows the typed
    // array's buffer type from Uint8Array<ArrayBufferLike> to
    // Uint8Array<ArrayBuffer>, which is what WritableStream<BufferSource>
    // requires — same pattern the existing ZIP-inflate code above relies on.
    writer.write(bytes.slice());
    writer.close();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((sum, c) => sum + c.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Decode a PDF literal string's escape sequences: \n \r \t \b \f \( \) \\
 * and octal \ddd. Unescaped balanced parens are handled by the caller's
 * bracket matching, so this only needs to unescape backslash sequences.
 */
function decodePdfLiteralString(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "\\") {
      out += s[i];
      continue;
    }
    const next = s[i + 1];
    if (next === "n") { out += "\n"; i++; }
    else if (next === "r") { out += "\r"; i++; }
    else if (next === "t") { out += "\t"; i++; }
    else if (next === "b") { out += "\b"; i++; }
    else if (next === "f") { out += "\f"; i++; }
    else if (next === "(" || next === ")" || next === "\\") { out += next; i++; }
    else if (next >= "0" && next <= "7") {
      const octal = s.substring(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? "";
      out += String.fromCharCode(parseInt(octal, 8));
      i += octal.length;
    } else if (next === "\n" || next === "\r") {
      i++; // line continuation, no output
    } else {
      out += next ?? "";
      i++;
    }
  }
  return out;
}

/**
 * Read one balanced, escape-aware PDF literal string starting at content[start]
 * (which must be "("). Returns the decoded text and the index just past the
 * closing ")", or null if unterminated.
 */
function readParenString(content: string, start: number): { text: string; end: number } | null {
  let depth = 1;
  let j = start + 1;
  let raw = "";
  while (j < content.length && depth > 0) {
    if (content[j] === "\\") {
      raw += content[j] + (content[j + 1] ?? "");
      j += 2;
      continue;
    }
    if (content[j] === "(") depth++;
    if (content[j] === ")") { depth--; if (depth === 0) break; }
    raw += content[j];
    j++;
  }
  if (depth !== 0) return null;
  return { text: decodePdfLiteralString(raw), end: j + 1 };
}

/**
 * Extract shown text from a decoded PDF content stream: standalone
 * "(...) Tj" strings become their own word/line, while "[(...) num (...) ...] TJ"
 * arrays have their string fragments concatenated directly (no inter-fragment
 * space) since they're kerning-split pieces of the same run of text —
 * joining them with spaces is what produces "W o r d"-style letter spacing.
 */
function extractShownText(content: string): string {
  const pieces: string[] = [];
  let i = 0;
  while (i < content.length) {
    if (content[i] === "[") {
      let arrayText = "";
      let j = i + 1;
      while (j < content.length && content[j] !== "]") {
        if (content[j] === "(") {
          const result = readParenString(content, j);
          if (!result) break;
          arrayText += result.text;
          j = result.end;
        } else {
          j++;
        }
      }
      if (arrayText) pieces.push(arrayText);
      i = j + 1;
    } else if (content[i] === "(") {
      const result = readParenString(content, i);
      if (!result) break;
      pieces.push(result.text);
      i = result.end;
    } else {
      i++;
    }
  }
  return pieces.join(" ");
}

/**
 * Best-effort text extraction for text-based (non-scanned) PDFs: inflates
 * FlateDecode content streams and scrapes Tj/TJ string operands. Won't work
 * on scanned/image-only PDFs (no text operators to find) or PDFs using
 * filters other than FlateDecode.
 */
export async function extractPdfText(bytes: Uint8Array): Promise<string | null> {
  try {
    const latin1 = new TextDecoder("latin1").decode(bytes);
    const streamRe = /stream\r?\n/g;
    const texts: string[] = [];
    let match: RegExpExecArray | null;

    while ((match = streamRe.exec(latin1)) !== null) {
      const dataStart = match.index + match[0].length;
      const endIdx = latin1.indexOf("endstream", dataStart);
      if (endIdx === -1) continue;

      let dataEnd = endIdx;
      if (latin1[dataEnd - 1] === "\n") dataEnd--;
      if (latin1[dataEnd - 1] === "\r") dataEnd--;

      // Fixed-size lookback rather than finding the nearest "<<": a stream
      // dict can contain a nested sub-dict (e.g. /DecodeParms << ... >>)
      // immediately before "stream", which would make lastIndexOf("<<")
      // land inside it and miss /FlateDecode declared earlier in the dict.
      const dict = latin1.slice(Math.max(0, match.index - 500), match.index);
      const isFlate = dict.includes("/FlateDecode");
      if (!isFlate) {
        streamRe.lastIndex = endIdx + "endstream".length;
        continue;
      }

      const compressed = bytes.slice(dataStart, dataEnd);
      const inflated = await inflateZlib(compressed);
      streamRe.lastIndex = endIdx + "endstream".length;
      if (!inflated) continue;

      const decoded = new TextDecoder("latin1").decode(inflated);
      // Require an actual text object (BT...ET), not just a bare "Tj"/"TJ"
      // substring: non-content streams (embedded font programs, ToUnicode
      // CMaps, images) are arbitrary binary and can easily contain those two
      // characters by chance, producing pages of garbage "extracted text".
      if (!/\bBT\b[\s\S]*?\bET\b/.test(decoded)) continue;

      const shown = extractShownText(decoded);
      if (shown.trim()) texts.push(shown.trim());
    }

    if (texts.length === 0) return null;
    return texts.join("\n\n");
  } catch {
    return null;
  }
}

interface ModuleContent {
  type: string;
  fileurl: string;
}

interface CourseModule {
  contents?: ModuleContent[];
}

interface CourseSection {
  modules: CourseModule[];
}

async function reauthorize(client: MoodleClient, ref: { courseId: number; fileurl: string }): Promise<boolean> {
  try {
    const sections = await client.call<CourseSection[]>("core_course_get_contents", { courseid: ref.courseId });
    for (const section of sections) {
      for (const mod of section.modules) {
        for (const file of mod.contents ?? []) {
          if (file.type === "file" && file.fileurl === ref.fileurl) return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function registerDownloadTool(server: McpServer, client: MoodleClient): void {
  server.tool(
    "moodle_download_file",
    "Download a Moodle course file by its opaque fileId (from moodle_list_resources). Returns extracted text for text/JSON/XML/DOCX/PPTX/PDF files; returns images as inline image content. Other binary formats aren't supported yet. Text responses are paginated (~6000 chars per call) — when a response says more content remains, call this again with the same fileId and the given offset to keep reading. The server fetches the file — you never need to fetch Moodle URLs directly.",
    {
      fileId: z.string().describe("Opaque fileId returned by moodle_list_resources"),
      // z.coerce (not plain z.number()) because some MCP clients send
      // optional numeric arguments as JSON strings (e.g. "6000") rather
      // than numbers, which a strict z.number() rejects outright.
      offset: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Character offset to resume reading from, for files longer than one response. Use the offset a previous response told you to continue from."),
    },
    async ({ fileId, offset }) => {
      const ref = await client.fileIdStore.open(fileId, client.userId);
      if (!ref) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "fileId is invalid, expired, or was not issued to the current user. Re-run moodle_list_resources to get fresh IDs.",
            },
          ],
        };
      }

      const visible = await reauthorize(client, ref);
      if (!visible) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Access denied: this file is no longer visible to you (unenrolled, hidden, or removed).",
            },
          ],
        };
      }

      let downloaded: { mime: string; bytes: Uint8Array };
      try {
        downloaded = await client.downloadFile(ref.fileurl);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return {
          isError: true,
          content: [{ type: "text", text: `Download failed: ${message}` }],
        };
      }

      const mime = downloaded.mime || ref.mime || "application/octet-stream";

      // --- Plain text files ---
      if (isTextMime(mime)) {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(downloaded.bytes);
        return {
          content: [
            {
              type: "text",
              text: `**${ref.filename}** (${mime})\n\n${paginateText(text, ref.filename, offset)}`,
            },
          ],
        };
      }

      // --- Office files: extract text from ZIP XML ---
      const isOffice =
        mime.includes("wordprocessingml") ||
        mime.includes("presentationml") ||
        mime.includes("spreadsheetml") ||
        ref.filename.endsWith(".docx") ||
        ref.filename.endsWith(".pptx") ||
        ref.filename.endsWith(".xlsx");

      if (isOffice) {
        const extracted = await extractOfficeTextAsync(downloaded.bytes, mime);
        if (extracted) {
          return {
            content: [
              {
                type: "text",
                text: `**${ref.filename}** (extracted text)\n\n${paginateText(extracted, ref.filename, offset)}`,
              },
            ],
          };
        } else {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `**${ref.filename}**: Could not extract text from this Office file. It may be encrypted, empty, or use an unsupported format.`,
              },
            ],
          };
        }
      }

      // --- PDF: extract text from content streams (works for text-based PDFs) ---
      if (mime === "application/pdf") {
        const extracted = await extractPdfText(downloaded.bytes);
        if (extracted) {
          return {
            content: [
              {
                type: "text",
                text: `**${ref.filename}** (extracted text)\n\n${paginateText(extracted, ref.filename, offset)}`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `**${ref.filename}**: Could not extract text from this PDF. It may be a scanned/image-only PDF, encrypted, or use an unsupported compression filter.`,
            },
          ],
        };
      }

      // --- Images: send as an image content block (well-supported by clients) ---
      if (mime.startsWith("image/")) {
        return {
          content: [
            {
              type: "image",
              data: bytesToBase64(downloaded.bytes),
              mimeType: mime,
            },
          ],
        };
      }

      // --- Everything else: no reliable way to hand back raw bytes over this
      // connector today, so fail clearly instead of returning malformed content ---
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `**${ref.filename}** (${mime}, ${downloaded.bytes.length} bytes): this file type can't be read through moodle_download_file yet. Open it directly on Moodle instead.`,
          },
        ],
      };
    }
  );
}
