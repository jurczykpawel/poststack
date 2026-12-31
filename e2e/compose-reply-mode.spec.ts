import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro } from "./helpers";

test("compose sets comment auto-reply to Both: saved post has replyMode both + commentReplyText", async ({ page }) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let workspaceId = "";
  try {
    const { rows: [ch] } = await client.query("select workspace_id from channels where platform='instagram' limit 1");
    workspaceId = ch.workspace_id;
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.getByLabel("Title (internal)").fill("Reply mode E2E");
    await page.getByLabel("Media URL", { exact: true }).fill("https://example.com/reply.jpg");
    const automation = page.locator("details.auto").filter({ has: page.locator("summary", { hasText: "Instagram" }) });
    await automation.locator("summary").click();
    await automation.getByLabel(/Comment → DM/).check();
    await automation.getByLabel("Keyword", { exact: true }).fill("LINK");
    await expect(automation.getByLabel("Public reply text")).toHaveCount(0);
    await automation.getByLabel("Reply with").selectOption("both");
    await automation.getByLabel("Public reply text").fill("Sent you a DM!");
    await page.goto("/settings/license");
    await page.goBack();
    await expect(page.getByLabel("Media URL", { exact: true })).toHaveValue("https://example.com/reply.jpg");
    await expect(automation.getByLabel("Public reply text")).toHaveValue("Sent you a DM!");
    if (!(await automation.getByLabel("DM to send").isVisible())) await automation.locator("summary").click();
    await automation.getByLabel("DM to send").fill("Here is the link");
    await page.locator("form.compose-form button[type='submit']").click();
    await expect(page).toHaveURL(/\/content\//);
    const { rows } = await client.query("select auto_reply from posts where workspace_id=$1 and platform='instagram' and content_id in (select id from content where title='Reply mode E2E' and workspace_id=$1)", [workspaceId]);
    expect(rows[0].auto_reply).toMatchObject({ replyMode: "both", commentReplyText: "Sent you a DM!", dmText: "Here is the link", responseType: "text" });
  } finally {
    await client.query("delete from content where workspace_id=$1 and title='Reply mode E2E'", [workspaceId]);
    await client.end();
  }
});

test("Public reply alone: blocker until text is added, then the DM field falls back to the public text", async ({ page }) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let workspaceId = "";
  try {
    const { rows: [ch] } = await client.query("select workspace_id from channels where platform='instagram' limit 1");
    workspaceId = ch.workspace_id;
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.getByLabel("Title (internal)").fill("Public only E2E");
    await page.getByLabel("Media URL", { exact: true }).fill("https://example.com/pub.jpg");
    const automation = page.locator("details.auto").filter({ has: page.locator("summary", { hasText: "Instagram" }) });
    await automation.locator("summary").click();
    await automation.getByLabel(/Comment → DM/).check();
    await automation.getByLabel("Keyword", { exact: true }).fill("LINK");
    await automation.getByLabel("Reply with").selectOption("comment");
    const submit = page.locator("form.compose-form button[type='submit']");
    await expect(submit).toBeDisabled(); // public text missing: no silent drop
    await automation.getByLabel("Public reply text").fill("Check your DMs!");
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page).toHaveURL(/\/content\//);
    const { rows } = await client.query("select auto_reply from posts where workspace_id=$1 and platform='instagram' and content_id in (select id from content where title='Public only E2E' and workspace_id=$1)", [workspaceId]);
    expect(rows[0].auto_reply).toMatchObject({ replyMode: "comment", commentReplyText: "Check your DMs!", dmText: "Check your DMs!" });
  } finally {
    await client.query("delete from content where workspace_id=$1 and title='Public only E2E'", [workspaceId]);
    await client.end();
  }
});

test("Back keeps the sequence chosen for comment replies", async ({ page }) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let sequence = "";
  try {
    sequence = (await client.query(`insert into sequences (workspace_id,name,status,steps)
      select workspace_id,'Back sequence','active','[{"type":"message","content":"Hi"}]' from channels where platform='instagram' limit 1 returning id`)).rows[0].id;
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    const automation = page.locator("details.auto").filter({ has: page.locator("summary", { hasText: "Instagram" }) });
    await automation.locator("summary").click();
    await automation.getByLabel(/Comment → DM/).check();
    const field = (name: string) => automation.locator("label.fld").filter({ has: page.locator(`span:text-is("${name}")`) });
    await field("Then").locator("select").selectOption("sequence", { force: true });
    const choice = field("Sequence to enroll into");
    await choice.locator("select").selectOption(sequence, { force: true });
    await page.goto("/settings/license");
    await page.goBack();
    await expect(choice.locator("select")).toHaveValue(sequence);
    if (await choice.locator(".ps-trigger").count()) await expect(choice.locator(".ps-trigger")).toContainText("Back sequence");
  } finally {
    await client.query("delete from sequences where id::text=$1", [sequence]);
    await client.end();
  }
});
