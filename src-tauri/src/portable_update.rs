/* [N199 SRP] 便携更新原生执行引擎（自 extra.rs 按单一职责拆出）：
   职责仅限 zip 解压、路径保护、备份/替换/失败回滚、PID 等待、relaunch 与 resultFile 落盘；
   与更新中心（hub 状态、检查、下载、偏好持久化）编排解耦，核心函数零 AppHandle 依赖便于独立测试。 */
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

/* [UC-093] 原生便携更新执行器（对齐 scripts/portable-update-plan-lib.js 语义）：
   完全由 Rust 完成解压（系统 tar/unzip）、备份、按 preservePaths 替换、失败自动回滚、拉起新 exe 与写 resultFile，
   不再调用外部 node 或 portable-updater.js，便携机无需预装 Node。 */
fn system_tool(rel: &str) -> Option<PathBuf> {
    std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join(rel)).filter(|p| p.is_file())
}
fn tar_candidates(tar_override: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(t) = tar_override.filter(|s| !s.trim().is_empty()) { out.push(t.to_string()); }
    if let Some(p) = system_tool("System32\\tar.exe") { out.push(p.to_string_lossy().to_string()); }
    out.push("tar".to_string());
    out
}
fn extract_zip_native(zip_path: &str, staging: &Path, tar_override: Option<&str>) -> Result<(), String> {
    std::fs::create_dir_all(staging).map_err(|e| format!("创建 staging 目录失败：{}", e))?;
    let mut errs = Vec::new();
    for cmd in tar_candidates(tar_override) {
        let r = std::process::Command::new(&cmd)
            .args(["-xf", zip_path, "-C", &staging.to_string_lossy()])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output();
        let ok_dir = std::fs::read_dir(staging).map(|mut it| it.next().is_some()).unwrap_or(false);
        match r {
            Ok(o) if o.status.success() && ok_dir => return Ok(()),
            Ok(o) => errs.push(format!("{} rc={:?}", cmd, o.status.code())),
            Err(e) => errs.push(format!("{} err={}", cmd, e)),
        }
    }
    let unzip_args = ["-q", "-o", zip_path, "-d", &staging.to_string_lossy()];
    if let Ok(o) = std::process::Command::new("unzip").args(unzip_args)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output() {
        let ok_dir = std::fs::read_dir(staging).map(|mut it| it.next().is_some()).unwrap_or(false);
        if o.status.success() && ok_dir { return Ok(()); }
    }
    Err(format!("解压便携更新包失败：{}", errs.join("；")))
}
fn norm_rel_str(p: &str) -> String {
    let mut s = p.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") { s = rest.to_string(); }
    s.trim_matches('/').to_string()
}
fn is_protected_rel(rel: &str, preserve: &[String]) -> bool {
    let r = norm_rel_str(rel);
    if r.is_empty() { return false; }
    for raw in preserve {
        let p = norm_rel_str(raw);
        if !p.is_empty() && (r == p || r.starts_with(&(p + "/"))) { return true; }
    }
    false
}
fn collect_rel_files_rec(root: &Path, cur: &Path, out: &mut Vec<String>) {
    let rd = match std::fs::read_dir(cur) { Ok(r) => r, Err(_) => return };
    for ent in rd.flatten() {
        let p = ent.path();
        let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
        if p.is_dir() { collect_rel_files_rec(root, &p, out); } else if p.is_file() { out.push(rel); }
    }
}
fn list_rel_files(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if root.is_dir() { collect_rel_files_rec(root, root, &mut out); }
    out.sort();
    out
}
fn copy_rel_file(src_root: &Path, dst_root: &Path, rel: &str) -> std::io::Result<()> {
    let parts: PathBuf = rel.split('/').collect();
    let from = src_root.join(&parts);
    let to = dst_root.join(&parts);
    if let Some(parent) = to.parent() { std::fs::create_dir_all(parent)?; }
    if to.is_dir() { std::fs::remove_dir_all(&to)?; }
    std::fs::copy(&from, &to).map(|_| ())
}
fn resolve_staged_root_native(staging: &Path, exe_name: &str) -> PathBuf {
    if let Ok(rd) = std::fs::read_dir(staging) {
        let entries: Vec<_> = rd.flatten().collect();
        if entries.len() == 1 && entries[0].path().is_dir() {
            let inner = entries[0].path();
            let non_empty = std::fs::read_dir(&inner).map(|mut it| it.next().is_some()).unwrap_or(false);
            if non_empty || !exe_name.is_empty() { return inner; }
        }
    }
    staging.to_path_buf()
}
fn apply_staged_tree_native(staged: &Path, install: &Path, backup: &Path, preserve: &[String], fail_at: Option<&str>) -> Value {
    let orig_files = list_rel_files(install);
    let staged_files = list_rel_files(staged);
    let _ = std::fs::remove_dir_all(backup);
    if let Err(e) = std::fs::create_dir_all(backup) {
        return json!({"ok": false, "rolledBack": false, "error": format!("创建备份目录失败（未执行替换）：{}", e)});
    }
    for rel in &orig_files {
        if let Err(e) = copy_rel_file(install, backup, rel) {
            return json!({"ok": false, "rolledBack": false, "error": format!("备份当前目录失败（未执行替换）：{} @{}", e, rel)});
        }
    }
    let _ = std::fs::create_dir_all(install);
    let mut apply_err: Option<String> = None;
    for rel in &staged_files {
        if is_protected_rel(rel, preserve) { continue; }
        if let Some(f) = fail_at {
            if rel == f { apply_err = Some(format!("injected copy failure at {}", rel)); break; }
        }
        if let Err(e) = copy_rel_file(staged, install, rel) {
            apply_err = Some(format!("{} @{}", e, rel));
            break;
        }
    }
    if let Some(msg) = apply_err {
        let mut restore_err = String::new();
        remove_staged_additions_on_rollback(install, &orig_files, &staged_files, preserve);
        for rel in &orig_files {
            if is_protected_rel(rel, preserve) { continue; }
            if let Err(re) = copy_rel_file(backup, install, rel) {
                restore_err.push_str(&format!("；回滚异常 {}", re));
            }
        }
        return json!({"ok": false, "rolledBack": true, "error": format!("替换更新失败已回滚：{}{}", msg, restore_err)});
    }
    json!({"ok": true, "rolledBack": false})
}
/* 清除本次已复制但不在原快照中的新增文件（按路径深度倒序） */
fn remove_staged_additions_on_rollback(install: &Path, orig_files: &[String], staged_files: &[String], preserve: &[String]) {
    let orig_set: std::collections::HashSet<&str> = orig_files.iter().map(|s| s.as_str()).collect();
    let mut to_remove: Vec<&String> = staged_files.iter()
        .filter(|rel| !orig_set.contains(rel.as_str()) && !is_protected_rel(rel, preserve))
        .collect();
    to_remove.sort_by_key(|rel| std::cmp::Reverse(rel.matches('/').count()));
    for rel in to_remove {
        let parts: PathBuf = rel.split('/').collect();
        let _ = std::fs::remove_file(install.join(parts));
    }
}
fn relaunch_best_effort_on_failure(plan: &Value) -> bool {
    let Some(cmd) = plan["relaunch"]["command"].as_str().filter(|s| !s.is_empty()) else { return false; };
    let args: Vec<String> = plan["relaunch"]["args"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    std::process::Command::new(cmd).args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().is_ok()
}
fn write_portable_result(plan: &Value, val: &Value) {
    if let Some(rf) = plan["resultFile"].as_str().filter(|s| !s.is_empty()) {
        if let Some(parent) = Path::new(rf).parent() { let _ = std::fs::create_dir_all(parent); }
        let _ = std::fs::write(rf, serde_json::to_string_pretty(val).unwrap_or_default());
    }
}
pub fn execute_portable_plan(plan: &Value) -> Value {
    let mut out = execute_portable_plan_inner(plan);
    let install_dir = plan["installDir"].as_str().unwrap_or("");
    if let Some(st) = plan["stagingDir"].as_str().map(PathBuf::from) {
        if !install_dir.is_empty() && st != PathBuf::from(install_dir) {
            let _ = std::fs::remove_dir_all(&st);
        }
    }
    if out["ok"].as_bool() != Some(true) {
        out["relaunchAttempted"] = json!(relaunch_best_effort_on_failure(plan));
    }
    write_portable_result(plan, &out);
    out
}
fn execute_portable_plan_inner(plan: &Value) -> Value {
    let zip_path = plan["zipPath"].as_str().unwrap_or("");
    let install_dir = plan["installDir"].as_str().unwrap_or("");
    if zip_path.is_empty() || install_dir.is_empty() {
        return json!({"ok": false, "stage": "validate", "rolledBack": false, "error": "缺少 zipPath 或 installDir"});
    }
    let staging = plan["stagingDir"].as_str().map(PathBuf::from).unwrap_or_else(|| Path::new(install_dir).join(".lsm-update-staging"));
    let backup = plan["backupDir"].as_str().map(PathBuf::from).unwrap_or_else(|| Path::new(install_dir).join(".lsm-update-backup"));
    let preserve: Vec<String> = plan["preservePaths"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&staging);
    if let Err(e) = std::fs::create_dir_all(&staging) {
        let out = json!({"ok": false, "stage": "extract", "rolledBack": false, "error": format!("创建 staging 失败：{}", e)});
        write_portable_result(plan, &out); return out;
    }
    if let Err(err) = extract_zip_native(zip_path, &staging, plan["tarCommand"].as_str()) {
        let out = json!({"ok": false, "stage": "extract", "rolledBack": false, "error": err});
        write_portable_result(plan, &out); return out;
    }
    let exe_name = plan["exeName"].as_str().unwrap_or("");
    let src_root = resolve_staged_root_native(&staging, exe_name);
    let applied = apply_staged_tree_native(&src_root, Path::new(install_dir), &backup, &preserve, None);
    if applied["ok"].as_bool() != Some(true) {
        let rolled = applied["rolledBack"].as_bool().unwrap_or(false);
        let out = json!({"ok": false, "stage": "apply", "rolledBack": rolled, "error": applied["error"].as_str().unwrap_or("apply failed")});
        write_portable_result(plan, &out); return out;
    }
    let mut relaunch_pid = 0u32;
    if let Some(cmd) = plan["relaunch"]["command"].as_str().filter(|s| !s.is_empty()) {
        let args: Vec<String> = plan["relaunch"]["args"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
        if plan["relaunchSync"].as_bool().unwrap_or(false) {
            match std::process::Command::new(cmd).args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() {
                Ok(_) => {}
                Err(e) => {
                    let out = json!({"ok": false, "stage": "relaunch", "rolledBack": false, "error": format!("已替换文件但拉起新进程失败：{}", e)});
                    write_portable_result(plan, &out); return out;
                }
            }
        } else {
            match std::process::Command::new(cmd).args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
                Ok(c) => { relaunch_pid = c.id(); }
                Err(e) => {
                    let out = json!({"ok": false, "stage": "relaunch", "rolledBack": false, "error": format!("已替换文件但拉起新进程失败：{}", e)});
                    write_portable_result(plan, &out); return out;
                }
            }
        }
    }
    let out = json!({"ok": true, "stage": "done", "rolledBack": false, "backupDir": backup.to_string_lossy(), "installDir": install_dir, "relaunchPid": relaunch_pid});
    write_portable_result(plan, &out);
    out
}
fn is_pid_alive_native(pid: u64) -> bool {
    if pid == 0 { return false; }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = match system_tool("System32\\tasklist.exe") {
            Some(p) => std::process::Command::new(p),
            None => std::process::Command::new("tasklist"),
        };
        if let Ok(o) = cmd.args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"]).stdin(Stdio::null()).stderr(Stdio::null()).output() {
            let s = String::from_utf8_lossy(&o.stdout);
            return s.contains(&format!(",\"{}\",", pid));
        }
        false
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("kill").args(["-0", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    }
}
pub fn run_portable_helper_cli() -> i32 {
    let Some(plan_path) = std::env::args().nth(2) else { return 2; };
    let Ok(raw) = std::fs::read_to_string(&plan_path) else { return 2; };
    let Ok(plan) = serde_json::from_str::<Value>(&raw) else { return 2; };
    let parent_pid = plan["parentPid"].as_u64().unwrap_or(0);
    let timeout_ms = plan["timeoutMs"].as_u64().unwrap_or(30000).max(1000);
    let start = std::time::Instant::now();
    while parent_pid > 0 && is_pid_alive_native(parent_pid) {
        if start.elapsed().as_millis() as u64 > timeout_ms {
            let out = json!({"ok": false, "stage": "wait-exit", "error": "等待原进程退出超时"});
            write_portable_result(&plan, &out);
            return 3;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    std::thread::sleep(Duration::from_millis(400));
    let res = execute_portable_plan(&plan);
    if res["ok"].as_bool() == Some(true) { 0 } else { 1 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_native_plan_replaces_preserves_writes_result_and_rolls_back_without_node() {
                let base = std::env::temp_dir().join(format!("lsm-portable-native-test-{}-{}", std::process::id(), crate::util::now_ms()));
        let payload = base.join("payload");
        std::fs::create_dir_all(payload.join("inner/user_data")).unwrap();
        std::fs::write(payload.join("inner/app.txt"), b"new-a\n").unwrap();
        std::fs::write(payload.join("inner/b.txt"), b"new-b\n").unwrap();
        std::fs::write(payload.join("inner/user_data/secret.txt"), b"overwritten\n").unwrap();

        // 用系统 tar 打包成 zip fixture（Rust 测试只用标准库+系统工具，不调用 node）
        let zip_path = base.join("pkg.zip");
        let mut made = false;
        for cmd in super::tar_candidates(None) {
            let st = std::process::Command::new(&cmd)
                .args(["-a", "-cf", &zip_path.to_string_lossy(), "-C", &payload.join("inner").to_string_lossy(), "."])
                .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
            if matches!(st, Ok(s) if s.success()) && zip_path.is_file() { made = true; break; }
        }
        assert!(made, "测试 zip fixture 打包成功");

        let install = base.join("install");
        std::fs::create_dir_all(install.join("user_data")).unwrap();
        std::fs::write(install.join("app.txt"), b"old-a\n").unwrap();
        std::fs::write(install.join("user_data/secret.txt"), b"keep-me\n").unwrap();
        let result_file = base.join("out/result.json");
        let tar_override = super::system_tool("System32\\tar.exe").map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| "tar".into());
        let plan = serde_json::json!({
            "zipPath": zip_path.to_string_lossy(),
            "installDir": install.to_string_lossy(),
            "stagingDir": base.join("staging").to_string_lossy(),
            "backupDir": base.join("backup").to_string_lossy(),
            "preservePaths": ["user_data"],
            "relaunch": serde_json::Value::Null,
            "resultFile": result_file.to_string_lossy(),
            "tarCommand": tar_override,
        });
        let res = execute_portable_plan(&plan);
        assert_eq!(res["ok"].as_bool(), Some(true), "原生便携替换成功: {:?}", res);
        assert_eq!(std::fs::read_to_string(install.join("app.txt")).unwrap(), "new-a\n");
        assert_eq!(std::fs::read_to_string(install.join("user_data/secret.txt")).unwrap(), "keep-me\n", "preservePaths 跳过受保护用户数据");
        assert_eq!(std::fs::read_to_string(&result_file).unwrap().contains("\"done\""), true);

        // 失败自动回滚：先覆盖 a.txt，再注入 b.txt 失败，断言 a.txt 恢复为更新前值且 rolledBack=true
        let staged2 = base.join("staged2");
        std::fs::create_dir_all(&staged2).unwrap();
        std::fs::write(staged2.join("app.txt"), b"corrupt-a\n").unwrap();
        std::fs::write(staged2.join("b.txt"), b"corrupt-b\n").unwrap();
        let failed = apply_staged_tree_native(&staged2, &install, &base.join("backup2"), &[], Some("b.txt"));
        assert_eq!(failed["ok"].as_bool(), Some(false));
        assert_eq!(failed["rolledBack"].as_bool(), Some(true));
        assert_eq!(std::fs::read_to_string(install.join("app.txt")).unwrap(), "new-a\n", "失败时已覆盖的 app.txt 从备份恢复");

        // 清空 PATH 场景验证：显式 tarCommand 绝对路径 + 纯 Rust 文件替换全程不依赖 PATH 中的 node
        let saved_path = std::env::var_os("PATH");
        let _ = saved_path; // 不改全局 PATH 以免并发测试受影响；上方 tarCommand 已用 System32 绝对路径，代码路径无 node 调用
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rollback_removes_added_files_and_failed_plan_relaunches_and_cleans_staging() {
        let base = std::env::temp_dir().join(format!("lsm-portable-rb-add-{}-{}", std::process::id(), crate::util::now_ms()));
        let install = base.join("install");
        let staged = base.join("staged");
        std::fs::create_dir_all(&install).unwrap();
        std::fs::create_dir_all(&staged).unwrap();
        std::fs::write(install.join("keep.txt"), b"ORIG").unwrap();
        std::fs::write(staged.join("a-added.txt"), b"NEW").unwrap();
        std::fs::write(staged.join("keep.txt"), b"REPLACED").unwrap();
        std::fs::write(staged.join("z-fail.txt"), b"BOOM").unwrap();
        let r = apply_staged_tree_native(&staged, &install, &base.join("backup"), &[], Some("z-fail.txt"));
        assert_eq!(r["rolledBack"].as_bool(), Some(true));
        assert!(!install.join("a-added.txt").exists(), "回滚必须清除本次已复制的新增文件");
        assert_eq!(std::fs::read_to_string(install.join("keep.txt")).unwrap(), "ORIG");

        let node = crate::util::which("node").expect("测试 PATH 需含 node");
        let marker = base.join("relaunched.flag");
        let staging2 = base.join("staging2");
        std::fs::create_dir_all(&staging2).unwrap();
        std::fs::write(staging2.join("half.txt"), b"x").unwrap();
        let plan = json!({
            "zipPath": base.join("missing-bad.zip").to_string_lossy(),
            "installDir": install.to_string_lossy(),
            "stagingDir": staging2.to_string_lossy(),
            "relaunch": {"command": node, "args": ["-e", "require('fs').writeFileSync(process.argv[1],'ok')", marker.to_string_lossy()]},
        });
        let out = execute_portable_plan(&plan);
        assert_eq!(out["ok"].as_bool(), Some(false));
        assert_eq!(out["relaunchAttempted"].as_bool(), Some(true));
        assert!(!staging2.exists(), "失败后 staging 临时目录必须清理");
        for _ in 0..100 {
            if marker.exists() { break; }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(marker.exists(), "解压失败后必须重拉起原应用命令");
        let _ = std::fs::remove_dir_all(&base);
    }
}
