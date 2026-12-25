import { html } from "hono/html";
import { t } from "@/lib/i18n";
import type { PostReport, PostResult } from "@/lib/insights/service";
import { localTime } from "../components/format";
import { formatMetricValue } from "./insights-chart";
import { insightsHref, type InsightsQuery } from "./insights-data";

type Html = ReturnType<typeof html>;

const KINDS: Record<PostResult["kind"], string> = { image: "Photo", video: "Video", reel: "Reel", carousel: "Carousel", short: "Short", unknown: "Post" };

const isHttps = (url: string | null): url is string => !!url && URL.canParse(url) && new URL(url).protocol === "https:";

/** A link that swaps the screen in place and works as a plain link without scripting. */
export const screenLink = (q: Partial<InsightsQuery>, label: string, cls: string, current = false) => {
  const href = insightsHref(q);
  return html`<a class="${cls}" href="${href}" hx-get="${href}" hx-target="#insights-root" hx-swap="outerHTML" hx-push-url="true" ${current ? html`aria-current="page"` : ""}>${label}</a>`;
};

/** Columns come from the post metric catalog, so another platform brings its own numbers. */
export function postsList(report: PostReport, platform: string): Html {
  const row = (post: PostResult) => html`<tr>
      <th scope="row"><span class="ins-post-meta">${KINDS[post.kind]} · ${localTime(new Date(post.publishedAt))}</span>
        <span class="ins-post-text">${post.caption || t("insights.posts.noCaption")}</span>
        ${isHttps(post.permalink) ? html`<a class="ins-post-link" href="${post.permalink}" target="_blank" rel="noopener noreferrer">${t("insights.posts.open", { platform })}</a>` : ""}</th>
      ${report.catalog.map((m) => {
        const value = post.metrics[m.key];
        return html`<td data-label="${m.label}">${value == null ? "—" : formatMetricValue(m, value)}</td>`;
      })}
    </tr>`;
  return html`<div class="ins-posts"><table>
    <thead><tr><th scope="col">Post</th>${report.catalog.map((m) => html`<th scope="col">${m.label}</th>`)}</tr></thead>
    <tbody>${report.posts.map(row)}</tbody>
  </table></div>`;
}

/** The "Posts" tab: freshness caption, sort, list and paging. `source` names who may still revise the numbers. */
export function postsView(report: PostReport, q: InsightsQuery, platform: string, source: string | null, sortForm: (control: Html) => Html): Html {
  const updated = report.posts.map((p) => p.updatedAt ?? p.lastSeenAt).sort().at(-1);
  const options = [{ key: "published", label: "Newest" }, ...report.catalog];
  const paging = [
    q.cursor ? screenLink({ ...q, cursor: "" }, "Back to first page", "btn btn-secondary") : "",
    report.nextCursor ? screenLink({ ...q, cursor: report.nextCursor }, "Next", "btn btn-secondary") : "",
  ];
  const sort = sortForm(html`<label><span class="sr-only">Sort by</span>
    <select class="input" name="sort" aria-label="Sort by">${options.map((o) => html`<option value="${o.key}" ${o.key === report.sort ? "selected" : ""}>${o.label}</option>`)}</select>
    </label><noscript><button type="submit" class="btn btn-secondary">Show</button></noscript>`);
  if (!report.posts.length) return html`<section class="ins-state" role="status"><h2>${t("insights.posts.empty.title")}</h2><p>${t("insights.posts.empty.body")}</p></section>${paging}`;
  return html`<p class="ins-sub">Totals since publishing · updated ${localTime(new Date(updated!))}.${source ? ` ${t("insights.posts.delay", { source })}` : ""}</p>
    ${sort}${postsList(report, platform)}<nav class="ins-pages" aria-label="Pages">${paging}</nav>`;
}
