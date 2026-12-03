//! The client against small stand-in `mirab` programs, and against the real
//! `mirab control` from this checkout (no VM).
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use mirab::{ControlErrorCode, Error, Event, Mirab, PROTOCOL, TaskEndReason, TaskSpec};
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(20);
const HELLO: &str =
    r#"read -r line; printf '{"id":1,"ok":true,"result":{"protocol":1,"version":"9.9.9"}}\n'"#;

fn stand_in(name: &str, body: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("client-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("mirab");
    // A short-lived child writes it, so this process never holds a write fd
    // to the script. Tests run in parallel: a sibling's fork would inherit
    // that fd, and exec of the script would fail on Linux with ETXTBSY.
    let mut writer = Command::new("sh")
        .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
        .arg(&path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = writer.stdin.take().unwrap();
    stdin
        .write_all(format!("#!/bin/sh\n{body}\n").as_bytes())
        .unwrap();
    drop(stdin);
    assert!(writer.wait().unwrap().success());
    path
}

fn checkout() -> Mirab {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    Mirab::at("bun").with_args(["run".into(), repo.join("src/mirab.ts")])
}

#[tokio::test]
async fn an_older_mirab_without_control_is_incompatible() {
    let old = stand_in(
        "old",
        "echo \"error: unknown command 'control'\" >&2; exit 1",
    );
    let error = timeout(LIMIT, Mirab::at(old).connect())
        .await
        .unwrap()
        .err()
        .unwrap();
    let Error::Incompatible { detail, wanted, .. } = error else {
        panic!("{error:?}");
    };
    assert_eq!(wanted, PROTOCOL);
    assert!(detail.contains("unknown command"), "{detail}");
}

#[tokio::test]
async fn another_protocol_is_refused_at_connect() {
    let next = stand_in(
        "next",
        r#"read -r line; printf '{"id":1,"ok":true,"result":{"protocol":99,"version":"42.0.0"}}\n'"#,
    );
    let error = timeout(LIMIT, Mirab::at(next).connect())
        .await
        .unwrap()
        .err()
        .unwrap();
    assert!(
        matches!(&error, Error::Incompatible { found, .. } if found == "42.0.0"),
        "{error:?}"
    );
}

#[tokio::test]
async fn answers_reach_their_callers_out_of_order() {
    // Holds two spawns, then answers the second first, each with the name it
    // was asked for: a caller given the other's frame would get the wrong one.
    let body = format!(
        r#"{HELLO}
read -r a; read -r b
field() {{ printf '%s' "$2" | sed "s/.*\"$1\":\"*\([a-z0-9]*\).*/\1/"; }}
for line in "$b" "$a"; do
  printf '{{"id":%s,"ok":true,"result":{{"session":"%s"}}}}\n' "$(field id "$line")" "$(field name "$line")"
done
cat >/dev/null"#
    );
    let client = Mirab::at(stand_in("order", &body)).connect().await.unwrap();
    assert_eq!(client.version(), "9.9.9");
    let (first, second) = timeout(LIMIT, async {
        tokio::join!(
            client.spawn("sh", &[], "/w", Some("one")),
            client.spawn("sh", &[], "/w", Some("two")),
        )
    })
    .await
    .unwrap();
    assert_eq!(first.unwrap().id(), "one");
    assert_eq!(second.unwrap().id(), "two");
}

#[tokio::test]
async fn a_mirab_that_dies_fails_what_is_waiting() {
    let body = format!("{HELLO}\nread -r line\necho 'it broke' >&2\nexit 3");
    let client = Mirab::at(stand_in("dies", &body)).connect().await.unwrap();
    let error = timeout(LIMIT, client.sessions())
        .await
        .expect("a dead mirab must not hang the caller")
        .err()
        .unwrap();
    assert!(matches!(error, Error::Disconnected { .. }), "{error:?}");
}

#[tokio::test]
async fn events_are_routed_to_their_session_and_end_with_it() {
    let session =
        r#"{"session":"s_a","agent":"a","person":"p","channel":"c","zone":"z","project":"/p"}"#;
    let body = format!(
        r#"{HELLO}
read -r line
printf '{{"event":"log","session":"s_b","line":"other"}}\n'
printf '{{"event":"log","session":"s_a","line":"mine"}}\n'
printf '{{"id":2,"ok":true,"result":{session}}}\n'
printf '{{"event":"exited","session":"s_a","code":0}}\n'
exit 0"#
    );
    let client = Mirab::at(stand_in("route", &body)).connect().await.unwrap();
    let started = client.start("/p").await.unwrap();
    let mut events = started.events().unwrap();
    let first = timeout(LIMIT, events.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(first, Event::Log { ref line, .. } if line == "mine"),
        "{first:?}"
    );
    let second = timeout(LIMIT, events.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(second, Event::Exited { code: 0, .. }),
        "{second:?}"
    );
    assert!(timeout(LIMIT, events.next()).await.unwrap().is_none());
}

#[tokio::test]
async fn the_real_control_server_shakes_hands_and_answers_errors() {
    let mirab = checkout();
    let version = timeout(LIMIT, mirab.version()).await.unwrap().unwrap();
    let client = timeout(LIMIT, mirab.connect()).await.unwrap().unwrap();
    assert_eq!(client.version(), version);
    assert!(client.sessions().await.unwrap().is_empty());
    assert!(client.spawned().await.unwrap().is_empty());
    let missing = client.manifest("/no/such/project").await;
    assert!(
        matches!(missing, Err(Error::Control { .. })),
        "{:?}",
        missing.err()
    );
    let status = timeout(LIMIT, client.shutdown()).await.unwrap().unwrap();
    assert!(status.success());
}

#[test]
fn every_error_code_has_a_wire_name() {
    let code: ControlErrorCode = serde_json::from_str("\"hash_mismatch\"").unwrap();
    assert_eq!(code, ControlErrorCode::HashMismatch);
}

#[tokio::test]
async fn a_task_s_events_end_with_its_exit_and_a_late_stop_is_not_an_error() {
    // Answers `task`, says what the task did, then refuses the stop that
    // comes after it ended, as mirab does.
    let script = format!(
        r#"{HELLO}
read -r line
printf '{{"id":2,"ok":true,"result":{{"session":"t_1","pid":77}}}}\n'
printf '{{"event":"task_request","session":"t_1","request":{{"at":"now","kind":"connect","target":"example.com","allowed":false,"result":"not on the whitelist"}}}}\n'
printf '{{"event":"task_output","session":"t_1","line":"hi"}}\n'
printf '{{"event":"task_exited","session":"t_1","reason":"exited","code":0}}\n'
read -r line
printf '{{"id":3,"ok":false,"error":{{"code":"no_session","message":"no task t_1"}}}}\n'
read -r line"#
    );
    let client = timeout(LIMIT, Mirab::at(stand_in("task", &script)).connect())
        .await
        .unwrap()
        .unwrap();
    let task = client
        .task(TaskSpec {
            program: "claude".into(),
            args: vec!["-p".into(), "hi".into()],
            workspace: "/w".into(),
            domains: vec![],
            route: None,
            env: Default::default(),
            secret_files: vec![],
            secret_env: Default::default(),
            timeout: Duration::from_secs(60),
            max_output_bytes: 4096,
            max_sync_bytes: 4096,
        })
        .await
        .unwrap();
    assert_eq!((task.id(), task.pid()), ("t_1", Some(77)));
    let mut events = task.events().unwrap();
    let mut seen = Vec::new();
    while let Some(event) = timeout(LIMIT, events.next()).await.unwrap() {
        seen.push(event.unwrap());
    }
    assert!(
        matches!(&seen[0], Event::TaskRequest { request, .. } if !request.allowed && request.target == "example.com")
    );
    assert!(matches!(&seen[1], Event::TaskOutput { line, .. } if line == "hi"));
    assert!(matches!(
        &seen[2],
        Event::TaskExited {
            reason: TaskEndReason::Exited,
            code: Some(0),
            ..
        }
    ));
    assert_eq!(seen.len(), 3, "the stream ends with the task");
    task.stop().await.unwrap();
}

/// A secret in a task spec never shows in its Debug output.
#[test]
fn a_task_specs_secrets_never_show_in_debug() {
    let spec = TaskSpec {
        program: "codex".into(),
        args: vec![],
        workspace: "/w".into(),
        domains: vec![],
        route: None,
        env: Default::default(),
        secret_files: vec![mirab::SecretFile {
            path: "/root/.codex/auth.json".into(),
            content: mirab::SecretValue("tok-abcdef0123456789".into()),
            mode: None,
        }],
        secret_env: [(
            "TOKEN".to_string(),
            mirab::SecretValue("env-abcdef0123456789".into()),
        )]
        .into(),
        timeout: Duration::from_secs(60),
        max_output_bytes: 4096,
        max_sync_bytes: 4096,
    };
    let shown = format!("{spec:?}");
    assert!(
        !shown.contains("tok-abcdef") && !shown.contains("env-abcdef"),
        "{shown}"
    );
    assert!(shown.contains("/root/.codex/auth.json"));
}

#[tokio::test]
async fn prepare_s_progress_reaches_prepare_events_and_its_answer_its_caller() {
    let script = format!(
        r#"{HELLO}
read -r line
printf '{{"event":"prepare_log","line":"downloading the VM image"}}\n'
printf '{{"event":"prepare_progress","file":"rootfs","done":5,"total":10,"image_done":7,"image_total":12}}\n'
printf '{{"id":2,"ok":true,"result":{{"available":true,"backend":"firecracker"}}}}\n'
read -r line"#
    );
    let client = timeout(LIMIT, Mirab::at(stand_in("prepare", &script)).connect())
        .await
        .unwrap()
        .unwrap();
    let mut events = client.prepare_events().unwrap();
    assert!(matches!(client.prepare_events(), Err(Error::EventsTaken)));
    let prepared = timeout(LIMIT, client.prepare()).await.unwrap().unwrap();
    assert!(prepared.available && prepared.reason.is_none());
    let first = timeout(LIMIT, events.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(first, Event::PrepareLog { ref line } if line == "downloading the VM image"));
    let second = timeout(LIMIT, events.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        second,
        Event::PrepareProgress {
            ref file,
            done: 5,
            total: 10,
            image_done: 7,
            image_total: 12
        } if file == "rootfs"
    ));
}

#[tokio::test]
async fn prepare_version_sends_the_version_and_reads_image_incompatible() {
    // The stand-in answers with the request line it got, escaped, as `detail`.
    let script = format!(
        r#"{HELLO}
read -r line
esc=$(printf '%s' "$line" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '{{"id":2,"ok":true,"result":{{"available":false,"backend":"vz","reason":"image_incompatible","detail":"%s"}}}}\n' "$esc"
read -r line"#
    );
    let client = timeout(
        LIMIT,
        Mirab::at(stand_in("prepare-version", &script)).connect(),
    )
    .await
    .unwrap()
    .unwrap();
    let r = timeout(LIMIT, client.prepare_version("v2026-12-02-1796225574"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        r.reason,
        Some(mirab::PrepareResultReason::ImageIncompatible)
    );
    let sent: serde_json::Value = serde_json::from_str(r.detail.as_deref().unwrap()).unwrap();
    assert_eq!(sent["op"], "prepare");
    assert_eq!(sent["params"]["version"], "v2026-12-02-1796225574");
}

#[tokio::test]
async fn prepare_programs_and_image_info_programs_name_the_tools_and_read_each_layer() {
    // The stand-in answers image_info with the request line it got as
    // `detail`, and one layer; then prepare the same way.
    let script = format!(
        r#"{HELLO}
read -r line
esc=$(printf '%s' "$line" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '{{"id":2,"ok":true,"result":{{"version":"v2026-12-02-1796225574","compatible":true,"detail":"%s","download_bytes":135,"disk_bytes":3000,"files":[{{"name":"rootfs","kind":"base","wanted":true,"installed":true,"size":131,"disk_bytes":3000,"download_bytes":0}},{{"name":"codex","kind":"layer","version":"0.173.0","requires":["bun"],"wanted":true,"installed":false,"size":135,"disk_bytes":135,"download_bytes":135}}],"current":false}}}}\n' "$esc"
read -r line
esc=$(printf '%s' "$line" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '{{"id":3,"ok":true,"result":{{"available":true,"backend":"vz","detail":"%s"}}}}\n' "$esc"
read -r line"#
    );
    let client = timeout(
        LIMIT,
        Mirab::at(stand_in("prepare-programs", &script)).connect(),
    )
    .await
    .unwrap()
    .unwrap();
    let i = timeout(LIMIT, client.image_info_programs(None, &["codex"]))
        .await
        .unwrap()
        .unwrap();
    let sent: serde_json::Value = serde_json::from_str(i.detail.as_deref().unwrap()).unwrap();
    assert_eq!(sent["op"], "image_info");
    assert_eq!(sent["params"]["programs"], serde_json::json!(["codex"]));
    assert!(sent["params"].get("version").is_none());
    let files = i.files.unwrap();
    assert_eq!(files.len(), 2);
    let codex = &files[1];
    assert_eq!(codex.name, "codex");
    assert_eq!(
        codex.kind,
        mirab::protocol::ImageInfoResultFilesItemKind::Layer
    );
    assert_eq!(codex.requires.as_deref(), Some(&["bun".to_owned()][..]));
    assert!(codex.wanted && !codex.installed);
    assert_eq!(codex.download_bytes, 135);
    assert_eq!(i.download_bytes, 135);
    let r = timeout(LIMIT, client.prepare_programs(&["codex"]))
        .await
        .unwrap()
        .unwrap();
    assert!(r.available);
    let sent: serde_json::Value = serde_json::from_str(r.detail.as_deref().unwrap()).unwrap();
    assert_eq!(sent["op"], "prepare");
    assert_eq!(sent["params"]["programs"], serde_json::json!(["codex"]));
}

#[tokio::test]
async fn image_info_reads_sizes_before_any_download() {
    let script = format!(
        r#"{HELLO}
read -r line
printf '{{"id":2,"ok":true,"result":{{"version":"v2026-12-02-1796225574","compatible":true,"download_bytes":400,"disk_bytes":3000,"installed":"v2026-12-01-1796139174","current":false}}}}\n'
read -r line"#
    );
    let client = timeout(LIMIT, Mirab::at(stand_in("image-info", &script)).connect())
        .await
        .unwrap()
        .unwrap();
    let i = timeout(LIMIT, client.image_info(None))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(i.version, "v2026-12-02-1796225574");
    assert!(i.compatible && !i.current);
    assert_eq!((i.download_bytes, i.disk_bytes), (400, 3000));
    assert_eq!(i.installed.as_deref(), Some("v2026-12-01-1796139174"));
}
