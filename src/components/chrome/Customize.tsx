import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUp,
  ArrowUpRight,
  FileCode2,
  LoaderCircle,
  Paperclip,
  Square,
  SquarePen,
  CalendarDays,
  Blocks,
  MailOpen,
  MessageSquare,
  AtSign,
  Camera,
  FolderOpen,
  SlidersHorizontal,
  MousePointer2,
  X,
} from "lucide-react";
import { useKeyBindings, useKeymap } from "@/hooks/useKeymap";
import { BuilderPicker } from "@/components/prefs/BuilderPicker";
import { usePreferencesStore } from "@/components/prefs/PreferencesProvider";
import { BUILDER_PROVIDERS, type BuilderProvider } from "@/lib/prefs";
import { useMach } from "@/hooks/useMach";
import { useIsDark } from "@/components/calendar/use-is-dark";
import { modCalendars } from "@/lib/mod-data";
import { captureWindow } from "@/lib/feedback";
import { errorMessage, tauriTransport } from "@/lib/ipc";
import { ModHost, customizeSeed, targetSelector, type ModList, type PersonalMod } from "@/lib/mods";
import { registerResolver } from "@/lib/palette/resolver";
import { Button } from "@/components/ui/button";
import { anyPopupOpen } from "@/lib/popups";
import { invoke, useModChat } from "./useModChat";
import { imageTypes, useModAttachments } from "./useModAttachments";
import { Textarea } from "@/components/ui/textarea";
import { ToastCard } from "./Toast";
import { ShortcutTooltip } from "@/components/ui/tooltip";

import { ModGallery } from "./ModGallery";
import { ShareMod } from "./ShareMod";
import { copyId, galleryKey } from "@/lib/gallery";

const shortcut = "shift+mod+m";

export function Customize() {
  const {
    actions,
    visibleEvents,
    calendars,
    accounts,
    labels,
    ui,
    selectedEvent,
    detail,
    visibleThreads,
    addressBook,
  } = useMach();
  const dark = useIsDark();
  const metadata = useMemo(
    () => modCalendars(calendars, ui.hiddenCalendars, dark),
    [calendars, ui.hiddenCalendars, dark],
  );
  const keymap = useKeymap();
  const buttons = useRef<HTMLDivElement>(null);
  const host = useRef<ModHost | null>(null);
  const latest = useRef(actions);
  latest.current = actions;
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ModList>({ mods: [], safe: false });
  const [compatible, setCompatible] = useState<boolean | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState("");
  const [target, setTarget] = useState("");
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [library, setLibrary] = useState(false);
  const [gallery, setGallery] = useState<string | null>(null);
  const [sharing, setSharing] = useState<{
    mod: PersonalMod;
    proposal: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [applied, setApplied] = useState(false);
  const [picking, setPicking] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const { prefs, loaded } = usePreferencesStore();
  const [override, setOverride] = useState<BuilderProvider | null>(null);

  const provider = override ?? prefs.builderProvider;

  const [pendingDelete, setPendingDelete] = useState<PersonalMod | null>(null);
  const [deleting, setDeleting] = useState(false);
  const uploads = useModAttachments(open && !library && !capturing && !!compatible, setFailure);
  const chat = useModChat((reason) => {
    if (!uploads.panel.current) latest.current.setStatus(reason, "error");
  });
  const { building, candidate, editing, reviewNotice, setReviewNotice } = chat;
  const version = useRef(0);

  const refresh = useCallback(async () => {
    const revision = ++version.current;
    try {
      const snapshot = await invoke("list");
      if (revision !== version.current) return;
      setList(snapshot);
      setCompatible(snapshot.chat === true);
      const issues = await host.current?.sync(snapshot);
      if (issues && revision === version.current) setErrors(issues);
    } catch (e) {
      if (revision === version.current) setFailure(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    const runtime = new ModHost({
      buttons: buttons.current!,
      keymap,
      notify: (message) => latest.current.setStatus(message),
      openThread: (id) =>
        latest.current.openArtifact({
          kind: "thread",
          threadId: id,
          label: "",
        }),
      openEvent: ({ id, start, title }) =>
        latest.current.openArtifact({
          kind: "event",
          eventId: id,
          startMs: start,
          label: title,
        }),
      setMode: (mode) => latest.current.setMode(mode),
    });
    host.current = runtime;
    let timer: number | undefined;
    const listening = tauriTransport.listen("mach-mods-changed", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 150);
    });
    void listening.then(refresh).catch((e) => setFailure(errorMessage(e)));
    return () => {
      ++version.current;
      host.current = null;
      runtime.dispose();
      window.clearTimeout(timer);
      void listening.then((off) => off()).catch(() => {});
    };
  }, [keymap, refresh]);

  useEffect(() => {
    host.current?.setCalendar(visibleEvents, metadata);
  }, [visibleEvents, metadata, keymap]);
  useEffect(() => {
    host.current?.setSelectedEvent(selectedEvent);
  }, [selectedEvent, metadata, keymap]);
  useEffect(() => {
    host.current?.setAccounts(accounts);
  }, [accounts, keymap]);
  useEffect(() => {
    const runtime = host.current;
    runtime?.publish("labels", labels);
    runtime?.publish("contacts", addressBook);
    runtime?.publish("threads", visibleThreads);
    runtime?.publish("thread", detail);
    runtime?.publish("selection", ui.selection.ids);
  }, [labels, addressBook, visibleThreads, detail, ui.selection.ids, keymap]);
  const { mode, accountId, labelId, threadId, eventId, calendarView, anchor, focus } = ui;
  useEffect(() => {
    host.current?.publish("view", {
      mode,
      accountId,
      labelId,
      threadId,
      eventId,
      calendarView,
      anchor,
      focus,
      dark,
    });
  }, [mode, accountId, labelId, threadId, eventId, calendarView, anchor, focus, dark, keymap]);

  const show = useCallback(
    (seed = "", selector = "") => {
      latest.current.setPalette(false);
      setReviewNotice(false);
      setPicking(false);
      if (seed) setText((current) => (current ? current + "\n" + seed : seed));
      if (selector) setTarget(selector);
      setLibrary(false);
      setGallery(null);
      setSharing(null);
      setPendingDelete(null);
      setOpen(true);
      field.current?.focus();
    },
    [setReviewNotice],
  );

  useEffect(
    () =>
      registerResolver({
        id: "customize",
        priority: 31,
        claims: () => true,
        resolve: ({ query }) => {
          const seed = customizeSeed(query);
          if (seed === null && query !== ">") return [];
          return [
            {
              id: "command:customize",
              kind: "command",
              title: "Customize Mach",
              meta: "⇧⌘M",
              score: 1000,
              run: () => show(seed ?? ""),
            },
          ];
        },
      }),
    [show],
  );

  useEffect(() => {
    if (capturing || pendingDelete) return;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    let highlighted: Element | null = null;
    if (picking) {
      const release = keymap.claimKeyboard();
      events.signal.addEventListener("abort", release);
      window.addEventListener(
        "pointerover",
        (event) => {
          highlighted?.removeAttribute("data-mach-picking");
          highlighted =
            event.target instanceof Element && !uploads.panel.current?.contains(event.target)
              ? event.target
              : null;
          highlighted?.setAttribute("data-mach-picking", "");
        },
        options,
      );
    }
    const eligible = (event: MouseEvent) =>
      event.button === 0 &&
      event.target instanceof Element &&
      !uploads.panel.current?.contains(event.target) &&
      (picking || (event.altKey && !event.target.closest("input,textarea,[contenteditable=true]")));
    const intercept = (event: MouseEvent) => {
      if (!eligible(event)) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if (event.type === "click" && event.target instanceof Element)
        show("", targetSelector(event.target));
    };
    window.addEventListener("pointerdown", intercept, options);
    window.addEventListener("mousedown", intercept, options);
    window.addEventListener("click", intercept, options);
    return () => {
      events.abort();
      highlighted?.removeAttribute("data-mach-picking");
    };
  }, [show, picking, keymap, capturing, pendingDelete, uploads.panel]);

  const release = useRef<(() => void) | null>(null);
  const releaseFocus = () => {
    release.current?.();
    release.current = null;
  };
  useEffect(() => releaseFocus, [open, capturing]);
  useEffect(() => {
    if (open && !library && !capturing) field.current?.focus();
  }, [open, library, capturing, target]);
  useEffect(() => {
    const view = log.current;
    if (view) view.scrollTop = view.scrollHeight;
  }, [open, library, chat.turns, chat.queue, candidate, building]);

  const capture = async () => {
    setCapturing(true);
    try {
      await uploads.attach(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 160));
        return [await captureWindow()];
      });
    } finally {
      setCapturing(false);
    }
  };
  const canSend =
    compatible &&
    loaded &&
    !saving &&
    !uploads.loading &&
    !!text.trim() &&
    !list.safe &&
    chat.queue.length < 4;
  const submit = () => {
    if (!canSend) return;
    setFailure("");
    setApplied(false);
    void chat.send({
      provider,
      text: text.trim(),
      target,
      images: uploads.images,
    });
    setText("");
    setTarget("");
    uploads.clear();
    setPicking(false);
    field.current?.focus();
  };

  function start(mod: PersonalMod | null = null, restore = false) {
    if (building || saving) return;
    chat.reset(mod, restore);
    setApplied(false);
    setOverride(null);
    setText("");
    setTarget("");
    setPicking(false);
    setPendingDelete(null);
    setFailure("");
    uploads.clear();
    setLibrary(false);
    setGallery(null);
    setSharing(null);
    field.current?.focus();
  }

  function draftCopy(id: string, source: string) {
    if (building || saving || candidate || list.safe) return;
    start();
    chat.setCandidate({
      id: copyId(id, list.mods),
      source,
      summary: "Personal copy",
    });
  }

  const apply = async () => {
    if (!candidate || saving || building) return;
    setSaving(true);
    setFailure("");
    try {
      await invoke("save", {
        id: candidate.id,
        source: candidate.source,
        previous: editing?.source ?? null,
      });
      chat.applied(candidate);
      setApplied(true);
      await refresh();
    } catch (e) {
      setFailure(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (deleting) return;
    if (pendingDelete) setPendingDelete(null);
    else if (sharing) setSharing(null);
    else if (gallery !== null) setGallery(null);
    else {
      setPicking(false);
      setOpen(false);
    }
  };
  useKeyBindings([
    {
      keys: "escape",
      priority: 300,
      allowInInput: true,
      when: () => picking || (open && !!release.current && !anyPopupOpen()),
      handler: () => (picking ? setPicking(false) : close()),
    },
    {
      keys: shortcut,
      description: "Customize Mach",
      group: "Global",
      priority: 150,
      allowInInput: true,
      handler: () => (open && !library && release.current ? close() : show()),
    },
    {
      keys: "mod+enter",
      priority: 300,
      allowInInput: true,
      when: () => open && !library && !!release.current && !capturing && !pendingDelete,
      handler: submit,
    },
  ]);
  const change = async (action: string, args: Record<string, unknown> = {}) => {
    setFailure("");
    try {
      await invoke(action, args);
      await refresh();
    } catch (e) {
      setFailure(errorMessage(e));
    }
  };
  const deleteMod = async () => {
    if (!pendingDelete || deleting) return;
    const { id, source } = pendingDelete;
    setDeleting(true);
    setFailure("");
    try {
      await invoke("delete", { id, source });
      if (editing?.id === id) start();
      latest.current.setStatus(`Moved ${id}.js to Trash`);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setPendingDelete(null);
      setDeleting(false);
      await refresh();
    }
  };

  // Keep the offer in the shared toast stack until reviewed or dismissed.
  // A normal mailbox status expires and can be replaced by the next archive.
  const reviewSlot = reviewNotice && candidate && document.getElementById("mod-review-toast");
  const problems =
    Object.keys(errors).length > 0 || !!failure || !!chat.retry || compatible === false;
  const label = building
    ? "Building…"
    : candidate
      ? "Review mod"
      : problems
        ? "Check mods"
        : "Customize";

  return (
    <>
      <div className="flex items-center gap-1 empty:hidden" ref={buttons} />
      <ShortcutTooltip label="Customize Mach" keys={shortcut}>
        <button
          type="button"
          aria-label="Customize Mach"
          aria-expanded={open}
          onClick={() => (open && !candidate && !library ? close() : show())}
          className={`flex h-6 items-center gap-1.5 rounded px-2 text-list hover:bg-row-hover hover:text-foreground ${building || candidate ? "text-accent" : problems ? "text-danger" : "text-faint-foreground"}`}
        >
          <SlidersHorizontal size={13} strokeWidth={1.75} />
          {label}
        </button>
      </ShortcutTooltip>
      {reviewSlot &&
        createPortal(
          <ToastCard
            message="Your mod is ready"
            tone="info"
            action={{
              word: "Review mod",
              title: "Review mod",
              keys: shortcut,
              run: () => show(),
            }}
            onDismiss={() => setReviewNotice(false)}
          />,
          reviewSlot,
        )}
      {picking &&
        createPortal(
          <>
            <style>{`[data-mach-picking]{outline:2px solid var(--accent)!important; outline-offset:-2px; cursor:crosshair!important} iframe{pointer-events:none!important}`}</style>
            <div
              role="status"
              className="pointer-events-none fixed bottom-9 left-1/2 z-50 -translate-x-1/2 rounded border border-border-strong bg-surface-raised px-3 py-2 text-list shadow-lg"
            >
              Click what you want to change · Esc to cancel
            </div>
          </>,
          document.body,
        )}
      {open &&
        !capturing &&
        createPortal(
          <aside
            aria-label="Customize Mach"
            ref={uploads.panel}
            className="relative flex h-full w-full flex-col border-l border-border bg-surface text-list"
            onFocus={() => {
              release.current ??= keymap.claimKeyboard();
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) releaseFocus();
            }}
            onDragOver={(event) => {
              if (!library && event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                uploads.setDragging(true);
              }
            }}
            onDragLeave={(event) => {
              if (
                !(
                  event.relatedTarget instanceof Node &&
                  event.currentTarget.contains(event.relatedTarget)
                )
              )
                uploads.setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              uploads.setDragging(false);
              if (!library) uploads.files(event.dataTransfer.files);
            }}
          >
            <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border pl-4 pr-2">
              <SlidersHorizontal className="mr-1 text-muted-foreground" size={14} />
              <h2 className="mr-auto font-medium">Customize Mach</h2>
              <Button
                size="sm"
                aria-pressed={library}
                className={library ? "bg-row-hover text-foreground" : ""}
                onClick={() => {
                  if (deleting) return;
                  setPendingDelete(null);
                  setPicking(false);
                  setLibrary(!library);
                  setGallery(null);
                  setSharing(null);
                }}
              >
                {library ? (
                  <>
                    <MessageSquare size={13} /> Chat
                  </>
                ) : (
                  <>
                    <Blocks size={13} /> Mods {list.mods.length || ""}
                  </>
                )}
              </Button>
              <Button
                size="icon"
                aria-label="New mod"
                title="New mod"
                disabled={!!building || saving || deleting}
                onClick={() => start()}
              >
                <SquarePen size={14} />
              </Button>
              <Button
                size="icon"
                aria-label="Close Customize"
                title="Close panel"
                onClick={() => {
                  if (!pendingDelete) setOpen(false);
                  else close();
                }}
              >
                <X size={15} />
              </Button>
            </header>
            {compatible === false && (
              <p role="alert" className="p-3 text-muted-foreground">
                The running app predates mod chat. Rebuild and relaunch Mach to send requests.
              </p>
            )}
            {list.safe && (
              <p className="p-3 text-muted-foreground">
                Safe mode is on. Personal mods are paused.
              </p>
            )}
            {pendingDelete ? (
              <div className="flex flex-col gap-3 p-4">
                <p className="break-all font-medium">Delete {pendingDelete.id}.js?</p>
                <p className="text-muted-foreground">
                  Mach will move this mod to Trash and clear its approval
                  {pendingDelete.previous ? " and previous version" : ""}.
                </p>
                <div className="flex justify-end gap-2">
                  <Button autoFocus variant="subtle" disabled={deleting} onClick={close}>
                    Cancel
                  </Button>
                  <Button variant="danger" disabled={deleting} onClick={() => void deleteMod()}>
                    {deleting ? "Moving…" : "Move to Trash"}
                  </Button>
                </div>
              </div>
            ) : sharing ? (
              <ShareMod
                {...sharing}
                initial={provider}
                onBack={() => setSharing(null)}
                onStarted={() => {
                  setSharing(null);
                  setOpen(false);
                }}
              />
            ) : gallery !== null ? (
              <ModGallery
                initial={gallery}
                blocked={
                  list.safe
                    ? "Exit safe mode first."
                    : building || saving
                      ? "Finish your current build first."
                      : candidate
                        ? "Apply or discard your current draft first."
                        : text.trim() || uploads.images.length
                          ? "Send or clear the current message first."
                          : ""
                }
                available={!!list.gallery}
                onBack={() => setGallery(null)}
                onDraft={(item, source) => {
                  if (source) draftCopy(item.id, source);
                  else {
                    start();
                    setText(item.recipe);
                  }
                }}
              />
            ) : library ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium">Personal mods</h3>
                  <Button
                    className="ml-auto"
                    variant="subtle"
                    size="sm"
                    onClick={() => setGallery("")}
                  >
                    Gallery
                  </Button>
                  <Button size="sm" onClick={() => void change("open")}>
                    <FolderOpen size={13} /> Open folder
                  </Button>
                </div>
                <p className="mt-1 text-micro text-muted-foreground">
                  {list.gallery
                    ? "Enabled .js files reload when you save them."
                    : "Relaunch the latest Mach build to share mods or propose changes."}
                </p>
                {list.mods.map((mod) => (
                  <div key={mod.id} className="mt-3 border-t border-border pt-3">
                    <div className="flex items-center gap-2">
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${mod.enabled ? "bg-accent" : "bg-faint-foreground"}`}
                      />
                      <span className="truncate font-mono text-micro" title={mod.id + ".js"}>
                        {mod.id}.js
                      </span>
                    </div>
                    {!mod.error && (
                      <div className="mt-2 flex flex-wrap items-center gap-1">
                        {!list.safe && (
                          <>
                            <Button
                              size="sm"
                              variant="subtle"
                              disabled={!!building || saving}
                              onClick={() => start(mod)}
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              disabled={saving}
                              onClick={() =>
                                void change("enable", {
                                  id: mod.id,
                                  source: mod.source,
                                  enabled: !mod.enabled,
                                })
                              }
                            >
                              {mod.enabled ? "Disable" : "Enable"}
                            </Button>
                            <Button
                              size="sm"
                              disabled={
                                !!building ||
                                saving ||
                                !!candidate ||
                                !!text.trim() ||
                                !!uploads.images.length
                              }
                              onClick={() => draftCopy(mod.id, mod.source)}
                            >
                              Remix
                            </Button>
                            {mod.previous && (
                              <Button
                                size="sm"
                                disabled={!!building || saving}
                                onClick={() => start(mod, true)}
                              >
                                Restore
                              </Button>
                            )}
                          </>
                        )}
                        <Button
                          size="sm"
                          className="ml-auto"
                          variant="danger"
                          disabled={saving || (!!building && editing?.id === mod.id)}
                          aria-label={`Delete ${mod.id}.js`}
                          onClick={() => setPendingDelete(mod)}
                        >
                          Delete
                        </Button>
                      </div>
                    )}
                    {list.gallery && !list.safe && !mod.error && (
                      <div className="mt-1 flex gap-1">
                        <Button size="sm" onClick={() => setSharing({ mod, proposal: false })}>
                          Share
                        </Button>
                        <Button size="sm" onClick={() => setSharing({ mod, proposal: true })}>
                          Propose for core
                        </Button>
                      </div>
                    )}
                    {!mod.enabled && !mod.error && (
                      <details className="mt-1 text-micro text-muted-foreground">
                        <summary className="cursor-pointer">
                          Enabling gives this file and future edits full access to Mach and mail.
                        </summary>
                        <pre className="max-h-40 overflow-auto select-text">{mod.source}</pre>
                      </details>
                    )}
                    {(mod.error || errors[mod.id]) && (
                      <p role="alert" className="text-danger">
                        {mod.error || errors[mod.id]}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <>
                {editing && (
                  <div className="flex items-center gap-2 border-b border-border px-4 py-2 text-micro text-muted-foreground">
                    <FileCode2 size={13} />
                    <span className="truncate">Editing {editing.id}.js</span>
                  </div>
                )}
                <div
                  ref={log}
                  role="log"
                  aria-label="Mod conversation"
                  className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
                >
                  {!chat.turns.length && !candidate && (
                    <div className="mt-4">
                      <h3 className="mb-2 text-[17px] font-medium">
                        {editing ? "What should change?" : "What would you like to change?"}
                      </h3>
                      <p className="mb-5 text-muted-foreground">
                        Option-click anything in Mach to point it out, or drop a screenshot here.
                      </p>
                      {!editing &&
                        suggestions.map(([Icon, label, prompt]) => (
                          <button
                            key={label}
                            onClick={() => {
                              setText(prompt);
                              field.current?.focus();
                            }}
                            className="group flex w-full items-center gap-2.5 rounded-md px-1 py-2 text-left hover:bg-row-hover"
                          >
                            <Icon size={15} className="text-muted-foreground" />
                            {label}
                            <ArrowUpRight
                              size={13}
                              className="ml-auto text-faint-foreground group-hover:text-accent"
                            />
                          </button>
                        ))}
                    </div>
                  )}
                  {chat.turns.map((turn, index) => (
                    <div key={index} className="space-y-3">
                      <div className="ml-auto w-fit max-w-[90%] select-text rounded-xl rounded-br-sm bg-accent/15 px-3 py-2 whitespace-pre-wrap break-words">
                        {turn.text}
                        {(turn.target || turn.attachments > 0) && (
                          <p className="mt-1 truncate text-micro text-muted-foreground">
                            {[
                              targetName(turn.target),
                              turn.attachments
                                ? `${turn.attachments} image${turn.attachments === 1 ? "" : "s"}`
                                : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        )}
                      </div>
                      {(turn.summary || turn.error) && (
                        <div className="select-text space-y-1">
                          <p className="text-micro font-medium text-muted-foreground">
                            {BUILDER_PROVIDERS[turn.provider]}
                          </p>
                          <p
                            className={`whitespace-pre-wrap break-words ${turn.error ? "text-danger" : ""}`}
                          >
                            {turn.summary || turn.error}
                          </p>
                          {turn.error && chat.retry && index === chat.turns.length - 1 && (
                            <Button
                              size="sm"
                              variant="subtle"
                              disabled={saving}
                              onClick={() => void chat.send(chat.retry!)}
                            >
                              Retry
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                  {building && (
                    <BuildProgress
                      key={chat.turns.length}
                      provider={building}
                      checking={chat.checking}
                      stop={() => void invoke("stop").catch((e) => setFailure(errorMessage(e)))}
                    />
                  )}
                  {chat.queue.map((item, index) => (
                    <div
                      key={index}
                      className="flex items-center gap-2 rounded border border-border px-2 py-1 text-micro text-muted-foreground"
                    >
                      <span>{building ? "Queued" : "Paused"}</span>
                      <span className="flex-1 truncate">{item.text}</span>
                      <Button
                        size="icon"
                        aria-label="Remove queued request"
                        onClick={() => chat.replaceQueue(chat.queue.filter((_, i) => i !== index))}
                      >
                        <X size={13} />
                      </Button>
                    </div>
                  ))}
                  {candidate && !building && (
                    <div className="space-y-2 rounded-lg border border-border-strong bg-background p-3">
                      <div className="flex items-center gap-2">
                        <FileCode2 size={15} className="shrink-0 text-accent" />
                        <span className="truncate font-medium" title={candidate.id + ".js"}>
                          {candidate.id}.js
                        </span>
                      </div>
                      {candidate.source === editing?.previous && <p>{candidate.summary}</p>}
                      {!chat.turns.length && !editing && (
                        <p>Apply as a new mod or describe your changes below.</p>
                      )}
                      <details open={!chat.turns.length && !editing}>
                        <summary className="cursor-pointer text-micro text-muted-foreground">
                          Review JavaScript
                        </summary>
                        <pre className="mt-2 max-h-64 overflow-auto rounded bg-surface p-2 text-micro select-text">
                          {candidate.source}
                        </pre>
                      </details>
                      <p className="text-micro text-muted-foreground">
                        Applying gives this file and future edits full access to Mach and your mail.
                      </p>
                      <div className="flex justify-end gap-1">
                        <Button disabled={saving} onClick={() => start(editing)}>
                          Discard
                        </Button>
                        <Button
                          variant="default"
                          disabled={saving || list.safe}
                          onClick={() => void apply()}
                        >
                          {saving ? "Applying…" : "Apply mod"}
                        </Button>
                      </div>
                    </div>
                  )}
                  {applied && editing && !errors[editing.id] && (
                    <p role="status" className="text-micro text-accent">
                      Applied · {editing.id}.js
                    </p>
                  )}
                  {editing && errors[editing.id] && (
                    <p role="alert" className="text-danger">
                      {errors[editing.id]}
                    </p>
                  )}
                </div>
                <div className="mx-3 mb-2 shrink-0 rounded-xl border border-border-strong bg-background p-2 focus-within:border-accent">
                  {target && (
                    <button
                      title={target}
                      aria-label="Remove target"
                      className="mb-1 flex max-w-full items-center gap-1 rounded bg-accent/10 px-2 py-1 text-micro text-accent"
                      onClick={() => setTarget("")}
                    >
                      <MousePointer2 size={12} />
                      <span className="truncate">{targetName(target)}</span>
                      <X size={12} />
                    </button>
                  )}
                  {!!uploads.images.length && (
                    <div className="mb-1 flex gap-2">
                      {uploads.images.map((image, index) => (
                        <button
                          key={index}
                          className="relative"
                          disabled={uploads.loading}
                          onClick={() =>
                            uploads.setImages(uploads.images.filter((_, i) => i !== index))
                          }
                          aria-label={`Remove image ${index + 1}`}
                        >
                          <img
                            src={image}
                            className="h-14 w-16 rounded border border-border object-cover"
                            alt={`Attachment ${index + 1}`}
                          />
                          <X
                            size={14}
                            className="absolute top-0 right-0 rounded-full bg-background"
                          />
                        </button>
                      ))}
                    </div>
                  )}
                  <Textarea
                    ref={field}
                    autoSize
                    rows={2}
                    maxRows={6}
                    aria-label="Message mod builder"
                    placeholder={
                      building
                        ? "Queue a follow-up…"
                        : candidate || editing
                          ? "Ask for a change…"
                          : "Describe your mod…"
                    }
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    onPaste={(event) => {
                      const link = galleryKey(event.clipboardData.getData("text/plain"));
                      if (link) {
                        event.preventDefault();
                        setLibrary(true);
                        setGallery(link);
                        return;
                      }
                      if (event.clipboardData.files.length) {
                        event.preventDefault();
                        uploads.files(event.clipboardData.files);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        submit();
                      }
                    }}
                    className="border-0 bg-transparent px-1 py-1 focus:outline-none"
                  />
                  <div className="mt-1 flex items-center gap-0.5">
                    <input
                      type="file"
                      className="hidden"
                      accept={imageTypes}
                      multiple
                      ref={picker}
                      aria-label="Attach images"
                      onChange={(event) => {
                        if (event.target.files) uploads.files(event.target.files);
                        event.target.value = "";
                      }}
                    />
                    <Button
                      size="icon"
                      title="Attach images"
                      aria-label="Attach images"
                      disabled={uploads.loading || uploads.images.length >= 4}
                      onClick={() => picker.current?.click()}
                    >
                      <Paperclip size={15} />
                    </Button>
                    <Button
                      size="icon"
                      title="Capture Mach window"
                      aria-label="Capture Mach window"
                      disabled={uploads.loading || uploads.images.length >= 4}
                      onClick={() => void capture()}
                    >
                      <Camera size={15} />
                    </Button>
                    <Button
                      size="icon"
                      title="Pick element (Option-click)"
                      aria-label="Pick element"
                      aria-pressed={picking}
                      className={picking ? "text-accent bg-accent/10" : ""}
                      onClick={() => setPicking(!picking)}
                    >
                      <MousePointer2 size={15} />
                    </Button>
                    <div className="ml-auto w-32">
                      <BuilderPicker
                        label="Provider for this build"
                        value={provider}
                        onChange={setOverride}
                      />
                    </div>
                    <Button
                      size="icon"
                      className="ml-1 rounded-full"
                      aria-label={building ? "Queue follow-up" : "Send request"}
                      title={building ? "Queue follow-up" : "Send (Return)"}
                      variant="default"
                      disabled={!canSend}
                      onClick={submit}
                    >
                      <ArrowUp size={16} />
                    </Button>
                  </div>
                </div>
                <p className="mb-3 px-4 text-micro text-faint-foreground">
                  {BUILDER_PROVIDERS[provider]} gets your request
                  {target ? ", selector" : ""}
                  {editing || candidate || building ? ", mod code" : ""}
                  {uploads.images.length ? ", attached images" : ""}
                  {chat.turns.some((t) => t.provider === provider) ? ", recent chat" : ""}.
                </p>
              </>
            )}
            {failure && (
              <div
                role="alert"
                className="max-h-36 overflow-y-auto border-t border-border px-3 py-2 break-words text-danger"
              >
                {failure}{" "}
                <Button size="sm" onClick={() => setFailure("")}>
                  Dismiss
                </Button>
              </div>
            )}
            {uploads.dragging && (
              <div className="pointer-events-none absolute inset-2 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-surface/95 text-accent">
                Drop images here
              </div>
            )}
          </aside>,
          document.getElementById("mod-panel") ?? document.body,
        )}
    </>
  );
}

const suggestions = [
  [
    CalendarDays,
    "Upcoming events in the sidebar",
    "Show my next five meetings in the Mail sidebar. Skip all-day events and duplicates across calendars. Let me collapse the list.",
  ],
  [
    AtSign,
    "Make sender addresses clickable",
    "When I click a sender’s address, show a menu to copy it, compose an email or find messages from them.",
  ],
  [
    MailOpen,
    "Add an unread shortcut",
    "Add an Unread button beside Search that shows all my unread mail.",
  ],
] as const;

function targetName(target: string) {
  return target.match(/^\[data-mach="([a-z-]+)"\]$/)?.[1]?.replace(/-/g, " ") ?? target;
}

function BuildProgress({
  provider,
  checking,
  stop,
}: {
  provider: BuilderProvider;
  checking: boolean;
  stop: () => void;
}) {
  const [start] = useState(Date.now);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [start]);
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      <LoaderCircle size={14} className="motion-safe:animate-spin text-accent" />
      <span role="status">
        {checking ? "Checking JavaScript" : BUILDER_PROVIDERS[provider] + " is thinking…"}
      </span>
      <span className="text-micro tabular-nums">{seconds}s</span>
      <Button size="sm" variant="subtle" className="ml-auto" onClick={stop}>
        <Square size={10} /> Stop
      </Button>
    </div>
  );
}
