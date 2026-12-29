import { html } from "hono/html";
import type { postCollaborators } from "@/db/schema";

type State = Pick<typeof postCollaborators.$inferSelect, "login" | "status">;

const SENTENCE: Record<State["status"], (login: string) => string> = {
  pending: (login) => `Waiting for @${login}`,
  accepted: (login) => `Accepted by @${login}`,
  unknown: (login) => `@${login}: check and accept the invitation in the Instagram app (automatic acceptance does not work with an Instagram Login connection).`,
};

/** Where each collaboration invitation of a published post stands. */
export function collaboratorStates(states: State[] | undefined) {
  return states?.length
    ? html`<ul class="collab-states" aria-label="Collaborators">${states.map((s) => html`<li>${SENTENCE[s.status](s.login)}</li>`)}</ul>`
    : "";
}
