// @vitest-environment node
import sharp from "sharp";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSenseIconBytes } from "@/lib/ludios-sense-icon-bytes";

const {cache} = vi.hoisted(() => ({ cache: new Map<string, {payload:string; expiresAt:string}>() }));
vi.mock("@/lib/db", () => ({
  getTechLaunchReadinessCache: async (key:string) => cache.get(key),
  saveTechLaunchReadinessCache: async (row:{cacheKey:string;payload:string;expiresAt:string}) => cache.set(row.cacheKey,row),
}));
const ios = "https://is1-ssl.mzstatic.com/image/thumb/artwork.png";
const android = "https://play-lh.googleusercontent.com/artwork";
const fetchIcon = vi.fn();
beforeEach(() => { cache.clear(); fetchIcon.mockReset(); vi.stubGlobal("fetch", fetchIcon); });
afterEach(() => vi.unstubAllGlobals());

it("returns decodable JPEG bytes, reuses them until expiry, and refreshes changed artwork", async () => {
  const png = await sharp({create:{width:256,height:256,channels:3,background:"red"}}).png().toBuffer();
  fetchIcon.mockImplementation(async () => new Response(new Uint8Array(png)));
  const icon = await getSenseIconBytes(ios);
  const bytes = Buffer.from(icon.data, "base64");
  expect(bytes.length).toBe(icon.byteLength);
  expect((await sharp(bytes).metadata()).format).toBe("jpeg");
  expect(icon.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(await getSenseIconBytes(ios)).toEqual(icon);
  expect(fetchIcon).toHaveBeenCalledTimes(1);
  cache.values().next().value!.expiresAt = new Date(0).toISOString();
  await getSenseIconBytes(ios);
  await getSenseIconBytes(android);
  expect(fetchIcon).toHaveBeenCalledTimes(3);
  expect(fetchIcon.mock.calls[0][1]).toMatchObject({redirect:"error",headers:{Accept:expect.any(String)}});
});

it("validates the source and image before caching", async () => {
  for (const url of [null, "https://is1-ssl.mzstatic.com.example.com/icon","http://play-lh.googleusercontent.com/icon"])
    await expect(getSenseIconBytes(url)).rejects.toBeInstanceOf(Response);
  expect(fetchIcon).not.toHaveBeenCalled();
  for (const body of ["not a picture", "<svg></svg>", new Uint8Array(2*1024*1024+1)])
    { fetchIcon.mockResolvedValueOnce(new Response(body)); await expect(getSenseIconBytes(ios)).rejects.toMatchObject({status:422}); }
  fetchIcon.mockResolvedValueOnce(new Response(null, {status:404}));
  await expect(getSenseIconBytes(ios)).rejects.toMatchObject({status:404});
  expect(cache.size).toBe(0);
});
