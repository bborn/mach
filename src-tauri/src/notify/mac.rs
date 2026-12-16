//! Delivering a banner on macOS, and hearing about the click.
//!
//! `mac-notification-sys` 0.6.15 checks for dismissals by reading the whole
//! delivered notification list on the main run loop every 500 ms per watched
//! banner. Four ignored banners can keep that running eight times a second for
//! hours. Mach only needs activations. The notification carries the target
//! in its userInfo, so there's no worker or timer to clean up on dismissal.
//!
//! # The identifier, and why banners used to wear Terminal's face
//!
//! Mach in development is the bare `target/debug/mach`, not a `.app`. That
//! matters, because `NSUserNotification` refuses to deliver for a process with
//! no bundle identifier. `mac-notification-sys` works around it by swizzling
//! `-[NSBundle bundleIdentifier]` to return a *borrowed* one, and
//! `tauri-plugin-notification` picks `com.apple.Terminal` when `tauri::is_dev()`.
//! Mach copied that choice, and so every banner in the build the owner actually
//! runs arrived as somebody else's application:
//!
//! ```text
//! usernoted: Presenting <NotificationRecord app:"com.apple.Terminal" …> as banner
//! ```
//!
//! Two facts turn out to decide this, and **neither one is enough alone**:
//!
//! 1. The identifier is a *string*, not the process's own identity. Whatever it
//!    names is the name and the icon macOS puts on the banner, whether or not
//!    the delivering process has anything to do with that application.
//! 2. `setApplication` refuses a string LaunchServices cannot resolve, and when
//!    it refuses, the swizzled `-bundleIdentifier` returns a literal
//!    `@"com.apple.Terminal"` compiled into the crate. So passing
//!    `com.mach.mail` while no such application is registered changes nothing
//!    at all — measured: `LSCopyApplicationURLsForBundleIdentifier` answered
//!    NULL, because the only record LaunchServices held pointed at a
//!    `target/debug/bundle/macos/Mach.app` that had been deleted.
//!
//! So [`super::host`] now passes Mach's own identifier, and `scripts/dev-bundle`
//! writes a minimal `Mach.app` — an `Info.plist` and the icon, no more — and
//! registers it, which is all `LSCopyApplicationURLsForBundleIdentifier` needs.
//! The binary is **not** moved into that bundle: it stays `target/debug/mach`,
//! launched and signed exactly as before, because moving it would change the
//! path and the code identity the login Keychain's ACLs are matched against.
//! `scripts/dev-bundle` has the whole argument.

// NSUserNotification is the API supported by the unbundled development app.
#![allow(deprecated)]

use std::sync::LazyLock;

use dispatch2::DispatchQueue;
use mac_notification_sys::error::{ApplicationError, Error as NotificationError};
use mac_notification_sys::set_application;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, ClassType};
use objc2_foundation::{
    NSDictionary, NSObject, NSObjectProtocol, NSString, NSUserNotification,
    NSUserNotificationCenter, NSUserNotificationCenterDelegate, NSUUID,
};

use super::host::{self, Delivery};
use super::{rule::Banner, PendingOpen};

// Local row ids belong to this session's store. Never interpret a banner
// left behind by an earlier process as a pointer into the current store.
static SESSION: LazyLock<Retained<NSUUID>> = LazyLock::new(NSUUID::UUID);

define_class!(
    // SAFETY: This stateless NSObject subclass has no extra ivars or Drop.
    #[unsafe(super = NSObject)]
    #[name = "MachNotificationDelegate"]
    struct NotificationDelegate;

    unsafe impl NSObjectProtocol for NotificationDelegate {}

    // SAFETY: The selector and argument types match the Foundation protocol.
    unsafe impl NSUserNotificationCenterDelegate for NotificationDelegate {
        #[unsafe(method(userNotificationCenter:didActivateNotification:))]
        fn activated(&self, center: &NSUserNotificationCenter, notification: &NSUserNotification) {
            if let Some(target) = click_target(notification) {
                route_click(&target);
                center.removeDeliveredNotification(notification);
            }
        }
    }
);

// NSUserNotificationCenter does not retain its delegate. The main thread
// owns it for the lifetime of the run loop.
thread_local! {
    static DELEGATE: Retained<NotificationDelegate> =
        // SAFETY: NSObject's new returns an initialized, retained instance.
        unsafe { msg_send![NotificationDelegate::class(), new] };
}

fn notification(banner: &Banner, target: &PendingOpen) -> Retained<NSUserNotification> {
    let note = NSUserNotification::new();
    note.setIdentifier(Some(&NSUUID::UUID().UUIDString()));
    note.setTitle(Some(&NSString::from_str(&banner.title)));
    if let Some(subtitle) = &banner.subtitle {
        note.setSubtitle(Some(&NSString::from_str(subtitle)));
    }
    note.setInformativeText(Some(&NSString::from_str(&banner.body)));
    note.setHasActionButton(false);

    let json = serde_json::to_string(target).expect("PendingOpen contains only numbers and text");
    let value = NSString::from_str(&json);
    let info =
        NSDictionary::<NSString, AnyObject>::from_slices(&[&*SESSION.UUIDString()], &[&value]);
    // SAFETY: Both the key and value are property-list strings. The setter copies the dictionary.
    unsafe { note.setUserInfo(Some(&info)) };
    note
}

fn click_target(note: &NSUserNotification) -> Option<PendingOpen> {
    let value = note
        .userInfo()?
        .objectForKey(&SESSION.UUIDString())?
        .downcast::<NSString>()
        .ok()?;
    serde_json::from_str(&value.to_string()).ok()
}

/// Queue delivery on the main run loop, which also receives activations.
pub fn deliver(banner: &Banner, target: &PendingOpen, identifier: &str) -> Delivery {
    // Installed once per process, by whichever banner is first.
    //
    // `AlreadySet` is the ordinary answer on every banner after that. The other
    // one used to be swallowed with it, and it means something: LaunchServices
    // does not know this identifier. The banner still goes out, because the crate
    // falls back to Terminal's, so the only symptom is somebody else's icon on
    // your own mail and nothing anywhere saying why.
    match set_application(identifier) {
        Ok(()) | Err(NotificationError::Application(ApplicationError::AlreadySet(_))) => {}
        Err(error) => {
            eprintln!(
                "{error} — macOS has no application registered as {identifier}, \
                 so banners will wear Terminal's name and icon. Run scripts/dev-bundle."
            );
        }
    }

    let banner = banner.clone();
    let target = target.clone();
    DispatchQueue::main().exec_async(move || {
        let center = NSUserNotificationCenter::defaultUserNotificationCenter();
        DELEGATE.with(|delegate| {
            // SAFETY: DELEGATE outlives every callback on this run loop.
            unsafe { center.setDelegate(Some(ProtocolObject::from_ref(&**delegate))) };
        });
        center.deliverNotification(&notification(&banner, &target));
    });
    Delivery::Watched
}

pub fn route_click(target: &PendingOpen) {
    if let Some(host) = host::current() {
        host.reopen();
        host.open_conversation(target);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_banner_carries_its_own_target_without_a_watcher() {
        let banner = Banner {
            title: "Sender".into(),
            subtitle: Some("Subject".into()),
            body: "Preview".into(),
        };
        let first = PendingOpen {
            account_id: 2,
            thread_id: 42,
            gmail_thread_id: "a".into(),
            at_ms: 123,
        };
        let second = PendingOpen {
            thread_id: 43,
            gmail_thread_id: "b".into(),
            ..first.clone()
        };
        DELEGATE.with(|delegate| {
            assert!(delegate
                .respondsToSelector(objc2::sel!(userNotificationCenter:didActivateNotification:)));
        });
        let a = notification(&banner, &first);
        let b = notification(&banner, &second);
        assert_ne!(a.identifier(), b.identifier());
        assert_eq!(click_target(&b), Some(second));
        assert_eq!(click_target(&a), Some(first));
        assert_eq!(click_target(&NSUserNotification::new()), None);
    }
}
