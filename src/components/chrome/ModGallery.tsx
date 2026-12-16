import { useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConsentPrompt } from "@/components/plugins/PluginsPanel";
import { usePlugins } from "@/hooks/usePlugins";
import { errorMessage } from "@/lib/ipc";
import type { InstallCandidate } from "@/lib/plugins/backend";
import {
  exampleCode,
  galleryURL,
  key,
  listings,
  sourceURL,
  starters,
  type GalleryMod,
  type CommunityMod,
} from "@/lib/gallery";
import { openExternal } from "@/lib/message-body";
import { invoke } from "./useModChat";

const previews = import.meta.glob<string>("../../../docs/gallery/*.png", {
  eager: true,
  query: "?url",
  import: "default",
});

function PluginReview({ item }: { item: CommunityMod }) {
  const { backend, verified, conformance, refresh, plugins } = usePlugins();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<{
    path: string;
    candidate: InstallCandidate;
  }>();
  const installed = plugins.find((p) => p.id === item.id);
  const run = async () => {
    setBusy(true);
    setError("");
    try {
      if (!verified) throw Error("The plugin sandbox is unavailable.");
      if (review) {
        await backend.install(review.path, false);
        await refresh();
      } else {
        const path = await invoke<string>("stagePlugin", {
          repo: item.repo,
          sha: item.sha,
          id: item.id,
        });
        const candidate = await backend.inspect(path, false);
        if (candidate.alreadyInstalled)
          throw Error("Remove the installed version in Plugins before replacing it.");
        setReview({ path, candidate });
        return;
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
    setReview(undefined);
  };
  return (
    <>
      {installed ? (
        <p>Installed as {installed.manifest.name}. Manage it in ⌘K → Plugins.</p>
      ) : (
        <Button disabled={busy || !verified} variant="default" onClick={() => void run()}>
          {verified
            ? "Review permissions"
            : conformance
              ? "Sandbox unavailable"
              : "Waiting for sandbox"}
        </Button>
      )}
      {review && (
        <ConsentPrompt
          candidate={review.candidate}
          busy={busy}
          onCancel={() => setReview(undefined)}
          onAccept={() => void run()}
        />
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </>
  );
}

export function ModGallery({
  initial,
  onBack,
  onDraft,
  blocked,
  available,
}: {
  initial: string;
  onBack: () => void;
  onDraft: (item: GalleryMod, source: string | null) => void;
  blocked: string;
  available: boolean;
}) {
  const disabled = !!blocked;
  const [items, setItems] = useState<GalleryMod[]>(starters);
  const [selected, setSelected] = useState(initial);
  const [query, setQuery] = useState("");
  const [state, setState] = useState("Loading community mods…");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!available) {
      setState("Relaunch the latest Mach build to browse community mods.");
      return;
    }
    let live = true;
    setState("Loading community mods…");
    void invoke<unknown>("catalog")
      .then(listings)
      .then((rows) => {
        if (!live) return;
        setItems([...starters, ...rows]);
        setState("");
      })
      .catch(() => {
        if (live) setState("Community mods unavailable.");
      });
    return () => {
      live = false;
    };
  }, [available, retry]);
  const current = items.find((item) => key(item) === selected);
  const list = items.filter((item) =>
    [item.name, item.description, item.category, "repo" in item ? item.repo : "Mach"]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const [error, setError] = useState("");
  const link = (url: string) => void openExternal(url).catch((e) => setError(errorMessage(e)));
  const code = current && exampleCode(current);
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <Button size="sm" onClick={() => (selected ? setSelected("") : onBack())}>
          <ArrowLeft size={13} />
          {selected ? "Gallery" : "Mods"}
        </Button>
        <Button size="sm" onClick={() => link(galleryURL + (current ? "#" + key(current) : ""))}>
          machmail.dev <ArrowUpRight size={13} />
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {current ? (
        <>
          <h3 className="text-body font-medium">{current.name}</h3>
          <p className="break-words text-micro text-muted-foreground">
            {"repo" in current
              ? current.repo + " · " + current.sha.slice(0, 7) + " · ★ " + current.stars
              : "Mach example"}{" "}
            · {current.category}
          </p>
          <p>{current.description}</p>
          {code && (
            <img
              className="mx-auto max-h-52 max-w-full rounded-lg"
              src={previews["../../../docs/gallery/" + current.id + ".png"]}
              alt={current.name + " preview"}
            />
          )}
          <div className="rounded-lg border border-border bg-background p-3">
            <p className="mb-2 font-medium">Recipe</p>
            <p className="select-text whitespace-pre-wrap break-words text-muted-foreground">
              {current.recipe}
            </p>
          </div>
          <Button size="sm" onClick={() => link(sourceURL(current))}>
            Source on GitHub <ArrowUpRight size={13} />
          </Button>
          {code ? (
            <p className="text-micro text-muted-foreground">
              Review the code before applying. Personal mods have full access to your mail.
            </p>
          ) : (
            <p className="text-micro text-muted-foreground">
              Community submission. Remix copies the recipe into a new chat. Check it before
              sending.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {code && (
              <Button variant="default" disabled={disabled} onClick={() => onDraft(current, code)}>
                Review mod
              </Button>
            )}
            {!disabled && "repo" in current && current.kind === "plugin" && (
              <PluginReview key={current.sha} item={current} />
            )}
            <Button variant="subtle" disabled={disabled} onClick={() => onDraft(current, null)}>
              Remix
            </Button>
          </div>
          {disabled && <p>{blocked}</p>}
        </>
      ) : (
        <>
          <h3 className="font-medium">Mod gallery</h3>
          {selected && !state && (
            <p role="alert">This revision isn’t listed. Choose a current version below.</p>
          )}
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search mods"
            placeholder="Search mods"
            className="w-full rounded border border-border bg-background px-3 py-2"
          />
          {list.map((item) => (
            <button
              key={key(item)}
              onClick={() => setSelected(key(item))}
              className="block w-full rounded-lg border border-border p-3 text-left hover:bg-row-hover"
            >
              <span className="block font-medium">{item.name}</span>
              <span className="my-1 block break-words text-muted-foreground">
                {item.description}
              </span>
              <span className="block truncate text-micro text-faint-foreground">
                {"repo" in item ? item.repo + " · ★ " + item.stars : "Mach example"} ·{" "}
                {item.category}
              </span>
            </button>
          ))}
          {!list.length && !state && <p>No matching mods.</p>}
          {state && (
            <p role="status" className="text-muted-foreground">
              {state}{" "}
              {state === "Community mods unavailable." && (
                <Button size="sm" onClick={() => setRetry((r) => r + 1)}>
                  Retry
                </Button>
              )}
            </p>
          )}
        </>
      )}
    </div>
  );
}
