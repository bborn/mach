import { describe, it, expect } from "vitest";
import { copyId, exampleCode, galleryKey, key, listings, starters } from "./gallery";
import { validView } from "@/components/plugins/PluginView";

describe("gallery", () => {
  it("only bundled examples can provide a personal script", () => {
    for (const item of starters) expect(exampleCode(item)).toContain("export default");
    const entry = {
      ...starters[0],
      repo: "someone/demo",
      sha: "b".repeat(40),
      kind: "recipe",
      stars: 1,
      source: "throw Error()",
    };
    const [item] = listings([entry, { ...entry, repo: "../other" }, { ...entry, sha: "main" }]);
    expect(exampleCode(item)).toBeNull();
    expect(galleryKey("https://machmail.dev/gallery/#" + key(item))).toBe(key(item));
    expect(galleryKey("https://machmail.dev.example/gallery/#x")).toBe("");
    expect(
      listings([
        { ...entry, sha: "main" },
        { ...entry, repo: "other/.." },
      ]),
    ).toHaveLength(0);
  });
  it("keeps existing drafts and copies separate, even at the 64 byte limit", () => {
    const id = "a".repeat(64);
    const second = copyId(id, [{ id }]);
    expect(second.length).toBe(64);
    expect(copyId(id, [{ id }, { id: second }])).toBe("a".repeat(62) + "-3");
  });
  it("bounds sandbox trees and rejects non-text output", () => {
    const cycle: unknown[] = [];
    const node = { type: "section", children: cycle };
    cycle.push(node);
    expect(validView(node)).toBe(false);
    expect(validView({ type: "text", value: {} })).toBe(false);
    expect(validView({ type: "list", items: Array(400).fill({ title: "meeting" }) })).toBe(false);
    expect(
      validView({ type: "section", children: [{ type: "text", value: "Meeting at noon" }] }),
    ).toBe(true);
  });
});
