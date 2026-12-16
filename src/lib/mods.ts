import { openSearch } from "@/components/search/palette";
import { errorMessage } from "./ipc";
import type { Keymap } from "./keymap";
import { registerResolver } from "./palette/resolver";
import { fuzzyScore } from "./palette/score";
import { afterAction, ModData, type Listener, type ModAction, type Topic } from "./mod-data";
import { registerSlot } from "./mod-slots";

export interface PersonalMod {
  id: string;
  enabled: boolean;
  source: string;
  previous?: string | null;
  error?: string;
}

export interface ModList {
  chat?: boolean;
  gallery?: boolean;
  safe: boolean;
  mods: PersonalMod[];
}

/** Do not include text, account IDs, subjects, email addresses or attribute values. */
export function targetSelector(element: Element): string {
  const path: string[] = [];
  for (
    let node: Element | null = element;
    node && node !== document.body;
    node = node.parentElement
  ) {
    const anchor = node.getAttribute("data-mach");
    if (anchor && /^[a-z-]+$/.test(anchor)) {
      path.unshift(`[data-mach="${anchor}"]`);
      break;
    }
    const tag = node.localName;
    const siblings = Array.from(node.parentElement?.children ?? []).filter(
      (el) => el.localName === tag,
    );
    path.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
  }
  return path.join(" > ");
}

export function customizeSeed(query: string): string | null {
  const q = query.replace(/^>/, "").trim();
  if (
    /^(customize|customise|mods?|change mach|build|build a mod|customize mach|personal mods)$/i.test(
      q,
    )
  )
    return "";
  if (/^(customize|build|change mach|mod)\s+/i.test(q))
    return q.replace(/^(customize|build|change mach|mod)\s+/i, "");
  return /^(make|move|add|change|fix|hide|show|tweak)\s+.{3,}/i.test(q) ? q : null;
}

type Cleanup = () => void;
type Host = {
  keymap: Keymap;
  buttons: HTMLElement;
  notify: (message: string) => void;
  openThread?: (id: number) => void;
  openEvent?: (event: { id: number; start: number; title: string }) => void;
  setMode?: (mode: "calendar" | "mail") => void;
};
type Handler = () => unknown;

function apiFor(host: Host, id: string, signal: AbortSignal, data: ModData) {
  const cleanup = (fn: Cleanup) => signal.addEventListener("abort", fn, { once: true });
  const run = (fn: Handler) => () => {
    try {
      void Promise.resolve(fn()).catch((e) => host.notify(id + " • " + errorMessage(e)));
    } catch (e) {
      host.notify(id + " • " + errorMessage(e));
    }
  };
  function watch<K extends Topic>(topic: K, fn: Listener<K>) {
    const off = data.watch(topic, (value) => run(() => fn(value))());
    cleanup(off);
    return off;
  }
  let sequence = 0;
  return {
    signal,
    notify: host.notify,
    search: openSearch,
    get: data.get.bind(data),
    watch,
    read: { ...data.read },
    calendar: data.calendar.bind(data),
    onCalendarEvents: (fn: Listener<"events">) => watch("events", fn),
    after(fn: (action: ModAction) => void) {
      const off = afterAction((action) => run(() => fn(action))());
      cleanup(off);
      return off;
    },
    slot(name: Parameters<typeof registerSlot>[0], render: Parameters<typeof registerSlot>[1]) {
      cleanup(
        registerSlot(name, (root, context, lifetime) => {
          if (!signal.aborted) run(() => render(root, context, lifetime))();
        }),
      );
    },
    openThread: host.openThread,
    openEvent: host.openEvent,
    setMode: host.setMode,
    compose: (to: string) => {
      window.dispatchEvent(new CustomEvent("mach:compose", { detail: { kind: "new", to } }));
    },
    style(css: string) {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      cleanup(() => style.remove());
    },
    on(type: string, selector: string, handler: (el: Element, event: Event) => void) {
      document.querySelector(selector); // Fail during mount for an invalid selector.
      document.addEventListener(
        type,
        (event) => {
          const el = event.target instanceof Element && event.target.closest(selector);
          if (el) run(() => handler(el, event))();
        },
        { capture: true, signal },
      );
    },
    button(label: string, fn: Handler) {
      const button = document.createElement("button");
      button.type = "button";
      button.className =
        "h-6 rounded px-2 text-list text-muted-foreground hover:bg-row-hover hover:text-foreground";
      button.textContent = label;
      button.addEventListener("click", run(fn), { signal });
      host.buttons.append(button);
      cleanup(() => button.remove());
    },
    command(title: string, fn: Handler, keys?: string) {
      const handler = run(fn);
      const name = `mod:${id}:${sequence++}`;
      cleanup(
        registerResolver({
          id: name,
          priority: 17,
          claims: (q) => !!q,
          resolve: ({ query }) => {
            const q = query.replace(/^>/, "").trim();
            const score = q ? fuzzyScore(title, q) : 1;
            return score >= (query.startsWith(">") ? 1 : 500)
              ? [{ id: name, title, meta: id, kind: "command", score, run: handler }]
              : [];
          },
        }),
      );
      if (keys)
        cleanup(
          host.keymap.register({
            keys,
            description: title,
            group: "Personal mods",
            priority: -10,
            handler,
          }),
        );
    },
  };
}

type Mount = (api: ReturnType<typeof apiFor>) => void | Cleanup;

async function loadModule(source: string): Promise<Mount> {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    const mod = await import(/* @vite-ignore */ url);
    if (typeof mod.default !== "function") throw new Error("Export a default mount function.");
    return mod.default;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** One lifecycle per file. A stale import cannot remount a disabled mod.
 * Hosts register resources against a fresh signal so a failed mount can unwind. */
export class ModHost extends ModData {
  private active = new Map<string, { source: string; dispose: Cleanup }>();
  private revision = 0;
  constructor(
    private host: Host,
    private load = loadModule,
  ) {
    super();
  }

  async sync({ safe, mods }: ModList) {
    const revision = ++this.revision;
    const errors: Record<string, string> = {};
    const wanted = safe ? [] : mods.filter((m) => m.enabled || m.error);
    for (const [id, old] of this.active)
      if (!wanted.some((m) => m.id === id)) {
        old.dispose();
        this.active.delete(id);
      }
    for (const { id, source, error } of wanted) {
      if (error) {
        errors[id] = error;
        continue;
      }
      const old = this.active.get(id);
      if (old?.source === source) continue;
      const controller = new AbortController();
      try {
        const mount = await this.load(source);
        if (revision !== this.revision) return;
        const cleanup = mount(apiFor(this.host, id, controller.signal, this));
        if (cleanup != null && typeof cleanup !== "function")
          throw new Error("Mount must return a cleanup function or nothing.");
        old?.dispose();
        this.active.set(id, {
          source,
          dispose: () => {
            controller.abort();
            try {
              cleanup?.();
            } catch (e) {
              this.host.notify(id + " • " + errorMessage(e));
            }
          },
        });
      } catch (e) {
        controller.abort();
        if (revision !== this.revision) return;
        errors[id] = errorMessage(e);
      }
    }
    return errors;
  }

  dispose() {
    ++this.revision;
    for (const old of this.active.values()) old.dispose();
    this.active.clear();
  }
}
