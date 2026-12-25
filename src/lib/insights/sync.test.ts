import { expect, it, vi } from "vitest";
vi.mock("@/lib/db",()=>({db:{}}));
vi.mock("@/lib/license/gate",()=>({requireFeature:vi.fn()}));
vi.mock("./catalog",()=>({getInsightsConnector:vi.fn()}));
vi.mock("./credentials",()=>({resolveInsightCredential:vi.fn()}));
import { dailyDue, retryDue, usageDue, collectionQueries, insightLane } from "./schedule";
it("corrects recent provider windows before bounded history", () => {
  const now = new Date("2026-11-08T12:00:00Z");
  const queries = collectionQueries(now, "account", ["reach"], {version:1});
  expect(queries.slice(0,4).map(q=>q.from.slice(0,10))).toEqual(["2026-11-07","2026-11-06","2026-11-05","2026-11-01"]);
  expect(queries.length).toBeLessThanOrEqual(10);
  expect(queries.every(q=>Date.parse(q.from)>=Date.parse("2026-08-10T00:00:00Z"))).toBe(true);
  expect(collectionQueries(now,"account",["reach"],{version:1,cursor:"2026-10-01T00:00:00.000Z"})[4].to).toBe("2026-10-01T00:00:00.000Z");
});
it("keeps retry floors, daily jitter and usage deferrals", () => {
  const now=new Date("2026-11-08T12:00:00Z");
  expect(retryDue(now,1,0,()=>0).getTime()-now.getTime()).toBe(60000);
  expect(retryDue(now,1,172800,()=>0).getTime()-now.getTime()).toBe(172800000);
  expect(usageDue(now,80,null)?.getTime()).toBe(now.getTime()+900000);
  expect(usageDue(now,90,null)?.getTime()).toBe(now.getTime()+3600000);
  expect(usageDue(now,20,120)?.getTime()).toBe(now.getTime()+120000);
  expect(insightLane("ws","shared")).toBe(insightLane("ws","shared"));
});
it.each([
  ["the next morning after an afternoon read", "America/Los_Angeles", "2026-12-25T14:45:00Z", "2026-12-26T08:05:00Z", "2026-12-26T08:35:00Z"],
  ["a read just before the provider's day starts", "America/Los_Angeles", "2026-12-26T07:59:00Z", "2026-12-26T08:05:00Z", "2026-12-26T08:35:00Z"],
  ["the night clocks go forward", "America/Los_Angeles", "2027-03-14T14:45:00Z", "2027-03-15T07:05:00Z", "2027-03-15T07:35:00Z"],
  ["the night clocks go back", "America/Los_Angeles", "2026-10-31T14:45:00Z", "2026-11-01T07:05:00Z", "2026-11-01T07:35:00Z"],
  ["a platform without a day zone", undefined, "2026-12-25T14:45:00Z", "2026-12-26T00:05:00Z", "2026-12-26T00:35:00Z"],
])("schedules the daily read soon after the provider's day starts: %s", (_name, zone, now, earliest, latest) => {
  expect(dailyDue(new Date(now), zone, () => 0).toISOString()).toBe(new Date(earliest).toISOString());
  expect(dailyDue(new Date(now), zone, () => 1).toISOString()).toBe(new Date(latest).toISOString());
});
it("never schedules the daily read later than a day and an hour ahead", () => {
  // 25-hour provider day, read right after it started.
  const now = new Date("2026-11-01T07:00:01Z");
  expect(dailyDue(now, "America/Los_Angeles", () => 0).getTime() - now.getTime()).toBe(24 * 3600000);
});
it("collects exact UI ranges before history within the ten-request budget across DST", () => {
  const queries = collectionQueries(new Date("2026-11-07T12:00:00Z"), "account", ["reach"], {version:1}, {timeZone:"America/Los_Angeles", rangeMetrics:["reach"]});
  expect(queries).toHaveLength(10);
  expect(queries.slice(4,6)).toEqual([7,30].map(days => ({level:"account",subjectKey:"account",metrics:["reach"],grain:"range",from:days===7?"2026-10-31T07:00:00.000Z":"2026-10-08T07:00:00.000Z",to:"2026-11-07T08:00:00.000Z"})));
});
it("uses the same provider date as the UI before Pacific midnight", () => {
  const ranges = collectionQueries(new Date("2026-11-07T04:00:00Z"), "account", ["reach"], {version:1}, {timeZone:"America/Los_Angeles",rangeMetrics:["reach"]}).filter(q=>q.grain==="range");
  expect(ranges.map(q=>q.to)).toEqual(["2026-11-06T08:00:00.000Z","2026-11-06T08:00:00.000Z"]);
});
