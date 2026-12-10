import { randomBytes } from "node:crypto";
import { extname } from "node:path";
import {
  CHANNEL_ATTACHMENT_KINDS, CHAT_IMAGE_MIME_TYPES, DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES as maxBytes,
  MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE as maxCount, MAX_CHANNEL_MESSAGE_MEDIA_BYTES as maxTotal,
  failedPrecondition, invalidArgument, isVortexError, unavailable, VortexError, type ChannelAttachment, type ChannelAttachmentKind,
} from "@vortex-of-ai/ai-law-contracts";
import { z } from "@vortex-of-ai/ai-tide-core";
import type { ChannelFetch } from "./egress.js";
import { withDeadline } from "./socket-http.js";

const maxBase64 = 4 * Math.ceil(maxBytes / 3);
const base64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const mimePattern = /^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+$/i;
const extensions: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
  heic: "image/heic", bmp: "image/bmp", pdf: "application/pdf", zip: "application/zip", txt: "text/plain",
  ogg: "audio/ogg", opus: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac",
  amr: "audio/amr", silk: "audio/silk", m4a: "audio/mp4", aac: "audio/aac",
  mp4: "video/mp4", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export function sanitizeFilename(raw?: string, mimeType?: string) {
  const name = raw?.replace(/[\p{Cc}\p{Cf}\u2028\u2029\\/"']/gu, "_").trim();
  if (!name || /^\.+$/.test(name)) {
    const extension = Object.keys(extensions).find(ext => extensions[ext] === mimeType);
    return extension ? "attachment." + extension : "attachment";
  }
  const chars = Array.from(name);
  if (chars.length <= 120) return name;
  const ext = extname(name).slice(0, 16);
  return chars.slice(0, 120 - ext.length).join("") + ext;
}

function base64Bytes(value: string) {
  if (!value.length || value.length > maxBase64 || value.length % 4) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const end = value.length - padding;
  if (/[^A-Za-z0-9+/]/.test(value.slice(0, end))) return 0;
  if (padding && (base64Chars.indexOf(value[end - 1]) & (padding === 2 ? 15 : 3))) return 0;
  return value.length / 4 * 3 - padding;
}

export const channelAttachmentSchema = z.object({
  kind: z.enum(CHANNEL_ATTACHMENT_KINDS),
  filename: z.string().transform(name => sanitizeFilename(name)).optional(),
  mimeType: z.string().max(120).regex(mimePattern).transform(mime => mime.toLowerCase()),
  bytes: z.number().int().nonnegative().max(maxBytes).optional(),
  dataBase64: z.string().min(1).max(maxBase64).optional(),
  localPath: z.string().max(4096).optional(), url: z.string().max(4096).optional(),
  transcript: z.string().trim().max(16_000).optional(),
  durationSec: z.number().nonnegative().optional(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
}).refine(item => {
  if (item.dataBase64 === undefined) return Boolean(item.url || item.localPath || (item.kind === "audio" && item.transcript));
  const bytes = base64Bytes(item.dataBase64);
  return bytes > 0 && bytes <= maxBytes && (item.bytes === undefined || item.bytes === bytes);
}, "Attachment is missing content or contains invalid base64 or size.");

export const channelAttachmentsSchema = z.array(channelAttachmentSchema).max(maxCount).refine(items =>
  items.reduce((total, item) => total + (item.dataBase64 === undefined ? item.bytes ?? 0 : base64Bytes(item.dataBase64)), 0) <= maxTotal,
  "Attachments exceed the message byte limit.");

export function decodeAttachmentData(attachment: ChannelAttachment, limit = maxBytes) {
  const bytes = attachment.dataBase64 && base64Bytes(attachment.dataBase64);
  if (!bytes || bytes > limit || (attachment.bytes !== undefined && attachment.bytes !== bytes)) {
    throw invalidArgument("附件内容缺失、损坏或超过大小限额。");
  }
  return Buffer.from(attachment.dataBase64!, "base64");
}

export function channelEndpoint(value: string, protocol: "https:" | "wss:", hosts: readonly string[], localOrigin?: string, configuredOrigin?: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const host = url?.hostname ?? "";
  const local = localOrigin !== undefined && url?.origin === localOrigin
    && url?.protocol === (protocol === "wss:" ? "ws:" : "http:")
    && (host === "127.0.0.1" || host === "[::1]" || host === "localhost");
  const allowed = url?.protocol === protocol && !url.port && hosts.some(entry => {
    const [prefix, suffix] = entry.split("*");
    if (suffix === undefined) return entry === host;
    if (!host.startsWith(prefix) || !host.endsWith(suffix)) return false;
    const wildcard = host.slice(prefix.length, host.length - suffix.length);
    return prefix ? /^[a-z0-9-]+$/.test(wildcard) : /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(wildcard);
  });
  const configured = configuredOrigin !== undefined && url?.protocol === "https:" && url.origin === configuredOrigin;
  if (!url || url.username || url.password || url.hash || !(local || allowed || configured)) {
    throw failedPrecondition("渠道返回了不受信任的服务地址。");
  }
  return url;
}

type DownloadOptions = {
  hosts: readonly string[]; localOrigin?: string; configuredOrigin?: string; headers?: NonNullable<Parameters<ChannelFetch>[1]>["headers"];
  signal?: AbortSignal; maxBytes?: number; timeoutMs?: number;
};
const tooLarge = () => invalidArgument("附件超过可接收的大小限额。");

export async function downloadChannelMedia(fetch: ChannelFetch, url: string | URL, options: DownloadOptions) {
  const limit = options.maxBytes ?? maxBytes;
  let target = channelEndpoint(String(url), "https:", options.hosts, options.localOrigin, options.configuredOrigin);
  const headers = new Headers(options.headers);
  return withDeadline(options.signal ?? new AbortController().signal, async signal => {
    for (let hops = 0; ; hops++) {
      const response = await fetch(target, { headers, signal, redirect: "manual" });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location || hops === 5) throw unavailable("渠道附件下载重定向失败。");
        const next = channelEndpoint(new URL(location, target).href, "https:", options.hosts, options.localOrigin, options.configuredOrigin);
        if (next.origin !== target.origin) {
          headers.delete("authorization");
          headers.delete("cookie");
        }
        target = next;
        continue;
      }
      if (!response.ok || response.status === 202 || response.status === 206 || !response.body) {
        await response.body?.cancel();
        throw unavailable("渠道附件下载失败。", { status: response.status });
      }
      if (Number(response.headers.get("content-length")) > limit) {
        await response.body.cancel();
        throw tooLarge();
      }
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          length += next.value.byteLength;
          if (length > limit) {
            await reader.cancel();
            throw tooLarge();
          }
          chunks.push(next.value);
        }
      } finally { reader.releaseLock(); }
      if (!length) throw invalidArgument("渠道附件内容为空。");
      return { data: Buffer.concat(chunks, length), mimeType: response.headers.get("content-type") ?? undefined };
    }
  }, options.timeoutMs);
}

export function detectMimeAndKind(data: Buffer, headerMime?: string, filename?: string) {
  const head = data.toString("latin1", 0, 16);
  const hint = headerMime?.split(";", 1)[0]?.trim().toLowerCase();
  const ext = extname(filename ?? "").slice(1).toLowerCase();
  const byName = Object.hasOwn(extensions, ext) ? extensions[ext] : undefined;
  const signature =
    head.startsWith("\x89PNG\r\n\x1a\n") ? "image/png"
    : head.startsWith("\xff\xd8\xff") ? "image/jpeg"
    : head.startsWith("RIFF") && head.slice(8, 12) === "WEBP" ? "image/webp"
    : head.startsWith("GIF87a") || head.startsWith("GIF89a") ? "image/gif"
    : head.startsWith("%PDF-") ? "application/pdf"
    : head.startsWith("OggS") ? "audio/ogg"
    : head.startsWith("ID3") || (data[0] === 0xff && (data[1] & 0xe6) === 0xe2) ? "audio/mpeg"
    : head.startsWith("RIFF") && head.slice(8, 12) === "WAVE" ? "audio/wav"
    : head.startsWith("fLaC") ? "audio/flac"
    : head.startsWith("#!AMR-WB") ? "audio/amr-wb"
    : head.startsWith("#!AMR") ? "audio/amr"
    : head.startsWith("#!SILK_V3") || head.startsWith("\x02#!SILK_V3") ? "audio/silk"
    : head.slice(4, 11) === "ftypM4A" ? "audio/mp4"
    : head.startsWith("PK\x03\x04") ? (byName?.startsWith("application/vnd.") ? byName : "application/zip")
    : undefined;
  const mimeType = signature ?? (hint && hint !== "application/octet-stream" && mimePattern.test(hint) ? hint : byName) ?? "application/octet-stream";
  const kind: ChannelAttachmentKind = mimeType === "image/svg+xml" || mimeType === "image/svg" || ext === "svg" ? "file"
    : mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "file";
  return { mimeType, kind };
}

export type ChannelMediaSource = Pick<ChannelAttachment, "kind" | "filename" | "bytes" | "width" | "height" | "durationSec" | "transcript">
  & { mimeType?: string; load?: (maxBytes: number) => Promise<{ data: Buffer; mimeType?: string }>; unavailableNote?: string };

export async function collectInboundMedia(sources: readonly ChannelMediaSource[], signal?: AbortSignal) {
  const attachments: ChannelAttachment[] = [], notices: string[] = [];
  let total = 0;
  for (const { load, unavailableNote, bytes, mimeType, kind, filename, transcript, ...details } of sources.slice(0, maxCount)) {
    signal?.throwIfAborted();
    const limit = Math.min(maxBytes, maxTotal - total);
    const name = sanitizeFilename(filename, mimeType);
    if (load) {
      if (limit <= 0 || (bytes ?? 0) > limit) notices.push(`[附件 ${name} 超过大小限额，未接收]`);
      else try {
        const { data, mimeType: header } = await load(limit);
        signal?.throwIfAborted();
        if (!data.length || data.length > limit) throw tooLarge();
        const detected = detectMimeAndKind(data, mimeType ?? header, filename);
        if (kind === "audio" && transcript && detected.kind === "file" && detected.mimeType !== "application/octet-stream") {
          throw invalidArgument("渠道未返回有效的语音内容。");
        }
        if (detected.mimeType === "application/octet-stream" && kind === "audio") detected.kind = "audio";
        if (detected.mimeType === "application/octet-stream" && kind === "image") detected.kind = "image";
        attachments.push({ ...detected, ...details, ...(transcript && { transcript: transcript.slice(0, 16_000) }),
          filename: sanitizeFilename(filename, detected.mimeType), bytes: data.length, dataBase64: data.toString("base64") });
        total += data.length;
        continue;
      } catch {
        signal?.throwIfAborted();
        notices.push(unavailableNote ?? `[附件 ${name} 无法下载或超过大小限额，请在原渠道查看]`);
      }
    } else if (!transcript) {
      notices.push(unavailableNote ?? `[附件 ${name} 缺少可下载内容，请在原渠道查看]`);
    }
    if (kind === "audio" && transcript?.trim()) attachments.push({ kind, mimeType: mimeType ?? "application/octet-stream",
      filename: name, ...details, transcript: transcript.trim().slice(0, 16_000) });
  }
  if (sources.length > maxCount) notices.push("[每条消息最多接收 10 个附件，其余附件请在原渠道查看]");
  return { attachments, notices };
}

export function rasterAttachment(attachment: ChannelAttachment, data: Buffer) {
  const detected = detectMimeAndKind(data);
  return attachment.kind === "image" && CHAT_IMAGE_MIME_TYPES.some(mime => mime === detected.mimeType);
}

export function attachmentFailureNotice(attachment: ChannelAttachment, reason: string) {
  return `[附件提示：${sanitizeFilename(attachment.filename, attachment.mimeType)}，${reason}。请在 Shiko 客户端查看]`;
}

export function partialChannelDelivery(error: unknown, ids: readonly string[], message: string) {
  if (!ids.length) return error;
  const cause = isVortexError(error) ? error : unavailable(message);
  const sent = Array.isArray(cause.details?.deliveredExternalMessageIds) ? cause.details.deliveredExternalMessageIds : [];
  return new VortexError(cause.code, cause.message, { ...cause.details, deliveredExternalMessageIds: [...ids, ...sent] });
}

type MultipartPart = {
  name: string; data: string | Uint8Array; filename?: string; mimeType?: string;
};

export function encodeMultipartFormData(parts: readonly MultipartPart[]) {
  const boundary = "shiko-" + randomBytes(18).toString("hex");
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    const name = sanitizeFilename(part.name);
    const filename = part.filename === undefined ? "" : `; filename="${sanitizeFilename(part.filename)}"`;
    const mime = part.mimeType && mimePattern.test(part.mimeType) ? `Content-Type: ${part.mimeType}\r\n` : "";
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename}\r\n${mime}\r\n`),
      typeof part.data === "string" ? Buffer.from(part.data) : part.data, Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { contentType: "multipart/form-data; boundary=" + boundary, body: Buffer.concat(chunks) };
}
