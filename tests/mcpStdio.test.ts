import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

type TextResult = { type: "text"; text: string };

const detailUrl = "https://www.data.go.kr/data/15006969/standard.do";

const fixtureFetch = `
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.origin === "https://api.odcloud.kr" &&
      url.pathname === "/api/GetSearchDataList/v1/searchData" &&
      url.searchParams.get("serviceKey") === "fixture-key" && init.method === "POST") {
    return Response.json({ statusCode: 200, result: { data: [{
      dataId: "15006969",
      dataName: "버스 정류장 표준데이터",
      dataType: "STD",
      organization: "테스트 기관",
      detailPageUrl: "${detailUrl}",
    }] }});
  }
  if (url.href === "https://www.data.go.kr/catalog/15006969/standard.json") {
    return Response.json({ name: "버스 정류장 표준데이터", creator: { name: "테스트 기관" } });
  }
  throw new Error("Unexpected request to " + url.origin + url.pathname);
};`;

describe("MCP stdio", () => {
  it("lists tools and lets a standard recommendation round-trip through refine", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "public-data-api-finder-test-"));
    const client = new Client({ name: "mcp-stdio-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import", import.meta.resolve("tsx"),
        "--import", "data:text/javascript," + encodeURIComponent(fixtureFetch),
        fileURLToPath(new URL(
          process.env.MCP_TEST_BUILT === "1" ? "../dist/server.js" : "../src/server.ts",
          import.meta.url,
        )),
      ],
      cwd,
      stderr: "pipe",
    });

    const invalidMessages: Error[] = [];
    transport.onerror = (error) => invalidMessages.push(error);
    client.onerror = (error) => invalidMessages.push(error);
    try {
      // Exercise the documented .env setup in a separate, temporary directory.
      await writeFile(join(cwd, ".env"), "PUBLIC_DATA_SERVICE_KEY=fixture-key\n");
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe("public-data-api-finder");
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
        "recommend_public_apis_for_idea", "search_public_datasets",
        "get_dataset_detail", "refine_recommendations",
      ]);

      async function call(name: string, args: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const content = (Array.isArray(result.content) ? result.content[0] : undefined) as TextResult;
        expect(content?.type).toBe("text");
        return JSON.parse(content.text);
      }

      const recommendation = await call("recommend_public_apis_for_idea", {
        ideaText: "버스 정류장",
      });
      expect(recommendation.recommendations).toMatchObject([{ type: "STD", detailUrl }]);
      expect(await call("refine_recommendations", {
        previousResults: recommendation.recommendations,
        providerIncludes: "테스트",
      })).toEqual({
        recommendations: recommendation.recommendations,
      });
      expect(await call("search_public_datasets", { query: "버스" })).toMatchObject({
        items: [{ title: "버스 정류장 표준데이터", detailUrl }],
      });
      expect(await call("get_dataset_detail", { detailUrl })).toMatchObject({
        title: "버스 정류장 표준데이터", provider: "테스트 기관",
      });
      expect(invalidMessages).toEqual([]);
    } finally {
      await client.close();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15_000);
});
