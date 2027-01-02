/* N77：Tauri 端 FTS 索引（与 Electron `fts-worker.js` 同语义的轻量 Rust 后端，不新增依赖）。
 *  - 启动后台扫描 `logs/<id>.log` 建索引 → 发射 `fts:status { ready: true }`（异常 `{ ready:false, fatal:true }`）；
 *  - `log_append` 同步落盘 + 增量入索引；索引未就绪时进入有界 pending 队列，就绪后补入；
 *  - `logs_search` / `/api/v1/search` / 联邦搜索共用同一索引与过滤（q/serviceId/stream/from/to/limit）；
 *  - 轮转阈值 2MB 保留末 1500 行（与 Electron `rotateIfNeeded` 同策略）；文本截断 4000 字符、总行数上限 200000。 */
use crate::core::MutexExt;
use crate::util;
use crate::AppState;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

pub const CAP_ROWS: usize = 200_000;
const CAP_TEXT: usize = 4000;
const QUEUE_CAP: usize = 20_000;
const FILE_ROTATE_BYTES: u64 = 2 * 1024 * 1024;
const FILE_KEEP_LINES: usize = 1500;
pub const NOT_READY: &str = "索引尚未就绪（正在后台初始化 / 迁移历史日志）";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedEntry {
    pub ts: i64,
    pub service: String,
    pub stream: String,
    pub text: String,
}

pub struct FtsState {
    pub entries: VecDeque<IndexedEntry>,
    pub pending: VecDeque<IndexedEntry>,
    pub ready: bool,
    pub fatal: bool,
}
impl Default for FtsState {
    fn default() -> Self {
        FtsState { entries: VecDeque::new(), pending: VecDeque::new(), ready: false, fatal: false }
    }
}
/* [UC-089] 日志写路径状态缓存：已确认存在的数据目录集合 + 复用的追加文件句柄与长度缓存。
   减少每行重复 create_dir_all、metadata stat 与 open/close 系统调用；写入失败/轮转时剔除缓存句柄自动重开 */
struct LogIoCache {
    ready_dirs: std::collections::HashSet<std::path::PathBuf>,
    files: std::collections::HashMap<std::path::PathBuf, (std::fs::File, u64, u32)>,
}
static LOG_IO: std::sync::OnceLock<Mutex<LogIoCache>> = std::sync::OnceLock::new();
fn log_io() -> &'static Mutex<LogIoCache> {
    LOG_IO.get_or_init(|| Mutex::new(LogIoCache { ready_dirs: Default::default(), files: Default::default() }))
}
const LOG_SIZE_STAT_EVERY: u32 = 64;

/* 轻量 ANSI 清理（CSI/OSC 序列；对应 Electron stripansi-lib 的常见面） */
pub fn strip_ansi(s: &str) -> String {
    if !s.contains('\x1b') { return s.to_string(); }
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\x1b' { out.push(c); continue; }
        match it.peek().copied() {
            Some('[') => {
                it.next();
                while let Some(n) = it.next() {
                    if ('@'..='~').contains(&n) { break; }
                }
            }
            Some(']') => {
                it.next();
                while let Some(n) = it.next() {
                    if n == '\x07' { break; }
                    if n == '\x1b' && it.peek() == Some(&'\\') { it.next(); break; }
                }
            }
            Some(_) => { it.next(); }
            None => {}
        }
    }
    out
}

fn push_entry(entries: &mut VecDeque<IndexedEntry>, service: &str, ts: i64, stream: &str, text: &str) {
    while entries.len() >= CAP_ROWS { entries.pop_front(); }
    entries.push_back(IndexedEntry {
        ts,
        service: service.to_string(),
        stream: stream.to_string(),
        text: util::truncate_chars(&strip_ansi(text), CAP_TEXT),
    });
}

fn parse_log_line(line: &str) -> Option<(i64, String, String)> {
    if line.trim().is_empty() { return None; }
    let v: Value = serde_json::from_str(line).ok()?;
    let text = v["text"].as_str()?;
    let ts = v["ts"].as_i64().or_else(|| v["ts"].as_f64().map(|f| f as i64)).unwrap_or(0);
    let stream = v["stream"].as_str().unwrap_or("stdout").to_string();
    Some((ts, stream, text.to_string()))
}

fn scan_logs(dir: &Path) -> VecDeque<IndexedEntry> {
    let mut entries: VecDeque<IndexedEntry> = VecDeque::new();
    let rd = match std::fs::read_dir(dir) { Ok(r) => r, Err(_) => return entries };
    let mut files: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|e| e == "log").unwrap_or(false)).collect();
    files.sort();
    for path in files {
        let id = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
        if !crate::commands::is_valid_service_id(&id) { continue; }
        let text = match std::fs::read_to_string(&path) { Ok(t) => t, Err(_) => continue };
        for line in text.lines() {
            if let Some((ts, stream, t)) = parse_log_line(line) {
                push_entry(&mut entries, &id, ts, &stream, &t);
            }
        }
    }
    entries
}

/* 启动后台建索引并发射 fts:status（幂等：重复调用重建） */
pub fn start_index(app: &AppHandle) {
    let dir = util::logs_dir(app);
    let started = util::now_ms();
    let app2 = app.clone();
    std::thread::spawn(move || {
        let scanned = scan_logs(&dir);
        let st = app2.state::<AppState>();
        let mut fts = st.fts.lock_rec();
        let mut entries = scanned;
        while let Some(entry) = fts.pending.pop_front() {
            let sid = entry.service.clone();
            let dup = entry.ts >= started && entries.iter().any(|e| e.ts == entry.ts && e.service == sid && e.stream == entry.stream && e.text == entry.text);
            if !dup { push_entry(&mut entries, &sid, entry.ts, &entry.stream, &entry.text); }
        }
        fts.entries = entries;
        fts.ready = true;
        fts.fatal = false;
        drop(fts);
        util::emit_value(&app2, "fts:status", json!({"ready": true}));
    });
}

pub fn is_ready(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let ready = st.fts.lock_rec().ready;
    ready
}
pub fn is_fatal(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let fatal = st.fts.lock_rec().fatal;
    fatal
}

fn open_append_file(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().create(true).append(true).open(path)
}
fn rotate_log_if_needed(path: &Path, len: u64) -> std::io::Result<u64> {
    if len > FILE_ROTATE_BYTES {
        if let Ok(all) = std::fs::read_to_string(path) {
            let lines: Vec<&str> = all.lines().filter(|l| !l.is_empty()).collect();
            let start = lines.len().saturating_sub(FILE_KEEP_LINES);
            let body = format!("{}\n", lines[start..].join("\n"));
            util::write_bytes_atomic(path, body.as_bytes()).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            return Ok(body.len() as u64);
        }
    }
    Ok(len)
}
/* [UC-089] 落盘辅助（纯路径参数便于单测）：目录只 create_dir_all 一次（失败不缓存下次重试），
   句柄跨行复用且仅在缓存未初始化/每 64 行时 stat 校验大小；每行一次 write_all 立即进入内核页缓存（无用户态缓冲丢失） */
#[cfg(test)]
fn append_log_line_at(dir: &Path, sid: &str, line: &str) -> std::io::Result<()> {
    append_lines_batch_at(dir, sid, &[line.to_string()])
}
/* [UC-089] 批量落盘：一次 LOG_IO 锁、一次 write_all 写整批字节、一次大小/轮转检查，替代逐行锁内写 */
fn append_lines_batch_at(dir: &Path, sid: &str, lines: &[String]) -> std::io::Result<()> {
    if lines.is_empty() { return Ok(()); }
    let mut cache = log_io().lock().unwrap_or_else(|p| p.into_inner());
    if !cache.ready_dirs.contains(dir) {
        std::fs::create_dir_all(dir)?;
        cache.ready_dirs.insert(dir.to_path_buf());
    }
    let path = dir.join(format!("{}.log", sid));
    let need_check = match cache.files.get(&path) {
        Some((_, _, since_stat)) => *since_stat >= LOG_SIZE_STAT_EVERY,
        None => true,
    };
    if need_check {
        let cur_len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let new_len = rotate_log_if_needed(&path, cur_len)?;
        let f = open_append_file(&path)?;
        cache.files.insert(path.clone(), (f, new_len, 0));
    }
    let mut buf = Vec::new();
    for l in lines { buf.extend_from_slice(l.as_bytes()); buf.push(b'\n'); }
    let len_add = buf.len() as u64;
    let n_add = lines.len() as u32;
    let res = match cache.files.get_mut(&path) {
        Some((f, len, since)) => {
            let r = f.write_all(&buf);
            if r.is_ok() { *len += len_add; *since += n_add; }
            r
        }
        None => Err(std::io::Error::new(std::io::ErrorKind::Other, "log file handle missing")),
    };
    if res.is_err() { cache.files.remove(&path); }
    res
}

const LOG_BATCH_MAX_LINES: usize = 200;
const LOG_BATCH_FLUSH_MS: i64 = 50;

/* 对齐 Electron LogBatcher / LogWriteBatcher 的 50ms / 200 行批量策略（纯状态结构便于单测精确驱动） */
#[derive(Default)]
struct LogBatchCore {
    files: std::collections::HashMap<(std::path::PathBuf, String), Vec<String>>,
    emits: std::collections::HashMap<String, Vec<Value>>,
    window_start_ms: i64,
}
impl LogBatchCore {
    fn is_empty(&self) -> bool { self.files.is_empty() && self.emits.is_empty() }
    fn push(&mut self, dir: &Path, sid: &str, line: Option<String>, entry: Value, now_ms: i64) -> bool {
        if self.is_empty() { self.window_start_ms = now_ms; }
        if let Some(l) = line {
            self.files.entry((dir.to_path_buf(), sid.to_string())).or_default().push(l);
        }
        self.emits.entry(sid.to_string()).or_default().push(entry);
        self.needs_flush(now_ms, false)
    }
    fn needs_flush(&self, now_ms: i64, force: bool) -> bool {
        if self.is_empty() { return false; }
        force
            || now_ms.saturating_sub(self.window_start_ms) >= LOG_BATCH_FLUSH_MS
            || self.files.values().any(|v| v.len() >= LOG_BATCH_MAX_LINES)
            || self.emits.values().any(|v| v.len() >= LOG_BATCH_MAX_LINES)
    }
    fn drain(&mut self) -> (Vec<((std::path::PathBuf, String), Vec<String>)>, Vec<(String, Vec<Value>)>) {
        self.window_start_ms = 0;
        (std::mem::take(&mut self.files).into_iter().collect(), std::mem::take(&mut self.emits).into_iter().collect())
    }
    fn purge_service(&mut self, sid: &str) {
        self.files.retain(|(_, s), _| s != sid);
        self.emits.remove(sid);
    }
}

static LOG_BATCH: std::sync::OnceLock<Mutex<LogBatchCore>> = std::sync::OnceLock::new();
fn log_batch() -> &'static Mutex<LogBatchCore> {
    LOG_BATCH.get_or_init(|| Mutex::new(LogBatchCore::default()))
}
static LOG_BATCH_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
static LOG_BATCH_WORKER: std::sync::Once = std::sync::Once::new();

fn ensure_log_batch_worker(app: &AppHandle) {
    let _ = LOG_BATCH_APP.set(app.clone());
    LOG_BATCH_WORKER.call_once(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(std::time::Duration::from_millis(25));
            let due = {
                let core = log_batch().lock().unwrap_or_else(|p| p.into_inner());
                core.needs_flush(util::now_ms(), false)
            };
            if due {
                if let Some(h) = LOG_BATCH_APP.get() { flush_logs(h); }
            }
        });
    });
}

/* 排空批量缓冲：文件批一次 append_lines_batch_at 落盘；每服务一次 service:logBatch（{serviceId, entries} 与 Electron 同构） */
pub fn flush_logs(app: &AppHandle) {
    let (file_batches, emit_batches) = {
        let mut core = log_batch().lock().unwrap_or_else(|p| p.into_inner());
        if core.is_empty() { return; }
        core.drain()
    };
    for ((dir, sid), lines) in file_batches {
        if !crate::commands::is_valid_service_id(&sid) { continue; }
        let _ = append_lines_batch_at(&dir, &sid, &lines);
    }
    for (sid, entries) in emit_batches {
        if entries.is_empty() { continue; }
        util::emit_value(app, "service:logBatch", json!({"serviceId": sid, "entries": entries}));
    }
}

/* [N82] 错误聚类缓存（对齐 Electron log-service：ensureClusters/clusterFeed/persistClusters） */
#[derive(Default)]
pub struct ClusterState {
    pub maps: std::collections::HashMap<String, serde_json::Map<String, Value>>,
    pub loaded: std::collections::HashSet<String>,
    pub dirty: std::collections::HashSet<String>,
}
fn js_word_char(c: char) -> bool { c.is_ascii_alphanumeric() || c == '_' }
fn has_word_ci(text: &str, word: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let wb = word.as_bytes();
    if wb.is_empty() || bytes.len() < wb.len() { return false; }
    let mut i = 0usize;
    while i + wb.len() <= bytes.len() {
        if &bytes[i..i + wb.len()] == wb {
            let before_ok = i == 0 || !js_word_char(bytes[i - 1] as char);
            let after = i + wb.len();
            let after_ok = after == bytes.len() || !js_word_char(bytes[after] as char);
            if before_ok && after_ok { return true; }
        }
        i += 1;
    }
    false
}
fn has_error_word(text: &str) -> bool {
    ["error", "exception", "fatal", "traceback", "failed"].iter().any(|w| has_word_ci(text, w))
}
fn replace_timestamps(s: &str) -> String {
    /* \d{4}-\d{2}-\d{2}[T ][\d:.]+Z? → TS */
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < cs.len() {
        let mut matched = None;
        if i + 11 <= cs.len()
            && cs[i].is_ascii_digit() && cs[i + 1].is_ascii_digit() && cs[i + 2].is_ascii_digit() && cs[i + 3].is_ascii_digit()
            && cs[i + 4] == '-' && cs[i + 5].is_ascii_digit() && cs[i + 6].is_ascii_digit()
            && cs[i + 7] == '-' && cs[i + 8].is_ascii_digit() && cs[i + 9].is_ascii_digit()
            && (cs[i + 10] == 'T' || cs[i + 10] == ' ')
        {
            let mut j = i + 11;
            while j < cs.len() && (cs[j].is_ascii_digit() || cs[j] == ':' || cs[j] == '.') { j += 1; }
            if j > i + 11 {
                if j < cs.len() && cs[j] == 'Z' { j += 1; }
                matched = Some(j);
            }
        }
        if let Some(end) = matched { out.push_str("TS"); i = end; }
        else { out.push(cs[i]); i += 1; }
    }
    out
}
fn replace_numbers(s: &str) -> String {
    /* \b\d+(\.\d+)?\b → N（含可选小数回溯） */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i].is_ascii_digit() && (i == 0 || !js_word_char(cs[i - 1])) {
            let mut j = i;
            while j < n && cs[j].is_ascii_digit() { j += 1; }
            if j + 1 < n && cs[j] == '.' && cs[j + 1].is_ascii_digit() {
                let mut k = j + 2;
                while k < n && cs[k].is_ascii_digit() { k += 1; }
                if k >= n || !js_word_char(cs[k]) { out.push('N'); i = k; continue; }
            }
            if j >= n || !js_word_char(cs[j]) { out.push('N'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_hex_ci(s: &str) -> String {
    /* \b[0-9a-f]{8,}\b（/i）→ H */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i].is_ascii_hexdigit() && (i == 0 || !js_word_char(cs[i - 1])) {
            let mut j = i;
            while j < n && cs[j].is_ascii_hexdigit() { j += 1; }
            if j - i >= 8 && (j >= n || !js_word_char(cs[j])) { out.push('H'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_paths(s: &str) -> String {
    /* (?:[A-Za-z]:)?[\\/][^\s'"`]+ → P */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let is_path_char = |c: char| !c.is_whitespace() && c != '\'' && c != '"' && c != '`';
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if i + 2 < n && cs[i].is_ascii_alphabetic() && cs[i + 1] == ':' && (cs[i + 2] == '\\' || cs[i + 2] == '/') {
            let mut j = i + 3;
            while j < n && is_path_char(cs[j]) { j += 1; }
            if j > i + 3 { out.push('P'); i = j; continue; }
        }
        if cs[i] == '\\' || cs[i] == '/' {
            let mut j = i + 1;
            while j < n && is_path_char(cs[j]) { j += 1; }
            if j > i + 1 { out.push('P'); i = j; continue; }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn replace_quotes(s: &str) -> String {
    /* '[^']*'|"[^"]*" → Q */
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        if cs[i] == '\'' || cs[i] == '"' {
            let q = cs[i];
            if let Some(rel) = cs[i + 1..].iter().position(|&c| c == q) {
                out.push('Q');
                i = i + 1 + rel + 1;
                continue;
            }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}
fn collapse_ws(s: &str) -> String {
    let mut out = String::new();
    let mut in_ws = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !in_ws { out.push(' '); in_ws = true; }
        } else { out.push(c); in_ws = false; }
    }
    out.trim().to_string()
}
pub fn normalize_cluster_text(raw: &str) -> String {
    let s = replace_timestamps(&strip_ansi(raw));
    let s = replace_numbers(&s);
    let s = replace_hex_ci(&s);
    let s = replace_paths(&s);
    let s = replace_quotes(&s);
    util::truncate_chars(&collapse_ws(&s), 120)
}
fn first_colon_port(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b':' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j].is_ascii_digit() { j += 1; }
            let len = j - start;
            if (4..=5).contains(&len) {
                if let Ok(n) = text[start..j].parse::<u64>() { return Some(n); }
            }
        }
        i += 1;
    }
    None
}
/* 对齐 Electron ensureClusters(id)：首次访问按 analysis/<id>.json 预载已持久化聚类 */
fn ensure_clusters_loaded_locked(cs: &mut ClusterState, app: &AppHandle, service_id: &str) {
    if cs.loaded.contains(service_id) { return; }
    let mut m = serde_json::Map::new();
    if crate::commands::is_valid_service_id(service_id) {
        let p = util::analysis_dir(app).join(format!("{}.json", service_id));
        if let Some(j) = std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            if let Some(obj) = j["clusters"].as_object() {
                for (k, v) in obj { if v["count"].as_i64().unwrap_or(0) > 0 { m.insert(k.clone(), v.clone()); } }
            }
        }
    }
    cs.maps.insert(service_id.to_string(), m);
    cs.loaded.insert(service_id.to_string());
}
/* 供 analysis_get / LLM context / 告警 hint 读取内存聚类（对齐 Electron ensureClusters 实时视图） */
pub fn cluster_values(app: &AppHandle, service_id: &str) -> Vec<Value> {
    let st = app.state::<AppState>();
    let mut cs = st.clusters.lock_rec();
    ensure_clusters_loaded_locked(&mut cs, app, service_id);
    cs.maps.get(service_id).map(|m| m.values().cloned().collect()).unwrap_or_default()
}
pub fn cluster_feed(app: &AppHandle, service_id: &str, stream: &str, text: &str, ts: i64) {
    if stream != "stderr" && !has_error_word(text) { return; }
    let norm = normalize_cluster_text(text);
    if norm.is_empty() || norm.chars().count() < 4 { return; }
    let first = {
        let st = app.state::<AppState>();
        let mut cs = st.clusters.lock_rec();
        ensure_clusters_loaded_locked(&mut cs, app, service_id);
        let map = cs.maps.entry(service_id.to_string()).or_default();
        if map.len() > 500 { return; }
        let rec = map.entry(norm).or_insert_with(|| json!({
            "count": 0, "first": ts, "last": ts,
            "sample": util::truncate_chars(&strip_ansi(text), 300),
        }));
        if !rec.is_object() {
            *rec = json!({"count": 0, "first": ts, "last": ts, "sample": util::truncate_chars(&strip_ansi(text), 300)});
        }
        let count = rec["count"].as_i64().unwrap_or(0) + 1;
        rec["count"] = json!(count);
        rec["last"] = json!(ts);
        cs.dirty.insert(service_id.to_string());
        count == 1
    };
    if !first { return; }
    /* 首现聚类提案（对齐 Electron clusterFeed：原始文本判断 EADDRINUSE / Cannot find module） */
    let lower = text.to_ascii_lowercase();
    if lower.contains("eaddrinuse") {
        if let Some(port) = first_colon_port(text) {
            crate::extra::propose_action(app, "log", service_id, "kill-port", json!({"port": port}), "端口占用");
        }
    }
    if lower.contains("cannot find module") {
        crate::extra::propose_action(app, "log", service_id, "npm-install", json!({}), "依赖缺失");
    }
}
pub fn persist_clusters(app: &AppHandle) {
    let ids: Vec<String> = {
        let st = app.state::<AppState>();
        let mut cs = st.clusters.lock_rec();
        if cs.dirty.is_empty() { return; }
        cs.dirty.drain().collect()
    };
    let dir = util::analysis_dir(app);
    for id in ids {
        if !crate::commands::is_valid_service_id(&id) { continue; }
        let clusters = {
            let st = app.state::<AppState>();
            let cs = st.clusters.lock_rec();
            let Some(m) = cs.maps.get(&id) else { continue; };
            let mut entries: Vec<(&String, &Value)> = m.iter().collect();
            entries.sort_by(|a, b| b.1["last"].as_i64().unwrap_or(0).cmp(&a.1["last"].as_i64().unwrap_or(0)));
            let mut obj = serde_json::Map::new();
            for (k, v) in entries.into_iter().take(200) { obj.insert(k.clone(), v.clone()); }
            Value::Object(obj)
        };
        let _ = std::fs::create_dir_all(&dir);
        let _ = util::write_json_atomic(&dir.join(format!("{}.json", id)), &json!({"clusters": clusters}));
    }
}
/* 记录一条日志：进入 50ms/200 行批量落盘与批量推送缓冲 + FTS 入索引（未就绪入 pending）。返回写入的 entry。 */
pub fn log_append(app: &AppHandle, service_id: &str, stream: &str, text: &str) -> Value {
    let entry = json!({"ts": util::now_ms(), "stream": stream, "text": text});
    let ts = entry["ts"].as_i64().unwrap_or(0);
    ensure_log_batch_worker(app);
    let dir = util::logs_dir(app);
    let valid_id = crate::commands::is_valid_service_id(service_id);
    let immediate = {
        let mut core = log_batch().lock().unwrap_or_else(|p| p.into_inner());
        core.push(&dir, service_id, if valid_id { Some(entry.to_string()) } else { None }, entry.clone(), ts)
    };
    if immediate { flush_logs(app); }
    let st = app.state::<AppState>();
    {
        let mut fts = st.fts.lock_rec();
        if fts.ready {
            push_entry(&mut fts.entries, service_id, ts, stream, text);
        } else if fts.pending.len() < QUEUE_CAP {
            let clean = util::truncate_chars(&strip_ansi(text), CAP_TEXT);
            fts.pending.push_back(IndexedEntry { ts, service: service_id.to_string(), stream: stream.to_string(), text: clean });
        }
    }
    cluster_feed(app, service_id, stream, text, ts);
    crate::otlp::otlp_feed(app, service_id, stream, text, ts);
    entry
}

/* 清空某服务索引条目（对照 Electron 清日志/删除服务；事件由调用方处理） */
pub fn drop_service(app: &AppHandle, service_id: &str) {
    {
        let mut core = log_batch().lock().unwrap_or_else(|p| p.into_inner());
        core.purge_service(service_id);
    }
    let st = app.state::<AppState>();
    let mut fts = st.fts.lock_rec();
    fts.entries.retain(|e| e.service != service_id);
    fts.pending.retain(|e| e.service != service_id);
}
/* [N82] 清除服务内存聚类（对齐 Electron clearServiceLogs/deleteService：errClusters/clusterDirty.delete） */
pub fn drop_clusters(app: &AppHandle, service_id: &str) {
    let st = app.state::<AppState>();
    let mut cs = st.clusters.lock_rec();
    cs.maps.remove(service_id);
    cs.loaded.remove(service_id);
    cs.dirty.remove(service_id);
}

/* 从日志文件重建某服务索引（agent:restoreLogs 重写文件后调用） */
pub fn reindex_service(app: &AppHandle, service_id: &str) {
    flush_logs(app);
    let path = util::logs_dir(app).join(format!("{}.log", service_id));
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let parsed: Vec<(i64, String, String)> = text.lines().filter_map(parse_log_line).collect();
    let st = app.state::<AppState>();
    let mut fts = st.fts.lock_rec();
    fts.entries.retain(|e| e.service != service_id);
    for (ts, stream, t) in parsed {
        push_entry(&mut fts.entries, service_id, ts, &stream, &t);
    }
}

fn find_ci(hay: &str, needle_lower: &str) -> Option<usize> {
    if needle_lower.is_empty() { return None; }
    hay.to_ascii_lowercase().find(needle_lower)
}

/* FTS5 trigram 风格摘要：命中两侧各留约 40 字符，命中片段用 ⟦⟧ 包裹 */
fn make_snippet(text: &str, _q_lower: &str, idx: usize, q_len: usize) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let total = chars.len();
    let byte_to_char = |b: usize| chars.iter().position(|(bi, _)| *bi >= b).unwrap_or(total);
    let start_c = byte_to_char(idx);
    let end_c = byte_to_char(idx + q_len).min(total);
    let from_c = start_c.saturating_sub(40);
    let to_c = (end_c + 40).min(total);
    let slice_char = |a: usize, b: usize| -> String {
        if a >= total || a >= b { return String::new(); }
        text[chars[a].0..if b < total { chars[b].0 } else { text.len() }].to_string()
    };
    let before = slice_char(from_c, start_c);
    let hit = slice_char(start_c, end_c);
    let after = slice_char(end_c, to_c);
    let mut out = String::new();
    if from_c > 0 { out.push('…'); }
    out.push_str(&before);
    out.push('⟦');
    out.push_str(&hit);
    out.push('⟧');
    out.push_str(&after);
    if to_c < total { out.push('…'); }
    out
}

/* 返回 Ok(results) 或 Err(未就绪错误文本)；结果按 ts 降序截断 limit */
pub fn search_results(app: &AppHandle, p_raw: &Value) -> Result<Vec<Value>, String> {
    let p = util::sanitize_value(p_raw);
    let q = p["q"].as_str().unwrap_or("").trim().to_string();
    if q.is_empty() { return Ok(Vec::new()); }
    let st = app.state::<AppState>();
    let fts = st.fts.lock_rec();
    if !fts.ready { return Err(NOT_READY.to_string()); }
    let q_lower = q.to_ascii_lowercase();
    let q_len = q.len();
    let q_chars = q.chars().count();
    let service_filter = p["serviceId"].as_str().filter(|s| !s.is_empty());
    let stream_filter = p["stream"].as_str().filter(|s| !s.is_empty() && *s != "all");
    let from = p["from"].as_i64().or_else(|| p["from"].as_str().and_then(|s| s.parse().ok()));
    let to = p["to"].as_i64().or_else(|| p["to"].as_str().and_then(|s| s.parse().ok()));
    let limit = p["limit"]
        .as_i64().or_else(|| p["limit"].as_str().and_then(|s| s.parse().ok()))
        .map(|n| n.clamp(1, 500) as usize).unwrap_or(200);
    let mut results: Vec<Value> = Vec::new();
    for e in fts.entries.iter() {
        if let Some(f) = service_filter { if f != e.service { continue; } }
        if let Some(sf) = stream_filter { if sf != e.stream { continue; } }
        if let Some(f) = from { if e.ts < f { continue; } }
        if let Some(t) = to { if e.ts > t { continue; } }
        let idx = match find_ci(&e.text, &q_lower) { Some(i) => i, None => continue };
        let snip = if q_chars >= 3 { make_snippet(&e.text, &q_lower, idx, q_len) } else { e.text.clone() };
        results.push(json!({"ts": e.ts, "service": e.service, "stream": e.stream, "snip": snip}));
    }
    drop(fts);
    results.sort_by(|a, b| b["ts"].as_i64().unwrap_or(0).cmp(&a["ts"].as_i64().unwrap_or(0)));
    results.truncate(limit);
    Ok(results)
}

pub fn search(app: &AppHandle, p: &Value) -> Value {
    match search_results(app, p) {
        Ok(results) => json!({"ok": true, "results": results}),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

/* 读取某服务日志尾部（service:getLogs IPC；最多 3000 行，与 Electron LOG_LIMIT 对齐） */
pub fn tail_logs(app: &AppHandle, service_id: &str, max_lines: usize) -> Vec<Value> {
    if !crate::commands::is_valid_service_id(service_id) { return Vec::new(); }
    let p = util::logs_dir(app).join(format!("{}.log", service_id));
    let text = std::fs::read_to_string(p).unwrap_or_default();
    let lines: Vec<&str> = text.lines().filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].iter().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_csi_and_osc() {
        assert_eq!(strip_ansi("\x1b[31mred\x1b[0m ok"), "red ok");
        assert_eq!(strip_ansi("a\x1b]0;title\x07b"), "ab");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn snippet_wraps_match_and_trims() {
        let text = "hello world, this is a service log line with needle inside it";
        let idx = find_ci(text, "needle").unwrap();
        let snip = make_snippet(text, "needle", idx, 6);
        assert!(snip.contains("⟦needle⟧"), "{}", snip);
        let long = format!("{}needle{}", "a".repeat(100), "b".repeat(100));
        let idx2 = find_ci(&long, "needle").unwrap();
        let snip2 = make_snippet(&long, "needle", idx2, 6);
        assert!(snip2.starts_with('…') && snip2.ends_with('…'), "{}", snip2);
        assert!(snip2.contains("⟦needle⟧"));
    }

    #[test]
    fn parse_log_line_skips_invalid() {
        assert!(parse_log_line("not json").is_none());
        assert!(parse_log_line("").is_none());
        /* [UC-089] 目录缓存复用下连续追加多行不丢内容；外部覆盖/轮转后仍能写入 */
        let dir = std::env::temp_dir().join(format!("lsm-fts-append-test-{}-{}", std::process::id(), crate::util::now_ms()));
        let lines: Vec<String> = (0..5).map(|i| format!("{{\"ts\":{},\"stream\":\"stdout\",\"text\":\"line-{}\"}}", i, i)).collect();
        for l in &lines { append_log_line_at(&dir, "svc", l).unwrap(); }
        let path = dir.join("svc.log");
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(content.lines().count(), 5);
        assert_eq!(content, format!("{}\n", lines.join("\n")));
        /* 模拟外部句柄句柄失效（删除文件）后自动剔除缓存重开或新建成功，不静默丢失后续行 */
        log_io().lock().unwrap().files.remove(&path);
        for l in &lines { append_log_line_at(&dir, "svc", l).unwrap(); }
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 10);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(parse_log_line("{\"ts\":1}").is_none());
        let (ts, stream, text) = parse_log_line("{\"ts\":123,\"stream\":\"stderr\",\"text\":\"boom\"}").unwrap();
        assert_eq!((ts, stream.as_str(), text.as_str()), (123, "stderr", "boom"));
    }

    #[test]
    fn find_ci_is_ascii_case_insensitive_and_byte_safe() {
        let s = "Error: Needle 中文 Needle";
        let idx = find_ci(s, "needle").unwrap();
        assert_eq!(&s[idx..idx + 6], "Needle");
        assert!(find_ci(s, "missing").is_none());
        assert!(find_ci(s, "").is_none());
    }

    #[test]
    fn first_colon_port_matches_js_regex() {
        assert_eq!(first_colon_port("listen EADDRINUSE: address already in use :::3000"), Some(3000));
        assert_eq!(first_colon_port("port:54321"), Some(54321));
        assert_eq!(first_colon_port("foo :123 no"), None);
        assert_eq!(first_colon_port("x :123456 y"), None);
    }

    #[test]
    fn normalize_cluster_text_matches_electron() {
        assert_eq!(
            normalize_cluster_text("2026-12-21T12:34:56.789Z Error: failed at /home/user/app/main.js:42 quote 'abc' \"def\" id deadbeef12 1234.5"),
            "TS Error: failed at P quote Q Q id H N");
        assert_eq!(
            normalize_cluster_text("Error: listen EADDRINUSE: address already in use :::3000"),
            "Error: listen EADDRINUSE: address already in use :::N");
        assert_eq!(
            normalize_cluster_text("Cannot find module 'express' Require stack: - C:\\app\\index.js"),
            "Cannot find module Q Require stack: - P");
        assert_eq!(
            normalize_cluster_text("line1\n\t  line2  0x1f id 12345678"),
            "line1 line2 0x1f id N");
        assert_eq!(
            normalize_cluster_text("Error: bad value 12ab 12.34x v1.2.3"),
            "Error: bad value 12ab N.34x v1.N");
        assert_eq!(
            normalize_cluster_text("abc 'unterminated quote ok"),
            "abc 'unterminated quote ok");
        assert!(has_error_word("Error: boom"));
        assert!(!has_error_word("errorless"));
        assert!(!has_error_word("terror"));
    }
    #[test]
    fn batch_core_50ms_200lines_and_batch_write_preserves_500_lines() {
        let dir = std::env::temp_dir().join(format!("lsm-fts-batch-test-{}-{}", std::process::id(), crate::util::now_ms()));
        let mut core = LogBatchCore::default();
        let base_ms = 1_000_000i64;
        let mut write_batches = 0usize;
        let mut emit_batches = 0usize;
        let mut emitted_entries = 0usize;
        for i in 0..500usize {
            let now_ms = base_ms + (i as i64 / 20);   // 500 行分布在 25ms 内（远小于 50ms 窗口）
            let line = format!("{{\"ts\":{},\"stream\":\"stdout\",\"text\":\"line-{}\"}}", base_ms + i as i64, i);
            let entry = serde_json::from_str(&line).unwrap();
            let imm = core.push(&dir, "svc", Some(line), entry, now_ms);
            if imm {
                let (fb, eb) = core.drain();
                for ((d, s), lines) in fb {
                    append_lines_batch_at(&d, &s, &lines).unwrap();
                    write_batches += 1;
                }
                for (_, ev) in eb { emit_batches += 1; emitted_entries += ev.len(); }
            }
        }
        assert!(!core.is_empty(), "未满 200 行且未满 50ms 的尾部余量应留在缓冲中等待定时 flush");
        let (fb, eb) = core.drain();
        for ((d, s), lines) in fb {
            append_lines_batch_at(&d, &s, &lines).unwrap();
            write_batches += 1;
        }
        for (_, ev) in eb { emit_batches += 1; emitted_entries += ev.len(); }

        assert!(write_batches <= 4, "500 行 <50ms 连续写入的落盘批次数应 <=4（200 行一批），实际 {}", write_batches);
        assert!(emit_batches <= 4, "500 行实时事件应合并为 <=4 个 service:logBatch 批次，实际 {}", emit_batches);
        assert_eq!(emitted_entries, 500);
        let content = std::fs::read_to_string(dir.join("svc.log")).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 500);
        assert!(lines[0].contains("line-0\""));
        assert!(lines[499].contains("line-499\""));

        // 清缓冲语义：purge_service 后未落盘行不再写回已清空文件
        core.push(&dir, "svc", Some("{\"ts\":1,\"stream\":\"stdout\",\"text\":\"ghost\"}".into()), json!({"ts":1,"stream":"stdout","text":"ghost"}), base_ms);
        core.purge_service("svc");
        assert!(core.is_empty());
        assert_eq!(std::fs::read_to_string(dir.join("svc.log")).unwrap().lines().count(), 500);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
