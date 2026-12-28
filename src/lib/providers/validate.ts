import { FACEBOOK_VIDEO_CAROUSEL_HINT, type VideoCarouselChannel } from "@/lib/platforms/facebook-video-carousel";
import type { FormatCapability, Provider, PublishRequest } from "./types";
import type { MediaKind } from "@/lib/media/kinds";

export type ValidateResult = { ok: true } | { ok: false; errors: string[] };

type CarouselMedia = { min: number; max: number; kinds: readonly MediaKind[] };
const carouselItems = (kinds: CarouselMedia["kinds"]) => kinds.map((kind) => ({ image: "photos", video: "videos", document: "PDFs" })[kind]).join(" or ");
export const carouselMinMessage = ({ min, kinds }: Omit<CarouselMedia, "max">) => `Add at least ${min} ${carouselItems(kinds)} for a carousel.`;
export const carouselMaxMessage = ({ max, kinds }: Omit<CarouselMedia, "min">) => `A carousel can have up to ${max} ${carouselItems(kinds)}.`;

/** Most photos one `image` post takes where there is no carousel format; 0 when it takes at most one. */
export function photoLimit(caps: FormatCapability[]) {
  const max = caps.find((c) => c.format === "image")?.media.max ?? 0;
  return max > 1 && !caps.some((c) => c.format === "carousel") ? max : 0;
}
export const photoMaxMessage = (max: number) => `A post can have up to ${max} photos.`;
export const photosOnlyMessage = (max: number) => `Several files in one post must all be photos (up to ${max}).`;
export const photoListError = (max: number, kinds: string[]) =>
  kinds.includes("video") ? photosOnlyMessage(max) : kinds.length > max ? photoMaxMessage(max) : undefined;

/** Discord counts Unicode code points; other platforms are counted in UTF-16 units. */
export const textLength = (platform: string, text: string) => platform === "discord" ? Array.from(text).length : text.length;

export function validate(provider: Provider, request: PublishRequest, context?: { platform?: string; channel?: VideoCarouselChannel; mediaKinds?: string[] }): ValidateResult {
  const cap = provider.capabilities(context?.platform, context?.channel).find((c) => c.format === request.format);
  if (!cap) {
    return { ok: false, errors: [`unsupported format '${request.format}' for ${provider.id}`] };
  }
  const errors: string[] = [];
  const n = request.media.length;
  if (context?.mediaKinds?.some(kind => !cap.media.kinds.some(allowed => allowed === kind))) {
    if (context.platform === "facebook" && request.format === "carousel" && context.mediaKinds.includes("video") && context.channel?.video_carousel !== "available") errors.push(FACEBOOK_VIDEO_CAROUSEL_HINT);
    else errors.push(`${context.platform ?? provider.id} format '${request.format}' supports ${cap.media.kinds.join(" and ")} media only`);
  }
  const carousel = request.format === "carousel";
  if (n < cap.media.min) errors.push(carousel ? carouselMinMessage(cap.media) : `format '${request.format}' needs >= ${cap.media.min} media`);
  if (n > cap.media.max) errors.push(carousel ? carouselMaxMessage(cap.media) : `format '${request.format}' allows <= ${cap.media.max} media`);
  if (cap.caption?.required && !request.caption) errors.push("caption is required");
  if (cap.caption && request.caption && textLength(provider.id, request.caption) > cap.caption.maxLength) {
    errors.push(`caption exceeds ${cap.caption.maxLength} chars`);
  }
  if (cap.title?.required && !request.title?.trim()) errors.push("title is required");
  if (cap.title && request.title && request.title.length > cap.title.maxLength) errors.push(`title exceeds ${cap.title.maxLength} chars`);
  if (request.format === "article") {
    try {
      const url = new URL(String(request.options?.articleUrl ?? ""));
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 8192) throw new Error();
    } catch { errors.push("articleUrl must be an http(s) URL without credentials"); }
  }
  for (const opt of cap.requiredOptions ?? []) {
    if (request.options?.[opt] === undefined) errors.push(`missing required option '${opt}'`);
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}
