import { z, ZodError } from "zod";
import { jsonError } from "@/lib/auth";
import { requireSenseReportingUser } from "@/lib/ludios-sense-auth";
import { getSenseReportPage } from "@/lib/ludios-sense";
import { senseJsonResponse } from "@/lib/ludios-sense-response";
import { measureSenseTransfer } from "@/lib/ludios-sense-transfer";

import { senseIdentity } from "@/lib/ludios-sense-presentation";

export const runtime = "nodejs";
export async function POST(request: Request) {
  return measureSenseTransfer("report",async()=>{
    try {
      await requireSenseReportingUser(request, "report");
      const input = z.object({jobKey:z.string().regex(/^sense:v1:[a-f0-9]{64}$/),generatedAt:z.string().datetime(),revision:z.string().datetime().optional(),scope:z.enum(["all","shortlist"]).default("all"),page:z.number().int().min(0).max(511).default(0)}).parse(await request.json());
      const page = await getSenseReportPage(input.jobKey,input.generatedAt,input.page,input.revision,input.scope);
      return senseJsonResponse({ ...page, result: { ...page.result,
        games: page.result.games.map(game => ({ ...game, ...senseIdentity(game.store, game.appId, game.unifiedAppId) })),
      } });
    } catch(error) {
      if (error instanceof ZodError) return Response.json({error:"Invalid report page"},{status:400});
      return jsonError(error);
    }
  });
}
