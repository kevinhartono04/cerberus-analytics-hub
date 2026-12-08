import { createHash } from "node:crypto";
import sharp from "sharp";
import { getTechLaunchReadinessCache, saveTechLaunchReadinessCache } from "@/lib/db";

const sourceLimit = 2 * 1024 * 1024;
const cacheDays = 30;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function storeImageUrl(value: string | null) {
  if (!value) throw new Response("This listing has no icon", { status: 404 });
  const url = new URL(value);
  const trusted = /^is\d+(?:-ssl)?\.mzstatic\.com$/.test(url.hostname) || /^(?:play-lh|lh[0-9]+)\.googleusercontent\.com$/.test(url.hostname);
  if (!trusted || url.protocol !== "https:" || url.port || url.username || url.password)
    throw new Response("This listing has no supported store icon", { status: 422 });
  return url;
}

async function readSource(url: URL) {
  const response = await fetch(url, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
    headers: { Accept: "image/jpeg,image/png,image/webp" },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Response("Store icon unavailable", { status: response.status === 404 || response.status === 410 ? 404 : 502 });
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.length;
    if (length > sourceLimit) {
      await reader.cancel();
      throw new Response("Store icon exceeds the source limit", { status: 422 });
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks, length);
}

async function thumbnail(source: Buffer) {
  const image = sharp(source, { limitInputPixels: 4096 * 4096 });
  const metadata = await image.metadata();
  if (!["jpeg", "png", "webp"].includes(metadata.format ?? ""))
    throw new Error("Unsupported image");
  // Keep the text-only Liz bridge payload small enough to pass into her report.
  const jpeg = (size: number) => image.clone().rotate().resize(size, size, { fit: "contain", background: "#fff" })
    .flatten({ background: "#fff" }).jpeg({ quality: 70 }).toBuffer();
  const bytes = await jpeg(112);
  return bytes.length <= 4096 ? bytes : jpeg(64);
}

export async function getSenseIconBytes(value: string | null) {
  const url = storeImageUrl(value);
  // A changed store artwork URL invalidates the bytes even during the cache TTL.
  const cacheKey = "sense:icon-jpeg:v1:" + digest(url.href);
  const saved = await getTechLaunchReadinessCache(cacheKey, 16 * 1024);
  let bytes: Buffer;
  if (saved?.expiresAt && saved.expiresAt > new Date().toISOString()) {
    bytes = Buffer.from(saved.payload, "base64");
  } else {
    const source = await readSource(url);
    try { bytes = await thumbnail(source); }
    catch { throw new Response("Store icon could not be decoded", { status: 422 }); }
    await saveTechLaunchReadinessCache({ cacheKey, payload: bytes.toString("base64"), createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + cacheDays * 86400000).toISOString() });
  }
  return { mimeType: "image/jpeg", byteLength: bytes.length, sha256: digest(bytes), data: bytes.toString("base64") };
}
