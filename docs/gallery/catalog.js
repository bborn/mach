// Shared with Customize. Only bundled examples have executable personal code.
export const catalogURL =
  "https://raw.githubusercontent.com/bborn/mach/codex/gallery-index/catalog.json";
export const galleryURL = "https://machmail.dev/gallery/";
export const key = (item) => (item.repo ? item.repo + "@" + item.sha : item.id);
export const sourceURL = (item) =>
  item.repo
    ? "https://github.com/" + item.repo + "/tree/" + item.sha
    : "https://github.com/bborn/mach/blob/main/docs/examples/" +
      item.id +
      ".js";

export function community(data) {
  if (!Array.isArray(data)) throw new Error("Gallery unavailable");
  return data.filter(
    (m) =>
      m &&
      typeof m.id === "string" &&
      /^[a-z][a-z0-9-]{0,63}$/.test(m.id) &&
      typeof m.repo === "string" &&
      /^[a-zA-Z0-9-]+\/[\w.-]+$/.test(m.repo) &&
      !/\/\.{1,2}$/.test(m.repo) &&
      typeof m.sha === "string" &&
      /^[a-f0-9]{40}$/.test(m.sha) &&
      ["recipe", "plugin"].includes(m.kind) &&
      Number.isSafeInteger(m.stars) &&
      [m.id, m.description, m.category, m.name, m.recipe].every(
        (s) => typeof s === "string" && s.length <= 4000,
      ),
  );
}
