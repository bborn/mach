import { useCallback, useSyncExternalStore } from "react";

type Render = (root: HTMLElement, data: unknown, signal: AbortSignal) => void;
let next = 0;
type Entry = { id: number; render: Render };
const names = [
  "titlebar",
  "mail-sidebar",
  "thread-list-header",
  "thread-row",
  "reading-header",
  "message",
  "composer",
  "calendar-header",
  "calendar-sidebar",
  "calendar-event",
  "preferences",
  "status",
] as const;
type SlotName = (typeof names)[number];

function createSlot() {
  let entries: Entry[] = [];
  const listeners = new Set<() => void>();
  return {
    read: () => entries,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    register(render: Render) {
      const entry = { id: next++, render };
      entries = [...entries, entry];
      listeners.forEach((fn) => fn());
      return () => {
        entries = entries.filter((e) => e !== entry);
        listeners.forEach((fn) => fn());
      };
    },
  };
}

const slots = new Map(names.map((name) => [name, createSlot()]));
export function registerSlot(name: SlotName, render: Render) {
  const slot = slots.get(name);
  if (!slot) throw Error("Unknown mod slot: " + name);
  return slot.register(render);
}

function Contribution({ render, data }: { render: Render; data: unknown }) {
  const mount = useCallback(
    (root: HTMLSpanElement | null) => {
      if (!root) return;
      const controller = new AbortController();
      render(root, structuredClone(data), controller.signal);
      return () => {
        controller.abort();
        root.replaceChildren();
      };
    },
    [render, data],
  );
  return <span ref={mount} className="contents" />;
}

// No DOM or mutation observer for empty slots. A row subscribes only to
// registrations for that surface, never to global navigation or progress.
export function ModSlot({ name, data }: { name: SlotName; data?: unknown }) {
  const slot = slots.get(name)!;
  const entries = useSyncExternalStore(slot.subscribe, slot.read, slot.read);
  return entries.map((entry) => <Contribution key={entry.id} render={entry.render} data={data} />);
}
