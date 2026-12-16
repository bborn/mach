// Never check out, import or execute a contributor's files. The token goes
// only to the GitHub API. Gallery images and links use immutable revisions.
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function entry(repo, sha, meta, recipe, preview) {
  const { id, name, description, kind, category } = meta;
  const line = (s, limit) =>
    typeof s === "string" &&
    s.trim() &&
    s.length <= limit &&
    !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(s);
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name) ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    !line(id, 64) ||
    !/^[a-z][a-z0-9-]*$/.test(id) ||
    !line(name, 60) ||
    !line(description, 180) ||
    !["Mail", "Calendar", "Shortcuts", "Appearance", "Other"].includes(
      category,
    ) ||
    !["recipe", "plugin"].includes(kind) ||
    typeof recipe !== "string" ||
    !recipe.trim() ||
    recipe.length > 4000
  )
    return null;
  return {
    id,
    name,
    description,
    category,
    kind,
    recipe,
    repo: repo.full_name,
    sha,
    stars: repo.stargazers_count,
    preview,
  };
}

async function read(url, limit, headers = {}) {
  const response = await fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  // An empty topic-tagged repo has no commit yet (GitHub returns 409).
  if (response.status === 404 || response.status === 409) return null;
  if (!response.ok) throw Error("GitHub HTTP " + response.status);
  const chunks = [];
  for await (const chunk of response.body) {
    limit -= chunk.length;
    if (limit < 0) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

async function api(path) {
  const data = await read(
    "https://api.github.com/" + path,
    4_000_000,
    process.env.GH_TOKEN
      ? { Authorization: "Bearer " + process.env.GH_TOKEN }
      : {},
  );
  return data && JSON.parse(data);
}

async function scan(repo) {
  if (repo.private || repo.archived || repo.disabled || repo.fork) return;
  const [commit] =
    (await api("repos/" + repo.full_name + "/commits?per_page=1")) || [];
  if (!commit) return;
  const base =
    "https://raw.githubusercontent.com/" +
    repo.full_name +
    "/" +
    commit.sha +
    "/";
  const raw = await read(base + "mach-mod.json", 4096);
  if (!raw) return;
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return;
  }
  if (!meta || typeof meta !== "object") return;
  const mod = entry(
    repo,
    commit.sha,
    meta,
    await read(base + "RECIPE.md", 16000),
    false,
  );
  if (!mod) return;
  const paths =
    mod.kind === "plugin" ? ["mach-plugin.json", "main.js"] : [mod.id + ".js"];
  for (const path of paths) {
    const file = await read(base + path, 131072);
    if (!file) return;
    if (path === "mach-plugin.json") {
      let manifest;
      try {
        manifest = JSON.parse(file);
      } catch {
        return;
      }
      if (manifest?.id !== mod.id || manifest.main !== "main.js") return;
    }
  }
  const image = await fetch(base + "preview.png", {
    method: "HEAD",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  mod.preview = image.ok && image.headers.get("content-type") === "image/png";
  return mod;
}

export async function discover() {
  const mods = [];
  for (let page = 1; page <= 10; page++) {
    const result = await api(
      "search/repositories?q=topic:mach-mod+is:public+archived:false&sort=stars&per_page=100&page=" +
        page,
    );
    if (!result || result.incomplete_results)
      throw Error("Incomplete GitHub search");
    for (let i = 0; i < result.items.length; i += 4) {
      const entries = await Promise.all(result.items.slice(i, i + 4).map(scan));
      mods.push(...entries.filter(Boolean));
    }
    if (result.items.length < 100) break;
  }
  return mods.sort((a, b) => b.stars - a.stars || a.repo.localeCompare(b.repo));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mods = await discover();
  await writeFile(process.argv[2], JSON.stringify(mods, null, 2) + "\n");
  console.log("Listed %d community mods", mods.length);
}
