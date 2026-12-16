//! Finder drops arrive as paths. A renderer must not be able to turn the
//! preview command into a file reader by supplying a different path.
use crate::ipc::attachments::store::names::sniff_raster_image;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    io::Read,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{DragDropEvent, WebviewEvent, WindowEvent};

const LIMIT: usize = 24 * 1024 * 1024;
static DROP: Mutex<Option<(Instant, Vec<PathBuf>)>> = Mutex::new(None);

pub(super) fn watch(window: &tauri::WebviewWindow) {
    fn remember(event: &DragDropEvent) {
        if let DragDropEvent::Drop { paths, .. } = event {
            if let Ok(mut recent) = DROP.lock() {
                *recent = (paths.len() <= 4).then(|| (Instant::now(), paths.clone()));
            }
        }
    }
    window.on_window_event(|event| {
        if let WindowEvent::DragDrop(drop) = event {
            remember(drop);
        }
    });
    window.on_webview_event(|event| {
        if let WebviewEvent::DragDrop(drop) = event {
            remember(drop);
        }
    });
}

pub(super) fn dropped(paths: Vec<PathBuf>) -> Result<Vec<String>> {
    let (when, dropped) = DROP
        .lock()
        .ok()
        .and_then(|mut recent| recent.take())
        .context("Drop up to four images on Customize.")?;
    ensure!(
        when.elapsed() < Duration::from_secs(15) && paths == dropped,
        "Drop the images again."
    );
    let mut remaining = LIMIT;
    let mut previews = Vec::new();
    for path in paths {
        ensure!(
            path.symlink_metadata()?.is_file(),
            "Drop regular image files."
        );
        let mut bytes = Vec::new();
        fs::File::open(&path)?
            .take(remaining as u64 + 1)
            .read_to_end(&mut bytes)?;
        remaining = remaining
            .checked_sub(bytes.len())
            .context("Images exceed 24 MB.")?;
        previews.push(format!(
            "data:{};base64,{}",
            mime(&bytes)?,
            STANDARD.encode(bytes)
        ));
    }
    Ok(previews)
}

pub(super) fn mime(bytes: &[u8]) -> Result<&'static str> {
    sniff_raster_image(bytes)
        .filter(|mime| matches!(*mime, "image/png" | "image/jpeg" | "image/webp"))
        .context("Attach PNG, JPEG or WebP images.")
}

pub(super) fn decode(images: Vec<String>) -> Result<Vec<Vec<u8>>> {
    ensure!(
        images.len() <= 4
            && images.iter().map(String::len).sum::<usize>() <= 32 * 1024 * 1024 + 128,
        "Attach up to four images totaling 24 MB."
    );
    images
        .into_iter()
        .map(|data| {
            let bytes = crate::ipc::feedback::decode_png(&data)?;
            mime(&bytes)?;
            Ok(bytes)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn previews_require_the_actual_recent_drop_and_check_file_contents() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("example.png");
        fs::write(&path, b"\x89PNG\r\n\x1a\n").unwrap();
        let paths = vec![path.clone()];
        *DROP.lock().unwrap() = Some((Instant::now(), paths.clone()));
        assert!(dropped(vec![temp.path().join("other")]).is_err());
        *DROP.lock().unwrap() = Some((Instant::now(), paths.clone()));
        let urls = dropped(paths.clone()).unwrap();
        assert!(dropped(paths).is_err());
        assert_eq!(decode(urls).unwrap()[0], fs::read(path).unwrap());
        assert!(decode(vec!["data:image/png;base64,AAAA".into()]).is_err());
        assert!(decode(vec!["iVBORw0KGgo=".into(); 5]).is_err());
    }
}
