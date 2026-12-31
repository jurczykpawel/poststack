import { html } from "hono/html";
import { mediaKind } from "@/lib/content/publish";
import { INSTAGRAM_ALT_TEXT_MAX } from "@/lib/content/schemas";
import type { PostRow } from "@/lib/content/service";
import { icon } from "./icons";

export const TRIAL_REEL_ALONE = "A trial reel cannot have collaborators. Remove one of them before you publish.";

/** Instagram options of a saved post, for its Edit form. A Story takes none of them. */
export function instagramFields(post: PostRow, contentType: string | null | undefined, licensed: boolean) {
  if (post.platform !== "instagram" || contentType === "story") return { fields: "", controls: "" };
  const list = (post.media_urls as string[]).length > 1 ? (post.media_urls as string[]) : null;
  const files = list ?? [post.video_url || post.media_url || (post.media_urls as string[])[0]].filter((url): url is string => !!url);
  const images = files.map((url) => mediaKind(list ? null : contentType, url) === "image");
  const logins = (post.instagram_collaborators ?? []) as string[];
  const alts = (post.instagram_alt_texts ?? []) as (string | null)[];
  const trial = post.instagram_trial_reel;
  const trialField = !list && files.length && !images[0];
  const fields = [licensed && "collab", images.slice(0, 10).some(Boolean) && "alt", trialField && "trial"].filter(Boolean).join(",");
  const controls = html`${licensed
    ? html`<fieldset class="ig-fields"><legend>Collaborators (up to 3)</legend>${[0, 1, 2].map((i) => html`<label class="fld"><span>Collaborator ${i + 1}</span><input type="text" name="instagramCollaborator${i}" value="${logins[i] ?? ""}" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="username" /></label>`)}</fieldset>`
    : html`<p class="card-hint"><span class="lock-chip">${icon("lock", "ico", 11)}PRO</span> Collaborators</p>`}
  ${images.map((image, i) => image && i < 10 ? html`<label class="fld"><span>Alt text for image ${i + 1}</span><textarea name="instagramAltText${i}" rows="2" maxlength="${2 * INSTAGRAM_ALT_TEXT_MAX}">${alts[i] ?? ""}</textarea></label>` : "")}
  ${trialField ? html`<label class="fld"><span>Trial reel</span><select name="instagramTrialReel" aria-label="Trial reel">
      <option value="" ${!trial ? "selected" : ""}>Off</option>
      <option value="manual" ${trial === "manual" ? "selected" : ""}>Share to followers manually in the Instagram app</option>
      <option value="performance" ${trial === "performance" ? "selected" : ""}>Share automatically if it performs well</option>
    </select><small class="card-hint">Instagram requires a minimum number of followers for trial reels.</small></label>
    ${licensed ? html`<p class="notice notice-warn" role="status" x-data="{ clash: false, check() { var f = this.$root.closest('form').elements; this.clash = !!f.instagramTrialReel.value && [0, 1, 2].some(i => f['instagramCollaborator' + i].value.trim()); } }" x-init="check()" @input.window="check()" @change.window="check()" x-show="clash" x-cloak>${TRIAL_REEL_ALONE}</p>` : ""}` : ""}`;
  return { fields, controls };
}

/** The submitted fields as a post patch; a field the form did not show stays as saved. */
export function instagramPatch(form: Record<string, unknown>) {
  const values = (name: string, count: number) => Array.from({ length: count }, (_, i) => form[`${name}${i}`]);
  const logins = values("instagramCollaborator", 3);
  const alts = values("instagramAltText", 10).map((value) => (typeof value === "string" && value.trim()) || null);
  const hasAlts = Object.keys(form).some((key) => key.startsWith("instagramAltText"));
  const filled = logins.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return {
    ...(logins.some((value) => value !== undefined) ? { instagramCollaborators: filled.length ? filled : null } : {}),
    ...(hasAlts ? { instagramAltTexts: alts.some(Boolean) ? alts.slice(0, alts.findLastIndex(Boolean) + 1) : null } : {}),
    ...(form.instagramTrialReel !== undefined ? { instagramTrialReel: String(form.instagramTrialReel) || null } : {}),
  };
}
