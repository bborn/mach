import { useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BuilderPicker } from "@/components/prefs/BuilderPicker";
import type { PersonalMod } from "@/lib/mods";
import { BUILDER_PROVIDERS, type BuilderProvider } from "@/lib/prefs";
import { openModSession } from "@/lib/handoff";
import { errorMessage } from "@/lib/ipc";
import { invoke } from "./useModChat";
import { starters, exampleCode, type Example } from "@/lib/gallery";

const field = "mt-1 block w-full rounded-md border border-border bg-background p-2 text-foreground";
export function ShareMod({
  mod,
  proposal,
  initial,
  onBack,
  onStarted,
}: {
  mod: PersonalMod;
  proposal: boolean;
  initial: BuilderProvider;
  onBack: () => void;
  onStarted: () => void;
}) {
  const sample = starters.find((item) => exampleCode(item) === mod.source);
  const [name, setName] = useState(sample?.name ?? mod.id.replace(/-/g, " "));
  const [category, setCategory] = useState(sample?.category ?? "Mail");
  const [description, setDescription] = useState(sample?.description ?? "");
  const [recipe, setRecipe] = useState(sample?.recipe ?? "");
  const [provider, setProvider] = useState(initial);
  const [fileKey, setFileKey] = useState(0);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [drafting, setDrafting] = useState(false);
  async function draft() {
    setError("");
    setDrafting(true);
    try {
      const result = await invoke<Example>("draftListing", { provider, source: mod.source });
      setName(result.name.slice(0, 60));
      setDescription(result.description.slice(0, 180));
      setRecipe(result.recipe.slice(0, 4000));
      setCategory(
        ["Mail", "Calendar", "Shortcuts", "Appearance", "Other"].includes(result.category)
          ? result.category
          : "Other",
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDrafting(false);
    }
  }

  async function launch() {
    setBusy(true);
    setError("");
    try {
      const listing = proposal ? null : { name, description, recipe, category, preview };
      await openModSession({
        id: mod.id,
        source: mod.source,
        provider,
        listing,
      });
      onStarted();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
      <Button size="sm" onClick={onBack} disabled={busy}>
        <ArrowLeft size={13} /> Mods
      </Button>
      <h3 className="break-all font-medium">
        {proposal ? "Propose for core" : "Share"} · {mod.id}.js
      </h3>
      {proposal ? (
        <>
          <p>
            Open a coding session in the Mach checkout with a copy of this mod. The agent gets
            instructions to implement and test it on a separate branch and ask before pushing a
            draft PR to bborn/mach.
          </p>
          <BuilderPicker label="Coding agent" value={provider} onChange={setProvider} />
          <p className="text-micro text-muted-foreground">
            This agent can edit files and run commands. Your mod stays installed.
          </p>
        </>
      ) : (
        <fieldset disabled={busy || drafting} className="min-w-0 space-y-3">
          <Button
            size="sm"
            variant="subtle"
            disabled={busy || drafting}
            onClick={() => void draft()}
          >
            {drafting ? "Drafting…" : "Draft listing with " + BUILDER_PROVIDERS[provider]}
          </Button>
          <p className="text-micro text-muted-foreground">
            Drafting sends this mod’s source to {BUILDER_PROVIDERS[provider]} and fills in the
            fields below.
          </p>
          <label className="block">
            Name
            <input
              className={field}
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="block">
            Category
            <select
              className={field}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {["Mail", "Calendar", "Shortcuts", "Appearance", "Other"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="block">
            Description
            <input
              className={field}
              maxLength={180}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What does it do?"
            />
          </label>
          <label className="block">
            Recipe
            <textarea
              className={field}
              maxLength={4000}
              rows={5}
              value={recipe}
              onChange={(e) => setRecipe(e.target.value)}
              placeholder="Describe the behavior so someone can rebuild it."
            />
          </label>
          <label className="block">
            Preview (optional PNG)
            <input
              className={field}
              key={fileKey}
              type="file"
              accept="image/png"
              disabled={busy}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                setPreview(null);
                setError("");
                if (!file) return;
                if (file.size > 2900000 || file.type !== "image/png") {
                  setError("Choose a PNG under 2.9 MB.");
                  e.currentTarget.value = "";
                  return;
                }
                const reader = new FileReader();
                setBusy(true);
                reader.onload = () => setPreview(String(reader.result));
                reader.onerror = () => setError("Couldn’t read preview.");
                reader.onloadend = () => setBusy(false);
                reader.readAsDataURL(file);
              }}
            />
          </label>
          {preview && (
            <>
              <img src={preview} className="w-full rounded" alt="Public preview" />
              <Button
                size="sm"
                onClick={() => {
                  setPreview(null);
                  setFileKey((k) => k + 1);
                }}
              >
                Remove preview
              </Button>
            </>
          )}
          <p className="break-words">
            GitHub CLI will ask before publishing the source, listing, recipe and any preview to a
            new public repo named <strong>mach-{mod.id}</strong>. Check for private data.
          </p>
        </fieldset>
      )}
      <details>
        <summary className="cursor-pointer">Review source</summary>
        <pre className="max-h-60 select-text overflow-auto p-2 text-micro">{mod.source}</pre>
      </details>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <Button
        disabled={
          busy || drafting || (!proposal && (!name.trim() || !description.trim() || !recipe.trim()))
        }
        variant="default"
        onClick={() => void launch()}
      >
        {proposal ? "Start coding session" : "Continue to GitHub"}
      </Button>
    </div>
  );
}
