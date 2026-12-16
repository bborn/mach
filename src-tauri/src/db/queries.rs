//! The read paths the UI renders from, plus the narrow write surface the sync
//! loop uses to fill the store.
//!
//! Every function takes `&Connection` rather than `&Db` so that callers choose
//! their own connection (a pooled reader for UI reads, the writer for sync) and
//! so that several calls can be composed inside one transaction. Nothing here
//! opens connections or manages locks; that is `db::mod`'s job.
//!
//! Writes live here — not in the sync unit — because keeping every statement
//! that knows the column layout in one file is what lets the schema change
//! without a grep across the codebase.

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};

use crate::db::models::*;
use crate::db::Result;

/// Page size used when `ThreadQuery::limit` is left at zero. Roughly three
/// screens of a Linear-density list.
pub const DEFAULT_PAGE_SIZE: u32 = 50;

/// Upper bound on a single page, so a bad `limit` from the UI cannot ask for
/// the entire mailbox.
pub const MAX_PAGE_SIZE: u32 = 1000;

/// Gmail's own id for the Drafts mailbox. Named because it is the one label
/// whose membership this module answers from two places — see `list_threads`.
pub const DRAFT_LABEL: &str = "DRAFT";

/// Archive: everything the mailbox holds that is not filed anywhere else.
///
/// Not a Gmail label. Gmail has no `ARCHIVE` — archived means the *absence* of
/// `INBOX`, and there is no row in `thread_labels` to seek to. The rail asked
/// for one anyway and got an empty list back for as long as the mailbox has
/// existed, which is the bug this id exists to fix: it is a question about the
/// store, answered by [`mailbox_clause`], and it travels through the same
/// `label_id` field as a real Gmail id so that every surface that already knows
/// where it is — the rail, ⌘K, favorites, the title — needs no second concept.
///
/// Gmail's system ids are a fixed set and its user labels are all `Label_<n>`,
/// so neither of these can collide with something Google might send.
pub const ARCHIVE_MAILBOX: &str = "ARCHIVE";

/// Snoozed: the same trick, over the table Mach keeps for it.
///
/// Gmail's API has no snooze at all, so Mach's own representation is the only
/// one there is — a `snoozed_threads` row plus a per-account *user* label whose
/// id differs on every account. Neither is something the rail could name, which
/// is why this mailbox was as empty as Archive. The wake row is the durable
/// fact and the one this asks about; see `commands::mail` for the whole design.
pub const SNOOZED_MAILBOX: &str = "SNOOZED";

/// Carrying any of these means a conversation is filed somewhere of its own,
/// and so is not in the archive. Drafts appear here *and* in the local-draft
/// check below, for the reason spelled out in `list_threads`.
const FILED_ELSEWHERE: [&str; 5] = ["INBOX", "SENT", DRAFT_LABEL, "SPAM", "TRASH"];

/// Tabs Gmail parks outside Primary. Updates and Forums stay in that list
/// even when the API still stamps the category.
const PRIMARY_EXCLUDED: [&str; 2] = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"];

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn people_to_json(people: &[Participant]) -> String {
    serde_json::to_string(people).unwrap_or_else(|_| "[]".to_string())
}

/// JSON columns are display data written by us. A malformed one is a bug, not a
/// user-facing failure, so it degrades to "no participants" rather than turning
/// an inbox render into an error dialog.
fn people_from_json(raw: &str) -> Vec<Participant> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn csv_to_vec(raw: Option<String>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

fn map_account(row: &Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account {
        id: row.get(0)?,
        email: row.get(1)?,
        display_name: row.get(2)?,
        token_ref: row.get(3)?,
        history_id: row.get(4)?,
        calendar_sync_token: row.get(5)?,
        colour_index: row.get(6)?,
        created_at: row.get(7)?,
    })
}

const ACCOUNT_COLUMNS: &str = "id, email, display_name, token_ref, history_id, \
                               calendar_sync_token, colour_index, created_at";

pub fn list_accounts(conn: &Connection) -> Result<Vec<Account>> {
    let sql = format!("SELECT {ACCOUNT_COLUMNS} FROM accounts ORDER BY colour_index, id");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_account)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn account_by_email(conn: &Connection, email: &str) -> Result<Option<Account>> {
    let sql = format!("SELECT {ACCOUNT_COLUMNS} FROM accounts WHERE email = ?1");
    Ok(conn.query_row(&sql, [email], map_account).optional()?)
}

/// Insert or update an account, keyed on its email address. Returns the row id.
pub fn upsert_account(conn: &Connection, new: &NewAccount) -> Result<i64> {
    let id = conn.query_row(
        "INSERT INTO accounts (email, display_name, token_ref, colour_index, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(email) DO UPDATE SET
             display_name = excluded.display_name,
             token_ref    = excluded.token_ref,
             colour_index = excluded.colour_index
         RETURNING id",
        params![
            new.email,
            new.display_name,
            new.token_ref,
            new.colour_index,
            now_ms()
        ],
        |row| row.get(0),
    )?;
    Ok(id)
}

/// Move the Gmail history watermark. Called after every successful incremental
/// sync; this single column is what makes resync cheap.
pub fn set_history_id(conn: &Connection, account_id: i64, history_id: Option<&str>) -> Result<()> {
    conn.execute(
        "UPDATE accounts SET history_id = ?2 WHERE id = ?1",
        params![account_id, history_id],
    )?;
    Ok(())
}

pub fn set_calendar_sync_token(conn: &Connection, account_id: i64, token: Option<&str>) -> Result<()> {
    conn.execute(
        "UPDATE accounts SET calendar_sync_token = ?2 WHERE id = ?1",
        params![account_id, token],
    )?;
    Ok(())
}

/// Removes the account and, by cascade, every thread, message, attachment,
/// label and event that belonged to it.
pub fn delete_account(conn: &Connection, account_id: i64) -> Result<()> {
    conn.execute("DELETE FROM accounts WHERE id = ?1", [account_id])?;
    Ok(())
}

/// Whether the store holds a conversation at all.
///
/// One row off the primary key, never a count: the caller only needs to tell
/// "nothing has arrived yet" from "something has". See
/// `ipc::state::AppState::store_empty` for what turns on it.
pub fn any_threads(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS (SELECT 1 FROM threads)", [], |row| {
        row.get::<_, i64>(0)
    })? == 1)
}

/// Unread thread count per account, for the rail's badges. Accounts with
/// nothing unread are simply absent.
pub fn unread_counts(conn: &Connection) -> Result<Vec<UnreadCount>> {
    let mut stmt = conn.prepare(
        "SELECT account_id, count(*) FROM threads WHERE is_unread = 1 GROUP BY account_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(UnreadCount {
            account_id: row.get(0)?,
            unread: row.get(1)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// ---------------------------------------------------------------------------
// labels
// ---------------------------------------------------------------------------

pub fn upsert_label(conn: &Connection, new: &NewLabel) -> Result<i64> {
    let id = conn.query_row(
        "INSERT INTO labels (account_id, gmail_label_id, name, label_type)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(account_id, gmail_label_id) DO UPDATE SET
             name       = excluded.name,
             label_type = excluded.label_type
         RETURNING id",
        params![
            new.account_id,
            new.gmail_label_id,
            new.name,
            new.label_type.as_str()
        ],
        |row| row.get(0),
    )?;
    Ok(id)
}

pub fn list_labels(conn: &Connection, account_id: Option<i64>) -> Result<Vec<Label>> {
    let mut sql = String::from(
        "SELECT id, account_id, gmail_label_id, name, label_type FROM labels",
    );
    let mut args: Vec<Value> = Vec::new();
    if let Some(id) = account_id {
        sql.push_str(" WHERE account_id = ?1");
        args.push(Value::Integer(id));
    }
    sql.push_str(" ORDER BY account_id, label_type DESC, name");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), |row| {
        let ty: String = row.get(4)?;
        Ok(Label {
            id: row.get(0)?,
            account_id: row.get(1)?,
            gmail_label_id: row.get(2)?,
            name: row.get(3)?,
            label_type: LabelType::from_str_lossy(&ty),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// ---------------------------------------------------------------------------
// threads
// ---------------------------------------------------------------------------

/// Selected in this exact order by every thread-summary query; `map_thread`
/// depends on the positions.
const THREAD_COLUMNS: &str = "\
    t.id, t.account_id, a.email, a.colour_index, t.gmail_thread_id, \
    t.participants, t.subject, t.snippet, t.last_message_at, \
    t.is_unread, t.message_count, t.has_attachments, \
    (SELECT group_concat(tl.gmail_label_id) FROM thread_labels tl WHERE tl.thread_id = t.id)";

fn map_thread(row: &Row<'_>) -> rusqlite::Result<ThreadSummary> {
    let participants: String = row.get(5)?;
    let labels: Option<String> = row.get(12)?;
    Ok(ThreadSummary {
        id: row.get(0)?,
        account_id: row.get(1)?,
        account_email: row.get(2)?,
        account_colour_index: row.get(3)?,
        gmail_thread_id: row.get(4)?,
        participants: people_from_json(&participants),
        subject: row.get(6)?,
        snippet: row.get(7)?,
        last_message_at: row.get(8)?,
        is_unread: row.get(9)?,
        message_count: row.get(10)?,
        has_attachments: row.get(11)?,
        label_ids: csv_to_vec(labels),
    })
}

/// The hot query: the unified stream.
///
/// With `ThreadQuery::default()` this is every account interleaved by time,
/// newest first — an index scan of `idx_threads_stream` with no sort step.
/// Narrowing to one account switches it to `idx_threads_account_stream`;
/// [`mailbox_clause`] can also start from a small set of matching thread ids.
///
/// Pagination is keyset, not offset: see `ThreadCursor` for why.
pub fn list_threads(conn: &Connection, query: &ThreadQuery) -> Result<Vec<ThreadSummary>> {
    let mut sql = format!(
        "SELECT {THREAD_COLUMNS} FROM threads t JOIN accounts a ON a.id = t.account_id WHERE 1 = 1"
    );
    let mut args: Vec<Value> = Vec::new();

    if let Some(account_id) = query.account_id {
        args.push(Value::Integer(account_id));
        sql.push_str(&format!(" AND t.account_id = ?{}", args.len()));
    }
    if let Some(label) = &query.label_id {
        sql.push_str(&format!(" AND {}", mailbox_clause(conn, label, &mut args)));
    }
    if query.unread_only {
        sql.push_str(" AND t.is_unread = 1");
    }
    if let Some(cursor) = query.after {
        // Row-value comparison so SQLite can drive it straight off the
        // (last_message_at DESC, id DESC) index instead of filtering after a scan.
        args.push(Value::Integer(cursor.last_message_at));
        args.push(Value::Integer(cursor.id));
        sql.push_str(&format!(
            " AND (t.last_message_at, t.id) < (?{}, ?{})",
            args.len() - 1,
            args.len()
        ));
    }

    let limit = match query.limit {
        0 => DEFAULT_PAGE_SIZE,
        n => n.min(MAX_PAGE_SIZE),
    };
    args.push(Value::Integer(limit as i64));
    sql.push_str(&format!(
        " ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?{}",
        args.len()
    ));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), map_thread)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// The `WHERE` fragment that decides whether a thread is in one mailbox.
///
/// Three of the mailboxes on the rail are not a row in `thread_labels`, and
/// each is a different kind of not-a-row:
///
///  * **Drafts** is a label the store cannot be trusted to have.
///    `thread_labels` is derived — `sync_queries::recompute_thread` rebuilds it
///    from the per-message label union on every pass, which is what makes a
///    replayed history batch converge, and which also drops a `DRAFT` row
///    written locally for a draft Google has not been told about yet. The draft
///    appeared in the mailbox and then quietly left it again.
///    `messages.is_draft` is the same fact from the durable side: set when Mach
///    mirrors a draft locally (`compose::mirror`), and set by `sync::convert`
///    from Gmail's own `DRAFT` label on the way in. Either is enough.
///  * **Archive** is a label that does not exist and never will. Archived means
///    the *absence* of `INBOX`, so the question has to be asked as a negative:
///    in the mailbox, and filed in none of the places that are somewhere else.
///    Local drafts are excluded by the same second test Drafts is included by,
///    so a conversation you are part-way through replying to sits in Drafts
///    rather than in both.
///  * **Snoozed** is a label whose id is different on every account
///    (`Mach/Snoozed` is an ordinary user label), plus a local wake row. The
///    wake row is the one both accounts and Gmail-web edits agree on.
///
/// Archive checks each candidate in stream order. Drafts and Snoozed are
/// sparse, so gather their ids first. A correlated `EXISTS` or even an `OR`
/// between the two sources of drafts makes SQLite walk the whole stream
/// for every refresh of the sidebar counts.
fn mailbox_clause(conn: &Connection, label: &str, args: &mut Vec<Value>) -> String {
    match label {
        ARCHIVE_MAILBOX => format!(
            "NOT EXISTS (SELECT 1 FROM thread_labels tl \
               WHERE tl.thread_id = t.id AND tl.gmail_label_id IN ({})) \
             AND NOT {LOCAL_DRAFT} AND NOT {SNOOZED}",
            placeholders(&FILED_ELSEWHERE, args)
        ),
        SNOOZED_MAILBOX => "t.id IN (SELECT thread_id FROM snoozed_threads)".to_string(),
        DRAFT_LABEL => {
            args.push(Value::Text(label.to_string()));
            // IN already treats repeated ids as one, even when the same
            // conversation has a Gmail label and several local drafts.
            format!(
                "t.id IN (SELECT thread_id FROM thread_labels WHERE gmail_label_id = ?{} \
                          UNION ALL SELECT thread_id FROM messages WHERE is_draft = 1)",
                args.len()
            )
        }
        // Primary tab: in the inbox, minus Promotions and Social. The id is
        // `PRIMARY`, not Gmail's `CATEGORY_PERSONAL` — that label is on
        // thousands of archived conversations (login codes, product insights)
        // and asking for it is how the inbox filled with mail that was not in
        // the inbox. Updates and Forums stay: Gmail's Primary tab shows them
        // even when the API still stamps the category.
        "PRIMARY" => format!(
            "{} AND NOT EXISTS (SELECT 1 FROM thread_labels tl \
               WHERE tl.thread_id = t.id AND tl.gmail_label_id IN ({}))",
            carries(conn, "INBOX", args),
            placeholders(&PRIMARY_EXCLUDED, args)
        ),
        // Promotions tab: still in the inbox. Archive takes INBOX off and
        // leaves the category, so asking only for the category would keep
        // showing mail that had been filed away.
        "CATEGORY_PROMOTIONS" => format!(
            "{} AND {}",
            carries(conn, label, args),
            carries(conn, "INBOX", args)
        ),
        _ => carries(conn, label, args),
    }
}

/// A label small enough that it is cheaper to gather its threads than to walk
/// the stream asking each one whether it carries the label.
///
/// The crossover is broad — between about a thousand and three thousand threads
/// both spellings answer in under a millisecond — so the exact number does not
/// matter, only that it is on the right side of the sparse mailboxes.
const SPARSE_LABEL_THREADS: i64 = 2_000;

/// One mailbox's `WHERE` fragment, in whichever of the two spellings is cheap
/// for *this* label.
///
/// # Why there are two spellings
///
/// `EXISTS (…)` is a filter on the driving loop, so SQLite walks
/// `idx_threads_stream` newest-first and asks each thread whether it carries the
/// label, stopping at fifty hits. When the label is on a large fraction of the
/// store that is the best plan there is: fifty rows of index, fifty seeks, done.
///
/// It degrades in exactly one direction, and it is the direction an inbox-zero
/// mailbox lives in. A label on 49 of 47,328 threads means SQLite tests all
/// 47,328 to find them, because there is no way to know from the stream index
/// where the matches are. Measured against the owner's store, warm:
///
/// | label | threads | `EXISTS` | `IN (SELECT …)` |
/// |---|---|---|---|
/// | `CATEGORY_UPDATES` | 34,948 | 0.10 ms | 41 ms |
/// | `IMPORTANT` | 9,759 | 0.13 ms | 3.4 ms |
/// | `UNREAD` | 2,850 | 0.17 ms | 1.3 ms |
/// | `SENT` | 960 | 0.56 ms | 0.40 ms |
/// | **`INBOX`** | **49** | **17.3 ms** | **0.14 ms** |
/// | a user label | 1 | 17.1 ms | 0.03 ms |
///
/// `INBOX` is the view the app opens in. It was the slowest read in the whole
/// store by two orders of magnitude, and it got slower every time the mailbox
/// got tidier.
///
/// `t.id IN (SELECT …)` inverts the plan: SQLite gathers the label's threads
/// from `idx_thread_labels_label` — a covering seek — and sorts that set. That
/// is a temp b-tree, which is why it is not the answer for `CATEGORY_UPDATES`,
/// where it would sort 35,000 rows to return 50.
///
/// So the shape is chosen per query, from a bounded probe: count the label's
/// rows, stopping at [`SPARSE_LABEL_THREADS`]. The probe is a covering index
/// scan of at most 2,000 entries and measures under a tenth of a millisecond.
/// Asking SQLite to work it out instead does not help — `ANALYZE` moves the
/// `EXISTS` probe onto the covering index and halves the worst case to 8 ms,
/// but the planner has no way to turn a correlated filter into a driving loop,
/// so the scan of every thread remains.
fn carries(conn: &Connection, label: &str, args: &mut Vec<Value>) -> String {
    args.push(Value::Text(label.to_string()));
    let n = args.len();
    if label_is_sparse(conn, label) {
        format!(
            "t.id IN (SELECT tl.thread_id FROM thread_labels tl \
               WHERE tl.gmail_label_id = ?{n})"
        )
    } else {
        format!(
            "EXISTS (SELECT 1 FROM thread_labels tl \
               WHERE tl.thread_id = t.id AND tl.gmail_label_id = ?{n})"
        )
    }
}

/// Whether `label` is on fewer than [`SPARSE_LABEL_THREADS`] threads.
///
/// `LIMIT` inside the subquery is what makes this cheap: the count stops as soon
/// as it has seen enough to answer, so a label on every thread in the store
/// costs the same as one on two thousand. A failed probe answers "not sparse",
/// which is the plan this query has always used.
fn label_is_sparse(conn: &Connection, label: &str) -> bool {
    conn.query_row(
        "SELECT count(*) FROM (SELECT 1 FROM thread_labels \
           WHERE gmail_label_id = ?1 LIMIT ?2)",
        rusqlite::params![label, SPARSE_LABEL_THREADS],
        |row| row.get::<_, i64>(0),
    )
    .map(|n| n < SPARSE_LABEL_THREADS)
    .unwrap_or(false)
}

/// `?7, ?8, ?9` — one bound placeholder per value, appended to `args`.
fn placeholders(values: &[&str], args: &mut Vec<Value>) -> String {
    values
        .iter()
        .map(|value| {
            args.push(Value::Text((*value).to_string()));
            format!("?{}", args.len())
        })
        .collect::<Vec<_>>()
        .join(", ")
}

const LOCAL_DRAFT: &str =
    "EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_draft = 1)";

const SNOOZED: &str = "EXISTS (SELECT 1 FROM snoozed_threads s WHERE s.thread_id = t.id)";

/// How many conversations one mailbox holds.
///
/// The same `WHERE` fragment [`list_threads`] pages over, without the page — so
/// a count and the list it labels are one claim rather than two that can drift.
/// The rail asks it for Drafts and Snoozed, which are the two mailboxes where a
/// total is the signal: a draft has no read state, and a snooze is a queue of
/// things coming back.
pub fn count_mailbox(conn: &Connection, label: &str) -> Result<i64> {
    let mut args: Vec<Value> = Vec::new();
    let clause = mailbox_clause(conn, label, &mut args);
    let sql = format!("SELECT count(*) FROM threads t WHERE {clause}");
    Ok(conn.query_row(&sql, params_from_iter(args.iter()), |row| row.get(0))?)
}

/// Threads for one account, newest first. Sugar over `list_threads`.
pub fn list_threads_for_account(
    conn: &Connection,
    account_id: i64,
    limit: u32,
    after: Option<ThreadCursor>,
) -> Result<Vec<ThreadSummary>> {
    list_threads(
        conn,
        &ThreadQuery {
            account_id: Some(account_id),
            limit,
            after,
            ..Default::default()
        },
    )
}

pub fn thread_summary(conn: &Connection, thread_id: i64) -> Result<Option<ThreadSummary>> {
    let sql = format!(
        "SELECT {THREAD_COLUMNS} FROM threads t JOIN accounts a ON a.id = t.account_id \
         WHERE t.id = ?1"
    );
    Ok(conn.query_row(&sql, [thread_id], map_thread).optional()?)
}

pub fn thread_by_gmail_id(
    conn: &Connection,
    account_id: i64,
    gmail_thread_id: &str,
) -> Result<Option<ThreadSummary>> {
    let sql = format!(
        "SELECT {THREAD_COLUMNS} FROM threads t JOIN accounts a ON a.id = t.account_id \
         WHERE t.account_id = ?1 AND t.gmail_thread_id = ?2"
    );
    Ok(conn
        .query_row(&sql, params![account_id, gmail_thread_id], map_thread)
        .optional()?)
}

/// The reading pane: one thread and its whole conversation, oldest message
/// first, with attachments attached. Three statements, no N+1.
pub fn thread_with_messages(conn: &Connection, thread_id: i64) -> Result<Option<ThreadWithMessages>> {
    let Some(thread) = thread_summary(conn, thread_id)? else {
        return Ok(None);
    };
    let messages = messages_for_thread(conn, thread_id)?;
    Ok(Some(ThreadWithMessages { thread, messages }))
}

/// Insert or update a thread, keyed on `(account_id, gmail_thread_id)`, and
/// replace its label set. Returns the row id.
pub fn upsert_thread(conn: &Connection, new: &NewThread) -> Result<i64> {
    let id: i64 = conn.query_row(
        "INSERT INTO threads (account_id, gmail_thread_id, participants, subject, snippet,
                              last_message_at, is_unread, message_count, has_attachments)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(account_id, gmail_thread_id) DO UPDATE SET
             participants    = excluded.participants,
             subject         = excluded.subject,
             snippet         = excluded.snippet,
             last_message_at = excluded.last_message_at,
             is_unread       = excluded.is_unread,
             message_count   = excluded.message_count,
             has_attachments = excluded.has_attachments
         RETURNING id",
        params![
            new.account_id,
            new.gmail_thread_id,
            people_to_json(&new.participants),
            new.subject,
            new.snippet,
            new.last_message_at,
            new.is_unread,
            new.message_count,
            new.has_attachments,
        ],
        |row| row.get(0),
    )?;

    set_thread_labels(conn, id, &new.label_ids)?;
    Ok(id)
}

/// Replace a thread's label refs wholesale. Gmail always hands back the full
/// label set for a thread, so a diff would be more code for the same result.
pub fn set_thread_labels(conn: &Connection, thread_id: i64, label_ids: &[String]) -> Result<()> {
    conn.execute("DELETE FROM thread_labels WHERE thread_id = ?1", [thread_id])?;
    if label_ids.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "INSERT OR IGNORE INTO thread_labels (thread_id, gmail_label_id) VALUES (?1, ?2)",
    )?;
    for label in label_ids {
        stmt.execute(params![thread_id, label])?;
    }
    Ok(())
}

pub fn set_thread_unread(conn: &Connection, thread_id: i64, unread: bool) -> Result<()> {
    conn.execute(
        "UPDATE threads SET is_unread = ?2 WHERE id = ?1",
        params![thread_id, unread],
    )?;
    Ok(())
}

pub fn delete_thread(conn: &Connection, thread_id: i64) -> Result<()> {
    conn.execute("DELETE FROM threads WHERE id = ?1", [thread_id])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------

const MESSAGE_COLUMNS: &str = "\
    id, thread_id, account_id, gmail_message_id, rfc822_message_id, in_reply_to, \
    references_header, from_name, from_email, to_json, cc_json, bcc_json, subject, \
    body_html, body_text, snippet, internal_date, is_unread, is_draft, reply_to, \
    body_text_flowed, body_text_delsp, \
    (html_evicted_at IS NOT NULL AND body_html IS NULL), mach_draft_id, \
    invite_uid, invite_method";

fn map_message(row: &Row<'_>) -> rusqlite::Result<Message> {
    let to: String = row.get(9)?;
    let cc: String = row.get(10)?;
    let bcc: String = row.get(11)?;
    Ok(Message {
        id: row.get(0)?,
        thread_id: row.get(1)?,
        account_id: row.get(2)?,
        gmail_message_id: row.get(3)?,
        rfc822_message_id: row.get(4)?,
        in_reply_to: row.get(5)?,
        references: row.get(6)?,
        from: Participant {
            name: row.get(7)?,
            email: row.get(8)?,
        },
        reply_to: people_from_json(&row.get::<_, Option<String>>(19)?.unwrap_or_default()),
        to: people_from_json(&to),
        cc: people_from_json(&cc),
        bcc: people_from_json(&bcc),
        subject: row.get(12)?,
        body_html: row.get(13)?,
        body_text: row.get(14)?,
        // NULL is a row written before migration 11, which is "we were never
        // told" and is read as not flowed. See [`Message::body_text_flowed`].
        body_text_flowed: row.get::<_, Option<bool>>(20)?.unwrap_or(false),
        body_text_delsp: row.get::<_, Option<bool>>(21)?.unwrap_or(false),
        // Computed in SQL rather than from the two columns here, because the
        // question is about the pair: sync's upsert can put `body_html` back
        // without clearing `html_evicted_at`, and that row is resident.
        html_evicted: row.get(22)?,
        snippet: row.get(15)?,
        internal_date: row.get(16)?,
        is_unread: row.get(17)?,
        is_draft: row.get(18)?,
        mach_draft_id: row.get(23)?,
        // Filled in only by `ipc::reads::get_thread`. See the field's docs.
        unsubscribe: None,
        // The half that came off this row. The event half is `None` until
        // `messages_for_thread` looks it up — see `invitation_event`.
        invitation: row.get::<_, Option<String>>(24)?.map(|uid| MessageInvitation {
            uid,
            method: row
                .get::<_, Option<String>>(25)
                .unwrap_or_default()
                .unwrap_or_default(),
            event_id: None,
            response: None,
            title: None,
            start_ts: None,
            end_ts: None,
            is_all_day: false,
            location: None,
            recurring: false,
        }),
        attachments: Vec::new(),
    })
}

/// Record what the sync layer read out of a message's calendar part.
///
/// Separate from [`upsert_message`] for the same reason
/// [`set_message_draft_id`] is: the ordinary message write knows nothing about
/// invitations, and folding this in would mean every writer that is not sync —
/// the composer's mirror, the outbox — silently cleared the columns on a row
/// they know nothing about.
///
/// `None` clears, which is correct on the one path that reaches it: a message
/// re-synced after its calendar part changed shape is no longer an invitation.
pub fn set_message_invitation(
    conn: &Connection,
    message_id: i64,
    invitation: Option<&crate::invite::Invitation>,
) -> Result<()> {
    conn.execute(
        "UPDATE messages SET invite_uid = ?2, invite_method = ?3 WHERE id = ?1",
        params![
            message_id,
            invitation.map(|i| i.uid.as_str()),
            invitation.map(|i| i.method.as_str()),
        ],
    )?;
    Ok(())
}

/// The event an invitation's `UID` names, on the account the mail arrived at.
///
/// # Why the account is part of the match
///
/// `ical_uid` is unique to a *meeting*, not to a calendar: the same uid is on
/// every invitee's copy, and on both of the owner's copies when two of his
/// accounts were invited. Answering is not identity-neutral —
/// `commands::calendar::execute_rsvp` responds as the account the event row
/// belongs to — so a match on the wrong account would tell the organiser that
/// the wrong address is coming. Scoping to the message's own account makes the
/// answer come from the address the invitation was sent to, and turns the
/// cross-account case into an honest "not here" rather than a confident wrong
/// answer.
///
/// # Which occurrence, when there are many
///
/// A recurring meeting is stored as one row per occurrence (`singleEvents=true`)
/// and every one of them carries the series' uid. The nearest occurrence to
/// `now` wins, preferring one that has not finished — the invitation that just
/// arrived is about the next of them, not about a copy from March. Answering
/// still answers *that occurrence*, which is the same thing the calendar's own
/// RSVP control does; `recurring` is set so the interface can say so.
///
/// A cancelled row is skipped: Google leaves the row behind with
/// `status = 'cancelled'`, and offering to accept a meeting that has been
/// called off is worse than offering nothing.
pub fn invitation_event(
    conn: &Connection,
    account_id: i64,
    uid: &str,
    now_ms: i64,
) -> Result<Option<MessageInvitation>> {
    let found = conn
        .query_row(
            "SELECT id, title, start_ts, end_ts, is_all_day, location, rsvp_status,
                    recurring_event_id
               FROM events
              WHERE ical_uid = ?1 AND account_id = ?2 AND status <> 'cancelled'
              ORDER BY (end_ts < ?3) ASC, ABS(start_ts - ?3) ASC
              LIMIT 1",
            params![uid, account_id, now_ms],
            |row| {
                let title: String = row.get(1)?;
                let rsvp: Option<String> = row.get(6)?;
                let series: Option<String> = row.get(7)?;
                Ok(MessageInvitation {
                    uid: uid.to_string(),
                    method: String::new(),
                    event_id: Some(row.get(0)?),
                    response: rsvp.as_deref().and_then(RsvpStatus::parse),
                    title: (!title.is_empty()).then_some(title),
                    start_ts: Some(row.get(2)?),
                    end_ts: Some(row.get(3)?),
                    is_all_day: row.get(4)?,
                    location: row.get::<_, Option<String>>(5)?.filter(|l| !l.is_empty()),
                    recurring: series.is_some_and(|s| !s.is_empty()),
                })
            },
        )
        .optional()?;
    Ok(found)
}

/// A thread's messages, oldest first, with their attachments filled in.
pub fn messages_for_thread(conn: &Connection, thread_id: i64) -> Result<Vec<Message>> {
    let sql = format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages WHERE thread_id = ?1 ORDER BY internal_date, id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut messages: Vec<Message> = stmt
        .query_map([thread_id], map_message)?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    // One extra statement for the whole thread rather than one per message.
    let mut stmt = conn.prepare(
        "SELECT id, message_id, gmail_attachment_id, filename, mime_type, size_bytes, local_path
         FROM attachments
         WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?1)
         ORDER BY id",
    )?;
    let attachments = stmt
        .query_map([thread_id], map_attachment)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for att in attachments {
        if let Some(msg) = messages.iter_mut().find(|m| m.id == att.message_id) {
            msg.attachments.push(att);
        }
    }

    /*
     * The event half of an invitation, for the messages that are one.
     *
     * One indexed lookup per invitation, and a thread holds at most a couple —
     * ordinary mail costs nothing here because `invitation` is `None` and the
     * loop never runs a statement. Doing it at read time rather than storing an
     * event id on the message is what makes the answer *current*: the event may
     * have arrived in a sync since the mail did, been answered on the phone, or
     * been moved.
     */
    let now = now_ms();
    for message in messages.iter_mut() {
        let Some(invitation) = message.invitation.take() else {
            continue;
        };
        let resolved = invitation_event(conn, message.account_id, &invitation.uid, now)?;
        message.invitation = Some(match resolved {
            Some(event) => MessageInvitation {
                method: invitation.method,
                ..event
            },
            // The uid and method still go up: the interface says that the
            // meeting is not here rather than pretending the message is
            // ordinary mail.
            None => invitation,
        });
    }

    Ok(messages)
}

pub fn message_by_gmail_id(
    conn: &Connection,
    account_id: i64,
    gmail_message_id: &str,
) -> Result<Option<Message>> {
    let sql = format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages WHERE account_id = ?1 AND gmail_message_id = ?2"
    );
    Ok(conn
        .query_row(&sql, params![account_id, gmail_message_id], map_message)
        .optional()?)
}

/// Insert or update a message, keyed on `(account_id, gmail_message_id)`.
///
/// The `ON CONFLICT ... DO UPDATE` path fires the `messages_fts_au` trigger, so
/// re-syncing a message re-indexes it; there is no path that writes a body
/// without updating the search index.
///
/// `search_text` is written like any other column of the body. It is derived
/// from `body_html` in the same response, so a re-sync that brings the body
/// brings the derivation with it, and a row is never left with an index entry
/// for markup it no longer holds.
pub fn upsert_message(conn: &Connection, new: &NewMessage) -> Result<i64> {
    let id = conn.query_row(
        "INSERT INTO messages (thread_id, account_id, gmail_message_id, rfc822_message_id,
                               in_reply_to, references_header, from_name, from_email,
                               to_json, cc_json, bcc_json, subject, body_html, body_text,
                               snippet, internal_date, is_unread, is_draft, reply_to,
                               body_text_flowed, body_text_delsp,
                               list_unsubscribe, list_unsubscribe_post, list_id, precedence,
                               search_text)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19,
                 ?20, ?21, ?22, ?23, ?24, ?25, ?26)
         ON CONFLICT(account_id, gmail_message_id) DO UPDATE SET
             thread_id         = excluded.thread_id,
             rfc822_message_id = excluded.rfc822_message_id,
             in_reply_to       = excluded.in_reply_to,
             references_header = excluded.references_header,
             from_name         = excluded.from_name,
             from_email        = excluded.from_email,
             to_json           = excluded.to_json,
             cc_json           = excluded.cc_json,
             bcc_json          = excluded.bcc_json,
             subject           = excluded.subject,
             body_html         = excluded.body_html,
             body_text         = excluded.body_text,
             snippet           = excluded.snippet,
             internal_date     = excluded.internal_date,
             is_unread         = excluded.is_unread,
             is_draft          = excluded.is_draft,
             reply_to          = excluded.reply_to,
             body_text_flowed  = excluded.body_text_flowed,
             body_text_delsp   = excluded.body_text_delsp,
             search_text       = excluded.search_text,
             -- COALESCE, not excluded: a re-sync arriving with a metadata-only
             -- response would otherwise wipe headers a full fetch had already
             -- stored, and we-were-never-told is a worse answer than a
             -- slightly stale one.
             list_unsubscribe      = COALESCE(excluded.list_unsubscribe, list_unsubscribe),
             list_unsubscribe_post = COALESCE(excluded.list_unsubscribe_post, list_unsubscribe_post),
             list_id               = COALESCE(excluded.list_id, list_id),
             precedence            = COALESCE(excluded.precedence, precedence)
         RETURNING id",
        params![
            new.thread_id,
            new.account_id,
            new.gmail_message_id,
            new.rfc822_message_id,
            new.in_reply_to,
            new.references,
            new.from.name,
            new.from.email,
            people_to_json(&new.to),
            people_to_json(&new.cc),
            people_to_json(&new.bcc),
            new.subject,
            new.body_html,
            new.body_text,
            new.snippet,
            new.internal_date,
            new.is_unread,
            new.is_draft,
            people_to_json(&new.reply_to),
            new.body_text_flowed,
            new.body_text_delsp,
            new.list_unsubscribe,
            new.list_unsubscribe_post,
            new.list_id,
            new.precedence,
            new.search_text,
        ],
        |row| row.get(0),
    )?;
    Ok(id)
}

/// Record which Gmail draft a message is, as `users.drafts.list` reports it.
///
/// Returns whether a row was actually touched — `false` simply means the drafts
/// sweep ran ahead of the message sync and the message is not stored yet, which
/// the next pass resolves.
///
/// Deliberately not part of [`upsert_message`]: the ordinary message write knows
/// nothing about draft ids, and folding this into it would mean every sync of a
/// draft message overwrote the id with `NULL`.
pub fn set_message_draft_id(
    conn: &Connection,
    account_id: i64,
    gmail_message_id: &str,
    gmail_draft_id: &str,
) -> Result<bool> {
    let changed = conn.execute(
        "UPDATE messages SET gmail_draft_id = ?3
          WHERE account_id = ?1 AND gmail_message_id = ?2
            AND (gmail_draft_id IS NULL OR gmail_draft_id <> ?3)",
        params![account_id, gmail_message_id, gmail_draft_id],
    )?;
    Ok(changed > 0)
}

/// The Gmail draft id a message carries, if the sweep has learned one.
pub fn message_draft_id(conn: &Connection, message_id: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT gmail_draft_id FROM messages WHERE id = ?1",
            [message_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|id| !id.is_empty()))
}

/// Forget every draft id this account holds that Gmail no longer lists.
///
/// The sweep hands in the complete set, so an id that is missing from it is a
/// draft that was sent or deleted somewhere else. Clearing the column is what
/// stops Mach from later addressing a draft that is not there — and, because
/// `live` is the whole truth rather than a page of it, an empty list legitimately
/// means "this account has no drafts at all".
pub fn clear_missing_draft_ids(conn: &Connection, account_id: i64, live: &[String]) -> Result<usize> {
    // Built rather than bound because SQLite has no array parameter. The values
    // are Gmail draft ids, and they are still bound — only the number of
    // placeholders is interpolated.
    let placeholders = vec!["?"; live.len()].join(",");
    let sql = if live.is_empty() {
        "UPDATE messages SET gmail_draft_id = NULL
          WHERE account_id = ?1 AND gmail_draft_id IS NOT NULL"
            .to_string()
    } else {
        format!(
            "UPDATE messages SET gmail_draft_id = NULL
              WHERE account_id = ?1 AND gmail_draft_id IS NOT NULL
                AND gmail_draft_id NOT IN ({placeholders})"
        )
    };
    let mut values: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(live.len() + 1);
    values.push(&account_id);
    for id in live {
        values.push(id);
    }
    Ok(conn.execute(&sql, values.as_slice())?)
}

pub fn set_message_unread(conn: &Connection, message_id: i64, unread: bool) -> Result<()> {
    conn.execute(
        "UPDATE messages SET is_unread = ?2 WHERE id = ?1",
        params![message_id, unread],
    )?;
    Ok(())
}

pub fn delete_message(conn: &Connection, message_id: i64) -> Result<()> {
    conn.execute("DELETE FROM messages WHERE id = ?1", [message_id])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// the address book
// ---------------------------------------------------------------------------

/// How many addresses [`address_book`] will hand back.
///
/// The store this was built against holds 66,248 messages and yields 3,565
/// distinct addresses, 681 of them people the owner has actually written to. So
/// 5,000 covers the whole real corpus with room to grow, and it is small enough
/// that the cap costs nothing to honour: the frontend scores every contact on
/// every keystroke, and 5,000 of those scores is a fraction of a millisecond.
/// A cap exists at all because the shape of the query has no upper bound — a
/// decade of mailing lists is unbounded — and an address field that has to
/// think is a worse failure than one that has forgotten a stranger from 2014.
pub const MAX_CONTACTS: u32 = 5_000;

/// Every address the store has seen, folded, ranked, capped.
///
/// # The two halves
///
/// Every address arrives from one of two places, and the difference between
/// them is the whole ranking:
///
///  * **People you have written to** — a row in `to_json`, `cc_json` or
///    `bcc_json` on a message whose `from_email` is one of your own accounts.
///    Each such appearance is a `send`, and `sends > 0` is the only signal in
///    the store that says *you chose this address*.
///  * **People who have written to you** — every other `from_email`. Worth
///    completing (it is the large majority of the book) and worth ranking
///    below anyone in the first group, because being mailed by a stranger is
///    not evidence you want to mail them back.
///
/// Recipients of *incoming* mail are not collected. Being cc'd alongside four
/// hundred people on a list announcement puts four hundred addresses in the
/// book and tells you nothing about any of them; the sender of that message is
/// already collected, which is the part that has a person behind it.
///
/// Drafts are skipped, on the same reasoning as `noteSent` in
/// `src/lib/contacts.ts`: a half-typed address in an abandoned draft is not
/// somebody you correspond with.
///
/// # Folding
///
/// Deduplication is on the lowercased address, so `Ada@X.com` and `ada@x.com`
/// are one contact. `last_seen` is the newest sighting anywhere. The name is
/// the most recent *non-empty* one — a later header carrying a bare address
/// never unlearns a name an earlier one taught, which is the same rule
/// `contactsFrom` follows on the frontend.
///
/// Your own accounts are marked rather than dropped (mailing yourself is a real
/// thing people do) and are exempt from the cap, so adding an account can never
/// push it out of its own address book.
///
/// # What it costs
///
/// A full scan of `messages`, and those rows carry the message bodies, so the
/// scan is reading gigabytes off disk to look at one column. Against the
/// owner's store — 66,248 messages, 1.4 GB — that is a couple of seconds in a
/// debug build for 3,565 contacts. Nothing waits on it: the frontend fires it
/// once after the first render and merges the answer whenever it lands. An
/// index on `from_email` would fix the scan and is not here yet, because the
/// only caller is a background read that runs once per launch.
pub fn address_book(conn: &Connection, limit: u32) -> Result<Vec<Contact>> {
    // One pass per column rather than one clever query: `json_each` is a table
    // function, so each JSON column needs its own join, and a UNION ALL of four
    // scans is what SQLite would do with any spelling of this anyway.
    //
    // `json_valid` guards the join because `json_each` *errors* on malformed
    // text, and one bad row must not cost the whole address book. The columns
    // are written by `people_to_json` so this should never fire.
    //
    // The fold happens in SQLite rather than in Rust because the union is
    // ~70,000 rows against the owner's store and the answer is ~3,500. Grouping
    // here rather than in a `HashMap` means twenty times fewer rows are turned
    // into `String`s, and it measured about twice as fast.
    //
    // `named` picks the name. It has exactly one aggregate, which is the
    // condition under which SQLite documents a bare column as coming from the
    // row that produced the max — so the name beside `max(at)` is the newest
    // one anybody used. A later header carrying a bare address is not in that
    // group at all, so it cannot unlearn a name, which is the rule
    // `contactsFrom` follows on the frontend.
    const SQL: &str = "\
        WITH mine(email) AS (SELECT lower(email) FROM accounts), \
        seen(email, name, at, is_send) AS ( \
            SELECT trim(lower(from_email)), from_name, internal_date, 0 FROM messages \
            UNION ALL \
            SELECT trim(lower(json_extract(v.value, '$.email'))), \
                   json_extract(v.value, '$.name'), m.internal_date, 1 \
              FROM messages m, json_each(m.to_json) v \
             WHERE m.is_draft = 0 AND json_valid(m.to_json) \
               AND m.from_email COLLATE NOCASE IN mine \
            UNION ALL \
            SELECT trim(lower(json_extract(v.value, '$.email'))), \
                   json_extract(v.value, '$.name'), m.internal_date, 1 \
              FROM messages m, json_each(m.cc_json) v \
             WHERE m.is_draft = 0 AND json_valid(m.cc_json) \
               AND m.from_email COLLATE NOCASE IN mine \
            UNION ALL \
            SELECT trim(lower(json_extract(v.value, '$.email'))), \
                   json_extract(v.value, '$.name'), m.internal_date, 1 \
              FROM messages m, json_each(m.bcc_json) v \
             WHERE m.is_draft = 0 AND json_valid(m.bcc_json) \
               AND m.from_email COLLATE NOCASE IN mine \
        ), \
        kept AS (SELECT * FROM seen WHERE email IS NOT NULL AND email <> ''), \
        folded AS (SELECT email, max(at) AS last_seen, sum(is_send) AS sends \
                     FROM kept GROUP BY email), \
        named AS (SELECT email, max(at), name FROM kept \
                   WHERE name IS NOT NULL \
                     AND trim(trim(name), '\"') <> '' \
                     AND lower(trim(trim(name), '\"')) <> email \
                   GROUP BY email) \
        SELECT folded.email, named.name, folded.last_seen, folded.sends \
          FROM folded LEFT JOIN named ON named.email = folded.email";

    let mut by_email: std::collections::HashMap<String, Contact> =
        std::collections::HashMap::new();
    let mut stmt = conn.prepare(SQL)?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let email: String = row.get(0)?;
        let name = clean_name(row.get::<_, Option<String>>(1)?, &email);
        let contact = Contact {
            name,
            last_seen: row.get(2)?,
            sends: row.get(3)?,
            is_self: false,
            email,
        };
        by_email.insert(contact.email.clone(), contact);
    }

    let mut mine: Vec<Contact> = Vec::new();
    let mut theirs: Vec<Contact> = Vec::new();
    for account in list_accounts(conn)? {
        let email = account.email.trim().to_lowercase();
        if email.is_empty() {
            continue;
        }
        match by_email.remove(&email) {
            Some(contact) => mine.push(Contact {
                is_self: true,
                ..contact
            }),
            None => mine.push(Contact {
                name: clean_name(account.display_name, &email),
                email,
                sends: 0,
                last_seen: 0,
                is_self: true,
            }),
        }
    }
    theirs.extend(by_email.into_values());

    // Sends first, then recency, then the address so the order is total and a
    // second call returns the same rows. The frontend re-sorts with the same
    // rule after merging what is on screen; this order is what decides who
    // survives the cap.
    theirs.sort_by(|a, b| {
        b.sends
            .cmp(&a.sends)
            .then(b.last_seen.cmp(&a.last_seen))
            .then(a.email.cmp(&b.email))
    });
    theirs.truncate(limit as usize);
    theirs.append(&mut mine);
    Ok(theirs)
}

/// A "name" that is blank, or that is just the address again, is not a name.
fn clean_name(name: Option<String>, email: &str) -> Option<String> {
    let trimmed = name?.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() || trimmed.to_lowercase() == email {
        return None;
    }
    Some(trimmed)
}

// ---------------------------------------------------------------------------
// attachments
// ---------------------------------------------------------------------------

fn map_attachment(row: &Row<'_>) -> rusqlite::Result<Attachment> {
    Ok(Attachment {
        id: row.get(0)?,
        message_id: row.get(1)?,
        gmail_attachment_id: row.get(2)?,
        filename: row.get(3)?,
        mime_type: row.get(4)?,
        size_bytes: row.get(5)?,
        local_path: row.get(6)?,
    })
}

pub fn upsert_attachment(conn: &Connection, new: &NewAttachment) -> Result<i64> {
    let id = conn.query_row(
        "INSERT INTO attachments (message_id, gmail_attachment_id, filename, mime_type,
                                  size_bytes, local_path)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(message_id, gmail_attachment_id) DO UPDATE SET
             filename   = excluded.filename,
             mime_type  = excluded.mime_type,
             size_bytes = excluded.size_bytes,
             -- Never clobber a path we already fetched with a NULL.
             local_path = COALESCE(excluded.local_path, attachments.local_path)
         RETURNING id",
        params![
            new.message_id,
            new.gmail_attachment_id,
            new.filename,
            new.mime_type,
            new.size_bytes,
            new.local_path,
        ],
        |row| row.get(0),
    )?;
    Ok(id)
}

/// Record that an attachment's bytes now exist on disk.
pub fn set_attachment_local_path(conn: &Connection, attachment_id: i64, path: Option<&str>) -> Result<()> {
    conn.execute(
        "UPDATE attachments SET local_path = ?2 WHERE id = ?1",
        params![attachment_id, path],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// calendar
// ---------------------------------------------------------------------------

pub(crate) const EVENT_COLUMNS: &str = "\
    id, account_id, calendar_id, google_event_id, title, description, location, \
    start_ts, end_ts, is_all_day, attendees, rsvp_status, recurring_event_id, \
    status, html_link, updated_at, recurrence, reminders, ical_uid, organizer, \
    organizer_self, guests_can_modify, conference, guests, creator, attachments, \
    visibility, transparency";

/// Read an event row selected with [`EVENT_COLUMNS`].
///
/// Shared with `command_queries`, which used to keep a byte-identical copy of
/// both this and the column list. Two copies of a positional mapper is a bug
/// waiting for the next column: adding one to a `SELECT` in one file and
/// forgetting the other reads a `TEXT` out of an `INTEGER` slot at runtime,
/// which is a panic rather than a compile error.
pub(crate) fn map_event(row: &Row<'_>) -> rusqlite::Result<Event> {
    let attendees: String = row.get(10)?;
    let rsvp: Option<String> = row.get(11)?;
    let recurrence: Option<String> = row.get(16)?;
    let reminders: Option<String> = row.get(17)?;
    let organizer: Option<String> = row.get(19)?;
    let conference: Option<String> = row.get(22)?;
    let guests: Option<String> = row.get(23)?;
    let creator: Option<String> = row.get(24)?;
    let attachments: Option<String> = row.get(25)?;

    let attendees = people_from_json(&attendees);
    // A row written before migration 7, or one a local edit has just changed the
    // guest list of, knows the addresses and not the answers. Projecting the
    // addresses into guest rows means every reader gets one list to render
    // rather than two to reconcile — and a guest with no `response` says
    // "nobody told us", which is exactly true.
    let guests: Vec<crate::db::models::EventGuest> = guests
        .as_deref()
        .and_then(json_opt)
        .unwrap_or_else(|| attendees.iter().map(guest_from_participant).collect());

    Ok(Event {
        guests,
        conference: conference.as_deref().and_then(json_opt),
        creator: creator.as_deref().and_then(json_opt),
        attachments: json_or_default(attachments.as_deref()),
        visibility: row.get(26)?,
        transparency: row.get(27)?,
        id: row.get(0)?,
        account_id: row.get(1)?,
        calendar_id: row.get(2)?,
        google_event_id: row.get(3)?,
        title: row.get(4)?,
        description: row.get(5)?,
        location: row.get(6)?,
        start_ts: row.get(7)?,
        end_ts: row.get(8)?,
        is_all_day: row.get(9)?,
        attendees,
        rsvp_status: rsvp.as_deref().and_then(RsvpStatus::parse),
        recurring_event_id: row.get(12)?,
        recurrence: json_or_default(recurrence.as_deref()),
        reminders: reminders.as_deref().and_then(json_opt),
        ical_uid: row.get(18)?,
        organizer: organizer.as_deref().and_then(json_opt),
        organizer_self: row.get(20)?,
        guests_can_modify: row.get(21)?,
        status: row.get(13)?,
        html_link: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

/// A guest row for someone we know only as an address.
fn guest_from_participant(p: &crate::db::models::Participant) -> crate::db::models::EventGuest {
    crate::db::models::EventGuest {
        email: p.email.clone(),
        name: p.name.clone(),
        ..Default::default()
    }
}

/// Decode a JSON column, falling back to the type's default.
///
/// A column that will not parse is treated as absent rather than fatal: these
/// hold display data written by an older build, and refusing to render a week
/// because one event's reminder blob is malformed would be the wrong trade.
pub(crate) fn json_or_default<T: serde::de::DeserializeOwned + Default>(raw: Option<&str>) -> T {
    raw.and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_default()
}

pub(crate) fn json_opt<T: serde::de::DeserializeOwned>(raw: &str) -> Option<T> {
    serde_json::from_str(raw).ok()
}

/// JSON for a value worth storing, or `None` for one that is not.
///
/// Empty lists become SQL `NULL` rather than `"[]"` so that the upsert's
/// `COALESCE` can tell "Google said nothing about this" from "Google said
/// there is nothing" — which is the whole mechanism that keeps a series' rule
/// alive across the expanded instances that never carry it.
pub(crate) fn json_if_present<T: serde::Serialize>(value: &[T]) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    serde_json::to_string(value).ok()
}

pub(crate) fn json_of<T: serde::Serialize>(value: Option<&T>) -> Option<String> {
    value.and_then(|v| serde_json::to_string(v).ok())
}

/// Every event overlapping `[from_ts, to_ts)`, across accounts unless one is
/// named. Overlap, not containment: a meeting that starts before the visible
/// week and ends inside it still has to be drawn.
pub fn events_in_range(
    conn: &Connection,
    from_ts: i64,
    to_ts: i64,
    account_id: Option<i64>,
) -> Result<Vec<Event>> {
    let mut sql = format!(
        "SELECT {EVENT_COLUMNS} FROM events WHERE start_ts < ?1 AND end_ts > ?2"
    );
    let mut args: Vec<Value> = vec![Value::Integer(to_ts), Value::Integer(from_ts)];
    if let Some(id) = account_id {
        args.push(Value::Integer(id));
        sql.push_str(&format!(" AND account_id = ?{}", args.len()));
    }
    sql.push_str(" ORDER BY start_ts, id");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), map_event)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// A command needs the local id even when Google echoes an existing row.
pub fn upsert_event(conn: &Connection, new: &NewEvent) -> Result<i64> {
    if let Some(id) = upsert_changed_event(conn, new)? {
        return Ok(id);
    }
    Ok(conn.query_row(
        "SELECT id FROM events
          WHERE account_id = ?1 AND calendar_id = ?2 AND google_event_id = ?3",
        params![new.account_id, new.calendar_id, new.google_event_id],
        |row| row.get(0),
    )?)
}

/// Return the id only if the event changed. A calendar without a sync token
/// can replay its entire window every poll. Each reported change makes the
/// webview read the calendar again, so compare the values SQLite would store,
/// including preserved fields. IS NOT compares NULLs too.
///
/// # Why some columns are `COALESCE`d rather than overwritten
///
/// This is the statement sync runs for every event on every pass, and sync's
/// view of an event is *lossier than the store's*. `events.list` is called with
/// `singleEvents=true`, which returns concrete occurrences — and an occurrence
/// carries no `recurrence`, because the rule lives on the series master that
/// the expansion never returns. A plain `excluded.recurrence` would therefore
/// erase the rule of every series on the first sync after it was created, which
/// is exactly the "I made it weekly and it came back as a one-off" symptom.
///
/// So: a `NULL` from the caller means "I was not told", not "there is none",
/// and leaves what is already there alone. `json_if_present` is what turns an
/// empty list into that `NULL`. Clearing a rule for real is an `UPDATE` from
/// the command layer, which knows the difference and says so explicitly.
///
/// The series subquery is the other half. A recurring create writes the rule
/// onto one row; Google then expands the series into twenty siblings, none of
/// which know it. Reading the rule off any sibling that does costs one indexed
/// lookup and makes every occurrence of a series agree about how it repeats.
pub(crate) fn upsert_changed_event(conn: &Connection, new: &NewEvent) -> Result<Option<i64>> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO events (account_id, calendar_id, google_event_id, title, description,
                             location, start_ts, end_ts, is_all_day, attendees, rsvp_status,
                             recurring_event_id, status, html_link, updated_at,
                             recurrence, reminders, ical_uid, organizer, organizer_self,
                             guests_can_modify, conference, guests, creator, attachments,
                             visibility, transparency)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                 COALESCE(?16, (SELECT sibling.recurrence FROM events sibling
                                 WHERE sibling.account_id = ?1
                                   AND sibling.calendar_id = ?2
                                   AND sibling.recurring_event_id = ?12
                                   AND sibling.recurrence IS NOT NULL
                                 LIMIT 1)),
                 ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27)
         ON CONFLICT(account_id, calendar_id, google_event_id) DO UPDATE SET
             title              = excluded.title,
             description        = excluded.description,
             location           = excluded.location,
             start_ts           = excluded.start_ts,
             end_ts             = excluded.end_ts,
             is_all_day         = excluded.is_all_day,
             attendees          = excluded.attendees,
             rsvp_status        = excluded.rsvp_status,
             recurring_event_id = excluded.recurring_event_id,
             status             = excluded.status,
             html_link          = excluded.html_link,
             updated_at         = excluded.updated_at,
             recurrence         = COALESCE(excluded.recurrence, events.recurrence),
             reminders          = COALESCE(excluded.reminders, events.reminders),
             ical_uid           = COALESCE(excluded.ical_uid, events.ical_uid),
             organizer          = COALESCE(excluded.organizer, events.organizer),
             organizer_self     = COALESCE(excluded.organizer_self, events.organizer_self),
             guests_can_modify  = COALESCE(excluded.guests_can_modify, events.guests_can_modify),
             -- Not COALESCEd, unlike the fields above. Google puts all of these on
             -- every expanded occurrence, so a sync that says nothing is a sync
             -- that means nothing: a conference that has been removed, a guest
             -- who has been uninvited, an attachment that has been detached.
             -- Preserving those would be preserving a meeting that no longer
             -- exists, which is the opposite failure to the one the COALESCEs
             -- above are there for.
             conference         = excluded.conference,
             guests             = excluded.guests,
             creator            = COALESCE(excluded.creator, events.creator),
             attachments        = excluded.attachments,
             visibility         = excluded.visibility,
             transparency       = excluded.transparency
         WHERE (events.title, events.description, events.location, events.start_ts, events.end_ts,
                events.is_all_day, events.attendees, events.rsvp_status, events.recurring_event_id,
                events.status, events.html_link, events.updated_at, events.conference, events.guests,
                events.attachments, events.visibility, events.transparency)
        IS NOT (excluded.title, excluded.description, excluded.location, excluded.start_ts, excluded.end_ts,
                excluded.is_all_day, excluded.attendees, excluded.rsvp_status, excluded.recurring_event_id,
                excluded.status, excluded.html_link, excluded.updated_at, excluded.conference, excluded.guests,
                excluded.attachments, excluded.visibility, excluded.transparency)
            OR (excluded.recurrence IS NOT NULL AND excluded.recurrence IS NOT events.recurrence)
            OR (excluded.reminders IS NOT NULL AND excluded.reminders IS NOT events.reminders)
            OR (excluded.ical_uid IS NOT NULL AND excluded.ical_uid IS NOT events.ical_uid)
            OR (excluded.organizer IS NOT NULL AND excluded.organizer IS NOT events.organizer)
            OR (excluded.organizer_self IS NOT NULL AND excluded.organizer_self IS NOT events.organizer_self)
            OR (excluded.guests_can_modify IS NOT NULL AND excluded.guests_can_modify IS NOT events.guests_can_modify)
            OR (excluded.creator IS NOT NULL AND excluded.creator IS NOT events.creator)
         RETURNING id",
    )?;
    let id = stmt
        .query_row(
            params![
                new.account_id,
                new.calendar_id,
                new.google_event_id,
                new.title,
                new.description,
                new.location,
                new.start_ts,
                new.end_ts,
                new.is_all_day,
                people_to_json(&new.attendees),
                new.rsvp_status.map(|r| r.as_str()),
                new.recurring_event_id,
                new.status,
                new.html_link,
                new.updated_at,
                json_if_present(&new.recurrence),
                json_of(new.reminders.as_ref()),
                new.ical_uid,
                json_of(new.organizer.as_ref()),
                new.organizer_self,
                new.guests_can_modify,
                json_of(new.conference.as_ref()),
                json_if_present(&new.guests),
                json_of(new.creator.as_ref()),
                json_if_present(&new.attachments),
                new.visibility,
                new.transparency,
            ],
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

pub fn delete_event(conn: &Connection, event_id: i64) -> Result<()> {
    conn.execute("DELETE FROM events WHERE id = ?1", [event_id])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// calendar metadata
// ---------------------------------------------------------------------------

const CALENDAR_COLUMNS: &str = "\
    id, account_id, calendar_id, summary, summary_override, description, \
    time_zone, color_id, background_color, foreground_color, access_role, \
    is_primary, selected, deleted, synced_at";

fn map_calendar(row: &Row<'_>) -> rusqlite::Result<Calendar> {
    Ok(Calendar {
        id: row.get(0)?,
        account_id: row.get(1)?,
        calendar_id: row.get(2)?,
        summary: row.get(3)?,
        summary_override: row.get(4)?,
        description: row.get(5)?,
        time_zone: row.get(6)?,
        color_id: row.get(7)?,
        background_color: row.get(8)?,
        foreground_color: row.get(9)?,
        access_role: row.get(10)?,
        is_primary: row.get(11)?,
        selected: row.get(12)?,
        deleted: row.get(13)?,
        synced_at: row.get(14)?,
    })
}

/// Every calendar the store has metadata for, newest account first.
///
/// Includes tombstoned rows. Filtering them out here would make the caller
/// unable to name the events of a calendar that was unsubscribed this morning,
/// which is the one case the tombstone exists for; `ipc::reads::list_calendars`
/// is where that judgement belongs because it is the one that knows whether any
/// events are left.
pub fn list_calendars(conn: &Connection, account_id: Option<i64>) -> Result<Vec<Calendar>> {
    let mut sql = format!("SELECT {CALENDAR_COLUMNS} FROM calendars");
    let mut args: Vec<Value> = Vec::new();
    if let Some(id) = account_id {
        args.push(Value::Integer(id));
        sql.push_str(" WHERE account_id = ?1");
    }
    sql.push_str(" ORDER BY account_id, is_primary DESC, calendar_id");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), map_calendar)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// When this account's calendar metadata was last refreshed, as the oldest
/// `synced_at` across its rows — `None` when it has none at all.
///
/// The *oldest* rather than the newest, deliberately. A sweep stamps every row
/// it writes with the same instant, so the two agree in the ordinary case; they
/// diverge only when a row was written by something other than a full sweep, and
/// then the honest reading of "how stale is what I know" is the staleness of the
/// worst row rather than the best.
pub fn calendars_synced_at(conn: &Connection, account_id: i64) -> Result<Option<i64>> {
    Ok(conn.query_row(
        "SELECT min(synced_at) FROM calendars WHERE account_id = ?1",
        [account_id],
        |row| row.get::<_, Option<i64>>(0),
    )?)
}

/// Write a calendar's metadata, or bring the existing row up to date.
///
/// Every column is overwritten, `COALESCE`d nothing. This is the opposite of
/// [`upsert_event`], and for the opposite reason: the caller here is always a
/// complete `calendarList.list` entry rather than a lossy expansion, so a `NULL`
/// genuinely means "this calendar has no description any more" and preserving
/// the old value would strand a name the user has just cleared.
pub fn upsert_calendar(conn: &Connection, new: &NewCalendar) -> Result<i64> {
    let id = conn.query_row(
        "INSERT INTO calendars (account_id, calendar_id, summary, summary_override,
                                description, time_zone, color_id, background_color,
                                foreground_color, access_role, is_primary, selected,
                                deleted, synced_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(account_id, calendar_id) DO UPDATE SET
             summary          = excluded.summary,
             summary_override = excluded.summary_override,
             description      = excluded.description,
             time_zone        = excluded.time_zone,
             color_id         = excluded.color_id,
             background_color = excluded.background_color,
             foreground_color = excluded.foreground_color,
             access_role      = excluded.access_role,
             is_primary       = excluded.is_primary,
             selected         = excluded.selected,
             deleted          = excluded.deleted,
             synced_at        = excluded.synced_at
         RETURNING id",
        params![
            new.account_id,
            new.calendar_id,
            new.summary,
            new.summary_override,
            new.description,
            new.time_zone,
            new.color_id,
            new.background_color,
            new.foreground_color,
            new.access_role,
            new.is_primary,
            new.selected,
            new.deleted,
            new.synced_at,
        ],
        |row| row.get(0),
    )?;
    Ok(id)
}

/// Tombstone every calendar of this account that `present` does not mention.
///
/// This is what an unsubscribe looks like from here: the calendar simply stops
/// appearing in `calendarList.list`, with no event and no farewell. Deleting the
/// row would be the tidy answer and the wrong one — its events are still in
/// `events`, still inside the visible window, and still drawn on the grid, so
/// removing the only thing that knows their name puts the sidebar back to
/// showing `c_8f3…@group.calendar.google.com`. Marking it keeps the name and
/// tells sync to stop asking.
///
/// Returns how many rows were newly tombstoned.
pub fn tombstone_missing_calendars(
    conn: &Connection,
    account_id: i64,
    present: &[String],
) -> Result<usize> {
    let mut sql = String::from(
        "UPDATE calendars SET deleted = 1 WHERE account_id = ?1 AND deleted = 0",
    );
    let mut args: Vec<Value> = vec![Value::Integer(account_id)];
    if !present.is_empty() {
        let placeholders: Vec<String> = present
            .iter()
            .map(|id| {
                args.push(Value::Text(id.clone()));
                format!("?{}", args.len())
            })
            .collect();
        sql.push_str(&format!(
            " AND calendar_id NOT IN ({})",
            placeholders.join(", ")
        ));
    }
    Ok(conn.execute(&sql, params_from_iter(args.iter()))?)
}

/// How many events the store holds per `(account_id, calendar_id)`.
///
/// Separate from [`list_calendars`] rather than a `LEFT JOIN` on it, because the
/// two answer different questions and only one of them can be empty: a calendar
/// with metadata and no events is a real answer, and so is a calendar with
/// events and no metadata. Reading both and merging is what lets
/// `ipc::reads::list_calendars` cover the second case at all.
pub fn event_counts_by_calendar(conn: &Connection) -> Result<Vec<(i64, String, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT account_id, calendar_id, count(*) FROM events
         GROUP BY account_id, calendar_id",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

/// Turn whatever ⌘K contains into a safe FTS5 MATCH expression.
///
/// The box takes arbitrary keystrokes, including half-typed quotes and words
/// that happen to be FTS operators (`AND`, `NEAR`, `*`). Rather than escape a
/// user-facing query language we do not expose, every run of alphanumerics
/// becomes a double-quoted prefix term and everything else is dropped. That
/// makes a syntax error impossible and makes search-as-you-type work: `veloci`
/// matches `velocipede` on the fifth keystroke.
///
/// Returns `None` when there is nothing to search for.
pub fn fts_match_expression(input: &str) -> Option<String> {
    const MAX_TERMS: usize = 16;
    let terms: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .take(MAX_TERMS)
        .map(|t| format!("\"{t}\"*"))
        .collect();
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

/// Local full-text search, collapsed to threads and ranked.
///
/// bm25 is computed per message; a thread's score is its best message's. The
/// subject column is weighted 10x the body, because a hit in the subject is
/// what the user usually means. Lower (more negative) is better, so the sort is
/// ascending.
///
/// `search_text` — the text Mach read out of the sender's markup — is weighted
/// at half the body. It is the same message said again, so a hit there is worth
/// less than a hit in what the sender actually wrote; and it is the noisier of
/// the two, because it carries navigation, footers and `alt` text that no human
/// composed. Weighted rather than excluded, because for a message whose plain
/// part omits the booking it is the only place the booking is.
pub fn search_threads(conn: &Connection, input: &str, limit: u32) -> Result<Vec<ThreadHit>> {
    let Some(expr) = fts_match_expression(input) else {
        return Ok(Vec::new());
    };
    let limit = limit.clamp(1, MAX_PAGE_SIZE);

    // The CTE is MATERIALIZED deliberately: bm25() is an FTS5 auxiliary
    // function and SQLite refuses it ("unable to use function bm25 in the
    // requested context") once the query is flattened into a join against
    // `messages`. Materialising the match first scores each hit inside a plain
    // FTS query, then the join is ordinary SQL.
    let mut stmt = conn.prepare(
        "WITH hits AS MATERIALIZED (
             SELECT rowid AS rid, bm25(messages_fts, 10.0, 1.0, 0.5) AS score
             FROM messages_fts
             WHERE messages_fts MATCH ?1
         )
         SELECT m.thread_id, m.account_id, min(hits.score) AS best
         FROM hits JOIN messages m ON m.id = hits.rid
         GROUP BY m.thread_id, m.account_id
         ORDER BY best ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![expr, limit], |row| {
        Ok(ThreadHit {
            thread_id: row.get(0)?,
            account_id: row.get(1)?,
            score: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Search, then hydrate the hits into renderable rows in ranked order.
pub fn search_thread_summaries(
    conn: &Connection,
    input: &str,
    limit: u32,
) -> Result<Vec<ThreadSummary>> {
    let hits = search_threads(conn, input, limit)?;
    let mut out = Vec::with_capacity(hits.len());
    for hit in hits {
        if let Some(summary) = thread_summary(conn, hit.thread_id)? {
            out.push(summary);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// search — the operator language
// ---------------------------------------------------------------------------

/*
 * Everything below compiles a parsed Gmail-style query into one SQL statement.
 *
 * The query is *parsed* in TypeScript (`src/lib/search-query.ts`) because the
 * box has to show its own interpretation as you type, and a round trip per
 * keystroke to find out what you typed would defeat the point. What crosses the
 * seam is the AST, not the text, so there is exactly one parser and this side
 * never has to guess what `older_than:2m` meant.
 *
 * # Why every predicate is pushed into SQL
 *
 * 61k messages. Fetching rows and filtering them in the frontend is not slow,
 * it is impossible — the page would have to arrive first. So each leaf below
 * compiles to a predicate SQLite can answer from an index, and the whole tree
 * becomes one statement with `ORDER BY last_message_at DESC LIMIT n`, which
 * lets SQLite walk `idx_threads_stream` newest-first and stop as soon as the
 * page is full.
 *
 * # The shapes that matter, measured against the real 61k-message store
 *
 *  * Full text goes through `messages_fts`, and the hit set is mapped back to
 *    threads through a *covering* scan of `idx_messages_thread` rather than by
 *    reading the matched `messages` rows. Message rows are fat (they hold the
 *    bodies), so 31k rowid lookups cost ~2.7s cold; the same answer off the
 *    covering index is ~60ms and does not grow with the number of hits.
 *  * `from:` is prefiltered on `threads.participants`, which is the sender
 *    rollup the list already renders, so the expensive per-message check only
 *    runs on threads that could possibly match.
 *  * `to:`/`cc:`/`bcc:` cannot seek — an unanchored LIKE has no b-tree to walk
 *    — but they no longer have to read the fat message rows to answer:
 *    `idx_messages_thread_addresses` carries the three address columns, so the
 *    correlated subquery is covering. See the note on
 *    `SEARCH_UNINDEXED_FIELDS`.
 */

use serde::{Deserialize, Serialize};

/// Operators that carry a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchField {
    From,
    To,
    Cc,
    Bcc,
    Subject,
    Label,
    Filename,
}

/// Operators that are a state rather than a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchFlag {
    Unread,
    Read,
    Starred,
    Attachment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DateBound {
    Before,
    After,
}

/// The parsed query. Mirrors `SearchNode` in `src/lib/search-query.ts` field
/// for field; serde's tagged representation is the wire format.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SearchNode {
    And {
        nodes: Vec<SearchNode>,
    },
    Or {
        nodes: Vec<SearchNode>,
    },
    Not {
        node: Box<SearchNode>,
    },
    /// The identity — what `in:anywhere` compiles to. Never narrows anything.
    All,
    Text {
        value: String,
        #[serde(default)]
        prefix: bool,
    },
    Field {
        field: SearchField,
        value: String,
        #[serde(default)]
        prefix: bool,
    },
    Flag {
        flag: SearchFlag,
    },
    /// Already an absolute epoch millisecond; the parser resolved `7d` for us.
    Date {
        bound: DateBound,
        ts: i64,
    },
}

/// One page of an operator search.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchRequest {
    /// `None` searches every account, which is what Gmail does.
    pub account_id: Option<i64>,
    /// `0` means the default page size.
    pub limit: u32,
    /// Keyset resume point, same `(last_message_at, id)` order as the stream.
    pub after: Option<ThreadCursor>,
}

/// How deep a tree may nest before the rest is ignored.
///
/// `((((((…` is a real thing to type, and both sides of the seam recurse over
/// this structure. The parser caps itself at the same order of magnitude; this
/// is the backstop for an AST that arrived from somewhere else.
const MAX_SEARCH_DEPTH: usize = 24;

/// `threads.participants` holds at most this many senders — see
/// `MAX_THREAD_PARTICIPANTS` in `sync_queries.rs`, which builds the rollup.
///
/// It is the reason the `from:` prefilter has to be an *or*: on a thread whose
/// rollup hit the cap the list is incomplete, so absence from it does not prove
/// absence from the thread. A rollup holding exactly the cap is precisely the
/// "might have been truncated" case, and it is rare — 27 threads out of 41,799
/// in the mailbox this was measured against — so the exact per-message check
/// still runs on almost nothing.
///
/// The `message_count` guard in front of the JSON call is not redundant: it
/// keeps `json_array_length` off 41,000 rows that cannot possibly have hit the
/// cap, and it is implied by the JSON test rather than adding to it (ten
/// distinct senders needs at least ten messages).
const PARTICIPANT_ROLLUP_CAP: i64 = 10;

/// The operators that still scan rather than seek, named so the comment above
/// stays honest.
///
/// They scan `idx_messages_thread_addresses` — see migration 20 — not the
/// `messages` table, which is what took the worst case from tens of seconds to
/// tens of milliseconds. An unanchored LIKE will never seek, so this list is
/// still true; it is now a list of things that are *linear and cheap* rather
/// than linear and ruinous.
pub const SEARCH_UNINDEXED_FIELDS: &[SearchField] = &[SearchField::To, SearchField::Cc, SearchField::Bcc];

/// The index those three stand on. Named because the compiler pins it with
/// `INDEXED BY`: without the hint the planner is free to fall back to
/// `idx_messages_thread` plus a rowid lookup per message, which is the plan
/// that measured 10–30 seconds, and it would do so silently.
const ADDRESS_INDEX: &str = "idx_messages_thread_addresses";

/// Quote a user's term as a single FTS5 string literal.
///
/// **This is the injection boundary.** Everything inside an FTS5 double-quoted
/// string is a literal token sequence: `*`, `NEAR`, `AND`, `OR`, `-`, `^`, `:`
/// and `(` all lose their meaning there, and the only character that can end
/// the string is `"`, which is escaped by doubling it. So a term is safe iff it
/// is wrapped and its quotes are doubled — which is what this does, and what
/// `tests/search.rs` proves against a corpus built to be broken out of.
///
/// Returns `None` when the term contains nothing the tokenizer would index. An
/// empty match expression is a *syntax error* in FTS5 rather than an empty
/// result, so callers must treat `None` as "matches nothing" themselves.
pub fn fts_escape(term: &str, prefix: bool) -> Option<String> {
    if !term.chars().any(|c| c.is_alphanumeric()) {
        return None;
    }
    let escaped = term.replace('"', "\"\"");
    Some(if prefix {
        format!("\"{escaped}\"*")
    } else {
        format!("\"{escaped}\"")
    })
}

/// Escape a value for use inside `LIKE '%…%' ESCAPE '\'`.
fn like_contains(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// Escape a value for an exact `LIKE` — case-insensitive equality, no wildcards.
fn like_exact(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

struct Compiler {
    args: Vec<Value>,
}

impl Compiler {
    /// Binds a value and returns the `?N` that refers to it.
    fn bind(&mut self, value: Value) -> String {
        self.args.push(value);
        format!("?{}", self.args.len())
    }

    fn text(&mut self, value: &str) -> String {
        self.bind(Value::Text(value.to_string()))
    }

    /// The set of threads holding a message that matches an FTS expression.
    ///
    /// Not correlated: SQLite evaluates it once and reuses it for every row of
    /// the driving scan. The `INDEXED BY` is load-bearing — without it the
    /// planner maps message ids back to threads with rowid lookups into the fat
    /// `messages` table, which is 45x slower on a cold cache. See the module
    /// note above for the measurements.
    fn fts_threads(&mut self, expr: &str) -> String {
        let param = self.text(expr);
        format!(
            "t.id IN (SELECT m.thread_id FROM messages m INDEXED BY idx_messages_thread \
             WHERE m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH {param}))"
        )
    }

    fn compile(&mut self, node: &SearchNode, depth: usize) -> String {
        if depth > MAX_SEARCH_DEPTH {
            return "1".to_string();
        }
        match node {
            SearchNode::All => "1".to_string(),
            SearchNode::And { nodes } => self.join(nodes, "AND", depth),
            SearchNode::Or { nodes } => self.join(nodes, "OR", depth),
            SearchNode::Not { node } => {
                let inner = self.compile(node, depth + 1);
                format!("NOT ({inner})")
            }
            SearchNode::Text { value, prefix } => match fts_escape(value, *prefix) {
                // A term the tokenizer would not index cannot be in the index,
                // so it matches nothing. Saying so is more honest than dropping
                // the term and returning the whole mailbox.
                None => "0".to_string(),
                Some(expr) => self.fts_threads(&expr),
            },
            SearchNode::Flag { flag } => match flag {
                SearchFlag::Unread => "t.is_unread = 1".to_string(),
                SearchFlag::Read => "t.is_unread = 0".to_string(),
                SearchFlag::Attachment => "t.has_attachments = 1".to_string(),
                SearchFlag::Starred => "EXISTS (SELECT 1 FROM thread_labels tl \
                     WHERE tl.thread_id = t.id AND tl.gmail_label_id = 'STARRED')"
                    .to_string(),
            },
            SearchNode::Date { bound, ts } => {
                let param = self.bind(Value::Integer(*ts));
                match bound {
                    DateBound::Before => format!("t.last_message_at < {param}"),
                    DateBound::After => format!("t.last_message_at >= {param}"),
                }
            }
            SearchNode::Field {
                field,
                value,
                prefix,
            } => self.field(*field, value, *prefix),
        }
    }

    fn join(&mut self, nodes: &[SearchNode], op: &str, depth: usize) -> String {
        if nodes.is_empty() {
            return "1".to_string();
        }
        let parts: Vec<String> = nodes.iter().map(|n| self.compile(n, depth + 1)).collect();
        format!("({})", parts.join(&format!(" {op} ")))
    }

    fn field(&mut self, field: SearchField, value: &str, prefix: bool) -> String {
        match field {
            SearchField::Subject => match fts_escape(value, prefix) {
                None => "0".to_string(),
                // The column filter is our literal and the term is quoted, so
                // the user cannot reach the `:` that separates them.
                Some(expr) => self.fts_threads(&format!("subject : {expr}")),
            },
            SearchField::From => {
                let like = self.text(&like_contains(value));
                format!(
                    "((t.participants LIKE {like} ESCAPE '\\' \
                       OR (t.message_count >= {PARTICIPANT_ROLLUP_CAP} \
                           AND json_array_length(t.participants) >= {PARTICIPANT_ROLLUP_CAP})) \
                     AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id \
                       AND (m.from_email LIKE {like} ESCAPE '\\' OR m.from_name LIKE {like} ESCAPE '\\')))"
                )
            }
            SearchField::To | SearchField::Cc | SearchField::Bcc => {
                let column = match field {
                    SearchField::To => "to_json",
                    SearchField::Cc => "cc_json",
                    _ => "bcc_json",
                };
                let like = self.text(&like_contains(value));
                format!(
                    "EXISTS (SELECT 1 FROM messages m INDEXED BY {ADDRESS_INDEX} \
                     WHERE m.thread_id = t.id \
                     AND m.{column} LIKE {like} ESCAPE '\\')"
                )
            }
            SearchField::Filename => {
                let like = self.text(&like_contains(value));
                // Driven from `attachments` (a few thousand rows) rather than
                // per thread, then mapped back through the covering index.
                format!(
                    "t.id IN (SELECT m.thread_id FROM messages m INDEXED BY idx_messages_thread \
                     WHERE m.id IN (SELECT att.message_id FROM attachments att \
                       WHERE att.filename LIKE {like} ESCAPE '\\'))"
                )
            }
            SearchField::Label => {
                // A label is either the Gmail id the thread carries (`INBOX`,
                // `Label_12`) or the name the user gave it, which only the
                // `labels` table knows. Both spellings are accepted because
                // `in:inbox` produces one and `label:receipts` the other.
                let id = self.text(value);
                let name = self.text(&like_exact(value));
                format!(
                    "EXISTS (SELECT 1 FROM thread_labels tl WHERE tl.thread_id = t.id \
                     AND (tl.gmail_label_id = {id} COLLATE NOCASE \
                          OR EXISTS (SELECT 1 FROM labels l WHERE l.account_id = t.account_id \
                                       AND l.gmail_label_id = tl.gmail_label_id \
                                       AND l.name LIKE {name} ESCAPE '\\')))"
                )
            }
        }
    }
}

/// Compile a query to `(sql predicate, bound values)`.
///
/// Exposed for tests, which assert on the SQL text rather than only on results
/// — an injection regression is much easier to see in the statement than in an
/// empty result set.
pub fn compile_search(node: &SearchNode) -> (String, Vec<Value>) {
    let mut compiler = Compiler { args: Vec::new() };
    let sql = compiler.compile(node, 0);
    (sql, compiler.args)
}

/// Run an operator search and hydrate the page.
///
/// Ordered newest-first, not by relevance. That is Gmail's order, it is the
/// order the list next to it is already in, and it is the only one that lets
/// the query keyset-paginate — `search_threads` above keeps bm25 for ⌘K, where
/// six results are all that will ever be shown.
pub fn search_threads_filtered(
    conn: &Connection,
    node: &SearchNode,
    request: &SearchRequest,
) -> Result<Vec<ThreadSummary>> {
    let (predicate, mut args) = compile_search(node);

    let mut sql = format!(
        "SELECT {THREAD_COLUMNS} FROM threads t JOIN accounts a ON a.id = t.account_id \
         WHERE ({predicate})"
    );

    if let Some(account_id) = request.account_id {
        args.push(Value::Integer(account_id));
        sql.push_str(&format!(" AND t.account_id = ?{}", args.len()));
    }
    if let Some(cursor) = request.after {
        // Same row-value comparison as the stream, so the same index drives it.
        args.push(Value::Integer(cursor.last_message_at));
        args.push(Value::Integer(cursor.id));
        sql.push_str(&format!(
            " AND (t.last_message_at, t.id) < (?{}, ?{})",
            args.len() - 1,
            args.len()
        ));
    }

    let limit = match request.limit {
        0 => DEFAULT_PAGE_SIZE,
        n => n.min(MAX_PAGE_SIZE),
    };
    args.push(Value::Integer(limit as i64));
    sql.push_str(&format!(
        " ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?{}",
        args.len()
    ));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), map_thread)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}
