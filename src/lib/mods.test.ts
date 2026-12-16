// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeymap } from "./keymap";
import { customizeSeed, ModHost, targetSelector } from "./mods";

const keymap = createKeymap();
const buttons = document.createElement("div");
const host = { keymap, buttons, notify: vi.fn() };
const files = (source: string, enabled = true) => ({
  safe: false,
  mods: [{ id: "probe", source, enabled }],
});

describe("personal mod authoring", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });
  it("targets the sender without including private text or identifiers", () => {
    document.body.innerHTML =
      '<article data-thread-id="213"><span data-mach="sender-address" title="Private">person@example.test</span></article>';
    expect(targetSelector(document.querySelector("span")!)).toBe('[data-mach="sender-address"]');
  });
  it("uses structural selectors for controls without a name", () => {
    document.body.innerHTML =
      '<header data-mach="titlebar"><button>One</button><button>Two</button></header>';
    const el = document.querySelectorAll("button")[1]!;
    expect(document.querySelector(targetSelector(el))).toBe(el);
  });
  it("keeps short requests but leaves ordinary searches alone", () => {
    expect(customizeSeed(">customize")).toBe("");
    expect(customizeSeed("build bigger text")).toBe("bigger text");
    expect(customizeSeed("make this clickable")).toBe("make this clickable");
    expect(customizeSeed("from:newsletter")).toBeNull();
  });
  it("replaces buttons, commands, CSS and delegated listeners, and cleans up on disable", async () => {
    const clicked = vi.fn();
    const runtime = new ModHost(host, async (source) => (m) => {
      m.button(source, clicked);
      m.on("click", "article", clicked);
      m.style("article { color: red }");
      m.command("Sample command", clicked, "alt+u");
    });
    await runtime.sync(files("old"));
    await runtime.sync(files("new"));
    document.body.innerHTML = "<article></article>";
    document.querySelector("article")!.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(buttons.textContent).toBe("new");
    expect(keymap.active()).toHaveLength(1);
    await runtime.sync(files("new", false));
    document.querySelector("article")!.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(buttons.children).toHaveLength(0);
    expect(keymap.active()).toHaveLength(0);
    expect(document.head.textContent).not.toContain("color: red");
  });
  it("keeps the last good version and unwinds partial mounts until a fix or safe mode", async () => {
    const runtime = new ModHost(host, async (source) => {
      if (source === "bad") throw Error("syntax");
      return (m) => {
        m.button(source, () => {});
        if (source === "partial") throw Error("broken");
      };
    });
    await runtime.sync(files("ok"));
    expect(await runtime.sync(files("bad"))).toEqual({ probe: "syntax" });
    expect(await runtime.sync(files("partial"))).toEqual({ probe: "broken" });
    expect(buttons.textContent).toBe("ok");
    await runtime.sync(files("fixed"));
    expect(buttons.textContent).toBe("fixed");
    await runtime.sync({ ...files("fixed"), safe: true });
    expect(buttons.textContent).toBe("");
  });
  it("cannot mount after a newer request disables it", async () => {
    const mount = vi.fn();
    const runtime = new ModHost(host, async () => mount);
    const pending = runtime.sync(files("old"));
    await runtime.sync(files("old", false));
    await pending;
    expect(mount).not.toHaveBeenCalled();
  });
});

it("shows live calendar data in Mail, advances at event boundaries and unloads cleanly", async () => {
  const { default: mount } = await import("../../docs/examples/upcoming-calendar-events.js");
  const runtime = new ModHost(host, async () => mount);
  document.body.innerHTML = '<div data-mach="mail-sidebar-footer"></div>';
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const row = {
      id: 1,
      calendarId: "work",
      title: "Planning",
      start: now + 1000,
      end: now + 4000,
      allDay: false,
    };
    runtime.setCalendar([row]);
    await runtime.sync(files("calendar"));
    expect(document.body.textContent).toContain("Planning");
    runtime.setCalendar([
      { ...row, title: "Skip", rsvp: "declined" },
      { ...row, title: "Holiday", allDay: true, start: now + 2000 },
      { ...row, title: "Moved" },
      { ...row, calendarId: "other", title: "Moved" },
      { ...row, title: "Standup", start: now + 3000 },
    ]);
    expect(document.querySelector("ol")?.textContent).toMatch(/Moved.*Standup/);
    expect(document.body.textContent).not.toMatch(/Skip|Planning|Holiday/);
    expect(document.querySelectorAll("li")).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(document.body.textContent).not.toContain("Moved");
    expect(document.body.textContent).toContain("Standup");
    runtime.setCalendar([]);
    expect(document.body.textContent).toContain("No upcoming events");
    await runtime.sync(files("calendar", false));
    runtime.setCalendar([row]);
    expect(document.body.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    runtime.dispose();
    vi.useRealTimers();
    document.body.replaceChildren();
  }
});

it("exposes Mach's actual swatches, falls back consistently and publishes detached updates", async () => {
  const { modCalendars, publishAction } = await import("./mod-data");
  const { calendarFill } = await import("./calendar-palette");
  const updates: string[] = [];
  const actions: string[] = [];
  const runtime = new ModHost(host, async () => (mach) => {
    mach.watch("events", (events) => {
      if (events.length) {
        updates.push(events[0].color);
        events[0].title = "Edited";
      }
    });
    mach.after((action) => actions.push(action.kind));
  });
  const calendars = [
    { id: "work", accountId: 2, name: "Work", colorIndex: 2 as const, backgroundColor: "#320047" },
  ];
  const source = {
    id: 3,
    calendarId: "work",
    title: "Planning",
    start: 10,
    end: 20,
    allDay: false,
  };
  await runtime.sync(files("color"));
  runtime.setCalendar([source], modCalendars(calendars, [], false));
  runtime.setCalendar([source], modCalendars(calendars, [], true));
  expect(updates).toEqual(["#320047", calendarFill("#320047", true)]);
  expect(runtime.calendar("work")?.color).toBe(updates[1]);
  expect(runtime.get("events")[0].title).toBe("Planning");
  expect(runtime.calendar("none")).toBeNull();
  publishAction({ kind: "star", threadIds: [1], starred: true });
  runtime.dispose();
  runtime.setCalendar([source]);
  publishAction({ kind: "archive", threadIds: [1] });
  expect(actions).toEqual(["star"]);
  expect(updates).toHaveLength(2);
});

it("mounts content on current and future rows and cleans up on context change and unload", async () => {
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ModSlot } = await import("./mod-slots");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const disposed = vi.fn();
  const runtime = new ModHost(host, async () => (mach) => {
    mach.slot("thread-row", (node, row, signal) => {
      node.textContent = (row as { subject: string }).subject;
      signal.addEventListener("abort", disposed);
    });
  });
  const row = (subject: string) =>
    createElement(ModSlot, { name: "thread-row", data: { subject } });
  try {
    await act(async () => root.render(row("first")));
    await act(async () => {
      await runtime.sync(files("badge"));
    });
    expect(container.textContent).toBe("first");
    await act(async () => root.render(row("next")));
    expect(container.textContent).toBe("next");
    expect(disposed).toHaveBeenCalledTimes(1);
    await act(async () => {
      await runtime.sync(files("badge", false));
    });
    expect(container.textContent).toBe("");
    expect(disposed).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    runtime.dispose();
    vi.unstubAllGlobals();
  }
});
