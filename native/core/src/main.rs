//! The core's process: requests on stdin, replies and events on stdout, one JSON object per
//! line. The app owns the process; when stdin closes, the app is gone and the core exits, so a
//! crashed app never leaves a proxy running.

use std::io::Write;

use tokio::io::{AsyncBufReadExt, BufReader};

use worktabs_core::core::{Core, OUT_QUEUE};

mod analysis;

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--analyze")) {
        let _ = analysis::run();
    } else {
        proxy();
    }
}

#[tokio::main]
async fn proxy() {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<serde_json::Value>(OUT_QUEUE);
    // One writer, so replies and events never interleave inside a line.
    let writer = std::thread::spawn(move || {
        let mut stdout = std::io::stdout().lock();
        while let Some(v) = rx.blocking_recv() {
            if writeln!(stdout, "{v}")
                .and_then(|_| stdout.flush())
                .is_err()
            {
                return;
            }
        }
    });
    let core = Core::new(tx.clone());
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let reply = core.handle_line(&line).await;
        if tx.send(reply).await.is_err() {
            break;
        }
    }
    // Open listeners and tunnels hold the core, so the writer would never see the channel close;
    // give it a moment to flush the last replies and exit, which drops every connection.
    drop(core);
    drop(tx);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    drop(writer);
    std::process::exit(0);
}
