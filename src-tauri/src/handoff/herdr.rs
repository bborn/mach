//! Which Herdr space a handoff's tab belongs in.
//!
//! `tab.new` with no `space` goes into whichever space is on screen, which is
//! wherever he happened to be looking and has nothing to do with the email. So
//! Herdr is asked what it has open (`Herdr ls`) and the space is picked from
//! the target.
//!
//! A space's `folder` is not enough on its own. It follows the space's first
//! terminal, so it wanders into worktrees, and one space can hold several
//! projects (`personal` has the finance ones in it). The name is tried first,
//! then the folder, then where each space's terminals are, which only
//! herdr-core knows (`hc ls`).

use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

/// One space, as much of `Herdr ls` as choosing needs.
#[derive(Debug, Deserialize)]
pub struct Space {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    /// Set for a space on another computer, where the target's directory and
    /// the launcher script do not exist.
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub tabs: Vec<Tab>,
}

#[derive(Debug, Deserialize)]
pub struct Tab {
    #[serde(default)]
    pub terminals: Vec<Terminal>,
}

#[derive(Debug, Deserialize)]
pub struct Terminal {
    #[serde(default)]
    pub terminal: Option<String>,
}

/// Where the new tab goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// A tab in this space.
    Space(String),
    /// Nothing open is this project's, so it gets a space.
    NewSpace,
    /// The space on screen. For a target that runs in the home directory,
    /// which is no project in particular.
    Selected,
}

/// The spaces in `Herdr ls` output, or `None` if it is something else.
pub fn spaces(ls: &[u8]) -> Option<Vec<Space>> {
    #[derive(Deserialize)]
    struct Window {
        spaces: Vec<Space>,
    }
    serde_json::from_slice::<Window>(ls).ok().map(|w| w.spaces)
}

/// Terminal address to working directory, from `hc ls`. Empty when it cannot
/// be read, which only costs the last of the matching rules.
pub fn terminal_dirs(hc_ls: &[u8]) -> HashMap<String, String> {
    #[derive(Deserialize)]
    struct Listing {
        terminals: Vec<Live>,
    }
    #[derive(Deserialize)]
    struct Live {
        address: String,
        #[serde(default)]
        cwd: Option<String>,
    }
    let Ok(listing) = serde_json::from_slice::<Listing>(hc_ls) else {
        return HashMap::new();
    };
    listing
        .terminals
        .into_iter()
        .filter_map(|t| Some((t.address, t.cwd?)))
        .collect()
}

/// The space for a target called `target` that runs in `dir`.
///
/// In order: a space named after the target, then after the directory; one
/// whose folder is the directory; the one with the most terminals working
/// there; one whose folder is inside it (a worktree). Failing all of those the
/// project gets a space of its own.
///
/// The home directory is matched by target name only. Nearly anything can have
/// a terminal there or a folder under it.
pub fn place(
    spaces: &[Space],
    dirs: &HashMap<String, String>,
    target: &str,
    dir: &Path,
    home: Option<&Path>,
) -> Place {
    let local: Vec<&Space> = spaces
        .iter()
        .filter(|s| s.machine.as_deref().unwrap_or_default().is_empty())
        .collect();
    let named = |wanted: &str| {
        local.iter().copied().find(|s| {
            s.name
                .as_deref()
                .is_some_and(|n| n.to_lowercase() == wanted.to_lowercase())
        })
    };
    let found = |space: &Space| Place::Space(space.id.clone());

    if let Some(space) = named(target) {
        return found(space);
    }
    if home == Some(dir) {
        return match local.is_empty() {
            true => Place::NewSpace,
            false => Place::Selected,
        };
    }

    if let Some(space) = dir.file_name().and_then(|n| named(&n.to_string_lossy())) {
        return found(space);
    }
    let folder = |s: &Space| s.folder.as_deref().map(Path::new).map(Path::to_path_buf);
    if let Some(space) = local.iter().find(|s| folder(s).is_some_and(|f| f == dir)) {
        return found(space);
    }

    let there = |s: &Space| {
        s.tabs
            .iter()
            .flat_map(|tab| &tab.terminals)
            .filter_map(|t| dirs.get(t.terminal.as_deref()?))
            .filter(|cwd| Path::new(cwd) == dir)
            .count()
    };
    // `max_by_key` keeps the last of equals; reversed, that is the first on
    // screen.
    if let Some(space) = local.iter().rev().max_by_key(|s| there(s)) {
        if there(space) > 0 {
            return found(space);
        }
    }

    if let Some(space) = local
        .iter()
        .find(|s| folder(s).is_some_and(|f| f.starts_with(dir)))
    {
        return found(space);
    }
    Place::NewSpace
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/Users/x";

    /// The shape of a real window: a project space whose folder has wandered
    /// into a worktree, and one space holding several unrelated folders.
    fn window() -> Vec<Space> {
        spaces(
            br#"{"spaces":[
              {"id":"ol","name":"offerlab","folder":"/Users/x/rails/offerlab","machine":null,
               "tabs":[{"terminals":[{"terminal":"t1"}]}]},
              {"id":"ik","name":"influencekit",
               "folder":"/Users/x/rails/influencekit/.claude/worktrees/urn","tabs":[]},
              {"id":"me","name":"personal","folder":"/Users/x/finance/rental",
               "tabs":[{"terminals":[{"terminal":"t2"}]},{"terminals":[{"terminal":"t3"}]}]},
              {"id":"far","name":"vps","folder":"/Users/x/remote","machine":"mona","tabs":[]}
            ],"recent":[]}"#,
        )
        .expect("a window")
    }

    fn at(target: &str, dir: &str) -> Place {
        let dirs = terminal_dirs(
            br#"{"terminals":[
              {"address":"t1","cwd":"/Users/x/finance/whiny-nil"},
              {"address":"t2","cwd":"/Users/x/finance/whiny-nil"},
              {"address":"t3","cwd":"/Users/x/finance/whiny-nil"}
            ]}"#,
        );
        place(
            &window(),
            &dirs,
            target,
            Path::new(dir),
            Some(Path::new(HOME)),
        )
    }

    fn space(id: &str) -> Place {
        Place::Space(id.to_string())
    }

    #[test]
    fn a_space_named_after_the_target_or_its_directory() {
        assert_eq!(at("InfluenceKit", "/Users/x/elsewhere"), space("ik"));
        assert_eq!(at("IK bugs", "/Users/x/rails/influencekit"), space("ik"));
    }

    #[test]
    fn a_space_in_the_directory_or_in_one_inside_it() {
        assert_eq!(at("rent", "/Users/x/finance/rental"), space("me"));
        assert_eq!(
            at("urn", "/Users/x/rails/influencekit/.claude"),
            space("ik")
        );
    }

    #[test]
    fn the_space_with_most_terminals_in_the_directory() {
        assert_eq!(
            at("Finance Agent", "/Users/x/finance/whiny-nil"),
            space("me")
        );
    }

    #[test]
    fn a_project_with_nothing_open_gets_a_space() {
        assert_eq!(at("mach", "/Users/x/mach"), Place::NewSpace);
        assert_eq!(at("remote", "/Users/x/remote"), Place::NewSpace);
    }

    #[test]
    fn the_home_directory_stays_where_he_is() {
        assert_eq!(at("Agent", HOME), Place::Selected);
        assert_eq!(
            place(
                &[],
                &HashMap::new(),
                "Agent",
                Path::new(HOME),
                Some(Path::new(HOME))
            ),
            Place::NewSpace,
            "unless there is no space to be in"
        );
    }
}
