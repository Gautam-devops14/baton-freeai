// Free media for generated UIs: when a page needs a picture (avatar, product shot, illustration, texture),
// the model links a generated image instead of leaving an empty box or placeholder text.
//
// The provider is configurable: BATON_IMAGE_URL is a URL template where {prompt} becomes the URL-encoded
// description. Default: Pollinations. Set BATON_IMAGE_URL=off to drop the rule (e.g. offline projects).
// The service is free and keyless today but not guaranteed: generated pages must fall back gracefully.

export const DEFAULT_IMAGE_URL = "https://image.pollinations.ai/prompt/{prompt}";

export function imageUrlTemplate(): string | undefined {
  const v = (process.env.BATON_IMAGE_URL ?? DEFAULT_IMAGE_URL).trim();
  return !v || /^(off|none|false|0)$/i.test(v) ? undefined : v;
}

/** Build an image URL for a description (used in tests and docs; the model builds them in generated code). */
export function imageUrl(description: string, template = imageUrlTemplate() ?? DEFAULT_IMAGE_URL): string {
  return template.replace("{prompt}", encodeURIComponent(description.trim()));
}

const WEB_FILE = /\.(html?|jsx?|tsx?|vue|svelte|css|mjs)$/i;

/** The media rule for a build step, or "" when the file isn't front-end code or the rule is off. */
export function mediaRule(targetArtifact: string): string {
  const tpl = imageUrlTemplate();
  if (!tpl || !WEB_FILE.test(targetArtifact)) return "";
  return (
    "Images: when the UI needs a picture (avatar, photo, product, illustration, background texture), never leave an empty box, " +
    `a grey placeholder or "image here" text: use a generated image URL ${tpl}, with the description URL-encoded ` +
    "(encodeURIComponent, e.g. " + imageUrl("cartoon astronaut waving, flat illustration", tpl) + "). Prefer CSS, SVG or canvas " +
    "drawing when shapes, icons, charts or diagrams do the job better. Give every such <img> width/height, a meaningful alt and an " +
    "onerror fallback (hide it or show a styled gradient). Images drawn onto a <canvas> must set crossOrigin=\"anonymous\" so the " +
    "canvas can still be exported. The image service is free but may be slow or unavailable: the page must still work without it."
  );
}
