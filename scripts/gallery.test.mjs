import { test } from "node:test";
import assert from "node:assert/strict";
import { discover, entry } from "./gallery.mjs";
import { readFile, access } from "node:fs/promises";

const repo = { full_name: "test/mach-demo", stargazers_count: 42 };
const meta = {
  id: "demo",
  name: "Demo",
  description: "Demo search",
  kind: "recipe",
  category: "Mail",
};
const sha = "2".repeat(40);
test("examples ship with a preview and a module", async () => {
  const examples = JSON.parse(
    await readFile("docs/gallery/examples.json", "utf8"),
  );
  await Promise.all(
    examples.flatMap(({ id }) => [
      access("docs/examples/" + id + ".js"),
      access("docs/gallery/" + id + ".png"),
    ]),
  );
});
test("discovery emits only pinned, validated metadata and a recipe", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url);
    if (url.includes("/search/"))
      return Response.json({
        items: [repo, { ...repo, private: true }, { ...repo, fork: true }],
      });
    if (url.includes("/commits?")) return Response.json([{ sha }]);
    assert.ok(
      url.startsWith(
        "https://raw.githubusercontent.com/test/mach-demo/" + sha + "/",
      ),
    );
    assert.deepEqual(options.headers ?? {}, {});
    if (url.endsWith("mach-mod.json"))
      return Response.json({ ...meta, source: "ignore" });
    if (url.endsWith("RECIPE.md")) return new Response("Demo");
    if (url.endsWith("demo.js"))
      return new Response("throw Error('never evaluate this')");
    return new Response(null, { status: 404 });
  });
  assert.deepEqual(await discover(), [
    {
      ...meta,
      repo: repo.full_name,
      recipe: "Demo",
      sha,
      stars: 42,
      preview: false,
    },
  ]);
  assert.equal(calls.length, 6);
});
test("invalid or oversized submissions are omitted", () => {
  for (const change of [
    { id: "../bad" },
    { name: "a\nb" },
    { kind: "example" },
    { category: "bad" },
    { description: "x".repeat(181) },
  ])
    assert.equal(
      entry(repo, sha, { ...meta, ...change }, "recipe", false),
      null,
    );
  assert.equal(entry(repo, sha, meta, "x".repeat(4001), false), null);
});
