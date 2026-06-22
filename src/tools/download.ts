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

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return btoa(s);
}

/**
 * Extract readable text from a ZIP-based Office file (docx / pptx).
 * Both formats are ZIP archives containing XML files.
 * We parse the ZIP directory to find relevant XML entries, then
 * strip XML tags to get plain text.
 */
function extractOfficeText(bytes: Uint8Array, mime: string): string | null {
  try {
    const isPptx = mime.includes("presentationml") || mime.includes("pptx");
    const isDocx = mime.includes("wordprocessingml") || mime.includes("docx");

    if (!isPptx && !isDocx) return null;

    // Parse ZIP end-of-central-directory to find entries
    const entries = parseZipEntries(bytes);
    if (!entries) return null;

    const texts: string[] = [];

    for (const entry of entries) {
      const name = entry.name.toLowerCase();

      // docx: word/document.xml, word/header*.xml, word/footer*.xml
      // pptx: ppt/slides/slide*.xml
      const isRelevant = isDocx
        ? name.startsWith("word/") && name.endsWith(".xml") && !name.includes("_rels") && !name.includes("[content")
        : name.startsWith("ppt/slides/slide") && name.endsWith(".xml");

      if (!isRelevant) continue;

      const xmlBytes = extractZipEntry(bytes, entry);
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

async function reauthorize(client: MoodleClient, ref: { courseId: number; fileurl: string }): Promise<boolean> {
  try {
    const sections = await client.call("core_course_get_contents", { courseid: ref.courseId });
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
    "Download a Moodle course file by its opaque fileId (from moodle_list_resources). Returns text for text/JSON/XML/DOCX/PPTX files; returns the raw bytes as an embedded resource for other binary formats like images. The server fetches the file — you never need to fetch Moodle URLs directly.",
    {
      fileId: z.string().describe("Opaque fileId returned by moodle_list_resources"),
    },
    async ({ fileId }) => {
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
              text: `**${ref.filename}** (${mime})\n\n${text}`,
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
                text: `**${ref.filename}** (extracted text)\n\n${extracted}`,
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

      // --- PDF: return as embedded resource for Claude to read ---
      if (mime === "application/pdf") {
        const resourceUri = `moodle://files/${encodeURIComponent(ref.filename)}`;
        return {
          content: [
            {
              type: "text",
              text: `**${ref.filename}** (PDF, ${downloaded.bytes.length} bytes) — embedded below.`,
            },
            {
              type: "resource",
              resource: {
                uri: resourceUri,
                mimeType: mime,
                blob: bytesToBase64(downloaded.bytes),
              },
            },
          ],
        };
      }

      // --- Everything else (images, etc.) ---
      const resourceUri = `moodle://files/${encodeURIComponent(ref.filename)}`;
      return {
        content: [
          {
            type: "text",
            text: `**${ref.filename}** (${mime}, ${downloaded.bytes.length} bytes) — embedded below.`,
          },
          {
            type: "resource",
            resource: {
              uri: resourceUri,
              mimeType: mime,
              blob: bytesToBase64(downloaded.bytes),
            },
          },
        ],
      };
    }
  );
}
