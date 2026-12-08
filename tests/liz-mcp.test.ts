// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { POST } from "@/app/api/mcp/route";
import { getSenseProgress } from "@/lib/ludios-sense";
import { addGame } from "@/lib/game-registry";

vi.mock("@/lib/ludios-sense", async original => ({...await original<typeof import("@/lib/ludios-sense")>(),getSenseProgress:vi.fn()}));
vi.mock("@/lib/game-registry", () => ({ registeredGames: vi.fn(async () => []), addGame: vi.fn() }));
const token = "liz_" + "a".repeat(43);
const url = new URL("https://example.test/api/mcp");
beforeEach(() => { vi.stubEnv("CEREBRAL_LIZ_TOKEN_SHA256", createHash("sha256").update(token).digest("hex")); });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("authenticates discovery and rejects cross-origin requests", async () => {
  expect((await POST(new Request(url, { method: "POST" }))).status).toBe(401);
  expect((await POST(new Request(url, { method: "POST", headers: {
    origin: "https://other.test", authorization: "Bearer " + token,
  } }))).status).toBe(403);
});

it("negotiates with an MCP client, discovers Liz's capabilities, and calls the authenticated game handler", async () => {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: "Bearer " + token } },
    fetch: async (input, init) => {
      const req = new Request(input, init);
      return req.method === "POST" ? POST(req) : new Response(null, { status: 405 });
    },
  });
  const client = new Client({ name: "liz-access-test", version: "1" });
  try {
    await client.connect(transport);
    const catalog = await client.listTools();
    expect(catalog.tools.map(t => t.name).sort()).toEqual([
      "create_game", "create_spec", "get_spec", "list_games", "list_specs", "update_spec",
      "sense_start", "sense_usage", "sense_cache", "sense_status", "sense_continue", "sense_pause",
      "sense_resume", "sense_report", "sense_game", "sense_icons", "sense_watchlist",
    ].sort());
    vi.mocked(addGame).mockResolvedValue({ name: "testgame", appId: 100, bundleId: "test.game",
      adjustIosConfigured: false, adjustAndroidConfigured: false });
    const args = { name: "testgame", appId: 100, bundleId: "test.game" };
    const result = await client.callTool({ name: "create_game", arguments: args });
    expect(result.isError).toBe(false);
    expect(addGame).toHaveBeenCalledWith(expect.objectContaining(args), "service:liz");
    vi.mocked(getSenseProgress).mockRejectedValueOnce(new Response("Scan not found", {status:404}));
    const missing = await client.callTool({name:"sense_status",arguments:{jobKey:"sense:v1:"+"a".repeat(64)}});
    expect(missing).toMatchObject({isError:true,content:[{type:"text",text:JSON.stringify({error:"Scan not found",status:404})}]});
    const invalid = await client.callTool({ name: "create_game", arguments: {} });
    expect(invalid.isError).toBe(true);
    expect(addGame).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});
