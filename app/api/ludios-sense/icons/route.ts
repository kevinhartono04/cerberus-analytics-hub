import { measureSenseTransfer } from "@/lib/ludios-sense-transfer";
import { NextResponse } from "next/server";
import { z, ZodError } from "zod";
import { jsonError } from "@/lib/auth";
import { requireSenseReportingUser } from "@/lib/ludios-sense-auth";
import { getSenseProgress, getSenseGame } from "@/lib/ludios-sense";
import { getSenseIcons } from "@/lib/ludios-sense-icons";
import { getSenseIconBytes } from "@/lib/ludios-sense-icon-bytes";
import { senseIdentity } from "@/lib/ludios-sense-presentation";
export const runtime = "nodejs";
export async function POST(request: Request) {
  return measureSenseTransfer("icons",()=>handle(request));
}

async function handle(request: Request) {
  try {
    await requireSenseReportingUser(request, "icons");
    const input = z.object({ jobKey: z.string().regex(/^sense:v1:[a-f0-9]{64}$/), store: z.enum(["ios","android"]), appIds: z.array(z.string().min(1).max(200)).min(1).max(100), format: z.enum(["metadata","bytes"]).default("metadata") }).parse(await request.json());
    if (input.format === "bytes" && input.appIds.length !== 1) throw new Response("Request one listing per icon download", {status:400});
    const { result } = await getSenseProgress(input.jobKey);
    if (!result) throw new Response("Report unavailable", { status: 404 });
    const ids = [...new Set(input.appIds)];
    const games = await Promise.all(ids.map(async id => {
      try { return await getSenseGame(input.jobKey,id,input.store,result.generatedAt); }
      catch(error) { if(error instanceof Response && [404,409].includes(error.status)) return null; throw error; }
    }));
    if (games.some(g => !g)) throw new Response("Invalid game selection", { status: 400 });
    const metadata = await getSenseIcons(games as NonNullable<typeof games[number]>[], input.store, result.filters.countries.includes("US") ? "US" : result.filters.countries[0]);
    const identities = Object.fromEntries(ids.map(id => [id, senseIdentity(input.store, id, metadata.unifiedIds[id])]));
    if (input.format === "metadata") return NextResponse.json({ ...metadata, identities });
    const id = ids[0];
    const image = await getSenseIconBytes(metadata.icons[id]);
    if (request.headers.get("accept") === image.mimeType) {
      return new Response(new Uint8Array(Buffer.from(image.data, "base64")), { headers: {
        "Content-Type": image.mimeType, "Content-Length": String(image.byteLength), "Cache-Control": "private, no-store",
      } });
    }
    return NextResponse.json({ ...metadata, identities, image }, {headers: {"Cache-Control":"private, no-store"}});
  } catch (error) {
    if (error instanceof ZodError) return NextResponse.json({ error: "Invalid game selection" }, { status: 400 });
    return jsonError(error);
  }
}
