import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GET, POST, PUT } from "@/app/api/service/[...path]/route";
import { POST as start } from "@/app/api/ludios-sense/route";
import { POST as usage } from "@/app/api/ludios-sense/usage/route";
import { POST as cache } from "@/app/api/ludios-sense/cache/route";
import { POST as status } from "@/app/api/ludios-sense/status/route";
import { POST as advance } from "@/app/api/ludios-sense/continue/route";
import { POST as report } from "@/app/api/ludios-sense/report/route";
import { POST as recent } from "@/app/api/ludios-sense/recent/route";
import { POST as game } from "@/app/api/ludios-sense/game/route";
import { POST as icons } from "@/app/api/ludios-sense/icons/route";
import { gameInputSchema } from "@/lib/game-catalog";
import { generatedSpecSchema } from "@/lib/types";
import { senseRequestSchema } from "@/lib/ludios-sense-types";

const jobKey = z.string().regex(/^sense:v1:[a-f0-9]{64}$/);
const job = z.object({ jobKey });
const store = z.enum(["android", "ios"]);
const appId = z.string().min(1).max(200);
const empty = z.object({}).strict();

export function createLizMcpServer(authorization: string) {
  const server = new McpServer({ name: "cerebral", version: "1.0.0" });
  // Requests go straight to the allowed handlers in this process. The caller
  // supplies tool arguments only. Credentials stay within this request.
  function localRequest(method: string, body?: unknown) {
    return new Request("https://cerebral.internal/api/mcp", {
      method, headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function result(pending: Promise<Response>): Promise<CallToolResult> {
    const response = await pending;
    let text = response.status >= 500 ? "Cerebral operation failed" : await response.text();
    if (!response.ok) {
      let error = text || "Cerebral operation failed";
      try {
        const body = JSON.parse(text);
        if (typeof body?.error === "string") error = body.error;
      } catch { /* Some saved-report handlers return a plain-text reason. */ }
      text = JSON.stringify({ error, status: response.status });
    }
    return { isError: !response.ok, content: [{ type: "text", text }] };
  }

  function service(method: "GET" | "POST" | "PUT", path: string[], body?: unknown) {
    const handler = { GET, POST, PUT }[method];
    return result(handler(localRequest(method, body), { params: Promise.resolve({ path }) }));
  }
  function sense(handler: (r: Request) => Promise<Response>, args: unknown) {
    return result(handler(localRequest("POST", args)));
  }
  function tool<S extends z.ZodObject>(name: string, description: string, schema: S,
    run: ToolCallback<S>, readOnly = false) {
    server.registerTool<never, S>(name, { description, inputSchema: schema, annotations: { readOnlyHint: readOnly } }, run);
  }

  tool("list_games", "List registered games and Liz's game permissions.", empty, () => service("GET", ["games"]), true);
  tool("create_game", "Register a new game with verified app and bundle IDs. A duplicate returns a conflict.", gameInputSchema, args => service("POST", ["games"], args));
  tool("list_specs", "List saved spec summaries.", empty, () => service("GET", ["specs"]), true);
  tool("get_spec", "Read a full saved spec by ID.", z.object({ id: z.string().min(1) }), ({ id }) => service("GET", ["specs", id]), true);
  tool("create_spec", "Create a full spec. Cerebral assigns a new ID on each successful call.", generatedSpecSchema.omit({ id: true }), args => service("POST", ["specs"], args));
  tool("update_spec", "Replace an existing spec with the full document. Use get_spec first.", generatedSpecSchema, args => service("PUT", ["specs", args.id], args));
  tool("sense_usage", "Read request allowance and cache availability for a date and market selection.", senseRequestSchema, args => sense(usage, args), true);
  tool("sense_cache", "Find a saved run or derive a subset using cached data.", senseRequestSchema, args => sense(cache, args));
  tool("sense_start", "Start or reuse a Sense collection. A fresh run can consume request allowance.", senseRequestSchema, args => sense(start, args));
  tool("sense_status", "Read a job's progress.", job, args => sense(status, args), true);
  tool("sense_pause", "Pause the specified Sense job.", job, args => sense(status, { ...args, action: "pause" }));
  tool("sense_resume", "Resume a paused Sense job.", job, args => sense(status, { ...args, action: "resume" }));
  tool("sense_continue", "Continue a running unpaused queue job with an inactive worker.", job, args => sense(advance, args));
  tool("sense_report", "Read a saved report page. Start at page zero, use result.generatedAt and pass reportRevision as revision if supplied.", job.extend({
    generatedAt: z.string().datetime(), revision: z.string().datetime().optional(),
    scope: z.enum(["all", "shortlist"]).optional(), page: z.number().int().min(0).max(511).optional(),
  }), args => sense(report, args), true);
  tool("sense_watchlist", "Read follow-up candidates for a saved job.", job, args => sense(recent, args), true);
  tool("sense_game", "Read chart history for a store listing in a report.", job.extend({
    store, appId, generatedAt: z.string().datetime().optional(),
  }), args => sense(game, args), true);
  tool("sense_icons", "Get store icon URLs and verified game identities. Set format to bytes with one appId for a cached JPEG in image.data (base64). Match listings by listingKey or by equal non-null gameKey across stores.", job.extend({
    store, appIds: z.array(appId).min(1).max(100), format: z.enum(["metadata", "bytes"]).optional(),
  }), args => sense(icons, args));
  return server;
}
