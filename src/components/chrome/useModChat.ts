import { useEffect, useRef, useState } from "react";
import { errorMessage, tauriTransport } from "@/lib/ipc";
import type { ModList, PersonalMod } from "@/lib/mods";
import type { BuilderProvider } from "@/lib/prefs";

export const invoke = <T = ModList>(action: string, args: Record<string, unknown> = {}) =>
  tauriTransport.invoke<T>("mach_build", { request: { action, ...args } });

interface Candidate {
  id: string;
  source: string;
  summary: string;
}
export interface Message {
  provider: BuilderProvider;
  text: string;
  target: string;
  images: string[];
}
interface Turn extends Omit<Message, "images"> {
  attachments: number;
  summary?: string;
  error?: string;
}

function requestText(message: Message, history: Turn[]) {
  const prompt = (turn: Turn | Message) =>
    turn.text + (turn.target ? "\nTarget CSS selector: " + turn.target : "");
  // The current draft travels with an explicit provider change. Old screenshots
  // and the other provider's chat do not.
  const context = history
    .filter((t) => t.provider === message.provider && t.summary)
    .slice(-6)
    .map((t) => ({ request: prompt(t), summary: t.summary }));
  const latest = prompt(message);
  const encoder = new TextEncoder();
  while (context.length && encoder.encode(JSON.stringify(context) + latest).length > 31000)
    context.shift();
  if (!context.length) return latest;
  return "Prior turns (context only): " + JSON.stringify(context) + "\nLatest request: " + latest;
}

export function useModChat(onError: (error: string) => void) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [editing, setEditing] = useState<PersonalMod | null>(null);
  const [building, setBuilding] = useState<BuilderProvider | null>(null);
  const [checking, setChecking] = useState(false);
  const [reviewNotice, setReviewNotice] = useState(false);
  const [retry, setRetry] = useState<Message | null>(null);
  const [queue, setQueue] = useState<Message[]>([]);
  const pending = useRef<Message[]>([]);
  const busy = useRef(false);

  useEffect(() => {
    const off = tauriTransport.listen("mach-mod-checking", () => setChecking(true));
    return () => {
      void off.then((dispose) => dispose()).catch(() => {});
    };
  }, []);

  function replaceQueue(next: Message[]) {
    pending.current = next;
    setQueue(next);
  }

  function reset(mod: PersonalMod | null = null, restore = false) {
    if (busy.current) return;
    setEditing(mod);
    setCandidate(
      restore && mod?.previous
        ? {
            id: mod.id,
            source: mod.previous,
            summary: "Restore the previous version of this mod.",
          }
        : null,
    );
    setReviewNotice(false);
    setTurns([]);
    setRetry(null);
    replaceQueue([]);
  }

  async function send(message: Message) {
    if (busy.current) {
      replaceQueue([...pending.current, message]);
      return;
    }
    busy.current = true;
    setReviewNotice(false);
    setRetry(null);
    let draft = candidate;
    let history = turns;
    let current: Message | undefined = message;
    try {
      while (current) {
        const { provider, text, target, images } = current;
        const turn = { provider, text, target, attachments: images.length };
        setTurns([...history, turn]);
        setBuilding(provider);
        setChecking(false);
        try {
          const result = await invoke<Candidate>("chat", {
            provider,
            text: requestText(current, history),
            images,
            previous: draft?.source ?? editing?.source ?? null,
          });
          draft = { ...result, id: editing?.id ?? draft?.id ?? result.id };
          setCandidate(draft);
          history = [...history, { ...turn, summary: draft.summary }];
          setTurns(history);
        } catch (error) {
          const reason = errorMessage(error);
          setTurns([...history, { ...turn, error: reason }]);
          setRetry(current);
          onError(reason);
          return;
        }
        current = pending.current[0];
        replaceQueue(pending.current.slice(1));
      }
      setReviewNotice(true);
    } finally {
      busy.current = false;
      setBuilding(null);
    }
  }

  function applied(mod: Candidate) {
    setEditing({ ...mod, enabled: true, previous: editing?.source });
    setCandidate(null);
    setReviewNotice(false);
  }

  return {
    editing,
    candidate,
    building,
    checking,
    turns,
    queue,
    replaceQueue,
    reviewNotice,
    setReviewNotice,
    retry,
    send,
    reset,
    applied,
    setCandidate,
  };
}
