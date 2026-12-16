import type { Account, Calendar, CalendarEvent, Label, Thread, ThreadDetail } from "@/types";
import type { Contact } from "./contacts";
import type { Command } from "./data";
import { getDataSource } from "./data";
import { parseSearchQuery } from "./search-query";
import { accountVar, assignCalendarColors } from "./colors";
import {
  assignHues,
  calendarFill,
  calendarInk,
  fallbackFill,
  FALLBACK_FILLS,
} from "./calendar-palette";

type EventRow = Pick<
  CalendarEvent,
  "id" | "calendarId" | "start" | "end" | "title" | "allDay" | "location" | "rsvp"
> &
  Partial<CalendarEvent>;
export type ModCalendar = Calendar & { color: string; ink: string; hidden: boolean };
export function modCalendars(
  calendars: Calendar[],
  hidden: string[],
  dark: boolean,
): ModCalendar[] {
  const colors = assignCalendarColors(calendars, FALLBACK_FILLS, assignHues);
  return calendars.map((calendar) => {
    const base = colors.get(calendar.id) ?? fallbackFill(0);
    return {
      ...calendar,
      color: calendarFill(base, dark),
      ink: calendarInk(base, dark),
      hidden: hidden.includes(calendar.id),
    };
  });
}

interface Topics {
  accounts: (Account & { color: string })[];
  labels: Label[];
  calendars: ModCalendar[];
  events: (EventRow & { color: string })[];
  event: (EventRow & { color: string }) | null;
  threads: Thread[];
  thread: ThreadDetail | null;
  contacts: Contact[];
  selection: readonly number[];
  view: {
    mode: string;
    accountId: number | null;
    labelId: string;
    threadId: number | null;
    eventId: number | null;
    calendarView: string;
    anchor: number;
    focus: string;
    dark: boolean;
  } | null;
}
export type Topic = keyof Topics;
export type Listener<K extends Topic> = (value: Topics[K]) => void;

// A snapshot is copied only on request. No mail is serialized for the builder,
// and an unrelated status update doesn't wake every widget in the window.
export class ModData {
  private values: Topics = {
    accounts: [],
    labels: [],
    calendars: [],
    events: [],
    event: null,
    threads: [],
    thread: null,
    contacts: [],
    selection: [],
    view: null,
  };
  private watchers = new Map<Topic, Set<() => void>>();
  private byId = new Map<string, ModCalendar>();

  get<K extends Topic>(key: K): Topics[K] {
    if (!Object.prototype.hasOwnProperty.call(this.values, key))
      throw Error("Unknown data source: " + key);
    return structuredClone(this.values[key]);
  }

  watch<K extends Topic>(key: K, handler: Listener<K>) {
    const deliver = () => handler(this.get(key));
    const listeners = this.watchers.get(key) ?? new Set();
    this.watchers.set(key, listeners);
    deliver();
    listeners.add(deliver);
    return () => listeners.delete(deliver);
  }

  publish<K extends Topic>(key: K, value: Topics[K]) {
    if (Object.is(this.values[key], value)) return;
    this.values[key] = value;
    this.watchers.get(key)?.forEach((fn) => fn());
  }

  setAccounts(accounts: Account[]) {
    this.publish(
      "accounts",
      accounts.map((a) => ({ ...a, color: accountVar(a.colorIndex) })),
    );
  }

  calendar(id: string) {
    return structuredClone(this.byId.get(id) ?? null);
  }

  private event(row: EventRow) {
    return { ...row, color: this.byId.get(row.calendarId)?.color ?? fallbackFill(0) };
  }

  setCalendar(rows: readonly EventRow[], calendars: ModCalendar[] = []) {
    this.byId = new Map(calendars.map((c) => [c.id, c]));
    this.publish("calendars", calendars);
    this.publish(
      "events",
      rows.map((row) => this.event(row)),
    );
  }

  setSelectedEvent(selected: EventRow | null) {
    this.publish("event", selected ? this.event(selected) : null);
  }

  readonly read = {
    events: async (start: number, end: number) => {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
        throw Error("Use an increasing range of epoch milliseconds.");
      const rows = await getDataSource().listEvents({ start, end });
      return structuredClone(rows.map((row) => this.event(row)));
    },
    thread: async (id: number) => structuredClone(await getDataSource().getThread(id)),
    search: async (query: string, limit = 50) => {
      const filter = parseSearchQuery(query).node;
      const page = await getDataSource().searchThreads(
        query,
        Math.max(1, Math.min(200, Math.trunc(limit) || 50)),
        { filter },
      );
      return structuredClone(page.threads);
    },
  };
}

export type ModAction =
  | Command
  | { kind: "draftSent" | "draftRecalled"; draftId: string }
  | { kind: "threadsChanged" };
const actions = new Set<(action: ModAction) => void>();
export function afterAction(fn: (action: ModAction) => void) {
  actions.add(fn);
  return () => actions.delete(fn);
}
export function publishAction(action: ModAction) {
  for (const listener of actions) listener(structuredClone(action));
}
