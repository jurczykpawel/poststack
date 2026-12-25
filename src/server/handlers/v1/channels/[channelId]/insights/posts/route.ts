import { ApiErrors, ok } from "@/lib/api/response";
import { readPostReport, type PostsQuery } from "@/lib/insights/service";
import { authorizeInsights, type InsightParams } from "../route";

export const runtime = "nodejs";

const PARAMETERS = new Set(["sort", "limit", "cursor"]);

function parseQuery(url: URL): PostsQuery | string {
  if (url.search.length > 2049) return "Query string exceeds 2048 characters";
  for (const name of new Set(url.searchParams.keys())) {
    if (!PARAMETERS.has(name)) return `Unknown query parameter: ${name.slice(0, 64)}`;
    if (url.searchParams.getAll(name).length > 1) return `Repeated query parameter: ${name}`;
  }
  const sort = url.searchParams.get("sort"), limit = url.searchParams.get("limit"), cursor = url.searchParams.get("cursor");
  return { ...(sort === null ? {} : { sort }), ...(limit === null ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : NaN }), ...(cursor === null ? {} : { cursor }) };
}

// GET /api/v1/channels/:channelId/insights/posts — stored results of single posts, keyset-paged
export async function GET(request: Request, params: InsightParams): Promise<Response> {
  const ref = await authorizeInsights(request, params, "stats:read");
  if (ref instanceof Response) return ref;
  const query = parseQuery(new URL(request.url));
  if (typeof query === "string") return ApiErrors.badRequest(query);
  const { posts, sort, nextCursor } = await readPostReport(ref, query);
  return ok(posts, { sort, has_more: nextCursor !== null, next_cursor: nextCursor });
}
