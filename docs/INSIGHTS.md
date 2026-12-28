# Account Insights

Account Insights shows the statistics Instagram shares about a professional account and collects the lifetime totals of a YouTube channel (see [YouTube](#youtube)), collected into your own database and read from there: the dashboard screen (**Insights**, `/insights`) and the REST API (`/api/v1/channels/{channelId}/insights…`) never call the platform when you open them. Collection runs in the existing worker process.

Insights is a **PRO** feature (the `insights` entitlement in the publishing area). One account (channel) is shown at a time; numbers of different accounts are never added together.

With collection on, a channel requiring sign-in returns `reason: token_required`. Account and Posts keep the latest readings below the sign-in prompt. Refresh and delay warnings stay hidden. Paused and disabled channels return `reason: channel_paused`.

## What release A covers

| Covered | Not covered yet |
| --- | --- |
| Instagram **account** level, one metric: **Reach** per day | Stories, watch-time metrics |
| Both Instagram logins (see below) | Audience demographics |
| Dashboard screen, REST API, local history | Facebook Page insights, results for a period on YouTube, TikTok, LinkedIn, X |
| Results of single posts and Reels (**Posts** tab and REST API, see below) | |

The Reach request follows the platform's published documentation; confirming it against a real account that has granted the additional permission is still pending, so treat the first numbers on your instance as the check. Connecting Facebook for Instagram does not give you Facebook Page statistics. A metric with the same name on another platform will not necessarily mean the same thing; the catalog the API returns states each metric's definition.

## Requirements

- A PRO licence that includes the publishing area. Without it the screen shows a lock, the API answers `402`, nothing is collected and the app never asks for extra access.
- An Instagram **Business or Creator** account. Personal accounts have no account statistics; the channel then reports "This account does not provide account statistics".
- A channel connected through a login that can carry the statistics permission:

| Login | Host | Permissions Insights needs |
| --- | --- | --- |
| Instagram through Facebook Login (also a managed connection with a User token) | `graph.facebook.com` | `instagram_basic`, `instagram_manage_insights`, `pages_read_engagement` |
| Instagram Business Login | `graph.instagram.com` | `instagram_business_basic`, `instagram_business_manage_insights` |

A Page-only token cannot read account statistics. Each login keeps its own grant: giving access on one does not grant it on the other, and reconnecting a login re-checks it. See [Meta connections](META_CONNECTIONS.md#instagram-insights-and-the-two-logins) for which app roles and review status you need.

## YouTube

Collected for a connected YouTube channel, through the YouTube Data API v3, as one reading per day of the **total so far**:

| Level | Numbers |
| --- | --- |
| Channel | subscribers, views |
| Video (public and unlisted, with a link; private videos are skipped) | views, likes, comments |

- Both ways of connecting a channel work, and no new Google consent is asked for. If Google refuses the read because the sign-in lacks the access, the status is *Additional access required*: connect the channel again.
- YouTube rounds the subscriber count down to three significant figures. A hidden subscriber count or hidden likes give no value, not zero.
- The API does not say which videos are Shorts, so all are listed as videos. Only videos published in the last 90 days are read, newest first, at most 200.
- No differences, percentages or sums are computed from these numbers, and there are no results for a period.
- A report shows the newest stored reading, from any day (the dates of a request do not limit it), and `comparisonPercent` is always `null`. A number the newest reading of the channel or video does not carry is `null`, not an earlier value.
- Quota: each list request costs 1 unit of the Google project's daily quota (10,000 by default), shared by every instance using that project. A run takes up to 9 units per channel. When the quota is exhausted, collection resumes after midnight Pacific time.
- **Removal.** YouTube data of a channel (numbers and videos) is deleted when the last successful read is older than 30 days, and when it is older than 6 days while the channel needs a new sign-in or has been removed. This also applies while collection is off or the licence does not cover Insights. A single video that has not been seen for 30 days (deleted, made private, or outside the newest videos that are read) is removed with its numbers. After reconnecting, collection starts again.
- On the dashboard, **Insights** shows **Subscribers** and **Views** as cards with the latest reading, without a chart, a comparison or a 7/30 day range. The **Posts** tab lists the videos with title, views, likes, comments and a link to YouTube. When access is missing, the button leads to connecting the channel again.

## Turn it on

Collection is **opt-in per channel** and off by default.

1. Open **Insights** and pick the channel.
2. Press **Turn on Insights**. The status becomes *Checking access* while a background check runs.
3. If the platform needs one more permission, the page says **Insights needs additional access** and offers **Grant Insights access**. That opens the platform's own login dialog asking only for the additional statistics permission. If you decline, press the button again later; the data you already collected stays and publishing and the Inbox keep working.
4. When access is confirmed the status is *Connected* and the first collection runs.

The API can switch collection on or off (`PATCH`), but granting access is always an interactive step in the dashboard.

## Statuses and what to do

| You see | Meaning | What to do |
| --- | --- | --- |
| Turn on Insights | Collection is off. Earlier data, if any, is shown. | Turn it on. |
| Collecting the first data | Access check or first collection in progress. | Wait a few minutes; if the card shows a next attempt time, it retries by itself then. The platform shares only recent days, so 30 days fill in over time. |
| Insights needs additional access | The login used for the channel lacks the statistics permission, or you declined it. | **Grant Insights access**. |
| Sign in again to keep collecting | The login used for Insights is no longer valid. | Reconnect the channel; publishing and Inbox report their own status on **Channels**. |
| This account does not provide account statistics | Not a professional account. | Switch the account type on Instagram. |
| Channel is paused | The channel is not active. | Reactivate the channel; collection resumes. |
| Showing data collected … Next attempt … | A request limit was reached or the platform did not answer. | Nothing; it retries by itself. **Refresh** does not shorten this wait. |
| Collection looks delayed | No success for over 48 hours, or a first collection with no progress for over 15 minutes. | Check that the worker process is running. This is a hint, not a diagnosis. |
| No data for this period yet | Collection works but nothing is stored for the range. | Wait for the next collection; the platform can deliver data up to 48 hours late. |

## How to read the numbers

- **Provider day.** A day is the platform's reporting day and is shown unchanged in every browser time zone. For Instagram, this is the Pacific-time day the value covers; its date can appear one day earlier than in the Instagram app. Instagram's app can also show slightly different values. Only sync timestamps ("Last sync") follow the viewer's zone.
- **No data is not zero.** A day with no stored value is a gap (`null`, a break in the line, "—" in the table). `"0"` is a value the platform reported as zero and is a point on the axis.
- **Reach is not additive.** Unique people reached on different days overlap, so daily reach is never summed. The card for a 7 or 30 day range uses the platform's stored unique total for that exact period. If that observation is missing, the dashboard shows the stored total of the same-length period ending one day earlier, with its dates and no comparison; without that one too it shows "—" and "Total not available for unique metrics" (`unique_range_unavailable`, which the API keeps reporting for the requested period). The chart and table show the daily values.
- **Provisional.** The platform can revise the last 48 hours; those days use a dashed line and are marked "(provisional)".
- **Partial.** A day whose start time is only estimated from the platform's end time is marked "(partial)". It stays visible but is left out of totals, so a total is never built from estimated boundaries.
- **Comparisons.** A percentage against the previous period appears only when both periods are complete and equal in length, and never when the previous value is 0.
- **Large numbers** are stored and returned as exact decimal strings; the table does not round them.

## Results of single posts

The same collection also reads recent posts and Reels, published up to **90 days** ago, with their totals since publishing: views, reach, likes, comments, saves, shares and interactions. When the platform refuses the statistics for a page of posts, the basic like and comment counts are stored instead.

- The numbers can lag up to **48 hours**, and `reach` is **estimated** by the platform.
- A number the platform did not send is `null`, not `0`, and never replaces a value stored earlier.

On the dashboard, **Insights → Posts** (shown for channels with post results) lists them: type, start of the caption, publish date, every number above and a link to the post. A missing number shows as "—". The list starts with the newest post and can be sorted by any number, 25 posts per page. The 7/30 day range does not apply here, because the numbers are totals since publishing. Opening the tab never calls the platform.

## Collection schedule and limits

- A sweep runs every 15 minutes; each channel is collected about once a day, shortly after the platform's day changes (Pacific midnight for Instagram): the run is due 5 to 35 minutes into the new day and starts with the next sweep.
- Each run re-reads the last 1, 2, 3 and 7 days to pick up platform corrections. History is backfilled in bounded steps up to 90 days, current days first.
- One run makes at most 10 platform requests for account statistics, plus at most 4 pages of 25 posts. A page the platform refuses is asked once more without statistics, so one run makes at most 18 requests.
- At most 120 Insights requests per channel per 24 hours, shared by the schedule, backfill and refresh; at most two at once per instance and one per channel. Publishing and message sending take priority.
- After a failure the retry waits 1, 5, 15, then 60 minutes (with jitter), then the next cycle. A longer wait requested by the platform is always respected. When the platform reports high usage collection slows down and stops new requests.
- **Refresh** queues one run, at most once per 15 minutes per channel. It never publishes or sends anything.

## REST API

Authenticate with an API key. Reading needs `stats:read`; switching collection and refreshing need `channels:write`. Responses use the usual `{ data, error, meta }` shape and are listed in the OpenAPI spec at `/api/docs`.

```bash
CH=00000000-0000-4000-8000-000000000001   # your channel id

# status (never contacts the platform)
curl -H "Authorization: Bearer sk_live_…" "$APP_URL/api/v1/channels/$CH/insights"

# turn collection on
curl -X PATCH -H "Authorization: Bearer sk_live_…" -H "Content-Type: application/json" \
  -d '{"collectionMode":"on"}' "$APP_URL/api/v1/channels/$CH/insights"

# stored daily values: provider days [from, to), 1 to 90 days
curl -H "Authorization: Bearer sk_live_…" \
  "$APP_URL/api/v1/channels/$CH/insights/account?from=2026-11-01&to=2026-11-08&metrics=reach"

# stored post results: newest first, or sort=views|reach|likes|comments|saved|shares|total_interactions
curl -H "Authorization: Bearer sk_live_…" \
  "$APP_URL/api/v1/channels/$CH/insights/posts?sort=views&limit=25"

# queue a collection run
curl -X POST -H "Authorization: Bearer sk_live_…" "$APP_URL/api/v1/channels/$CH/insights/refresh"
```

- `from` and `to` are provider days; `to` is exclusive. The API accepts at most **90 days**; the dashboard offers 7 and 30.
- Every value is an exact decimal string (`"1504"`), never a JSON number. `"0"` is observed zero; `null` or a missing day is no data.
- `data.summary` gives per-metric totals only where they are valid. For reach, an exact stored `[from,to)` observation supplies `value`; otherwise it is `null` with `reason: "unique_range_unavailable"`. The worker collects the current 7 and 30 day windows; arbitrary API ranges need an exact stored match.
- Series rows carry `provisional`, `partial` and `stale` flags, and `meta.coverage` repeats the requested days.
- `insights/posts`: `limit` 1 to 50 (default 25); pass `meta.next_cursor` back as `cursor` with the same `sort`. `sort=published` (default) lists newest first; a metric lists largest first, posts without it last. Sorting by a metric follows the stored values, so a collection run between two pages can move a post: start again from the first page then. `updatedAt` is the latest read that delivered any of the row's numbers.
- Errors: `400` invalid range, metric, sort, limit or cursor, `402` PRO required, `404` channel not in this workspace, `422` platform without Insights, `429` for refresh while a cooldown or provider backoff is active (`Retry-After` and `error.details.next_retry_at` say when).

## What is stored, for how long, and what removes it

Account Insights are stored in your database, per workspace, and nowhere else. They are **not** part of the anonymous usage report (see [PRIVACY](PRIVACY.md)).

- Daily values are kept 400 days; range caches 7 days. Older rows are pruned automatically. YouTube data leaves sooner, see [YouTube](#youtube).
- For each post: its type, publish time, the beginning of the caption (up to 280 characters), its link and the numbers above. A post no longer listed by the platform is removed after 400 days.
- Turning Insights **off** stops collection and keeps stored data until it expires.
- If the licence stops covering Insights, collection stops and the screen and API lock; stored data stays untouched and is shown again when the licence returns.
- Deleting the channel deletes its Insights data.

## For developers

Insights is a capability of the publishing `Provider` pattern, independent of publishing: a channel reports whether its platform supports it and, separately, whether it has access now. Metric semantics (label, unit, aggregation, chart) come from a per-platform catalog; storage, status, API and screen are shared, so another platform adds a connector and a catalog rather than tables.

- Contract and catalog: [`src/lib/insights/types.ts`](../src/lib/insights/types.ts), [`metric-catalog.ts`](../src/lib/insights/metric-catalog.ts), [`instagram/catalog.ts`](../src/lib/insights/instagram/catalog.ts), [`youtube/`](../src/lib/insights/youtube)
- Collection: [`sync.ts`](../src/lib/insights/sync.ts), [`schedule.ts`](../src/lib/insights/schedule.ts); read model: [`service.ts`](../src/lib/insights/service.ts)
- Consent: [`consent.ts`](../src/lib/insights/consent.ts)
- API: [`src/server/handlers/v1`](../src/server/handlers/v1) and [`openapi.ts`](../src/lib/api/openapi.ts); screen: [`insights.ts`](../src/server/ui/sections/insights.ts)
- Vocabulary: [domain glossary](domain-glossary.md#insights)
