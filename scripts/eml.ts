// Reads a saved .eml file into the same Mail the service builds from the Gmail API (inline images keep their bytes).
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { gmail_v1 } from "googleapis";
import { parseMessage, type Mail } from "../src/mail.js";

type Part = gmail_v1.Schema$MessagePart;

const qpBytes = (s: string) =>
  Buffer.from(s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");

function decodeText(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

// RFC 2047 encoded words in headers ("=?UTF-8?B?…?=", "=?UTF-8?Q?…?="); the space between two of them is dropped.
function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=(?:\s+(?==\?))?/gi, (_, charset: string, enc: string, text: string) =>
    decodeText(enc.toLowerCase() === "b" ? Buffer.from(text, "base64") : qpBytes(text.replace(/_/g, " ")), charset),
  );
}

// One MIME part (raw is the file read as latin1, so bytes survive) in the shape the Gmail API returns.
function parsePart(raw: string): Part {
  const split = raw.search(/\r?\n\r?\n/);
  const head = split < 0 ? raw : raw.slice(0, split);
  const body = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const headers = head
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/)
    .map((line) => {
      const i = line.indexOf(":");
      return { name: line.slice(0, i).trim(), value: decodeWords(Buffer.from(line.slice(i + 1).trim(), "latin1").toString("utf8")) };
    })
    .filter((h) => h.name);
  const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";

  const type = get("content-type");
  const mimeType = (type.split(";")[0] || "text/plain").trim().toLowerCase();
  const filename = `${get("content-disposition")};${type}`.match(/\bfilename\*?="?([^";]+)"?/i)?.[1] ?? "";
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (mimeType.startsWith("multipart/") && boundary) {
    const parts = body
      .split(`--${boundary}`)
      .slice(1)
      .filter((chunk) => !chunk.startsWith("--"))
      .map((chunk) => parsePart(chunk.replace(/^\r?\n/, "")));
    return { mimeType, filename, headers, parts };
  }

  const encoding = get("content-transfer-encoding").toLowerCase();
  const bytes =
    encoding === "base64" ? Buffer.from(body.replace(/\s+/g, ""), "base64") : encoding === "quoted-printable" ? qpBytes(body) : Buffer.from(body, "latin1");
  return { mimeType, filename, headers, body: { data: bytes.toString("base64url"), size: bytes.length } };
}

// The Mail id is the file name without .eml.
export function readEml(file: string): Mail {
  const payload = parsePart(readFileSync(file).toString("latin1"));
  return parseMessage({ id: basename(file).replace(/\.eml$/i, ""), threadId: "", labelIds: [], payload });
}
