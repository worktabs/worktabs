use flate2::{Compression, write::GzEncoder};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};
use worktabs_core::history::analyze;

struct Archive(PathBuf);

impl Archive {
    fn new(rows: Vec<Value>) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "worktabs-archive-{}-{}.jsonl.gz",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut file = GzEncoder::new(File::create_new(&path).unwrap(), Compression::fast());
        for row in rows {
            writeln!(file, "{row}").unwrap();
        }
        file.finish().unwrap();
        Self(path)
    }
}

impl Drop for Archive {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn row(id: u64, time: u64, host: &str) -> Value {
    json!({"id":id,"time":time,"host":host,"port":443,"path":"core-local","outcome":"ok",
        "action":"allow","reason":"monitor","protocol":"https","bytesUp":10,
        "source":{"kind":"workload","environment":"windows","worktree":"C:\\repos\\worktree"}})
}

#[test]
fn deduplicates_before_filtering_and_sorts_by_time_then_id() {
    let archive = Archive::new(vec![
        row(1, 5, "stale"),
        row(3, 6, "later"),
        row(2, 6, "same"),
        row(1, 4, "first"),
        row(4, 5, "old"),
        row(4, 7, "new"),
    ]);
    let records =
        analyze(&json!({"op":"history","files":[archive.0],"since":4,"until":6})).unwrap();
    let names: Vec<_> = records
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["host"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["first", "same", "later"]);
}

#[test]
fn bypass_history_keeps_unknown_udp_peers_but_only_indexes_known_hosts() {
    let mut direct = row(1, 5, "direct.test");
    direct["path"] = json!("core-bypass");
    direct["protocol"] = json!("tcp");
    direct["source"]["process"] = json!("Code Helper (Plugin)");
    direct["source"]["direct"] = json!({"parents":["zsh","/private/node"],"command":"node \"a b\"","sameAs":"FOO.example","x":"private"});
    let mut socket = direct.clone();
    socket["id"] = json!(2);
    socket["host"] = Value::Null;
    socket["port"] = Value::Null;
    let mut udp = socket.clone();
    udp["id"] = json!(3);
    udp["protocol"] = json!("udp");
    let archive = Archive::new(vec![direct, socket, udp]);
    let rows = analyze(&json!({"op":"history","files":[archive.0],"since":0})).unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[1]["id"], 3);
    let known = json!({"parents":["zsh"],"command":"node \"a b\"","sameAs":"foo.example"});
    assert_eq!(rows[0]["source"]["direct"], known);
    assert!(rows[1]["host"].is_null());
    let hosts = analyze(&json!({"op":"hosts","files":[archive.0],"since":0})).unwrap();
    assert_eq!(hosts["total"], 1);
    assert_eq!(hosts["items"][0]["host"], "direct.test");
    assert_eq!(hosts["items"][0]["source"]["direct"], known);
    assert_eq!(
        hosts["items"][0]["source"]["process"],
        "Code Helper (Plugin)"
    );
}

#[test]
fn only_returns_valid_fields_and_explicit_scheme_handoffs() {
    let mut edited = row(1, 2, "FOO.Example.");
    edited["url"] = json!("private");
    edited["source"]["headers"] = json!("private");
    edited["source"]["process"] = json!("/private/node");
    // Only a connection around the core has these.
    edited["source"]["direct"] = json!({"command":"private"});
    edited["rule"] = json!("private\n");
    edited["matched"] = json!({"action":"allow","reason":"ok","secret":"private"});
    let mut scheme = row(2, 2, "unused");
    scheme["handoff"] = json!("app");
    scheme["host"] = Value::Null;
    scheme["port"] = Value::Null;
    scheme["protocol"] = json!("mailto");
    let archive = Archive::new(vec![
        edited,
        scheme,
        row(3, 2, "user:private@foo.example"),
        row(4, 2, "foo.example/private"),
    ]);
    for op in ["history", "hosts"] {
        let result = analyze(&json!({"op":op,"files":[archive.0],"since":0})).unwrap();
        assert!(!result.to_string().contains("private"));
        if op == "history" {
            assert_eq!(result.as_array().unwrap().len(), 2);
            assert_eq!(result[0]["host"], "foo.example.");
            assert_eq!(result[0]["source"]["worktree"], "C:\\repos\\worktree");
            assert_eq!(result[1]["protocol"], "mailto");
            assert!(result[1]["host"].is_null());
        } else {
            assert_eq!(result["total"], 1);
        }
    }
}

#[test]
fn first_tab_keeps_counts_across_archives_and_excludes_local_connections() {
    let mut unknown = row(1, 1, "X.example");
    unknown["source"]["kind"] = json!("unknown");
    let mut token = row(9, 9, "no-token.example");
    token["result"] = json!("auth_challenge");
    let mut app = row(10, 10, "app.example");
    app["source"]["kind"] = json!("app");
    let a = Archive::new(vec![
        unknown,
        row(2, 2, "y.example"),
        row(3, 3, "127.1"),
        row(4, 4, "::ffff:7f00:1"),
        row(5, 5, "::1"),
        row(6, 6, "Tab.LOCALHOST."),
        row(7, 7, "0x7f000001"),
        row(8, 8, "localhost"),
        token,
        app,
    ]);
    let mut tab = row(11, 11, "x.example");
    tab["bytesUp"] = Value::Null;
    let b = Archive::new(vec![tab, row(12, 12, "x.example")]);
    let hosts = analyze(&json!({"op":"hosts","files":[a.0,b.0],"since":0})).unwrap();
    assert_eq!(hosts["last"], 3);
    assert_eq!(hosts["total"], 2);
    assert_eq!(hosts["items"][1]["host"], "y.example");
    let entry = &hosts["items"][0];
    assert_eq!(entry["host"], "x.example");
    assert_eq!(entry["number"], 3);
    assert_eq!(entry["time"], 11);
    assert_eq!(entry["count"], 3);
    assert_eq!(entry["up"], 20);
    assert_eq!(entry["source"]["kind"], "workload");
}

#[test]
fn reports_a_damaged_archive_without_returning_partial_results_or_file_contents() {
    let good = Archive::new(vec![row(1, 1, "x.example")]);
    let bad = Archive::new(vec![json!({"secret":"private"})]);
    let request = json!({"op":"hosts","files":[good.0,bad.0],"since":0});
    assert_eq!(
        analyze(&request).unwrap_err(),
        "unsupported history archive"
    );
    std::fs::write(&bad.0, b"private").unwrap();
    assert_eq!(
        analyze(&request).unwrap_err(),
        "unsupported history archive"
    );
}

#[test]
fn arrays_cannot_supply_positional_fields_for_records_or_nested_objects() {
    let mut source = row(1, 1, "x.example");
    source["source"] = json!(["workload", null, null, "windows", null, null]);
    let mut matched = row(2, 2, "y.example");
    matched["matched"] = json!(["allow", "ok", null]);
    for edited in [source, matched] {
        let archive = Archive::new(vec![edited]);
        assert!(analyze(&json!({"op":"history","files":[archive.0],"since":0})).is_err());
    }
}
