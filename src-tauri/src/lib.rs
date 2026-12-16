//! Mach — a fast Google-only mail and calendar client.
//!
//! The invariant that defines this codebase: the UI never waits on Google.
//! Everything renders from local SQLite; the network is a background sync loop
//! that writes into it. See `docs/superpowers/specs/`.
//!
//! # Boot order
//!
//! ```text
//!   app data dir ──► Db::open (migrations) ──► TokenManager (Keychain)
//!                                  │                    │
//!                                  ├── CommandDispatcher┤
//!                                  └── SyncEngine ──────┘
//!                                          │
//!            restore accounts ─────────────┤
//!                                          ▼
//!                                   start the loop, emit
//! ```
//!
//! Two things about that order are deliberate. The database path comes from
//! Tauri's path API rather than a constant, so the store lands where macOS
//! expects it and a sandboxed build keeps working. And the sync loop starts
//! *after* accounts are restored — starting it first would put a pass on the
//! wire for accounts whose credentials had not been checked yet, and a failed
//! pass would be the first thing the user sees.
//!
//! Missing Google credentials are not fatal: the app boots, the store opens, and
//! `sync_status()` reports `configured: false` with a sentence explaining what
//! to set. See [`config`].

pub mod auth;
/// The one window that runs a stranger's JavaScript, and what fences it.
pub mod browser;
/// The system pasteboard, for ⌘⌥C.
pub mod clipboard;
/// The command line: the same tool surface ⌘K has, over a loopback door.
pub mod cli;
pub mod commands;
pub mod config;
pub mod db;
/// Dropping `body_html` for old mail, and fetching it back on demand.
pub mod evict;
pub mod google;
pub mod ipc;
/// Recognising a calendar invitation in a message, and the uid that identifies it.
pub mod invite;
pub mod notify;
pub mod plugins;
/// The QA control port — three verbs, and only in a development build.
///
/// `#[cfg(debug_assertions)]` on the declaration rather than a runtime check
/// inside it, so a release binary does not contain the module at all. See
/// `qa` for what reaching the port would get you and what stops you.
#[cfg(debug_assertions)]
pub mod qa;
pub mod render;
/// Whether the fingers are still on the trackpad — the one thing WebKit
/// declines to forward, read off the `NSEvent` instead of guessed at.
pub mod frame_keyboard;
pub mod scroll;
pub mod shell;
/// The clock that brings a snoozed conversation back.
pub mod snooze;
pub mod staleness;
/// Replies the agent writes before he arrives at the conversation.
pub mod sync;
/// Leaving a mailing list without leaving the app.
pub mod unsub;

use std::sync::Arc;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    // A QA instance builds its own window in `setup`, unfocused. The configured
    // one would exist before `setup` ran and would already have taken focus.
    shell::suppress_configured_window(&mut context);
    // …and it loads from its own dev server. The compiled-in devUrl is the
    // owner's 1420 for every build, so a QA instance that took it would render
    // into — and be screenshotted from — the server feeding his live window.
    // Exits with a message rather than doing that quietly.
    #[cfg(debug_assertions)]
    qa::dev::apply(&mut context);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // Links in message bodies. A plugin because the hook it needs
        // (`on_navigation`) is below the web engine, which is the only layer a
        // sandboxed message frame cannot silence — see `ipc::render::link_guard`.
        .plugin(ipc::render::link_guard())
        // The save panel for attachments. Registered here rather than lazily on
        // first use; nothing `dialog:` is granted to JavaScript, so the only
        // reachable operation is "save *this* attachment" via Rust.
        .plugin(tauri_plugin_dialog::init())
        // Banners and the Dock badge. Wraps `tauri-plugin-notification` rather
        // than being it: the wrapper is what holds the `AppHandle` the sync
        // loop needs, subscribes to `threads-changed` for the badge, and sees
        // the `Reopen` a notification click produces. See `notify::host`.
        .plugin(notify::init())
        // One origin per plugin: `plugin://<id>/`. The handler serves two
        // static files and, crucially, the Content-Security-Policy as a
        // *response header* — see `plugins::protocol`.
        .register_uri_scheme_protocol(plugins::SCHEME, |_ctx, request| {
            plugins::protocol::respond(&request)
        });

    // Where the window sits when the dev server is not listening yet. WKWebView
    // renders a refused connection as a blank white page and never retries;
    // this is the page that says so instead, and it is navigated away from as
    // soon as vite answers — see `qa::dev`.
    //
    // A separate statement rather than another link in the chain so it can be
    // conditional. A release build reads its frontend out of the bundle: there
    // is no connection to refuse, so there is no wait page and no scheme.
    #[cfg(debug_assertions)]
    let builder = builder.register_uri_scheme_protocol(qa::dev::WAIT_SCHEME, |_ctx, request| {
        qa::dev::wait_page(&request)
    });

    let builder = builder
        .setup(|app| {
            // Before anything is shown: a QA instance must never take focus.
            shell::apply_qa_policy(app)?;

            // After it, because a QA instance builds its own window and this
            // has to find whichever one exists. Removes the window frame where
            // the platform draws one the app was designed not to have; a no-op
            // on macOS — see `shell::undecorate`.
            shell::undecorate(app.handle());

            // And made to fit the screen it opened on, which the configured
            // 1440x900 does not on a 1280x800 logical desktop. Also a no-op on
            // macOS — see `shell::fit_to_monitor`.
            shell::fit_to_monitor(app.handle());

            // The half of the link guard that only WebKitGTK needs, and it
            // needs a live webview rather than a builder, so it is here rather
            // than in the plugin chain. Another no-op on macOS — see
            // `ipc::render::route_new_windows`.
            ipc::render::route_new_windows(app.handle());

            // …and if the window came up on the wait page, keep trying until
            // the dev server is there and then load it. Returns immediately
            // when it was never needed.
            #[cfg(debug_assertions)]
            qa::dev::resume_when_ready(app.handle());

            // One block in the application's own event stream, reading the
            // scroll phase off each NSEvent and handing the event straight
            // back. It steers nothing and swallows nothing — see `scroll`.
            // Here on the main thread, which is where AppKit dispatches.
            scroll::install(app.handle());

            // A third block in that stream, and the quietest: while the
            // reader's focus is inside a message body — and only then — it
            // publishes each key so the frontend can run it through the keymap.
            // Nothing in that frame can, because WebKit will not invoke a
            // listener on a document with scripting disabled. It swallows
            // nothing; see `frame_keyboard`.
            frame_keyboard::install(app.handle());

            // The other block in that stream, and the only one that ever
            // swallows an event: Escape closes the page window. It has to be
            // below the engine because the page in that window is a document a
            // stranger wrote, and a keydown listener injected into it is one
            // line of their script away from never running. See `browser`.
            browser::install_escape(app.handle());

            // MACH_DATA_DIR gives an agent (or a second window) its own store,
            // so QA cannot mutate the mailbox someone is actually reading.
            // Unset — the normal case — resolves to the OS app-data dir.
            let data_dir = match std::env::var_os("MACH_DATA_DIR") {
                Some(dir) => std::path::PathBuf::from(dir),
                None => app.path().app_data_dir().map_err(|e| {
                    format!("could not resolve the application data directory: {e}")
                })?,
            };
            std::fs::create_dir_all(&data_dir)
                .map_err(|e| format!("could not create {}: {e}", data_dir.display()))?;
            let app_config = config::AppConfig::load(config::database_path(&data_dir));

            // A QA instance can be driven without touching the keyboard: a
            // loopback port that speaks three verbs — key, click, ui — and
            // hands each to the window as an event. Returns immediately and
            // silently for the owner's instance, which has no MACH_DATA_DIR
            // and therefore never opens a port. Not compiled into a release
            // build at all.
            #[cfg(debug_assertions)]
            qa::install(app.handle(), &data_dir);

            // Inside `block_on` so the HTTP transport is constructed with a
            // Tokio context available, exactly as it will be used.
            let state = tauri::async_runtime::block_on(async { ipc::bootstrap(app_config) })
                .map_err(|e| e.to_string())?;

            let sync = Arc::clone(&state.sync);
            let start_sync = state.should_start_sync();
            // Cloned out before `manage` moves the state, like `sync` above.
            let dispatcher = Arc::clone(&state.dispatcher);
            let wake_cancel = state.sync.cancel_token();
            let evict_db = state.db.clone();
            let repair_db = state.db.clone();
            let evict_cancel = state.sync.cancel_token();

            // The agent's bridge needs somewhere to send invoke requests, and
            // that is the window. Wired after `bootstrap` because it needs the
            // handle, and before `manage` because the state is moved.
            state
                .plugins
                .set_sink(Arc::new(ipc::plugins::TauriInvokeSink {
                    app: app.handle().clone(),
                }));
            app.manage(state);

            // Credentials are checked *after* launch, on a thread that is not
            // this one. Reading the Keychain here would deadlock the window into
            // existence — see `ipc::state::restore_accounts_into` for the stack.
            let creds = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = creds.state::<ipc::state::AppState>();
                ipc::state::restore_accounts_into(&state);
                // Tell the UI, so an account needing attention says so without
                // waiting for the first sync pass to report it.
                ipc::events::emit_sync_status(&creds, &state.status_payload());
            });

            // The command line's door: a loopback port, a `0600` token file
            // beside the store, and `ToolGate::run` behind it. After `manage`
            // because it dispatches through the state, and inside a task
            // because it needs a `tokio::runtime::Handle` to drive the gate's
            // futures on. See `cli::door` for why a port that outlives one
            // question is acceptable when `agent::mcp` argues that one should
            // not.
            let door_app = app.handle().clone();
            let door_dir = data_dir.clone();
            tauri::async_runtime::spawn(async move {
                cli::door::install(&door_app, &door_dir, tokio::runtime::Handle::current());
            });

            // The bridge starts the loop and then forwards its progress for the
            // life of the app. It has to run after `manage`, because it reads
            // the state it is reporting on.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(ipc::events::run(handle, sync, start_sync));

            // The outbox drain. Sends do not wait on the window to ask for
            // them, and a message that has sat in the queue past its time is
            // reported rather than left drawn as sent. See `run_outbox`.
            tauri::async_runtime::spawn(ipc::compose::run_outbox(app.handle().clone()));

            // The snooze clock. Its first sweep is immediate, which is the only
            // thing that brings back a conversation whose wake time passed while
            // the app was closed — the wake time is a row, so there is nothing
            // to miss. It is started unconditionally rather than behind
            // `should_start_sync`: a snooze row can only exist if an account
            // once did, and an account whose credentials have since gone is a
            // failure the owner should be told about rather than a reason to
            // stop trying.
            let wake_handle = app.handle().clone();
            tauri::async_runtime::spawn(snooze::run(
                dispatcher,
                wake_cancel,
                snooze::DEFAULT_WAKE_INTERVAL,
                move |report| ipc::events::emit_wake_report(&wake_handle, &report),
            ));

            // The eviction sweep: `body_html` for mail older than the policy's
            // window, dropped so the store stops growing without bound. It
            // starts late and ticks slowly on purpose — nothing is waiting on
            // it, and launch is when the sync loop needs the writer. It never
            // vacuums; returning the pages to the filesystem takes an exclusive
            // lock and is a thing the owner asks for, not a thing that happens
            // to him. See `evict::reclaim`.
            tauri::async_runtime::spawn(evict::run(
                evict_db,
                evict_cancel,
                evict::EvictionPolicy::default(),
                evict::FIRST_SWEEP_DELAY,
                evict::DEFAULT_SWEEP_INTERVAL,
                |report| {
                    // Net megabytes, and the derived count beside it: the first
                    // sweep on a real store evicted nine bodies and reported
                    // 0 MB, and the number that would have explained it — how
                    // many candidates had no text to fall back on — was not in
                    // the line.
                    eprintln!(
                        "evicted {} message bodies ({} MB freed, {} had their text derived first)",
                        report.evicted,
                        report.bytes_freed / 1_000_000,
                        report.derived
                    )
                },
            ));

            // Reading `search_text` out of `body_html` for the mail that
            // arrived before sync started doing it, so that a message is
            // findable by what its markup says and not only by what its sender
            // put in the plain part. A one-time repair, and the only one that is
            // not run from `bootstrap`: the snippet decode there is a few
            // hundred milliseconds of string work, this is fifteen seconds of
            // HTML sanitizing, and doing it on the setup thread would hold the
            // window's first paint behind it.
            //
            // `spawn_blocking` rather than `spawn`, because every call in it is
            // synchronous SQLite and CPU; on the async runtime it would occupy a
            // worker thread that has mail to fetch. It waits out the same window
            // the first eviction sweep does, for the same reason — launch is
            // when the sync loop needs the writer — and its own writes stand
            // aside for anything a person is waiting on. See
            // `db::backfill::derive_search_text`.
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(evict::FIRST_SWEEP_DELAY).await;
                let done = tauri::async_runtime::spawn_blocking(move || {
                    crate::db::backfill::derive_search_text(&repair_db)
                })
                .await;
                match done {
                    Ok(Ok(0)) => {}
                    Ok(Ok(n)) => eprintln!("indexed the markup of {n} older messages"),
                    // Nothing was written that should not have been, and the
                    // marker is only set on a clean pass, so this retries next
                    // launch. The symptom is some mail staying findable by its
                    // subject alone.
                    Ok(Err(e)) => eprintln!("search-text repair failed, will retry next boot: {e}"),
                    Err(e) => eprintln!("search-text repair did not run: {e}"),
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::commands::list_accounts,
            ipc::commands::list_labels,
            ipc::commands::list_contacts,
            ipc::commands::list_threads,
            ipc::commands::mailbox_counts,
            ipc::commands::get_thread,
            ipc::commands::open_unsubscribe_page,
            ipc::commands::search_threads,
            ipc::commands::list_calendars,
            ipc::commands::list_events,
            ipc::commands::execute_command,
            ipc::commands::command_catalogue,
            ipc::commands::list_filters,
            ipc::commands::create_filter,
            ipc::commands::delete_filter,
            ipc::commands::sync_status,
            ipc::commands::sync_now,
            ipc::commands::begin_add_account,
            ipc::commands::complete_add_account,
            ipc::commands::remove_account,
            frame_keyboard::set_frame_focus,
            ipc::prefs::get_preferences,
            ipc::prefs::set_preference,
            ipc::notify::notification_state,
            ipc::notify::notification_request_permission,
            ipc::notify::notification_pending_open,
            ipc::feedback::submit_feedback,
            ipc::feedback::capture_window,
            ipc::builder::mach_build,
            ipc::handoff::handoff_targets,
            ipc::handoff::handoff_save_targets,
            ipc::handoff::handoff_pick_directory,
            ipc::handoff::handoff_terminals,
            ipc::handoff::handoff_preview,
            ipc::handoff::handoff_run,
            ipc::handoff::handoff_session_open,
            ipc::handoff::handoff_sessions,
            ipc::handoff::handoff_session_write,
            ipc::handoff::handoff_session_resize,
            ipc::handoff::handoff_session_close,
            ipc::render::render_message_body,
            ipc::render::open_external,
            evict::command::restore_message_body,
            ipc::attachments::attachment_open,
            ipc::attachments::forward_attachments,
            ipc::attachments::attachment_save,
            ipc::attachments::attachment_inline_image,
            ipc::compose::send_message,
            ipc::agent::agent_start,
            ipc::agent::agent_sessions,
            ipc::agent::agent_send,
            ipc::agent::copy_context_text,
            ipc::agent::agent_backend_status,
            ipc::agent::agent_status,
            ipc::agent::agent_complete,
            ipc::plugins::plugin_sandbox,
            ipc::plugins::plugin_conformance,
            ipc::plugins::plugin_list,
            ipc::plugins::plugin_inspect,
            ipc::plugins::plugin_install,
            ipc::plugins::plugin_remove,
            ipc::plugins::plugin_set_enabled,
            ipc::plugins::plugin_source,
            ipc::plugins::plugin_invoke_result,
        ]);

    // The menu bar, on the only platform that has somewhere to put it.
    //
    // On macOS a `Menu` set on the *application* is drawn by the system in the
    // bar at the top of the screen, and costs the window nothing. Tauri has
    // nowhere to put it on Linux, so it puts it inside the window: the same
    // menu becomes a strip drawn across the top of the app's own content,
    // under the title bar `shell::undecorate` has just removed and above the
    // chrome the app draws for itself. Three bars where the design has one.
    //
    // It also buys nothing there, which is the part that makes this safe.
    // Every custom item's id *is* a keymap token — `on_menu_event` emits it
    // and `src/lib/menu.ts` replays it as the keystroke it already was — so
    // the item and the shortcut are the same thing, and the shortcut is still
    // registered. What is left is predefined: About, Services, Hide, Hide
    // Others and Show All are macOS system services with no meaning here, and
    // minimize, zoom, full screen and close belong to the window manager on a
    // platform where the window manager is the thing that draws the frame.
    //
    // The one item that is not merely a duplicate is Window ▸ Mach (⌘0), and
    // it is macOS-only for the same reason it exists: it is the way back to a
    // window that closing *hid*. `shell::hides_on_close` is already
    // `cfg!(target_os = "macos")`, so closing here destroys and quits, and
    // there is no hidden window for it to rescue.
    //
    // A separate statement rather than more links in the chain, for the same
    // reason as the wait-page scheme above: so it can be conditional.
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(shell::build_menu)
        .on_menu_event(|app, event| shell::on_menu_event(app, event.id().as_ref()));

    builder
        // Closing hides the window rather than destroying it, so ⌘W stops
        // leaving a live process with no way back to it. See `shell`.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if shell::intercept_close(window) {
                    api.prevent_close();
                }
            }
        })
        .build(context)
        .expect("error while running tauri application")
        .run(|app, event| {
            // A Dock click on an app whose window is hidden. Without this the
            // window that ⌘W hid would be unreachable for the life of the
            // process.
            //
            // `Reopen` is a macOS-only variant — it is the app delegate's
            // `applicationShouldHandleReopen:` and nothing else reports one —
            // so the `cfg` is on the whole `if let` rather than on its body.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                shell::reopen(app);
            }
            // Which leaves `app` with no reader anywhere else in here.
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            /*
             * No handoff session's process outlives the app.
             *
             * `ExitRequested` fires while there is still a process to signal
             * from, which `Exit` — the last thing before the runtime tears
             * down — does not reliably leave time for. Both are handled
             * because `close_all` is idempotent and the cost of the second
             * call is a lock and an empty list.
             *
             * This is guarantee 2 of three; see `handoff::session`. The one
             * that matters when this code never runs at all is the third: the
             * master descriptor dies with the process, and the tty hangs the
             * session up on its own.
             */
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                ipc::handoff::sessions().close_all();
            }
        });
}
