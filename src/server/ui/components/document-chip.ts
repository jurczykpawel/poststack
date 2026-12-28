import { html } from "hono/html";
import { icon } from "./icons";

/** A PDF has no picture: show the document icon with its file name. */
export const documentChip = (name: string) => html`<span class="doc-chip" data-document>${icon("file", "ico", 22)}<span class="doc-name">${name}</span></span>`;
