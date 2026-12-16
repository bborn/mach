//! Only this module knows each CLI's wire format. Both return an untrusted
//! candidate to the same validation and review path. Never retry on a different
//! provider, since the request can contain a private screenshot.
use super::Provider;
use crate::ipc::agent::engine::backend::find_claude;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    process::{Output, Stdio},
};
use tokio::{io::AsyncWriteExt, process::Command};

impl Provider {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::ClaudeCli => "Claude Code",
        }
    }

    pub(super) async fn generate(
        self,
        home: &Path,
        path: &str,
        dir: &Path,
        prompt: String,
        images: Vec<Vec<u8>>,
        fields: &[&str],
    ) -> Result<Value> {
        let properties: serde_json::Map<String, Value> = fields
            .iter()
            .map(|key| (key.to_string(), json!({"type":"string"})))
            .collect();
        let schema = json!({
            "type": "object", "additionalProperties": false,
            "properties": properties, "required": fields
        })
        .to_string();
        let (mut command, input) = match self {
            Self::Codex => {
                fs::write(dir.join("schema.json"), schema)?;
                let mut cmd = Command::new("codex");
                cmd.args([
                    "exec",
                    "--ignore-user-config",
                    "--ephemeral",
                    "--disable",
                    "shell_tool",
                    "--disable",
                    "unified_exec",
                    "--disable",
                    "shell_snapshot",
                    "--skip-git-repo-check",
                    "--sandbox",
                    "read-only",
                    "--output-schema",
                    "schema.json",
                    "--output-last-message",
                    "result.json",
                ]);
                for (index, bytes) in images.iter().enumerate() {
                    let ext = &super::uploads::mime(bytes)?[6..];
                    let name = format!("image-{index}.{ext}");
                    fs::write(dir.join(&name), bytes)?;
                    cmd.args(["--image", &name]);
                }
                cmd.arg("-");
                (cmd, prompt)
            }
            Self::ClaudeCli => {
                let exe = find_claude().context(
                    "Install Claude Code and sign in with claude auth login, or choose Codex.",
                )?;
                let mut cmd = Command::new(exe);
                cmd.args([
                    "--print",
                    "--verbose",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                    "--json-schema",
                    &schema,
                    "--tools",
                    "",
                    "--strict-mcp-config",
                    "--setting-sources",
                    "",
                    "--disable-slash-commands",
                    "--no-session-persistence",
                    "--permission-mode",
                    "dontAsk",
                ]);
                (cmd, claude_input(prompt, images)?)
            }
        };
        let name = self.name();
        let mut child = command
            .current_dir(dir)
            .env_clear()
            .env("HOME", home)
            .env("PATH", path)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .with_context(|| {
                format!("Could not start {name}. Check the CLI installation and sign in.")
            })?;
        child
            .stdin
            .take()
            .context("No builder input")?
            .write_all(input.as_bytes())
            .await?;
        let output = child.wait_with_output().await?;
        match self {
            Self::Codex => {
                check_exit(name, &output)?;
                serde_json::from_slice(
                    &fs::read(dir.join("result.json")).context("Codex returned no result")?,
                )
                .context("Codex returned an invalid mod")
            }
            Self::ClaudeCli => claude_result(&output),
        }
    }
}

fn check_exit(name: &str, output: &Output) -> Result<()> {
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let reason = stderr
            .lines()
            .rev()
            .find(|s| s.contains("ERROR") || s.starts_with("error:"))
            .unwrap_or("Check your CLI sign-in and connection.");
        bail!(
            "{name} failed. {}",
            reason.chars().take(500).collect::<String>()
        );
    }
    Ok(())
}

fn claude_input(prompt: String, images: Vec<Vec<u8>>) -> Result<String> {
    let mut content = vec![];
    for bytes in images {
        content.push(json!({"type":"image","source":{
            "type":"base64","media_type":super::uploads::mime(&bytes)?,"data":STANDARD.encode(bytes)
        }}));
    }
    content.push(json!({"type":"text","text":prompt}));
    let message = json!({"type":"user","message":{"role":"user","content":content}});
    Ok(format!("{message}\n"))
}

fn claude_result(output: &Output) -> Result<Value> {
    // The stream also carries system notices, partial assistant messages and
    // tool results. Only the terminal result is an answer, even on failure.
    let event = output
        .stdout
        .rsplit(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
        .find(|event| event["type"] == "result");
    if let Some(error) = event.as_ref().filter(|e| e["is_error"] == true) {
        let reason = error["result"]
            .as_str()
            .unwrap_or("Check your Claude Code sign-in.");
        bail!(
            "Claude Code failed. {}",
            reason.chars().take(500).collect::<String>()
        );
    }
    check_exit("Claude Code", output)?;
    let mut event = event.context("Claude Code returned no result")?;
    ensure!(
        event["subtype"] == "success",
        "Claude Code did not finish the mod."
    );
    if event["structured_output"].is_object() {
        return Ok(event["structured_output"].take());
    }
    serde_json::from_str(
        event["result"]
            .as_str()
            .context("Claude Code returned no mod")?,
    )
    .context("Claude Code returned an invalid mod")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;

    fn output(stdout: &str) -> Output {
        Output {
            stdout: stdout.as_bytes().to_vec(),
            stderr: vec![],
            status: std::process::ExitStatus::from_raw(0),
        }
    }

    #[test]
    fn claude_receives_one_user_message_with_only_the_requested_attachment() {
        let input = claude_input("test\nrequest".into(), vec![vec![255, 216, 255]]).unwrap();
        assert_eq!(input.lines().count(), 1);
        let event: Value = serde_json::from_str(&input).unwrap();
        assert_eq!(event["message"]["content"][0]["source"]["data"], "/9j/");
        assert_eq!(event["message"]["content"][1]["text"], "test\nrequest");
        let plain: Value =
            serde_json::from_str(&claude_input("test".into(), vec![]).unwrap()).unwrap();
        assert_eq!(
            plain["message"]["content"],
            json!([{"type":"text","text":"test"}])
        );
    }

    #[test]
    fn reads_only_the_terminal_answer_and_surfaces_provider_errors() {
        let response = output(
            r#"{"type":"assistant","structured_output":{"id":"ignored"}}
{"type":"result","subtype":"success","is_error":false,"structured_output":{"id":"accepted"}}
"#,
        );
        assert_eq!(claude_result(&response).unwrap()["id"], "accepted");
        let mut error = output(r#"{"type":"result","is_error":true,"result":"Login required"}"#);
        error.status = std::process::ExitStatus::from_raw(256);
        assert!(claude_result(&error)
            .unwrap_err()
            .to_string()
            .contains("Login required"));
        assert!(claude_result(&output(r#"{"type":"assistant","result":"partial"}"#)).is_err());
        assert!(claude_result(&output(
            r#"{"type":"result","subtype":"success","result":"bad"}"#
        ))
        .is_err());
    }
}
