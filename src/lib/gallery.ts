import examples from "../../docs/gallery/examples.json";
import { community, galleryURL, key, sourceURL } from "../../docs/gallery/catalog.js";
import upcoming from "../../docs/examples/upcoming-calendar-events.js?raw";
import stripes from "../../docs/examples/account-stripes.js?raw";
import searches from "../../docs/examples/quick-search.js?raw";

export { galleryURL, key, sourceURL };
export type Example = (typeof examples)[number];
export interface CommunityMod extends Example {
  repo: string;
  sha: string;
  stars: number;
  kind: "recipe" | "plugin";
}
export type GalleryMod = Example | CommunityMod;
export const starters: Example[] = examples;
export function listings(data: unknown): CommunityMod[] {
  return community(data);
}

export function galleryKey(text: string) {
  const trimmed = text.trim();
  return trimmed.startsWith(galleryURL + "#") ? trimmed.slice(galleryURL.length + 1) : "";
}

// Remote entries never supply personal JavaScript, even if they claim an
// example's id. A recipe can only seed a request the user edits and sends.
export function exampleCode(item: GalleryMod) {
  if (!starters.includes(item)) return null;
  return (
    new Map([
      ["upcoming-calendar-events", upcoming],
      ["account-stripes", stripes],
      ["quick-search", searches],
    ]).get(item.id) ?? null
  );
}

export function copyId(id: string, mods: { id: string }[]) {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "" : "-" + i;
    const candidate = id.slice(0, 64 - suffix.length) + suffix;
    if (!mods.some((m) => m.id === candidate)) return candidate;
  }
}
