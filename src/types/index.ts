/**
 * The shapes the UI renders from.
 *
 * These mirror the SQLite tables in the design doc (`accounts`, `threads`,
 * `messages`, `labels`, `attachments`, `events`) minus the storage-only
 * columns. `src/lib/ipc.ts` maps the Rust row types onto these; the fixture
 * source produces them directly.
 *
 * Timestamps are epoch milliseconds everywhere. No Date objects cross the
 * seam.
 *
 * **Ids are local SQLite row ids — `INTEGER PRIMARY KEY`, so `number` here.**
 * The exceptions are labels and calendars, whose ids are Google's own strings
 * (`INBOX`, `Label_12`, a calendar address): a thread carries its Gmail label
 * ids, and the `label` command names one, so a local row id would be the wrong
 * currency in both places.
 */

export type AccountId = number;
export type ThreadId = number;
export type MessageId = number;
export type AttachmentId = number;
export type EventId = number;
export type LabelId = string;
export type CalendarId = string;

/** 1..5 — indexes into the `--color-account-N` token ramp. */
export type ColorIndex = 1 | 2 | 3 | 4 | 5;

export interface Account {
  initials?: string;
  id: AccountId;
  email: string;
  /** Short human label used in the rail: "Northwind". */
  name: string;
  colorIndex: ColorIndex;
  /** Workspace domains can use an Internal OAuth app; personal cannot. */
  kind: "workspace" | "personal";
}

export interface Participant {
  name: string;
  email: string;
}

export type LabelKind = "system" | "user";

export interface Label {
  id: LabelId;
  /** `null` for the synthetic unified labels that span every account. */
  accountId: AccountId | null;
  name: string;
  kind: LabelKind;
}

export interface Attachment {
  id: AttachmentId;
  messageId: MessageId;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface Thread {
  id: ThreadId;
  accountId: AccountId;
  subject: string;
  snippet: string;
  /** Ordered, most recent last. Row shows the last non-self participant. */
  participants: Participant[];
  /** Timestamp of the most recent message in the thread. */
  timestamp: number;
  unread: boolean;
  starred: boolean;
  hasAttachment: boolean;
  messageCount: number;
  labelIds: LabelId[];
}

export interface Message {
  id: MessageId;
  threadId: ThreadId;
  accountId: AccountId;
  from: Participant;
  to: Participant[];
  cc: Participant[];
  timestamp: number;
  /** Plaintext body. `bodyHtml` renders in a sandboxed iframe — see MessageFrame. */
  bodyText: string;
  bodyHtml?: string;
  /**
   * Gmail's own one-line summary of the message.
   *
   * Kept beside `bodyText` rather than folded into it, because the two disagree
   * exactly when it matters. Some mailers put the `<style>` block into the
   * `text/plain` alternative, so `bodyText` opens with several hundred
   * characters of `body { margin: 0; padding: 0; -webkit-text-size-adjust…`
   * before reaching a word of prose — 205 messages in the author's store do.
   * Gmail computes its snippet from the rendered message and gets it right for
   * every one of them.
   *
   * Empty for a message that never came from Gmail: a draft Mach mirrored into
   * a thread has no snippet until it has been sent and synced back.
   */
  snippet: string;
  attachments: Attachment[];
  /**
   * Your own unsent text, mirrored into the conversation it answers.
   *
   * `messages.is_draft` in SQLite, set by `compose::mirror` for a draft Mach
   * wrote and by the sync pass for one carrying Gmail's `DRAFT` label. Required
   * rather than optional because every message has an answer to it and absent
   * would only mean "the mapper forgot" — which is exactly what it did mean
   * until this field was named in `mapMessage`.
   */
  isDraft: boolean;
  /**
   * The composer draft this row is the mirror of, when it is one.
   *
   * `messages.mach_draft_id` in SQLite, written by `compose::mirror` and by
   * nothing else. It is what lets the conversation drop the draft row in the
   * same frame as `⌘⏎`: the composer knows which draft it just sent, and this
   * says which row that draft is. See `useMach`'s `draftSent`.
   */
  machDraftId?: string;
  /**
   * Written by the outbox and not yet accepted by Gmail.
   *
   * The optimistic copy `compose::outbox` puts in the conversation the moment
   * a reply is queued, filed under a `mach-outbox:` id until Google answers
   * with a real one. It used to be drawn exactly like a delivered message, so
   * seven replies that never left looked sent for a day.
   */
  inOutbox?: boolean;
  /**
   * The meeting this message is an invitation to, when it is one.
   *
   * Present only for a message whose `text/calendar` part said `METHOD:REQUEST`
   * — a reply ("Sam accepted") and a cancellation carry the same uid and are
   * not invitations, and Rust drops both before this field exists. See
   * `db::models::MessageInvitation`.
   */
  invitation?: Invitation;
  /**
   * What may honestly be offered about this message's `List-Unsubscribe`.
   *
   * Absent for almost every message. Computed in Rust by `unsub::rule` — an
   * unsubscribe confirms to the sender that the address is live and read, so it
   * is only offered for bulk mail from a sender the store already believes in.
   * When the header is there but nothing vouches for the sender, the honest
   * offer is Gmail's spam report instead.
   */
  unsubscribe?: UnsubscribeOffer;
}

/**
 * The two honest answers, and the reason each was reached.
 *
 * `offer` is the discriminant on the wire as well as here, so the shape a
 * component switches on is the shape Rust serialized. `method` says how the
 * unsubscribe would be made: `oneClick` is the RFC 8058 POST, `mail` is a
 * message to the address the header names, and `link` is a page only the sender
 * can complete — which is why `link` is the one the app will not dispatch a
 * command for. See `useMach`'s `unsubscribe`.
 */
export type UnsubscribeOffer =
  | { offer: "unsubscribe"; method: "oneClick" | "mail" | "link" }
  | { offer: "reportSpam"; reason: "notBulkMail" | "unknownSender" };

/**
 * A calendar invitation, joined to the event on the local calendar.
 *
 * `eventId` absent is the state the whole feature turns on: the invitation is
 * here and the meeting is not — an unrun calendar sync, an account whose
 * calendar Mach does not hold, someone else's invitation forwarded on. There is
 * no row to RSVP against, so there is nothing to offer; see `Invitation.tsx`.
 */
export interface Invitation {
  /** The iCalendar `UID`. Joins to `events.ical_uid` in the store. */
  uid: string;
  /** The iCalendar `METHOD`, uppercased. Only `REQUEST` gets a control. */
  method: string;
  eventId?: EventId;
  /** The answer already on the calendar. Absent means never answered. */
  response?: Rsvp;
  /** Title, time and place as the *event* has them, not as the mail wrote them. */
  title?: string;
  start?: number;
  end?: number;
  allDay: boolean;
  location?: string;
  /** The matched row is one occurrence of a series. */
  recurring: boolean;
}

export interface ThreadDetail {
  thread: Thread;
  messages: Message[];
}

/**
 * Google's access role on a calendar, verbatim.
 *
 * A union rather than `string` because these four are the whole vocabulary and
 * the two read-only ones have to be spelled exactly right for `canEditEvent` to
 * mean anything. `undefined` is the fifth state and the important one: it means
 * the metadata has never been fetched, not that access was refused.
 */
export type CalendarAccessRole = "owner" | "writer" | "reader" | "freeBusyReader";

export interface Calendar {
  id: CalendarId;
  accountId: AccountId;
  /** `summaryOverride ?? summary`, with the account's name on the primary. */
  name: string;
  colorIndex: ColorIndex;
  /** Google's description, when it has one. Shown on hover. */
  description?: string;
  /**
   * The colour the user chose in Google, `#rrggbb`.
   *
   * `undefined` for a calendar Mach has metadata for but no colour, and for
   * every calendar in a store written before migration 6. The palette in
   * `calendar-palette.ts` covers those, so this is an improvement on a working
   * default rather than something the UI needs.
   */
  backgroundColor?: string;
  foregroundColor?: string;
  /** `undefined` means "never fetched" — permissive, never a denial. */
  accessRole?: CalendarAccessRole;
  timeZone?: string;
  primary?: boolean;
  /** Google's own "is this calendar shown". Absent means yes. */
  selected?: boolean;
  /** Unsubscribed in Google, but still holding events here. */
  deleted?: boolean;
}

export type Rsvp = "accepted" | "declined" | "tentative" | "needsAction";

/** One alert, as an offset in minutes before the event starts. */
export interface EventReminder {
  /** Google's `popup`, `email` or `sms`, kept verbatim. */
  method: string;
  minutes: number;
}

/**
 * An event's alerts, in the shape Google models them.
 *
 * `useDefault` is not derivable from the list, and that is why it is here.
 * There are three states and all three are reachable: follow the calendar's
 * default, no alert at all (`useDefault: false` with no overrides), and these
 * specific alerts. A bare list of minutes collapses the first two into "empty",
 * which is how an event that should have popped up silently stops popping up.
 */
export interface EventReminders {
  useDefault: boolean;
  overrides: EventReminder[];
}

/**
 * One guest, with the answer they gave.
 *
 * `Participant` is a name and an address and is used on mail headers, where an
 * RSVP means nothing; this is the invitation's own row. `response` absent means
 * Google never said, which is not `needsAction` — a guest who has not answered
 * and a guest we know nothing about look identical only if you conflate them.
 */
export interface EventGuest {
  email: string;
  name?: string;
  response?: Rsvp;
  optional?: boolean;
  organizer?: boolean;
  /** The signed-in account's own row. */
  isSelf?: boolean;
  /** A room or other bookable resource rather than a person. */
  resource?: boolean;
  /** Whatever the guest attached to their reply — often the whole point. */
  comment?: string;
}

/**
 * One way into a conference.
 *
 * `uri` is attacker-controlled: an invitation is an unauthenticated write into
 * this store from anyone who knows the user's address. It is rendered as text
 * and never as markup, and the only place it is followed is behind
 * `joinUrl()` in `calendar-links.ts`, which checks the scheme and the host
 * shape before anything is opened.
 */
export interface ConferenceEntry {
  /** `video`, `phone`, `sip` or `more`. */
  kind: string;
  uri: string;
  /** The readable form — `meet.google.com/abc-defg-hij`, or a phone number. */
  label?: string;
  pin?: string;
  /** ISO 3166-1 alpha-2, the only thing telling six dial-ins apart. */
  regionCode?: string;
}

export interface EventConference {
  /** The meeting code — `abc-defg-hij`. */
  id?: string;
  /** "Google Meet", or what a third-party add-on calls itself. */
  name?: string;
  entryPoints: ConferenceEntry[];
  notes?: string;
}

/** A file attached to the event. Always a Drive file, in practice. */
export interface EventAttachment {
  title: string;
  url: string;
  mimeType?: string;
}

export interface CalendarEvent {
  id: EventId;
  calendarId: CalendarId;
  accountId: AccountId;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  location?: string;
  description?: string;
  organizer?: Participant;
  /**
   * Who made the event, when that is not who owns it.
   *
   * An assistant booking on a director's calendar, a room system, an
   * integration: Google shows both names and so does this. Only rendered when
   * the two differ — one person under two labels is noise.
   */
  creator?: Participant;
  attendees: Participant[];
  /**
   * The same people with their answers, `optional`/`organizer` flags and any
   * comment they left. Empty on a store that has never been told; the backend
   * projects `attendees` into this shape rather than leaving the UI to decide
   * which of the two lists to read.
   */
  guests?: EventGuest[];
  /** The video call, its code and its dial-ins. */
  conference?: EventConference;
  /** Drive files hanging off the event. */
  attachments?: EventAttachment[];
  /** `default`, `public`, `private`, `confidential`. Absent means default. */
  visibility?: string;
  /** `opaque` (busy) or `transparent` (free). */
  transparency?: string;
  rsvp?: Rsvp;
  /**
   * The series this occurrence belongs to, when it belongs to one.
   *
   * Google expands series with `singleEvents=true`, so every row is a concrete
   * occurrence and this is the only thing that says "and there are others".
   * Absent on a one-off, and absent on fixture data.
   */
  recurringEventId?: string;
  /**
   * The series' RRULE/EXDATE lines, verbatim.
   *
   * Google never puts these on an expanded occurrence — the rule lives on the
   * series master, and `singleEvents=true` returns occurrences — so this is
   * only ever as good as what the store was told: an event Mach created
   * recurring, or a sibling occurrence that already knew. Empty means "no rule
   * is known here", which is *not* the same as "does not repeat".
   * `recurringEventId` is what answers that.
   */
  recurrence?: string[];
  /** Alerts, or absent when the seam has not said. */
  reminders?: EventReminders;
  /**
   * Google's cross-copy identity, stable when one meeting lands on two of the
   * owner's accounts. `calendar-merge.ts` uses it to draw one block instead of
   * two half-width ones.
   *
   * Spelled the way Google spells it. A camelCased `iCalUid` would be a third
   * spelling of the same field between the API, SQLite and here.
   */
  iCalUID?: string;
  /**
   * Whether the organizer is this account — Google's `organizer.self`, and the
   * authoritative answer to "may I edit this".
   *
   * **Absent is not `false`.** It means the seam never said: fixture data, or a
   * row written before the store had a column for it. Readers treat that as
   * permissive, because taking an edit affordance away on a guess is worse than
   * offering one Google might refuse.
   */
  organizerSelf?: boolean;
  /** The one thing that lets a guest write to an event they do not own. */
  guestsCanModify?: boolean;
  /** Google's own deep link to this event. Absent on rows created offline. */
  htmlLink?: string;
  /** Set when the event was created from a thread — the mail/calendar link. */
  sourceThreadId?: ThreadId;
}

export interface TimeRange {
  start: number;
  end: number;
}

/**
 * Keyset cursor over `(lastMessageAt DESC, id DESC)`.
 *
 * Not an offset: the sync loop inserts at the top of this list continuously, so
 * `LIMIT/OFFSET` would duplicate or skip rows whenever a sync pass lands between
 * two scroll fetches.
 */
export interface ThreadCursor {
  lastMessageAt: number;
  id: ThreadId;
}

export interface ThreadQuery {
  /** `null`/absent means the unified stream across every account. */
  accountId?: AccountId | null;
  /** A Gmail label id — `INBOX`, `STARRED`, `Label_12`. */
  labelId?: LabelId;
  unreadOnly?: boolean;
  /** 0/absent means "the backend's default page size". */
  limit?: number;
  /** Resume point. Rows strictly older than this are returned. */
  after?: ThreadCursor | null;
}

/** One page of the unified stream. `nextCursor === null` means the end. */
export interface ThreadPage {
  threads: Thread[];
  nextCursor: ThreadCursor | null;
}

/* -------------------------------------------------------------------------- */
/* Sync                                                                        */
/* -------------------------------------------------------------------------- */

export type SyncPhase =
  | "idle"
  | "labels"
  | "backfill"
  | "incremental"
  | "calendar"
  | "done"
  | "failed"
  | "cancelled";

/** The phases that mean work is happening right now. */
export const ACTIVE_PHASES: readonly SyncPhase[] = [
  "labels",
  "backfill",
  "incremental",
  "calendar",
];

export interface AccountSyncStatus {
  accountId: AccountId;
  email: string;
  phase: SyncPhase;
  /** Messages enumerated for the backfill; 0 when not backfilling. */
  backfillTotal: number;
  backfillDone: number;
  messagesWritten: number;
  eventsWritten: number;
  /** Cleared when a pass succeeds. One rate-limited account, four healthy. */
  lastError: string | null;
  /**
   * Google refused this account's stored credential. Retrying cannot fix it;
   * signing in again can. What tells "Sync now" apart from "Sign in again".
   */
  needsReauthorization: boolean;
  lastSuccessAt: number | null;
  updatedAt: number;
}

export interface SyncStatus {
  /** Whether the background loop is alive. */
  running: boolean;
  accounts: AccountSyncStatus[];
  lastPassStartedAt: number | null;
  lastPassFinishedAt: number | null;
  /** False when no OAuth client is configured. Everything local still works. */
  configured: boolean;
  /** Set exactly when `configured` is false — a sentence to render. */
  configurationError: string | null;
  /** Every account that has to be authorized again, for either reason below. */
  needsReauthorization: string[];
  /**
   * The subset whose credential is alive and whose grant is missing a scope.
   * Mail keeps syncing for these; the scope-gated feature does not work until
   * the account consents again.
   */
  missingScope: string[];
  /**
   * No conversation has ever landed in the store.
   *
   * What tells an empty mailbox apart from a store that has not been filled
   * yet. Only the second one is a reason to show the first-sync panel.
   */
  storeEmpty: boolean;
}

/** What one account did during a pass somebody asked for. */
export interface SyncAccountOutcome {
  accountId: AccountId;
  email: string;
  messagesWritten: number;
  eventsWritten: number;
  /** Google's own text, or `null` when the account finished. */
  error: string | null;
  /** Signing in again is the recovery, not syncing again. */
  needsReauthorization: boolean;
  cancelled: boolean;
  /** This account was already mid-pass, so nothing new was started for it. */
  skipped: boolean;
}

/**
 * The answer to "sync now".
 *
 * It resolves when the pass is over, which is what lets the window say whether
 * it worked rather than leaving a spinner to be interpreted.
 */
export interface ForcedSync {
  /** False when everything asked for was already syncing. */
  started: boolean;
  accounts: SyncAccountOutcome[];
}

/** One Gmail filter, as `list_filters` returns it. */
export interface MailFilter {
  accountId: AccountId;
  accountEmail: string;
  /** Google's id. The only handle a delete has. */
  id: string;
  criteria: FilterCriteria;
  action: FilterAction;
  /** What it does, in plain words. Written by Rust so every surface agrees. */
  description: string;
}

export interface FilterCriteria {
  from?: string | null;
  to?: string | null;
  subject?: string | null;
  query?: string | null;
  negatedQuery?: string | null;
  hasAttachment?: boolean | null;
  excludeChats?: boolean | null;
}

export interface FilterAction {
  addLabelIds?: string[];
  removeLabelIds?: string[];
  forward?: string | null;
}

/** What `begin_add_account` hands back: where to send the user, and a claim tag. */
export interface PendingAuthorization {
  url: string;
  pendingId: string;
}
