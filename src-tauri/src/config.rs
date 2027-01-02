/* N76：Git 配置变更流 / 配置服务客户端（config:* / cfgsvc:* / config:prlist）。
   与 Electron scripts/config-service.js 同语义：预览 diff、apply/resolutions/环回滚、rollback、
   push/PR、配置服务 HTTP（不跟随重定向/出站校验）与提案评论转发。 */
use crate::core::{arr_mut_of, arr_of, MutexExt};
use crate::util::{self, as_truthy, normalize_profile};
use crate::{runtime, AppState};
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Manager};

const SUPPORTED_SCHEMA: i64 = 2;
const CFG_SVC_MAX_BYTES: usize = 2 * 1024 * 1024;

/* ---------- git 捕获 ---------- */
pub fn run_git(args: &[&str], cwd: &Path) -> (i32, String, String) {
    match util::command("git").args(args).current_dir(cwd).output() {
        Ok(o) => (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).to_string(), String::from_utf8_lossy(&o.stderr).to_string()),
        Err(e) => (-1, String::new(), e.to_string()),
    }
}
fn run_capture(program: &str, args: &[&str], cwd: &Path) -> String {
    match util::command(program).args(args).current_dir(cwd).output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_string(),
        Err(_) => String::new(),
    }
}
pub fn git_remote_url(app: &AppHandle) -> Option<String> {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    let c = &db.root["settings"]["configRepo"];
    let mut url = c["url"].as_str().unwrap_or("").trim().to_string();
    if url.is_empty() { return None; }
    let token = c["token"].as_str().filter(|s| !s.is_empty()).map(|s| util::resolve_secret(app, s)).unwrap_or_default();
    if !token.is_empty() && url.to_ascii_lowercase().starts_with("https://") {
        url = format!("https://x-access-token:{}@{}", token, &url[8..]);
    }
    Some(url)
}
pub fn git_ensure_remote(app: &AppHandle) -> Result<(String, std::path::PathBuf), String> {
    let url = git_remote_url(app).ok_or("请先填写仓库 URL")?;
    let branch = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let b = db.root["settings"]["configRepo"]["branch"].as_str().unwrap_or("main").trim().to_string();
        if b.is_empty() { "main".into() } else { b }
    };
    let dir = util::git_dir(app);
    let dir_s = dir.to_string_lossy().to_string();
    if !dir.join(".git").exists() {
        let _ = std::fs::remove_dir_all(&dir);
        let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| ".".into());
        let (c, out, err) = run_git(&["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "-b", &branch, &url, &dir_s], Path::new(&home));
        if c != 0 {
            let msg = if err.trim().is_empty() { out } else { err };
            return Err(util::truncate_chars(msg.trim(), 300));
        }
    } else {
        let (c, out, err) = run_git(&["fetch", "origin", &branch], &dir);
        if c != 0 {
            let msg = if err.trim().is_empty() { out } else { err };
            return Err(util::truncate_chars(msg.trim(), 300));
        }
    }
    Ok((branch, dir))
}
fn git_show_file(dir: &Path, branch: &str, file: &str) -> Option<Value> {
    let spec = format!("origin/{}:{}", branch, file);
    let (c, out, _) = run_git(&["show", &spec], dir);
    if c != 0 { return None; }
    serde_json::from_str(&out).ok()
}
fn git_list_templates(dir: &Path, branch: &str) -> Vec<Value> {
    let spec = format!("origin/{}", branch);
    let (c, out, _) = run_git(&["ls-tree", "--name-only", &spec, "templates/"], dir);
    if c != 0 { return Vec::new(); }
    let mut res = Vec::new();
    for f in out.split('\n').map(|s| s.trim()).filter(|x| x.ends_with(".json")) {
        let spec = format!("origin/{}:{}", branch, f);
        let (cc, oo, _) = run_git(&["show", &spec], dir);
        if cc == 0 { if let Ok(v) = serde_json::from_str::<Value>(&oo) { res.push(v); } }
    }
    res
}

/* ---------- 纯函数：校验/告警/摘要/diff/冲突 ---------- */
pub fn validate_remote_services(remotes: &[Value]) -> Vec<Value> {
    let mut issues = Vec::new();
    for (idx, s) in remotes.iter().enumerate() {
        let label = s["name"].as_str().filter(|x| !x.is_empty())
            .or_else(|| s["id"].as_str().filter(|x| !x.is_empty()))
            .map(String::from).unwrap_or_else(|| format!("#{}", idx));
        if !as_truthy(&s["id"]) { issues.push(json!({"service": label, "field": "id", "blocking": true, "msg": "缺少 id（阻塞）"})); }
        if !as_truthy(&s["name"]) { issues.push(json!({"service": label, "field": "name", "blocking": true, "msg": "缺少 name（阻塞）"})); }
        if !as_truthy(&s["path"]) { issues.push(json!({"service": label, "field": "path", "blocking": true, "msg": "缺少 path（阻塞）"})); }
        if let Some(cmds) = s["commands"].as_array() {
            for (ci, c) in cmds.iter().enumerate() {
                if !as_truthy(&c["cmd"]) {
                    issues.push(json!({"service": label, "field": format!("commands[{}]", ci), "blocking": false, "msg": "存在空命令（警告）"}));
                }
            }
        }
        let hp = &s["health"]["port"];
        if as_truthy(hp) {
            let ok = match hp { Value::String(x) => x.chars().all(|c| c.is_ascii_digit()) && !x.is_empty(), Value::Number(n) => n.is_u64() || n.is_i64(), _ => false };
            if !ok { issues.push(json!({"service": label, "field": "health.port", "blocking": false, "msg": "健康端口非数字（警告）"})); }
        }
        if s.get("dependsOn").map(|d| !d.is_null() && !d.is_array()).unwrap_or(false) {
            issues.push(json!({"service": label, "field": "dependsOn", "blocking": false, "msg": "dependsOn 应为数组（警告）"}));
        }
    }
    issues
}
pub fn secret_warnings(app: &AppHandle, remotes: &[Value]) -> Vec<Value> {
    let st = app.state::<AppState>();
    let v = st.vault.lock_rec();
    let unlocked = v.key.is_some();
    let secrets = v.data.get("secrets").cloned().unwrap_or(json!({}));
    drop(v);
    let mut warns = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for s in remotes {
        let sid = s["id"].as_str().unwrap_or("");
        for ev in s["env"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            let val = ev["value"].as_str().unwrap_or("");
            let mut rest = val;
            while let Some(i) = rest.find("${SECRET:") {
                let after = &rest[i + 9..];
                match after.find('}') {
                    Some(j) => {
                        let name = &after[..j];
                        let key = format!("{}:{}", sid, name);
                        if seen.insert(key) {
                            let sname = s["name"].clone();
                            if !unlocked {
                                warns.push(json!({"service": sname, "name": name, "msg": "保险库未解锁，无法校验"}));
                            } else if !secrets.get(name).map(|x| !x.is_null()).unwrap_or(false) {
                                warns.push(json!({"service": sname, "name": name, "msg": "保险库中不存在"}));
                            }
                        }
                        rest = &after[j + 1..];
                    }
                    None => { rest = ""; }
                }
            }
        }
    }
    warns
}
pub fn short(v: &Value) -> String {
    let s = serde_json::to_string(v).unwrap_or_default();
    if s.chars().count() > 60 { format!("{}…", util::truncate_chars(&s, 57)) } else { s }
}
fn get_or_null(v: &Value, k: &str) -> Value { v.get(k).cloned().unwrap_or(Value::Null) }
fn get_or(v: &Value, k: &str, def: Value) -> Value { v.get(k).cloned().unwrap_or(def) }
fn type_of(v: &Value) -> &'static str {
    match v { Value::Null => "null", Value::Bool(_) => "boolean", Value::Number(_) => "number", Value::String(_) => "string", Value::Array(_) => "array", Value::Object(_) => "object" }
}
fn deep_diff(a: &Value, b: &Value, pfx: &str, out: &mut Vec<Value>) {
    if a == b { return; }
    let ta = type_of(a);
    let tb = type_of(b);
    if ta != tb { out.push(json!({"path": pfx, "from": short(a), "to": short(b)})); return; }
    if ta == "object" {
        let mut keys: Vec<String> = Vec::new();
        if let Some(ma) = a.as_object() { for k in ma.keys() { if !keys.contains(k) { keys.push(k.clone()); } } }
        if let Some(mb) = b.as_object() { for k in mb.keys() { if !keys.contains(k) { keys.push(k.clone()); } } }
        keys.sort();
        for k in keys {
            let p = if pfx.is_empty() { k.clone() } else { format!("{}.{}", pfx, k) };
            deep_diff(&get_or_null(a, &k), &get_or_null(b, &k), &p, out);
        }
        return;
    }
    if ta == "array" {
        if a != b { out.push(json!({"path": pfx, "from": short(a), "to": short(b)})); }
        return;
    }
    out.push(json!({"path": pfx, "from": short(a), "to": short(b)}));
}
fn cmd_ids(v: &Value) -> Vec<(String, Value)> {
    v.as_array().map(|a| a.iter().filter_map(|c| c["id"].as_str().map(|id| (id.to_string(), c.clone()))).collect()).unwrap_or_default()
}
pub fn service_diff(local: &Value, remote: &Value, out: &mut Vec<Value>) {
    let lc = cmd_ids(&get_or(local, "commands", json!([])));
    let rc = cmd_ids(&get_or(remote, "commands", json!([])));
    let same_len = lc.len() == rc.len();
    let same_ids = lc.iter().all(|(k, _)| rc.iter().any(|(x, _)| x == k)) && rc.iter().all(|(k, _)| lc.iter().any(|(x, _)| x == k));
    if !same_len || !same_ids {
        let lcmds: Vec<Value> = get_or(local, "commands", json!([])).as_array().map(|a| a.iter().map(|c| get_or_null(c, "cmd")).collect()).unwrap_or_default();
        let rcmds: Vec<Value> = get_or(remote, "commands", json!([])).as_array().map(|a| a.iter().map(|c| get_or_null(c, "cmd")).collect()).unwrap_or_default();
        out.push(json!({"path": "commands", "from": short(&Value::Array(lcmds)), "to": short(&Value::Array(rcmds))}));
    } else {
        for (id, c) in &lc {
            if let Some((_, r)) = rc.iter().find(|(x, _)| x == id) {
                let name = c["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
                deep_diff(c, r, &format!("commands[{}]", name), out);
            }
        }
    }
    for k in ["name", "path", "note", "type", "openUrl", "host"] {
        deep_diff(&get_or_null(local, k), &get_or_null(remote, k), k, out);
    }
    for k in ["tags", "dependsOn", "env"] {
        deep_diff(&get_or(local, k, json!([])), &get_or(remote, k, json!([])), k, out);
    }
    for k in ["health", "autoRestart", "remote"] {
        deep_diff(&get_or(local, k, json!({})), &get_or(remote, k, json!({})), k, out);
    }
}
fn detect_probe(l: &Value, r: &Value, b: &Value, pfx: &str, fields: &mut Vec<String>) {
    if l == r { return; }
    let tl = type_of(l);
    let tr = type_of(r);
    if tl != tr || tl != "object" {
        let l_chg = l != b;
        let r_chg = r != b;
        if l_chg && r_chg { fields.push(pfx.to_string()); }
        return;
    }
    let mut keys: Vec<String> = Vec::new();
    for v in [l, r, b] { if let Some(m) = v.as_object() { for k in m.keys() { if !keys.contains(k) { keys.push(k.clone()); } } } }
    for k in keys {
        let p = if pfx.is_empty() { k.clone() } else { format!("{}.{}", pfx, k) };
        detect_probe(&get_or_null(l, &k), &get_or_null(r, &k), &get_or_null(b, &k), &p, fields);
    }
}
pub fn detect_conflicts(local: &Value, remote: &Value, ext_base: Option<&Value>, config_base: Option<&Value>) -> Option<Value> {
    let rid = remote["id"].as_str().unwrap_or("");
    let mut base = ext_base.and_then(|b| b.get(rid)).cloned();
    if base.is_none() { base = config_base.and_then(|b| b.get(rid)).cloned(); }
    let base = base?;
    let mut fields = Vec::new();
    for k in ["name", "note", "commands", "health", "autoRestart", "tags", "dependsOn", "env", "openUrl", "host", "remote"] {
        detect_probe(&get_or_null(local, k), &get_or_null(remote, k), &get_or_null(&base, k), k, &mut fields);
    }
    if fields.is_empty() { None } else {
        let lv = local["updatedAt"].as_i64().unwrap_or(0);
        let rv = remote["updatedAt"].as_i64().unwrap_or(0);
        Some(json!({"fields": fields, "updatedAt": {"local": lv, "remote": rv}}))
    }
}
fn base_services_map(db: &Value) -> Option<Value> {
    let base = db["configBase"]["services"].as_object()?;
    Some(Value::Object(base.clone()))
}
pub fn build_preview(app: &AppHandle, remote_data: &Value, ext_base: Option<Value>) -> Value {
    let (db_clone, cfg_base) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        (db.root.clone(), base_services_map(&db.root))
    };
    let remotes: Vec<Value> = remote_data["services"].as_array().map(|a| a.iter().filter_map(|s| {
        if !s.is_object() { return None; }
        let mut x = s.clone();
        crate::core::normalize_service(&mut x);
        Some(x)
    }).collect()).unwrap_or_default();
    let rprof: Vec<Value> = remote_data["profiles"].as_array().map(|a| a.iter().map(normalize_profile).collect()).unwrap_or_default();
    let rt: Vec<Value> = remote_data["templates"].as_array().cloned().unwrap_or_default();
    let local_services = db_clone["services"].as_array().cloned().unwrap_or_default();
    let local_profiles = db_clone["profiles"].as_array().cloned().unwrap_or_default();
    let local_templates = db_clone["templates"].as_array().cloned().unwrap_or_default();
    let mut services = Vec::new();
    for r in &remotes {
        let rid = r["id"].as_str().unwrap_or("");
        if let Some(l) = local_services.iter().find(|s| s["id"].as_str() == Some(rid)) {
            let mut fields = Vec::new();
            service_diff(l, r, &mut fields);
            let conflict = detect_conflicts(l, r, ext_base.as_ref(), cfg_base.as_ref()).unwrap_or(Value::Null);
            if !fields.is_empty() {
                services.push(json!({"op": "modify", "id": r["id"], "name": r["name"], "fields": fields, "conflict": conflict}));
            }
        } else {
            services.push(json!({"op": "add", "id": r["id"], "name": r["name"], "fields": []}));
        }
    }
    for l in &local_services {
        let lid = l["id"].as_str().unwrap_or("");
        if !remotes.iter().any(|r| r["id"].as_str() == Some(lid)) {
            services.push(json!({"op": "remove", "id": l["id"], "name": l["name"], "fields": []}));
        }
    }
    let mut profiles = Vec::new();
    for p in &rprof {
        let pid = p["id"].as_str().unwrap_or("");
        if !local_profiles.iter().any(|x| x["id"].as_str() == Some(pid)) {
            profiles.push(json!({"op": "add", "id": p["id"], "name": p["name"]}));
        }
    }
    for p in &local_profiles {
        let pid = p["id"].as_str().unwrap_or("");
        if !rprof.iter().any(|x| x["id"].as_str() == Some(pid)) {
            profiles.push(json!({"op": "remove", "id": p["id"], "name": p["name"]}));
        }
    }
    let mut templates = Vec::new();
    for tp in &rt {
        let name = tp["name"].as_str().unwrap_or("");
        if name.is_empty() { continue; }
        let tid = tp["id"].as_str().unwrap_or(name);
        if !local_templates.iter().any(|x| x["id"].as_str() == Some(tid)) {
            templates.push(json!({"op": "add", "id": tid, "name": name}));
        }
    }
    let sv = remote_data["schemaVersion"].as_i64().unwrap_or(1);
    let schema_note = if sv > SUPPORTED_SCHEMA { json!(format!("配置 schema v{} 高于当前支持 v{}", sv, SUPPORTED_SCHEMA)) }
        else if sv < SUPPORTED_SCHEMA { json!("旧版配置 schema 已迁移") } else { Value::Null };
    let issues = validate_remote_services(&remotes);
    let warnings = secret_warnings(app, &remotes);
    json!({"ok": true, "services": services, "profiles": profiles, "templates": templates,
        "schemaVersion": sv, "schemaNote": schema_note, "issues": issues, "secretWarnings": warnings,
        "remote": {"services": remotes, "profiles": rprof, "templates": rt}})
}

/* ---------- config:* ---------- */
pub fn config_preview(app: &AppHandle) -> Value {
    let (branch, dir) = match git_ensure_remote(app) { Ok(x) => x, Err(e) => return json!({"ok": false, "error": e}) };
    let rs = git_show_file(&dir, &branch, "services.json");
    let rp = git_show_file(&dir, &branch, "profiles.json");
    let rt = git_list_templates(&dir, &branch);
    let schema = git_show_file(&dir, &branch, "lsm-schema.json");
    let services = match &rs {
        Some(v) if v.is_object() && v["services"].is_array() => v["services"].clone(),
        Some(v) if v.is_array() => v.clone(),
        _ => json!([]),
    };
    let profiles = match &rp {
        Some(v) if v.is_array() => v.clone(),
        _ => match &rs { Some(v) if v.is_object() && v["profiles"].is_array() => v["profiles"].clone(), _ => json!([]) },
    };
    let data = json!({"services": services, "profiles": profiles, "templates": rt,
        "schemaVersion": schema.as_ref().and_then(|s| s["version"].as_i64())});
    build_preview(app, &data, None)
}
pub fn snapshot_config_base(root: &mut Value) {
    let services: serde_json::Map<String, Value> = root["services"].as_array().map(|a| a.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect()).unwrap_or_default();
    let profiles: serde_json::Map<String, Value> = root["profiles"].as_array().map(|a| a.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect()).unwrap_or_default();
    root["configBase"] = json!({"ts": runtime::now_ms(), "services": Value::Object(services), "profiles": Value::Object(profiles)});
}
pub fn config_apply_set(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let source = p["source"].as_str().unwrap_or("git").to_string();
    let mut g: Option<(String, std::path::PathBuf)> = None;
    if source != "svc" {
        match git_ensure_remote(app) { Ok(x) => g = Some(x), Err(e) => return json!({"ok": false, "error": e}) }
    }
    let preview = &p["preview"];
    let sel_raw = p.get("selected");
    let has_sel = sel_raw.map(|x| x.is_array()).unwrap_or(false);
    let sel: Vec<String> = sel_raw.and_then(|x| x.as_array()).map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default();
    let rs: Vec<Value> = preview["remote"]["services"].as_array().cloned().unwrap_or_default();
    let rp: Vec<Value> = preview["remote"]["profiles"].as_array().cloned().unwrap_or_default();
    let rt: Vec<Value> = preview["remote"]["templates"].as_array().cloned().unwrap_or_default();
    let blocked: Vec<String> = validate_remote_services(&rs).iter().filter(|x| x["blocking"].as_bool().unwrap_or(false)).filter_map(|x| {
        let sname = x["service"].as_str().unwrap_or("");
        let s = rs.iter().find(|v| v["name"].as_str() == Some(sname) || v["id"].as_str() == Some(sname));
        Some(s.and_then(|v| v["id"].as_str()).unwrap_or(sname).to_string())
    }).collect();
    let now = runtime::now_ms();
    let mut snap = json!({
        "ts": now,
        "services": {"added": [], "modified": {}, "removed": []},
        "profiles": {"added": [], "modified": {}, "removed": []},
        "templates": {"added": []}
    });
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        snap["prevConfigBase"] = if db.root.get("configBase").map(|v| !v.is_null()).unwrap_or(false) { db.root["configBase"].clone() } else { Value::Null };
        snap["prevSchemaVersion"] = if db.root.get("settings").and_then(|s| s.get("configSchemaVersion")).map(|v| !v.is_null()).unwrap_or(false) { db.root["settings"]["configSchemaVersion"].clone() } else { Value::Null };
        snap["appliedAfter"] = json!({"services": {}, "profiles": {}, "templates": {}});
        let has_sel_fn = |kind: &str, id: &str| !has_sel || sel.iter().any(|s| s == &format!("{}:{}", kind, id));
        let changes = preview["services"].as_array().cloned().unwrap_or_default();
        for ch in &changes {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if !has_sel_fn("s", ch_id) { continue; }
            if ch["op"].as_str() == Some("add") && blocked.iter().any(|b| b == ch_id) { continue; }
            match ch["op"].as_str().unwrap_or("") {
                "add" => {
                    if let Some(r0) = rs.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                        let mut r = r0.clone();
                        let rid = r["id"].as_str().unwrap_or("");
                        if !crate::commands::is_valid_service_id(rid) { r["id"] = json!(util::uuid()); }
                        let actual = r["id"].as_str().unwrap_or("").to_string();
                        arr_mut_of(&mut db.root, "services").push(r);
                        snap["services"]["added"].as_array_mut().unwrap().push(json!(actual));
                    }
                }
                "modify" => {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        if let Some(r0) = rs.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                            let old = arr[i].clone();
                            let mut fin = r0.clone();
                            if let Some(res) = p["resolutions"].get(ch_id).and_then(|x| x.as_object()) {
                                for (f, side) in res {
                                    if side.as_str() == Some("local") {
                                        if let Some(v) = util::path_get(&old, f) { util::path_set(&mut fin, f, v); }
                                    }
                                }
                            }
                            arr[i] = fin;
                            snap["services"]["modified"][ch_id] = old;
                        }
                    }
                }
                "remove" => {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        let old = arr.remove(i);
                        snap["services"]["removed"].as_array_mut().unwrap().push(old);
                    }
                }
                _ => {}
            }
        }
        let pchanges = preview["profiles"].as_array().cloned().unwrap_or_default();
        for ch in &pchanges {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if !has_sel_fn("p", ch_id) { continue; }
            if ch["op"].as_str() == Some("add") && blocked.iter().any(|b| b == ch_id) { continue; }
            match ch["op"].as_str().unwrap_or("") {
                "add" => {
                    if let Some(r0) = rp.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                        let r = normalize_profile(r0);
                        let actual = r["id"].as_str().unwrap_or("").to_string();
                        arr_mut_of(&mut db.root, "profiles").push(r);
                        snap["profiles"]["added"].as_array_mut().unwrap().push(json!(actual));
                    }
                }
                "modify" => {
                    let arr = arr_mut_of(&mut db.root, "profiles");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        if let Some(r0) = rp.iter().find(|x| x["id"].as_str() == Some(ch_id)) {
                            let old = arr[i].clone();
                            let mut fin = normalize_profile(r0);
                            if let Some(res) = p["resolutions"].get(ch_id).and_then(|x| x.as_object()) {
                                for (f, side) in res {
                                    if side.as_str() == Some("local") {
                                        if let Some(v) = util::path_get(&old, f) { util::path_set(&mut fin, f, v); }
                                    }
                                }
                            }
                            arr[i] = fin;
                            snap["profiles"]["modified"][ch_id] = old;
                        }
                    }
                }
                "remove" => {
                    let arr = arr_mut_of(&mut db.root, "profiles");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(ch_id)) {
                        let old = arr.remove(i);
                        snap["profiles"]["removed"].as_array_mut().unwrap().push(old);
                    }
                }
                _ => {}
            }
        }
        let tchanges = preview["templates"].as_array().cloned().unwrap_or_default();
        for ch in &tchanges {
            let ch_id = ch["id"].as_str().unwrap_or("");
            if has_sel && !sel.iter().any(|s| s == &format!("t:{}", ch_id)) { continue; }
            if let Some(r0) = rt.iter().find(|x| x["id"].as_str().unwrap_or(x["name"].as_str().unwrap_or("")) == ch_id) {
                let tid_key = r0["id"].as_str().unwrap_or(r0["name"].as_str().unwrap_or(""));
                if !arr_of(&db.root, "templates").iter().any(|x| x["id"].as_str() == Some(tid_key)) {
                    let rid = r0["id"].as_str().unwrap_or("");
                    let tid = if crate::commands::is_valid_service_id(rid) { rid.to_string() } else { util::uuid() };
                    let mut tpl = r0.clone();
                    tpl["id"] = json!(tid.clone());
                    arr_mut_of(&mut db.root, "templates").push(tpl);
                    snap["templates"]["added"].as_array_mut().unwrap().push(json!(tid));   /* [N206/S5] 记录实际入库 tid（对齐 Electron SOL-063），原误记远端 ch_id 致回滚删不掉 */
                }
            }
        }
        let cyc = {
            let svcs = arr_of(&db.root, "services");
            util::services_have_cycle(svcs)
        };
        if cyc {
            for idv in snap["services"]["added"].as_array().cloned().unwrap_or_default() {
                let id = idv.as_str().unwrap_or("");
                arr_mut_of(&mut db.root, "services").retain(|s| s["id"].as_str() != Some(id));
            }
            if let Some(m) = snap["services"]["modified"].as_object() {
                for (id, old) in m {
                    let arr = arr_mut_of(&mut db.root, "services");
                    if let Some(i) = arr.iter().position(|s| s["id"].as_str() == Some(id.as_str())) { arr[i] = old.clone(); }
                }
            }
            for old in snap["services"]["removed"].as_array().cloned().unwrap_or_default() {
                let arr = arr_mut_of(&mut db.root, "services");
                if !arr.iter().any(|s| s["id"] == old["id"]) { arr.push(old); }
            }
            return json!({"ok": false, "error": "依赖关系存在循环，无法保存"});
        }
        for skey in ["services", "profiles", "templates"] {
            let added_ids = snap[skey]["added"].as_array().cloned().unwrap_or_default();
            for idv in added_ids {
                if let Some(id) = idv.as_str() {
                    if let Some(item) = arr_of(&db.root, skey).iter().find(|x| x["id"].as_str() == Some(id)) {
                        snap["appliedAfter"][skey][id] = item.clone();
                    }
                }
            }
            if let Some(m) = snap[skey]["modified"].as_object() {
                let keys: Vec<String> = m.keys().cloned().collect();
                for id in keys {
                    if let Some(item) = arr_of(&db.root, skey).iter().find(|x| x["id"].as_str() == Some(id.as_str())) {
                        snap["appliedAfter"][skey][id.as_str()] = item.clone();
                    }
                }
            }
        }
        let rb = util::data_dir(app).join("config-rollback.json");
        let _ = util::write_bytes_atomic(&rb, snap.to_string().as_bytes());
        db.root["settings"]["configSchemaVersion"] = json!(SUPPORTED_SCHEMA);
        snapshot_config_base(&mut db.root);
        util::audit_root(&mut db.root, "config.apply", &format!("svc={}",
            snap["services"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["removed"].as_array().map(|a| a.len()).unwrap_or(0)));
        let dir = util::data_dir(app);
        st.persist_db(db, &dir);
    }
    if let Some((branch, dir)) = g {
        let _ = run_git(&["reset", "--hard", &format!("origin/{}", branch)], &dir);
    }
    json!({"ok": true, "counts": {
        "services": snap["services"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["services"]["removed"].as_array().map(|a| a.len()).unwrap_or(0),
        "profiles": snap["profiles"]["added"].as_array().map(|a| a.len()).unwrap_or(0)
            + snap["profiles"]["modified"].as_object().map(|a| a.len()).unwrap_or(0)
            + snap["profiles"]["removed"].as_array().map(|a| a.len()).unwrap_or(0),
        "templates": snap["templates"]["added"].as_array().map(|a| a.len()).unwrap_or(0)},
        "skipped": blocked})
}
fn js_id_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            if x.is_null() || y.is_null() { return x.is_null() && y.is_null(); }
            if x.is_number() && y.is_number() { return x.as_f64() == y.as_f64(); }
            x == y
        }
        _ => false,
    }
}

fn json_js_deep_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|(u, v)| json_js_deep_eq(u, v)),
        (Value::Object(x), Value::Object(y)) => {
            if x.len() != y.len() { return false; }
            for (k, v) in x {
                match y.get(k) { Some(w) if json_js_deep_eq(v, w) => {}, _ => return false }
            }
            true
        }
        _ => false,
    }
}

pub fn config_rollback_conflicts(root: &Value, snap: &Value) -> Vec<String> {
    let mut conflicts = Vec::new();
    for skey in ["services", "profiles", "templates"] {
        let mod_map: serde_json::Map<String, Value> = snap.get(skey).and_then(|s| s.get("modified")).and_then(|m| m.as_object()).cloned().unwrap_or_default();
        let after_map: serde_json::Map<String, Value> = snap.get("appliedAfter").and_then(|a| a.get(skey)).and_then(|m| m.as_object()).cloned().unwrap_or_default();
        let cur_arr: Vec<Value> = root.get(skey).and_then(|a| a.as_array()).cloned().unwrap_or_default();
        for (id, _) in &mod_map {
            let same = match (after_map.get(id), cur_arr.iter().find(|x| x.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))) {
                (Some(e), Some(c)) => json_js_deep_eq(e, c),
                _ => false,
            };
            if !same { conflicts.push(format!("{}:{}", skey, id)); }
        }
        let added = snap.get(skey).and_then(|s| s.get("added")).and_then(|a| a.as_array()).cloned().unwrap_or_default();
        for idv in added {
            if let Some(id) = idv.as_str() {
                if mod_map.get(id).is_some() { continue; }
                if let Some(exp) = after_map.get(id) {
                    let same = cur_arr.iter().find(|x| x.get("id").and_then(|v| v.as_str()) == Some(id)).map(|c| json_js_deep_eq(c, exp)).unwrap_or(false);
                    if !same { conflicts.push(format!("{}:{}", skey, id)); }
                }
            }
        }
    }
    conflicts
}

fn rollback_bucket_apply(root: &mut Value, skey: &str, bucket: &Value) {
    let added_ids: Vec<String> = bucket.get("added").and_then(|a| a.as_array()).cloned().unwrap_or_default()
        .iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
    arr_mut_of(root, skey).retain(|s| !added_ids.iter().any(|aid| s.get("id").and_then(|v| v.as_str()) == Some(aid.as_str())));
    if let Some(m) = bucket.get("modified").and_then(|v| v.as_object()) {
        for (id, old) in m {
            let arr = arr_mut_of(root, skey);
            if let Some(i) = arr.iter().position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id.as_str())) { arr[i] = old.clone(); }
        }
    }
    for old in bucket.get("removed").and_then(|a| a.as_array()).cloned().unwrap_or_default() {
        let arr = arr_mut_of(root, skey);
        if !arr.iter().any(|s| js_id_eq(s.get("id"), old.get("id"))) { arr.push(old); }
    }
}

pub fn apply_config_rollback_to_root(root: &mut Value, snap: &Value, force: bool) -> Value {
    if !force && snap.get("appliedAfter").map(|a| a.is_object()).unwrap_or(false) {
        let conflicts = config_rollback_conflicts(root, snap);
        if !conflicts.is_empty() {
            return json!({"ok": false, "needsConfirm": true, "conflicts": conflicts});
        }
    }
    for skey in ["services", "profiles"] {
        if let Some(b) = snap.get(skey) { rollback_bucket_apply(root, skey, b); }
    }
    if let Some(tadded) = snap.get("templates").and_then(|t| t.get("added")).and_then(|a| a.as_array()).cloned() {
        let ids: Vec<String> = tadded.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
        arr_mut_of(root, "templates").retain(|x| !ids.iter().any(|aid| x.get("id").and_then(|v| v.as_str()) == Some(aid.as_str())));
    }
    if let Some(obj) = snap.as_object() {
        if let Some(pb) = obj.get("prevConfigBase") { root["configBase"] = pb.clone(); }
    }
    let prev_schema = snap.get("prevSchemaVersion");
    if prev_schema.map(|v| !v.is_null()).unwrap_or(false) {
        root["settings"]["configSchemaVersion"] = prev_schema.unwrap().clone();
    } else if let Some(s) = root.get_mut("settings").and_then(|v| v.as_object_mut()) {
        s.remove("configSchemaVersion");
    }
    json!({"ok": true})
}

pub fn config_rollback(app: &AppHandle, force: bool) -> Value {
    let rb = util::data_dir(app).join("config-rollback.json");
    let snap: Value = match std::fs::read_to_string(&rb).ok().and_then(|s| serde_json::from_str(&s).ok()) {
        Some(v) => v, None => return json!({"ok": false, "error": "没有可回滚的变更记录"}),
    };
    let st = app.state::<AppState>();
    let mut db = st.db.lock_rec();
    let res = apply_config_rollback_to_root(&mut db.root, &snap, force);
    if res.get("ok").and_then(|v| v.as_bool()) != Some(true) { return res; }
    util::audit_root(&mut db.root, "config.rollback", "");
    let dir = util::data_dir(app);
    st.persist_db(db, &dir);
    let _ = std::fs::remove_file(&rb);
    res
}
fn build_push_summary(old_list: &[Value], new_list: &[Value], profiles: &[Value], templates: &[Value]) -> String {
    let old_ids: Vec<&str> = old_list.iter().filter_map(|s| s["id"].as_str()).collect();
    let new_ids: Vec<&str> = new_list.iter().filter_map(|s| s["id"].as_str()).collect();
    let add: Vec<&str> = new_ids.iter().copied().filter(|x| !old_ids.contains(x)).collect();
    let rem: Vec<&str> = old_ids.iter().copied().filter(|x| !new_ids.contains(x)).collect();
    let modn = new_list.iter().filter(|s| s["id"].as_str().map(|x| old_ids.contains(&x)).unwrap_or(false)).count();
    let add_names: String = util::truncate_chars(&add.iter().map(|id| new_list.iter().find(|s| s["id"].as_str() == Some(*id)).and_then(|s| s["name"].as_str()).unwrap_or("").to_string()).collect::<Vec<_>>().join("、"), 200);
    let rem_names: String = util::truncate_chars(&rem.iter().map(|id| old_list.iter().find(|s| s["id"].as_str() == Some(*id)).and_then(|s| s["name"].as_str()).unwrap_or("").to_string()).collect::<Vec<_>>().join("、"), 200);
    format!("# LSM 配置同步 {}\n| 类型 | 数量 |\n|---|---|\n| 服务总数 | {} |\n| 新增 | {}{} |\n| 删除 | {}{} |\n| 可能修改 | {} |\n| 方案 | {} |\n| 模板 | {} |\n> 由 OpsDeck 生成；推送内容不含密钥/令牌。\n",
        util::iso_now(), new_list.len(),
        add.len(), if add.is_empty() { String::new() } else { format!("：{}", add_names) },
        rem.len(), if rem.is_empty() { String::new() } else { format!("：{}", rem_names) },
        modn, profiles.len(), templates.len())
}
pub fn config_push(app: &AppHandle, want_pr: bool) -> Value {
    let url = match git_remote_url(app) { Some(u) => u, None => return json!({"ok": false, "error": "请先填写仓库 URL"}) };
    let (branch, raw_url, templates) = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let branch = db.root["settings"]["configRepo"]["branch"].as_str().unwrap_or("main").trim().to_string();
        let raw_url = db.root["settings"]["configRepo"]["url"].as_str().unwrap_or("").trim().to_string();
        let templates = db.root["templates"].as_array().cloned().unwrap_or_default();
        (if branch.is_empty() { "main".into() } else { branch }, raw_url, templates)
    };
    let masked = util::masked_root(app);
    let _ = url;
    let dir = util::git_dir(app);
    if !dir.join(".git").exists() { return json!({"ok": false, "error": "请先拉取一次以初始化本地仓库"}); }
    let tpl_dir = dir.join("templates");
    let _ = std::fs::create_dir_all(&tpl_dir);
    let old_services: Option<Value> = std::fs::read_to_string(dir.join("services.json")).ok().and_then(|s| serde_json::from_str(&s).ok());
    let body = json!({"services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"]});
    let _ = std::fs::write(dir.join("services.json"), serde_json::to_string_pretty(&body).unwrap_or_default());
    let _ = std::fs::write(dir.join("profiles.json"), serde_json::to_string_pretty(&masked["profiles"]).unwrap_or_default());
    let _ = std::fs::write(dir.join("lsm-schema.json"), serde_json::to_string_pretty(&json!({"version": SUPPORTED_SCHEMA})).unwrap_or_default());
    if let Ok(rd) = std::fs::read_dir(&tpl_dir) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().ends_with(".json") { let _ = std::fs::remove_file(e.path()); }
        }
    }
    for tp in &templates {
        let tid = tp["id"].as_str().filter(|x| crate::commands::is_valid_service_id(x)).map(String::from).unwrap_or_else(util::uuid);
        let _ = std::fs::write(tpl_dir.join(format!("tpl-{}.json", tid)), serde_json::to_string_pretty(tp).unwrap_or_default());
    }
    let old_list = old_services.as_ref().and_then(|v| v["services"].as_array()).cloned().unwrap_or_default();
    let new_list = masked["services"].as_array().cloned().unwrap_or_default();
    let profiles = masked["profiles"].as_array().cloned().unwrap_or_default();
    let summary = build_push_summary(&old_list, &new_list, &profiles, &templates);
    let _ = std::fs::write(dir.join("lsm-change-summary.md"), &summary);
    let dir_s = dir.to_string_lossy().to_string();
    let _ = run_git(&["config", "protocol.ext.allow", "never"], &dir);
    let (c, out, err) = run_git(&["add", "-A"], &dir);
    if c != 0 { return json!({"ok": false, "error": format!("同步失败：{}", util::truncate_chars(err.trim(), 300))}); }
    let iso = util::iso_now();
    let (c, out, err) = run_git(&["commit", "-m", &format!("LSM config sync {}", iso)], &dir);
    let combined = format!("{}{}", out, err);
    let nothing = combined.to_ascii_lowercase().contains("nothing to commit") || combined.to_ascii_lowercase().contains("no changes added");
    if c != 0 && !nothing {
        let msg = if err.trim().is_empty() { util::truncate_chars(out.trim(), 300) } else { util::truncate_chars(err.trim(), 300) };
        return json!({"ok": false, "error": format!("同步失败：{}", msg)});
    }
    if nothing { return json!({"ok": true, "upToDate": true}); }
    let push_branch = if want_pr {
        let compact: String = iso.chars().filter(|c| !matches!(c, '-' | ':' | 'T') && c.is_ascii_digit()).take(12).collect();
        format!("lsm-sync-{}", compact)
    } else { branch.clone() };
    let (c, out, err) = run_git(&["push", "origin", &format!("HEAD:{}", push_branch)], &dir);
    if c != 0 {
        let msg = if err.trim().is_empty() { util::truncate_chars(out.trim(), 300) } else { util::truncate_chars(err.trim(), 300) };
        return json!({"ok": false, "error": format!("同步失败：{}", msg)});
    }
    let mut pr_url = Value::Null;
    if want_pr {
        if let Some(_gh) = util::which("gh") {
            let title = format!("LSM config sync {}", util::truncate_chars(&iso, 16));
            let body_file = dir.join("lsm-change-summary.md").to_string_lossy().to_string();
            let gr = run_capture("gh", &["pr", "create", "--title", &title, "--body-file", &body_file, "--base", &branch, "--head", &push_branch], dir.as_path());
            if let Some(m) = find_pull_url(&gr) { pr_url = json!(m); }
        }
        if pr_url.is_null() {
            if let Some((owner, repo)) = parse_github_repo(&raw_url) {
                pr_url = json!(format!("https://github.com/{}/{}/compare/{}...{}", owner, repo, branch, push_branch));
            }
        }
    }
    {
        let st = app.state::<AppState>();
        let mut db = st.db.lock_rec();
        snapshot_config_base(&mut db.root);
        util::audit_root(&mut db.root, "config.push", &format!("{}{}", push_branch, if want_pr { " +PR" } else { "" }));
        let d = util::data_dir(app);
        st.persist_db(db, &d);
    }
    json!({"ok": true, "prUrl": pr_url, "branch": push_branch})
}
fn find_pull_url(s: &str) -> Option<String> {
    let i = s.find("https://")?;
    let rest = &s[i..];
    let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
    let url = &rest[..end];
    if let Some(p) = url.find("/pull/") {
        let tail = &url[p + 6..];
        let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() { return Some(url[..p + 6 + digits.len()].to_string()); }
    }
    None
}
fn parse_github_repo(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("https://")?;
    let slash = rest.find('/')?;
    let host = &rest[..slash];
    if host.contains('@') { /* 带 token 的 URL 已脱敏为主机前 userinfo，这里只处理无凭据 */ }
    let path = rest[slash + 1..].trim_end_matches('/');
    let mut parts = path.split('/');
    let owner = parts.next()?.to_string();
    let repo = parts.next()?.trim_end_matches(".git").to_string();
    if owner.is_empty() || repo.is_empty() { return None; }
    Some((owner, repo))
}
pub fn config_pr_list(app: &AppHandle) -> Value {
    let dir = util::git_dir(app);
    if !dir.join(".git").exists() { return json!({"ok": false, "error": "请先拉取一次以初始化本地仓库"}); }
    if util::which("gh").is_none() { return json!({"ok": false, "gh": false}); }
    let out = run_capture("gh", &["pr", "list", "--json", "number,title,url", "--state", "open", "--limit", "20"], &dir);
    match serde_json::from_str::<Value>(out.trim()) {
        Ok(v) => json!({"ok": true, "prs": v}),
        Err(_) => json!({"ok": false, "error": "gh parse"}),
    }
}

/* ---------- cfgsvc:* ---------- */
fn cfg_svc_base(app: &AppHandle) -> String {
    let st = app.state::<AppState>();
    let db = st.db.lock_rec();
    db.root["settings"]["configService"]["url"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string()
}
fn cfg_svc_available(app: &AppHandle) -> Option<String> {
    let base = cfg_svc_base(app);
    if base.is_empty() || !util::outbound_ok(app, &base) { return None; }
    Some(base)
}
fn cfg_svc_fetch(app: &AppHandle, pathname: &str, method: &str, extra_headers: &[(String, String)], body: Option<&str>, timeout_s: u64) -> Result<(u16, Value, String), String> {
    let base = cfg_svc_available(app).ok_or_else(|| "请先填写服务地址".to_string())?;
    let token = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        let raw = db.root["settings"]["configService"]["token"].as_str().unwrap_or("").to_string();
        util::resolve_secret(app, &raw)
    };
    let mut headers = vec![util::header_pair("Accept", "application/json")];
    if !token.is_empty() { headers.push(util::header_pair("Authorization", &format!("Bearer {}", token))); }
    for (k, v) in extra_headers { headers.push(util::header_pair(k, v)); }
    let (status, buf) = util::curl_http_safe(app, method, &format!("{}{}", base, pathname), &headers, body, timeout_s, CFG_SVC_MAX_BYTES, false)?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok((status, parsed, text))
}
fn ok_status(s: u16) -> bool { (200..300).contains(&s) }
pub fn cfgsvc_test(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/me", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "user": j["user"], "role": j["role"]}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
fn preview_at_config(app: &AppHandle, at: Option<&str>) -> Result<Value, String> {
    let path = match at { Some(ts) => format!("/api/config?at={}", util::url_encode(ts)), None => "/api/config".to_string() };
    let (s, j, _) = cfg_svc_fetch(app, &path, "GET", &[], None, 10)?;
    if !ok_status(s) { return Ok(json!({"ok": false, "error": format!("HTTP {}", s)})); }
    if !as_truthy(&j["config"]) { return Ok(json!({"ok": false, "error": "缺少 path（阻塞）"})); }
    let mut ext_base = None;
    if let Ok((bs, bj, _)) = cfg_svc_fetch(app, "/api/base", "GET", &[], None, 6) {
        if ok_status(bs) && as_truthy(&bj["base"]) {
            if let Some(arr) = bj["base"]["services"].as_array() {
                let m: serde_json::Map<String, Value> = arr.iter().filter_map(|s| s["id"].as_str().map(|id| (id.to_string(), s.clone()))).collect();
                ext_base = Some(Value::Object(m));
            }
        }
    }
    let mut out = build_preview(app, &j["config"], ext_base);
    out["source"] = json!("svc");
    Ok(out)
}
pub fn cfgsvc_preview(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    preview_at_config(app, None).unwrap_or_else(|e| json!({"ok": false, "error": e}))
}
pub fn cfgsvc_pull_at(app: &AppHandle, ts: Value) -> Value {
    if cfg_svc_available(app).is_none() || !as_truthy(&ts) { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let ts_s = match &ts { Value::String(s) => s.clone(), Value::Number(n) => n.to_string(), _ => ts.to_string() };
    preview_at_config(app, Some(&ts_s)).unwrap_or_else(|e| json!({"ok": false, "error": e}))
}
pub fn cfgsvc_push(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let masked = util::masked_root(app);
    let body = json!({"schemaVersion": SUPPORTED_SCHEMA, "services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"], "templates": masked["templates"]}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, "/api/config", "PUT", &headers, Some(&body), 15) {
        Ok((s, _, _)) if ok_status(s) => {
            let n = masked["services"].as_array().map(|a| a.len()).unwrap_or(0);
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            snapshot_config_base(&mut db.root);
            util::audit_root(&mut db.root, "cfgsvc.push", &format!("services={}", n));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_propose(app: &AppHandle, p_raw: Value) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let pt = util::sanitize_value(&p_raw);
    let tags: Vec<String> = match &pt["tags"] {
        Value::Array(a) => a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        v => v.as_str().unwrap_or("").split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
    };
    let tags: Vec<String> = tags.into_iter().take(5).collect();
    let masked = util::masked_root(app);
    let mut body = json!({"schemaVersion": SUPPORTED_SCHEMA, "services": masked["services"], "terminals": masked["terminals"], "profiles": masked["profiles"], "templates": masked["templates"]});
    if !tags.is_empty() { body["tags"] = json!(tags); }
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, "/api/proposal", "POST", &headers, Some(&body.to_string()), 15) {
        Ok((s, j, _)) if ok_status(s) => {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            util::audit_root(&mut db.root, "cfgsvc.propose", &format!("#{}", j["id"].as_str().map(String::from).unwrap_or_else(|| j["id"].to_string())));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true, "id": j["id"]})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_proposals(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/proposals", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "proposals": j["proposals"].as_array().cloned().unwrap_or_default()}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_decide(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().map(String::from).unwrap_or_else(|| p["id"].to_string());
    let approve = as_truthy(&p["approve"]);
    let path = format!("/api/proposals/{}/{}", util::url_encode(&id), if approve { "approve" } else { "reject" });
    match cfg_svc_fetch(app, &path, "POST", &[], None, 10) {
        Ok((s, _, _)) if ok_status(s) => {
            let st = app.state::<AppState>();
            let mut db = st.db.lock_rec();
            util::audit_root(&mut db.root, "cfgsvc.decide", &format!("#{} {}", id, if approve { "approve" } else { "reject" }));
            let dir = util::data_dir(app);
            st.persist_db(db, &dir);
            json!({"ok": true})
        }
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_history(app: &AppHandle) -> Value {
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, "/api/history", "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "history": j["history"].as_array().cloned().unwrap_or_default()}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_proposal_detail(app: &AppHandle, p_raw: Value) -> Value {
    let id = util::sanitize_value(&p_raw)["id"].as_str().unwrap_or("").to_string();
    if cfg_svc_available(app).is_none() || id.is_empty() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    match cfg_svc_fetch(app, &format!("/api/proposals/{}", util::url_encode(&id)), "GET", &[], None, 8) {
        Ok((s, j, _)) if ok_status(s) => json!({"ok": true, "proposal": j}),
        Ok((s, _, _)) => json!({"ok": false, "error": format!("HTTP {}", s)}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let id = p["id"].as_str().unwrap_or("").to_string();
    if cfg_svc_available(app).is_none() || id.is_empty() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let reply_to = match &p["replyTo"] { Value::Null => Value::Null, Value::Number(n) => json!(n), Value::String(s) => s.parse::<f64>().map(|f| if f.fract() == 0.0 { json!(f as i64) } else { json!(f) }).unwrap_or(Value::Null), _ => Value::Null };
    let body = json!({"text": util::truncate_chars(p["text"].as_str().unwrap_or(""), 500), "replyTo": reply_to}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment", util::url_encode(&id)), "POST", &headers, Some(&body), 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment_edit(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().unwrap_or("").to_string();
    let idx = p["idx"].as_f64().map(|f| f.trunc() as i64).unwrap_or(0);
    let body = json!({"text": util::truncate_chars(p["text"].as_str().unwrap_or(""), 500)}).to_string();
    let headers = [util::header_pair("Content-Type", "application/json")];
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment/{}/edit", util::url_encode(&id), idx), "POST", &headers, Some(&body), 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn cfgsvc_comment_delete(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    if cfg_svc_available(app).is_none() { return json!({"ok": false, "error": "请先填写服务地址"}); }
    let id = p["id"].as_str().unwrap_or("").to_string();
    let idx = p["idx"].as_f64().map(|f| f.trunc() as i64).unwrap_or(0);
    match cfg_svc_fetch(app, &format!("/api/proposals/{}/comment/{}", util::url_encode(&id), idx), "DELETE", &[], None, 8) {
        Ok((_, j, _)) => j,
        Err(e) => json!({"ok": false, "error": e}),
    }
}
pub fn market_owners_save(app: &AppHandle, p_raw: Value) -> Value {
    let p = util::sanitize_value(&p_raw);
    let mk = util::market_origins(app);
    let base = match mk.first() { Some(b) => b.clone(), None => return json!({"ok": false, "error": "请先在设置中填写市场地址"}) };
    let token = {
        let st = app.state::<AppState>();
        let db = st.db.lock_rec();
        util::resolve_secret(app, db.root["settings"]["market"]["token"].as_str().unwrap_or(""))
    };
    let mut headers = vec![util::header_pair("Content-Type", "application/json")];
    if !token.is_empty() { headers.push(util::header_pair("Authorization", &format!("Bearer {}", token))); }
    let add: Vec<Value> = p["add"].as_array().map(|a| a.iter().map(|x| json!(x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))).collect()).unwrap_or_default();
    let remove: Vec<Value> = p["remove"].as_array().map(|a| a.iter().map(|x| json!(x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))).collect()).unwrap_or_default();
    let body = json!({"namespace": p["namespace"].as_str().unwrap_or(""), "add": add, "remove": remove, "quota": if p["quota"].is_null() { Value::Null } else { p["quota"].clone() }}).to_string();
    match util::curl_http_safe(app, "POST", &format!("{}/owners", base), &headers, Some(&body), 8, 1024 * 1024, true) {
        Ok((_, buf)) => serde_json::from_slice::<Value>(&buf).unwrap_or_else(|_| json!({"ok": false, "error": "响应解析失败"})),
        Err(e) => json!({"ok": false, "error": e}),
    }
}



#[cfg(test)]
mod n206_rollback_tests {
    use super::*;

    fn sample_root_and_snap() -> (Value, Value) {
        let root = json!({
            "services": [
                {"id": "s1", "name": "locally-edited-name"},
                {"id": "new1", "name": "new-added-after"}
            ],
            "profiles": [{"id": "p1", "name": "applied-p1"}, {"id": "p2", "name": "added-p2"}],
            "templates": [{"id": "t1", "name": "tpl-after"}],
            "configBase": {"cur": true},
            "settings": {"configSchemaVersion": 2}
        });
        let snap = json!({
            "ts": 1,
            "services": {
                "added": ["new1"],
                "modified": {"s1": {"id": "s1", "name": "old-name"}},
                "removed": [{"id": "r1", "name": "removed-one"}]
            },
            "profiles": {
                "added": ["p2"],
                "modified": {"p1": {"id": "p1", "name": "old-p"}},
                "removed": []
            },
            "templates": {"added": ["t1"]},
            "prevConfigBase": {"base": "prev"},
            "prevSchemaVersion": 1,
            "appliedAfter": {
                "services": {
                    "s1": {"id": "s1", "name": "applied-name"},
                    "new1": {"id": "new1", "name": "new-added-after"}
                },
                "profiles": {"p1": {"id": "p1", "name": "applied-p1"}, "p2": {"id": "p2", "name": "added-p2"}},
                "templates": {"t1": {"id": "t1", "name": "tpl-after"}}
            }
        });
        (root, snap)
    }

    #[test]
    fn rollback_guard_blocks_locally_modified_after_apply_without_force() {
        let (mut root, snap) = sample_root_and_snap();
        let before = root.clone();
        let r = apply_config_rollback_to_root(&mut root, &snap, false);
        assert_eq!(r["ok"], json!(false));
        assert_eq!(r["needsConfirm"], json!(true));
        assert!(r["conflicts"].as_array().unwrap().iter().any(|c| c == "services:s1"));
        assert_eq!(root, before, "冲突拒绝时数据库内容零改动");
    }

    #[test]
    fn rollback_force_true_applies_and_restores_config_base_and_schema() {
        let (mut root, snap) = sample_root_and_snap();
        let r = apply_config_rollback_to_root(&mut root, &snap, true);
        assert_eq!(r["ok"], json!(true));
        let svcs = root["services"].as_array().unwrap();
        assert!(svcs.iter().any(|s| s["id"] == "s1" && s["name"] == "old-name"));
        assert!(!svcs.iter().any(|s| s["id"] == "new1"));
        assert!(svcs.iter().any(|s| s["id"] == "r1"));
        let tpls = root["templates"].as_array().unwrap();
        assert!(!tpls.iter().any(|t| t["id"] == "t1"));
        assert_eq!(root["configBase"], json!({"base": "prev"}));
        assert_eq!(root["settings"]["configSchemaVersion"], json!(1));
    }

    #[test]
    fn rollback_added_item_locally_edited_conflicts_without_force() {
        let (mut root, snap) = sample_root_and_snap();
        for s in root["services"].as_array_mut().unwrap() {
            if s["id"] == "new1" { s["name"] = json!("user-renamed-added"); }
        }
        let r = apply_config_rollback_to_root(&mut root, &snap, false);
        assert_eq!(r["ok"], json!(false));
        assert!(r["conflicts"].as_array().unwrap().iter().any(|c| c == "services:new1"));
        let rf = apply_config_rollback_to_root(&mut root, &snap, true);
        assert_eq!(rf["ok"], json!(true));
        assert!(!root["services"].as_array().unwrap().iter().any(|s| s["id"] == "new1"));
    }

    #[test]
    fn rollback_clean_unmodified_state_passes_without_force_and_clears_missing_schema() {
        let (mut root, mut snap) = sample_root_and_snap();
        for s in root["services"].as_array_mut().unwrap() {
            if s["id"] == "s1" { s["name"] = json!("applied-name"); }
        }
        snap["prevSchemaVersion"] = Value::Null;
        let r = apply_config_rollback_to_root(&mut root, &snap, false);
        assert_eq!(r["ok"], json!(true), "应用后未本地改动的项在无 force 下也应正常回滚：{}", r);
        assert!(root["settings"].get("configSchemaVersion").is_none(), "prevSchemaVersion 为 null 时删除 configSchemaVersion 与 Electron 对齐");
        assert!(root["services"].as_array().unwrap().iter().any(|s| s["id"] == "r1"));
    }

    #[test]
    fn rollback_removed_dedup_matches_js_strict_id_equality() {
        // Case A: 无 id 已存在项 + removed 无 id -> JS undefined===undefined 不 push，长度保持 1
        let mut root_a = json!({
            "services": [{"name": "existing-no-id"}], "profiles": [], "templates": [], "settings": {}
        });
        let snap_a = json!({
            "services": {"added": [], "modified": {}, "removed": [{"name": "no-id-item"}]},
            "profiles": {"added": [], "modified": {}, "removed": []},
            "templates": {"added": []}
        });
        let ra = apply_config_rollback_to_root(&mut root_a, &snap_a, true);
        assert_eq!(ra["ok"], json!(true));
        assert_eq!(root_a["services"].as_array().unwrap().len(), 1, "无 id 元素按 JS s.id===old.id 语义不重复 push");

        // Case B: 数值 id=5 已存在 + removed id=5 -> 不重复
        let mut root_b = json!({
            "services": [{"id": 5, "name": "existing-five"}], "profiles": [], "templates": [], "settings": {}
        });
        let snap_b = json!({
            "services": {"added": [], "modified": {}, "removed": [{"id": 5, "name": "other-five"}]},
            "profiles": {"added": [], "modified": {}, "removed": []},
            "templates": {"added": []}
        });
        apply_config_rollback_to_root(&mut root_b, &snap_b, true);
        assert_eq!(root_b["services"].as_array().unwrap().len(), 1, "数值 id=5 按 JS 严格相等去重");

        // Case C: 显式 null id 与缺键 id 不同（JS null===undefined 为 false）-> push
        let mut root_c = json!({
            "services": [{"name": "missing-key"}], "profiles": [], "templates": [], "settings": {}
        });
        let snap_c = json!({
            "services": {"added": [], "modified": {}, "removed": [{"id": null, "name": "null-id"}]},
            "profiles": {"added": [], "modified": {}, "removed": []},
            "templates": {"added": []}
        });
        apply_config_rollback_to_root(&mut root_c, &snap_c, true);
        assert_eq!(root_c["services"].as_array().unwrap().len(), 2, "JS null !== undefined 语义区分显式 null 与缺键");
    }

    #[test]
    fn rollback_deep_equal_treats_json_int_and_float_numbers_equal_like_js() {
        let mut root = json!({
            "services": [{"id": "s1", "weight": 1, "arr": [1, 2]}], "profiles": [], "templates": [], "settings": {}
        });
        let snap = json!({
            "services": {"added": [], "modified": {"s1": {"id": "s1", "weight": 9, "arr": [9]}}, "removed": []},
            "profiles": {"added": [], "modified": {}, "removed": []},
            "templates": {"added": []},
            "prevConfigBase": null,
            "prevSchemaVersion": null,
            "appliedAfter": {"services": {"s1": {"id": "s1", "weight": 1.0, "arr": [1.0, 2.0]}}, "profiles": {}, "templates": {}}
        });
        let r = apply_config_rollback_to_root(&mut root, &snap, false);
        assert_eq!(r["ok"], json!(true), "JS 中 1 与 1.0 同为 number，isDeepStrictEqual 相等不应误报冲突：{}", r);
    }
}

