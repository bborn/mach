import { ModSlot } from "@/lib/mod-slots";
import { useEffect, useRef, useState } from "react";
import { KeymapProvider, useKeyBindings, useKeymap } from "@/hooks/useKeymap";
import type { KeyBinding } from "@/lib/keymap";
import { connectQaBridge } from "@/lib/qa-bridge";
import { connectFrameKeys } from "@/lib/frame-keyboard";
import type { LabelId } from "@/types";
import { hasBulkTabs, inboxLabelId } from "@/lib/mailboxes";
import { MachProvider, useMach } from "@/hooks/useMach";
import { cn } from "@/lib/utils";
import { StatusBar } from "@/components/chrome/StatusBar";
import { Toast } from "@/components/chrome/Toast";
import { CopyView } from "@/components/chrome/CopyView";
import { HeldUpdate } from "@/components/chrome/HeldUpdate";
import { TitleBar } from "@/components/chrome/TitleBar";
import { CalendarMode } from "@/components/calendar/CalendarMode";
import { LinkFailures } from "@/components/mail/LinkFailures";
import { MailMode } from "@/components/mail/MailMode";
import { UnsentBanner } from "@/components/mail/UnsentBanner";
import { UnsentPanel } from "@/components/mail/UnsentPanel";
import { CommandPalette } from "@/components/palette/CommandPalette";
import { ShortcutSheet } from "@/components/chrome/ShortcutSheet";
import { AddAccountDialog } from "@/components/accounts/AddAccountDialog";
import { FeedbackDialog } from "@/components/feedback/FeedbackDialog";
import { HandoffDialog } from "@/components/handoff/HandoffDialog";
import { SessionPane } from "@/components/handoff/SessionPane";
import { AgentDock } from "@/components/agent/AgentDock";
import { PluginProvider } from "@/hooks/usePlugins";
import { PluginAskDialog } from "@/components/plugins/PluginAskDialog";
import { PluginsPanel } from "@/components/plugins/PluginsPanel";
import { PreferencesProvider } from "@/components/prefs/PreferencesProvider";
import { PreferencesDialog } from "@/components/prefs/PreferencesDialog";
import { SessionMemory } from "@/components/prefs/SessionMemory";

export default function App() {
  return (
    <KeymapProvider>
      {/*
        Outside `MachProvider` because `useMach` reads it: the theme is a
        preference now, and `ui.theme` mirrors it rather than owning it.
      */}
      <PreferencesProvider>
        <MachProvider>
          {/*
            Inside `MachProvider` because a plugin acts through the same actions
            the keyboard does, and outside `Shell` because its ⌘K entries and
            keybindings have to be registered before anything can reach for them.
          */}
          <PluginProvider>
            <Shell />
          </PluginProvider>
        </MachProvider>
      </PreferencesProvider>
    </KeymapProvider>
  );
}

function Shell() {
  const { ui, actions, dispatch, labels } = useMach();
  const keymap = useKeymap();

  /**
   * `g <letter>` — Gmail's jump set, and the one place Mach's keymap and
   * Gmail's genuinely collided.
   *
   * Gmail spends `g i` on "go to Inbox". Mach spent it on "go to mail", which
   * is the same gesture aimed one level higher, so the two could not both be
   * right. Gmail wins, and loses nothing: `g i` still leaves the calendar, it
   * just also says which mailbox you land in. Mode switching keeps `g c` for
   * the calendar and takes `g m` for mail — a letter Gmail does not use — so
   * "get me back to mail without moving my mailbox" is still one gesture.
   *
   * These are global rather than mail-scoped on purpose: `g s` from the
   * calendar means "show me my starred mail", which is exactly what somebody
   * with Gmail in their hands expects, and gating it on mail mode would make
   * the keys work only where you already are.
   *
   * The exception is `g d`. The calendar has meant "go to date" by it since
   * before this, that is the Google Calendar idiom, and a date picker is worth
   * more than a second route to Drafts on a surface with no drafts on it. So
   * `g d` is Drafts in mail and Go to date in the calendar — mutually
   * exclusive `when`s, no tie for `conflicts()` to report.
   */
  const goToMailbox = (labelId: LabelId) => {
    actions.setMode("mail");
    dispatch({ type: "label", labelId });
  };

  /*
   * `?` is global, not per-mode.
   *
   * It lived inside CalendarMode for a while, so pressing it in mail did
   * nothing — which is the opposite of what a discovery surface is for. The
   * bindings are snapshotted at keypress rather than read while the sheet is
   * open, because opening it is itself a mode change: most bindings gate
   * themselves off, so asking the registry then answers "almost nothing".
   */
  const [shortcuts, setShortcuts] = useState<readonly KeyBinding[] | null>(null);

  /*
   * The QA control port's window end.
   *
   * Here rather than in `KeymapProvider` because two of the three verbs need
   * `ui` and this is the innermost place both it and the keymap are in scope.
   * Read through a ref so a state change does not re-subscribe: the bridge
   * wants the *current* state at the moment a verb arrives, not the state that
   * was current when it was wired.
   *
   * Inert everywhere except a development build of a QA instance — see
   * `lib/qa-bridge.ts` and `src-tauri/src/qa/`.
   */
  const uiRef = useRef(ui);
  uiRef.current = ui;
  useEffect(() => {
    // Checked here as well as inside the bridge so a production build drops
    // the import: `import.meta.env.DEV` is the literal `false` after Vite
    // substitutes it, the branch below is dead, and the module tree-shakes
    // out. The shipped bundle contains no QA bridge at all, which is the same
    // claim `#[cfg(debug_assertions)]` makes on the Rust half.
    if (!import.meta.env.DEV) return;
    return connectQaBridge({ keymap, ui: () => uiRef.current });
  }, [keymap]);

  /*
   * The keyboard, while the reader's focus is inside a message body.
   *
   * A message is a sandboxed iframe, and WebKit will not invoke a listener on a
   * document with scripting disabled — so the keydown forwarding `MessageFrame`
   * attaches is dead in the app however well it works in a browser tab. The key
   * is read off the `NSEvent` instead and arrives here. See `lib/frame-keyboard.ts`
   * and `src-tauri/src/frame_keyboard.rs`.
   *
   * Here rather than in `MessageFrame` because it is one listener for the
   * application, not one per open message, and because the fact it turns on —
   * "is the active element an iframe" — is a property of the document.
   */
  useEffect(() => connectFrameKeys({ keymap }), [keymap]);

  useKeyBindings([
    {
      keys: "?",
      group: "Global",
      description: "Keyboard shortcuts",
      priority: 90,
      when: () => !ui.paletteOpen,
      handler: () => setShortcuts((open) => (open ? null : keymap.active())),
    },
    {
      keys: "escape",
      priority: 120,
      allowInInput: true,
      when: () => shortcuts !== null,
      handler: () => setShortcuts(null),
    },
    /*
     * While the sheet is up, nothing else answers a key.
     *
     * It is a reference card, not a mode you act from — and without this,
     * reading it with `j` would walk the list underneath it. Escape sits
     * above this at 120 and closes.
     *
     * Not `allowInInput`: the sheet has its own filter field and is the one
     * focusable thing in its panel, so the overlay's focus trap always puts
     * focus there while the sheet is open. Swallowing keys while a typing
     * target is focused used to be how a stray keystroke was kept from
     * leaking into whatever had focus *before* the sheet opened — a compose
     * draft with no field of its own to steal focus into. The filter field
     * closes that gap by giving the trap somewhere to put focus, so the
     * catch-all no longer needs to cover the input case, and letting it type
     * normally is the point.
     */
    {
      keys: "*",
      priority: 119,
      when: () => shortcuts !== null,
      handler: () => {},
    },
    /*
     * ⌘Z and ⇧⌘Z — global, because undo is.
     *
     * Three things had to be true at once here, and all three are properties
     * of the registry rather than of this handler:
     *
     *  * **Text editing keeps ⌘Z.** No `allowInInput`, so the dispatcher drops
     *    these bindings entirely while focus is in the composer, an address
     *    field or the palette — and because nothing matched, nothing calls
     *    `preventDefault`, so the WebView's own undo handles the keystroke and
     *    ⌘Z means "un-type that" exactly where it should.
     *  * **The feedback dialog keeps winning.** Its ⌘Z is registered at
     *    priority 300 to undo an annotation stroke; the composer's undo-send
     *    sits at 120 inside its ten seconds. Both outrank this, so this is the
     *    one that gives way — and because they differ in priority,
     *    `conflicts()` sees no tie and reports nothing new.
     *  * **A double fire is harmless.** ⌘Z can arrive from the keyboard and
     *    from the Edit menu, and `runUndo` pops the stack through a ref before
     *    it dispatches anything, so the second arrival takes the next entry
     *    rather than running this one's inverse twice.
     *
     * Mode-scoped `z` stays exactly where it was in mail and the calendar —
     * Gmail's key, the same action, the same stack.
     */
    {
      keys: "mod+z",
      group: "Global",
      description: "Undo",
      handler: () => actions.undo(),
    },
    {
      keys: "shift+mod+z",
      group: "Global",
      description: "Redo",
      handler: () => actions.redo(),
    },
    /*
     * ⇧⌘R — go and look at Google now, mail and calendar together.
     *
     * Global, and `allowInInput` on purpose: the moment you most want it is
     * while you are half-way through a reply, waiting for the message you sent
     * from your phone to turn up. It is safe there in a way a bare letter would
     * not be — a modified `R` is not an editing key, so `composer-keys.test.ts`
     * has nothing to object to, and nothing in the app claims ⇧⌘R.
     *
     * Neither Gmail nor Google Calendar offers this key, so there is no
     * vocabulary to match: Gmail has no refresh shortcut at all and Google
     * Calendar's bare `r` is spent here on Reply, which is Gmail's and which a
     * Gmail hand will not give up. ⌘R already means "take the held update" one
     * shelf along (`HeldUpdate`), and ⇧⌘R is every browser's "reload, properly"
     * — near enough that the hand finds it and far enough that neither key is
     * ambiguous.
     */
    {
      keys: "shift+mod+r",
      group: "Global",
      description: "Sync now",
      allowInInput: true,
      handler: () => actions.syncNow(),
    },
    {
      keys: "mod+1",
      group: "Global",
      description: "Mail",
      handler: () => actions.setMode("mail"),
    },
    {
      keys: "mod+2",
      group: "Global",
      description: "Calendar",
      handler: () => actions.setMode("calendar"),
    },

    /* The jump set. Rail order, not Gmail's documentation order — this is the
       list on screen to the left, and the keys should read down it. */
    {
      keys: "g i",
      group: "Go to",
      description: "Inbox",
      handler: () => goToMailbox(inboxLabelId()),
    },
    {
      // All is the rest of the inbox — INBOX including Promotions, Updates,
      // the lot. Gmail has no jump for that cut: `g a` is All Mail, which
      // here is Archive. Same letter as Inbox, shifted, so the two stay a
      // pair. Hidden when Google has no bulk tabs, because then All and
      // Inbox are the same query.
      keys: "g shift+i",
      group: "Go to",
      description: "All",
      when: () => hasBulkTabs(labels),
      handler: () => goToMailbox("INBOX"),
    },
    {
      keys: "g s",
      group: "Go to",
      description: "Starred",
      handler: () => goToMailbox("STARRED"),
    },
    {
      keys: "g b",
      group: "Go to",
      description: "Snoozed",
      handler: () => goToMailbox("SNOOZED"),
    },
    {
      // Mail only. The calendar keeps `g d` for its date picker — see above.
      keys: "g d",
      group: "Go to",
      description: "Drafts",
      when: () => ui.mode === "mail",
      handler: () => goToMailbox("DRAFT"),
    },
    {
      keys: "g t",
      group: "Go to",
      description: "Sent",
      handler: () => goToMailbox("SENT"),
    },
    {
      // Gmail calls this "All mail". Mach has no all-mail view — the rail's
      // Archive is the nearest mailbox to it, so the key goes there and the
      // sheet says what it actually opens rather than what Gmail calls it.
      keys: "g a",
      group: "Go to",
      description: "Archive",
      handler: () => goToMailbox("ARCHIVE"),
    },
    {
      keys: "g m",
      group: "Go to",
      description: "Mail, same mailbox",
      handler: () => actions.setMode("mail"),
    },
    {
      keys: "g c",
      group: "Go to",
      description: "Calendar",
      handler: () => actions.setMode("calendar"),
    },
  ]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      <TitleBar />
      {/* Renders nothing while every message he sent has gone. */}
      <UnsentBanner />

      {/*
        Both modes stay mounted for the life of the window. Switching flips
        visibility, so it costs a repaint rather than a mount — and every
        scroll position, every selection, survives the round trip. `invisible`
        rather than `hidden` on purpose: `display: none` drops layout, and a
        pane with no layout forgets where it was scrolled to.
      */}
      <div className="flex min-h-0 flex-1">
        <main className="relative min-w-0 flex-1">
          <ModeLayer active={ui.mode === "mail"} label="Mail">
            <MailMode />
          </ModeLayer>
          <ModeLayer active={ui.mode === "calendar"} label="Calendar">
            <CalendarMode />
          </ModeLayer>
        </main>
        {import.meta.env.DEV && <div className="shrink-0 empty:hidden" id="mod-panel" />}
      </div>

      {/*
        The bottom of the window, as one thing.

        Agent sessions are part of the furniture, not an overlay: asking is
        never modal, the list keeps its focus and its scroll while a session
        works, which is why the dock is a strip of pills rather than a dialog.
        It renders nothing until there is a session.

        The border lives here rather than on each of them because there is one
        boundary to draw — where the app stops and the furniture starts — and
        it used to be drawn three times over: above the drawer, above the
        pills, above the status bar, two of them separating one shade of
        surface from the same shade. Whichever of the three is topmost now
        inherits the single edge, and when the drawer is open that edge is also
        what you drag.
      */}
      <div className="flex shrink-0 flex-col border-t border-border bg-surface empty:hidden">
        {/* A handoff that stayed in the window. Renders nothing until one is
            running, and takes the top edge when it is. */}
        <SessionPane />
        <AgentDock />
        {import.meta.env.DEV && <ModSlot name="status" />}
        <StatusBar />
      </div>
      {/*
        A fixed layer rather than a row in this column: a toast that took part
        in the layout would reflow the panes every time something was archived.
        Renders nothing until there is a message. See the file for why it is
        the status message rather than a second one.
      */}
      <Toast>
        {/*
          The held-update offer, in the same layer and above the message.

          `import.meta.env.DEV` is the literal `false` after Vite substitutes
          it, so the whole expression folds away in a production build and the
          import with it — same claim as the QA bridge above. A shipped build
          has no dev server behind it and so has nothing to be told about.
        */}
        {import.meta.env.DEV && <HeldUpdate />}
        {import.meta.env.DEV && (
          <div id="mod-review-toast" role="status" aria-live="polite" aria-atomic="true" />
        )}
      </Toast>
      {/* Renders nothing. A link that could not be opened is known about in
          Rust, at the navigation layer, where there is no component to tell —
          this is what carries that back to the toast. */}
      <LinkFailures />
      {/* Renders nothing. ⌘⌥C and its ⌘K row, in the one place the shell and
          the keymap are both in scope. */}
      <CopyView />
      <CommandPalette />
      <ShortcutSheet
        open={shortcuts !== null}
        bindings={shortcuts ?? []}
        onClose={() => setShortcuts(null)}
      />
      {/* Renders nothing while the queue is clean. `g u` and its rail row are
          the two ways in; both are dead when there is nothing that did not
          send. */}
      <UnsentPanel />
      <AddAccountDialog />
      <FeedbackDialog />
      {/* Renders nothing for a handoff to a target that has run before — it
          registers the ⌘K layer, launches, and gets out of the way. */}
      <HandoffDialog />
      <PluginAskDialog />
      <PluginsPanel />
      <PreferencesDialog />
      {/* Renders nothing; it is the one place `ui` and the store are both in
          scope, which is what remembering where the window was needs. */}
      <SessionMemory />
    </div>
  );
}

function ModeLayer({
  active,
  label,
  children,
}: {
  active: boolean;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={label}
      aria-hidden={!active}
      inert={!active}
      className={cn(
        "absolute inset-0",
        active ? "visible z-10" : "invisible z-0 pointer-events-none",
      )}
    >
      {children}
    </section>
  );
}
