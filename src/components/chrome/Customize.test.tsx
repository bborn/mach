// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { KeymapProvider } from "@/hooks/useKeymap";
import { PreferencesProvider } from "@/components/prefs/PreferencesProvider";
import { BUILDER_PROVIDERS, LOCAL_STORAGE_KEY } from "@/lib/prefs";
import { tauriTransport } from "@/lib/ipc";
import { Customize } from "./Customize";

vi.mock("@/hooks/useMach", () => ({
  useMach: () => ({
    visibleEvents: [],
    calendars: [],
    accounts: [],
    ui: { selection: { ids: [] }, hiddenCalendars: [] },
    actions: { setPalette: vi.fn(), setStatus: vi.fn() },
  }),
}));

it.each(["codex", "claudeCli"] as const)(
  "uses the saved %s builder without sending mail text or saving code before Apply",
  async (provider) => {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({ builderProvider: provider }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const previous = document.createElement("button");
    previous.setAttribute("data-mach", "sender-address");
    previous.textContent = "private@example.test";
    previous.onclick = vi.fn();
    const container = document.createElement("div");
    const toast = document.createElement("div");
    toast.id = "mod-review-toast";
    document.body.append(container, previous, toast);
    const root = createRoot(container);
    const candidate = {
      id: "my-mod",
      summary: "Made it clickable",
      source: "export default function mount() {}",
    };
    const requests: Record<string, unknown>[] = [];
    vi.spyOn(tauriTransport, "listen").mockResolvedValue(() => {});
    vi.spyOn(tauriTransport, "invoke").mockImplementation(
      async <T,>(_command: string, args?: Record<string, unknown>) => {
        const request = args!.request as Record<string, unknown>;
        requests.push(request);
        return (request.action === "chat" ? candidate : { chat: true, safe: false, mods: [] }) as T;
      },
    );
    try {
      await act(async () =>
        root.render(
          <KeymapProvider>
            <PreferencesProvider>
              <Customize />
            </PreferencesProvider>
          </KeymapProvider>,
        ),
      );
      await act(async () => {
        previous.dispatchEvent(
          new MouseEvent("click", { altKey: true, bubbles: true, cancelable: true }),
        );
      });
      expect(previous.onclick).not.toHaveBeenCalled();
      const field = document.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Make this clickable",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const click = async (label: string) =>
        act(async () => {
          Array.from(document.querySelectorAll("button"))
            .find((el) => el.textContent?.includes(label))!
            .click();
        });
      expect(
        document.querySelector('[aria-label="Provider for this build"]')?.textContent,
      ).toContain(BUILDER_PROVIDERS[provider]);
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="Send request"]')!.click(),
      );
      expect(requests.find((r) => r.action === "chat")).toEqual({
        action: "chat",
        provider,
        text: 'Make this clickable\nTarget CSS selector: [data-mach="sender-address"]',
        images: [],
        previous: null,
      });
      expect(requests.some((r) => r.action === "save")).toBe(false);
      expect(toast.textContent).toContain("Your mod is ready");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector("aside")?.textContent).toContain(candidate.summary);
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="Close Customize"]')!.click(),
      );
      expect(document.querySelector("aside")).toBeNull();
      if (provider === "codex") {
        await act(async () =>
          toast.querySelector<HTMLButtonElement>('[aria-label="Review mod"]')!.click(),
        );
      } else {
        await act(async () =>
          toast.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click(),
        );
        expect(toast.textContent).toBe("");
        await click("Review mod");
      }
      expect(toast.textContent).toBe("");
      expect(document.querySelector("aside")?.textContent).toContain(candidate.summary);
      expect(requests.some((r) => r.action === "save")).toBe(false);
      await click("Apply mod");
      expect(requests.find((r) => r.action === "save")).toEqual({
        action: "save",
        id: candidate.id,
        source: candidate.source,
        previous: null,
      });
    } finally {
      await act(async () => root.unmount());
      previous.remove();
      toast.remove();
      container.remove();
      localStorage.removeItem(LOCAL_STORAGE_KEY);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);

it("cancels deletion without a write, then trashes the confirmed version and leaves edit mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const mod = { id: "example", enabled: false, source: "export default () => {}" };
  const writes: Record<string, unknown>[] = [];
  vi.spyOn(tauriTransport, "listen").mockResolvedValue(() => {});
  vi.spyOn(tauriTransport, "invoke").mockImplementation(
    async <T,>(_command: string, args?: Record<string, unknown>) => {
      const request = args!.request as Record<string, unknown>;
      if (request.action !== "list") writes.push(request);
      return { chat: true, safe: false, mods: writes.length ? [] : [mod] } as T;
    },
  );
  const click = async (label: string) =>
    act(async () => {
      Array.from(document.querySelectorAll("button"))
        .find((el) => el.textContent?.trim() === label)!
        .click();
    });
  try {
    await act(async () =>
      root.render(
        <KeymapProvider>
          <PreferencesProvider>
            <Customize />
          </PreferencesProvider>
        </KeymapProvider>,
      ),
    );
    await click("Customize");
    await click("Mods 1");
    await click("Edit");
    expect(document.body.textContent).toContain("Editing example.js");
    await click("Mods 1");
    await click("Delete");
    expect(document.body.textContent).toContain("Delete example.js?");
    await click("Cancel");
    expect(writes).toHaveLength(0);
    expect(document.body.textContent).toContain("example.js");
    await click("Delete");
    await click("Move to Trash");
    expect(writes).toEqual([{ action: "delete", id: mod.id, source: mod.source }]);
    expect(document.body.textContent).not.toContain("example.js");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps mail usable, queues a refinement against the first draft, and applies only the last version", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const inbox = document.createElement("button");
  inbox.onclick = vi.fn();
  document.body.append(container, inbox);
  const root = createRoot(container);
  const calls: Record<string, unknown>[] = [];
  const requests: ((value: unknown) => void)[] = [];
  vi.spyOn(tauriTransport, "listen").mockResolvedValue(() => {});
  vi.spyOn(tauriTransport, "invoke").mockImplementation(
    async <T,>(_command: string, args?: Record<string, unknown>) => {
      const request = args!.request as Record<string, unknown>;
      calls.push(request);
      if (request.action === "chat")
        return new Promise<T>((resolve) => requests.push((value) => resolve(value as T)));
      return { chat: true, safe: false, mods: [] } as T;
    },
  );
  const click = (name: string) =>
    act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!.click());
  const send = async (text: string) => {
    const field = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        text,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
  };
  try {
    await act(async () =>
      root.render(
        <KeymapProvider>
          <PreferencesProvider>
            <Customize />
          </PreferencesProvider>
        </KeymapProvider>,
      ),
    );
    await click("Customize Mach");
    await send("Upcoming events");
    expect(document.querySelector("aside")?.textContent).toContain("thinking");
    await act(async () => inbox.click());
    expect(inbox.onclick).toHaveBeenCalledTimes(1);
    await send("Hide all-day events");
    expect(requests).toHaveLength(1);
    expect(document.querySelector("aside")?.textContent).toContain("Queued");
    await click("Close Customize");
    await act(async () =>
      requests[0]!({ id: "upcoming", source: "draft one", summary: "Added events" }),
    );
    expect(requests).toHaveLength(2);
    const followUp = calls.filter((c) => c.action === "chat")[1]!;
    expect(followUp.previous).toBe("draft one");
    expect(followUp.text).toContain("Upcoming events");
    expect(followUp.text).toContain("Hide all-day events");
    await act(async () =>
      requests[1]!({ id: "renamed", source: "draft two", summary: "Filtered" }),
    );
    expect(calls.some((c) => c.action === "save")).toBe(false);
    await click("Customize Mach");
    expect(document.querySelector("aside")?.textContent).toContain("Filtered");
    await act(async () =>
      Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent === "Apply mod")!
        .click(),
    );
    expect(calls.find((c) => c.action === "save")).toMatchObject({
      id: "upcoming",
      source: "draft two",
      previous: null,
    });
    await send("Show three");
    expect(calls.filter((c) => c.action === "chat")[2]?.previous).toBe("draft two");
    await act(async () => requests[2]!({ id: "upcoming", source: "draft three", summary: "Done" }));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    inbox.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("detects a pre-chat desktop build before sending any request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.spyOn(tauriTransport, "listen").mockResolvedValue(() => {});
  vi.spyOn(tauriTransport, "invoke").mockResolvedValue({ safe: false, mods: [] });
  try {
    await act(async () =>
      root.render(
        <KeymapProvider>
          <PreferencesProvider>
            <Customize />
          </PreferencesProvider>
        </KeymapProvider>,
      ),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Customize Mach"]')!.click(),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[role="log"] button')!.click(),
    );
    expect(document.querySelector('aside [role="alert"]')?.textContent).toContain("relaunch");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Send request"]')!.disabled).toBe(
      true,
    );
    expect(tauriTransport.invoke).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("opens pasted gallery links for review, saves a new copy and leaves community recipes unsent", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const requests: Record<string, unknown>[] = [];
  const entry = {
    repo: "tester/demo",
    sha: "b".repeat(40),
    id: "quick-search",
    name: "Third party",
    description: "Test",
    kind: "recipe",
    stars: 5,
    category: "Mail",
    recipe: "Show a shortcut",
  };
  vi.spyOn(tauriTransport, "listen").mockResolvedValue(() => {});
  vi.spyOn(tauriTransport, "invoke").mockImplementation(
    async <T,>(_command: string, args?: Record<string, unknown>) => {
      const request = args!.request as Record<string, unknown>;
      requests.push(request);
      return (
        request.action === "catalog"
          ? [entry]
          : {
              safe: false,
              chat: true,
              gallery: true,
              mods: [{ id: "quick-search", enabled: false, source: "original" }],
            }
      ) as T;
    },
  );
  const click = async (label: string) =>
    act(async () =>
      Array.from(document.querySelectorAll("button"))
        .find((el) => el.textContent?.trim() === label)!
        .click(),
    );
  const paste = async (id: string) =>
    act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(event, {
        clipboardData: { files: [], getData: () => "https://machmail.dev/gallery/#" + id },
      });
      document.querySelector("textarea")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
  try {
    await act(async () =>
      root.render(
        <KeymapProvider>
          <PreferencesProvider>
            <Customize />
          </PreferencesProvider>
        </KeymapProvider>,
      ),
    );
    await click("Customize");
    await paste("quick-search");
    await click("Review mod");
    expect(requests.some((r) => r.action === "save")).toBe(false);
    await click("Apply mod");
    expect(requests.find((r) => r.action === "save")).toMatchObject({
      id: "quick-search-2",
      previous: null,
    });
    await paste(entry.repo + "@" + entry.sha);
    expect(document.body.textContent).toContain("Third party");
    expect(document.body.textContent).not.toContain("Review mod");
    await click("Remix");
    expect(document.querySelector("textarea")!.value).toBe(entry.recipe);
    expect(requests.some((r) => r.action === "chat")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
