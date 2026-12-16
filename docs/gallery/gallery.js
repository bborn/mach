import {
  catalogURL,
  galleryURL,
  key,
  sourceURL,
  community,
} from "./catalog.js";
const $ = (selector) => document.querySelector(selector);
const cards = $("#cards"),
  status = $("#status"),
  detail = $("#detail");
let items = [],
  filter = "All",
  loaded = false;
const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
};

function art(item) {
  const box = el("div");
  box.className = "art";
  box.setAttribute("aria-hidden", "true");
  if (!item.repo) box.dataset.id = item.id;
  const fallback = el("span", item.name.slice(0, 1));
  if (!item.repo || item.preview) {
    const image = el("img");
    image.alt = "";
    image.loading = "lazy";
    image.onerror = () => image.replaceWith(fallback);
    image.src = item.repo
      ? "https://raw.githubusercontent.com/" +
        item.repo +
        "/" +
        item.sha +
        "/preview.png"
      : item.id + ".png";
    box.append(image);
  } else box.append(fallback);
  return box;
}

function render() {
  const query = $("input[type=search]").value.trim().toLowerCase();
  const results = items.filter(
    (m) =>
      (filter === "All" || (m.repo ? "Community" : "Examples") === filter) &&
      [m.name, m.description, m.repo, m.category]
        .join(" ")
        .toLowerCase()
        .includes(query),
  );
  if ($("select").value === "Name")
    results.sort((a, b) => a.name.localeCompare(b.name));
  if ($("select").value === "Most stars")
    results.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1));
  cards.replaceChildren();
  for (const item of results) {
    const card = el("a");
    card.className = "card";
    card.href = "#" + key(item);
    const meta = el("div");
    meta.className = "meta";
    meta.append(
      el("span", item.repo ? "@" + item.repo.split("/")[0] : "Mach"),
      el("span", "·"),
      el("span", item.category),
      el("span", item.repo ? "★ " + item.stars : "Example"),
    );
    card.append(
      art(item),
      meta,
      el("h2", item.name),
      el("p", item.description),
    );
    cards.append(card);
  }
  $("#empty").hidden = !loaded || results.length > 0;
  $("#empty").textContent = query
    ? "No mods match your search."
    : "No community mods listed yet. Share the first one.";
}

async function copy(text, message) {
  $("#manual").hidden = true;
  try {
    await navigator.clipboard.writeText(text);
    $("#feedback").textContent = message;
  } catch {
    $("#feedback").textContent =
      "Copy the selected text and paste it into Customize.";
    $("#manual").value = text;
    $("#manual").hidden = false;
    $("#manual").select();
  }
}

function route() {
  const id = location.hash.slice(1);
  for (const dialog of document.querySelectorAll("dialog[open]")) {
    if (dialog.dataset.route === id) return;
    dialog.close();
  }
  if (!id) return;
  if (id === "share") {
    $("#share").dataset.route = id;
    return $("#share").showModal();
  }
  const item = items.find((m) => key(m) === id);
  if (!item) {
    if (loaded)
      status.textContent =
        "This revision isn't listed. Search the gallery for the latest version.";
    return;
  }
  $("#preview").replaceChildren(art(item));
  $("#byline").textContent = item.repo
    ? item.repo + " · " + item.sha.slice(0, 7) + " · ★ " + item.stars
    : "Mach example · " + item.category;
  $("#name").textContent = item.name;
  $("#description").textContent = item.description;
  $("#recipe").textContent = item.recipe;
  $("#notice").textContent = !item.repo
    ? "Review the JavaScript in Customize before applying. Personal mods have full access to your mail."
    : item.kind === "plugin"
      ? "Community plugin. Review its permissions in Mach before installing this revision."
      : "Community recipe. Review the brief before sending it to your builder. Mach won’t run the author’s JavaScript.";
  $("#source").href = sourceURL(item);
  $("#feedback").textContent = "";
  $("#manual").hidden = true;
  $("#add").onclick = () =>
    copy(
      galleryURL + "#" + id,
      "Link copied. Open Customize (⇧⌘M) in Mach and paste it to review.",
    );
  $("#copy").onclick = () =>
    copy(
      item.recipe,
      "Recipe copied. Paste it into a new chat in Customize and edit it before sending.",
    );
  detail.dataset.route = id;
  detail.showModal();
}
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.onclose = () => {
    if (location.hash.slice(1) === dialog.dataset.route)
      history.replaceState(null, "", location.pathname);
  };
  dialog.onclick = (e) => {
    if (e.target === dialog) {
      const r = dialog.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      )
        dialog.close();
    }
  };
}
for (const button of document.querySelectorAll("#filters button"))
  button.onclick = () => {
    $("#filters [aria-pressed=true]").setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    filter = button.textContent;
    render();
  };
$("input[type=search]").oninput = render;
$("select").onchange = render;
window.addEventListener("hashchange", route);
async function load(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Error("Unavailable");
  return response.json();
}
const remote = load(catalogURL)
  .then(community)
  .catch(() => null);
try {
  items = await load("examples.json");
  status.textContent = "";
  render();
  route();
} catch {
  status.textContent = "Couldn’t load the Mach examples. Reload to try again.";
}
const additions = await remote;
if (additions) items.push(...additions);
else status.textContent = "Couldn’t load community mods. Reload to try again.";
loaded = true;
render();
route();
