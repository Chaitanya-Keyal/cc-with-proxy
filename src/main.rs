//! ccp-router: a local gateway for Claude Code.
//!
//! * Requests for plain Claude model ids (`claude-…`) go to Anthropic unchanged: same path, same
//!   headers (only `Host` and hop-by-hop headers differ), same body bytes. Claude Code's own
//!   login travels with them, which is the gateway flow Anthropic documents.
//! * Requests for prefixed ids (`<source>/<model>`, e.g. `local/qwen3`) go to a model proxy
//!   (such as CLIProxyAPI) with the proxy's client key. The Claude login, the safety-review
//!   request (`safeguards` + its beta) and `metadata` are removed first.
//! * When Anthropic says the subscription limit is reached, `on_limit` decides what happens until
//!   the reset: `deny` (default, nothing changes), `api-key` (use `<api_prefix><model>` on the
//!   proxy) or a proxy model id.
//! * Without a Claude subscription (`subscription = false`): Claude ids go to `default_model` on the
//!   proxy, Anthropic's own rows leave the picker, and `ccp-router env` tells `ccp` how to start
//!   Claude Code without a login (no server-side review, auto mode's check model).
//! * Fast mode: in a session switched on with `ccp-router fast <session>` (the `/fast-gpt`
//!   command), models listed in `fast` go out with `speed: "fast"`, which CLIProxyAPI sends to
//!   OpenAI as the priority tier (Codex's Fast mode). A proxy id ending in `:fast` does the same
//!   for one request, e.g. `ccp -p … --model gpt/gpt-6:fast`.
//!
//! Subcommands: `serve` (default), `picker <out.json>` (write Claude Code `modelPicker` settings
//! from the proxy's model list), `fast <session-id>` (switch Fast mode for a session), `env`
//! (environment for Claude Code, one `KEY=value` per line), `addr`, `check`.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::Incoming,
    header::{HeaderMap, HeaderName, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo},
};
use serde::Deserialize;
use serde_json::{Value, json};

type Body = BoxBody<Bytes, hyper::Error>;
type HttpClient = Client<hyper_rustls::HttpsConnector<HttpConnector>, Full<Bytes>>;

// ---------------------------------------------------------------- config

#[derive(Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
struct Config {
    /// Where the router listens (loopback only).
    listen: String,
    anthropic_url: String,
    /// Base URL of the model proxy (no trailing slash).
    proxy_url: String,
    /// File holding this machine's client key for the proxy.
    proxy_key_file: String,
    /// Whether Claude Code is signed in with a Claude subscription. Without one, Claude ids go to
    /// `default_model` and Anthropic's own rows leave the picker.
    subscription: bool,
    /// Without a subscription: the proxy model Claude Code uses wherever it would pick a Claude
    /// model itself (its starting model, background tasks, subagents).
    default_model: String,
    /// Model for auto mode's safety check (CLAUDE_CODE_AUTO_MODE_MODEL). Without a subscription
    /// and unset, auto mode gets a check model that always fails, so it denies instead of approving.
    auto_mode_model: String,
    /// With a subscription: "deny" | "api-key" | "<prefixed proxy model id>"
    on_limit: String,
    /// Prefix of the proxy's API-key Claude models, used by on_limit = "api-key".
    api_prefix: String,
    /// Optional: Claude Code request class (x-claude-code-request-class) -> proxy model id.
    /// Only used when Claude Code sends hint headers (CLAUDE_CODE_GATEWAY_HINT_HEADERS=1).
    classes: HashMap<String, String>,
    /// Most tools a provider accepts, by model-id prefix (OpenAI-style APIs stop at 128).
    max_tools: HashMap<String, usize>,
    /// MCP servers whose tools to keep first when trimming to max_tools.
    keep_mcp: Vec<String>,
    /// Proxy ids (exact, or ending in `*`) that Fast mode applies to.
    fast: Vec<String>,
    picker: Picker,
}

#[derive(Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
struct Picker {
    /// Labels for sources, in picker order. A source not listed here still shows, under its
    /// prefix, after the listed ones.
    sources: Vec<Source>,
    /// Which Claude model each row behaves like (context, effort levels). First match wins;
    /// `behaves_as = "self"` uses the id without its prefix. Unmatched rows: a Claude id behaves
    /// as itself, anything else as `default_behaves_as`.
    tiers: Vec<Tier>,
    default_behaves_as: String,
    /// Extra rows, e.g. a fixed effort as a CLIProxyAPI suffix: `gpt/gpt-6(high)`.
    extra: Vec<Extra>,
    /// Ids (exact, or ending in `*`) to leave out of the picker.
    hide: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Source {
    prefix: String,
    label: String,
    #[serde(default)]
    description: String,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Tier {
    pattern: String,
    behaves_as: String,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Extra {
    model: String,
    label: String,
    #[serde(default)]
    description: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            listen: "127.0.0.1:18080".into(),
            anthropic_url: "https://api.anthropic.com".into(),
            proxy_url: "http://127.0.0.1:8317".into(),
            proxy_key_file: "~/.config/ccp/proxy-key".into(),
            subscription: true,
            default_model: String::new(),
            auto_mode_model: String::new(),
            on_limit: "deny".into(),
            api_prefix: "api/".into(),
            classes: HashMap::new(),
            max_tools: HashMap::new(),
            keep_mcp: vec![],
            fast: vec![],
            picker: Picker::default(),
        }
    }
}

impl Default for Picker {
    fn default() -> Self {
        Picker {
            sources: vec![],
            tiers: vec![],
            default_behaves_as: "claude-sonnet-5-5".into(),
            extra: vec![],
            hide: vec![],
        }
    }
}

fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(rest),
        None => PathBuf::from(p),
    }
}

fn config_path() -> PathBuf {
    if let Ok(p) = std::env::var("CCP_CONFIG") {
        return PathBuf::from(p);
    }
    let base = std::env::var("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|_| expand("~/.config"));
    base.join("ccp/router.toml")
}

/// Check model ccp gives auto mode when none is set: the router refuses it, so checks fail closed.
const NO_CHECK_MODEL: &str = "ccp/no-auto-mode-model-set-auto_mode_model-in-router.toml";

fn load_config() -> Result<Config, String> {
    let path = config_path();
    let cfg: Config = match std::fs::read_to_string(&path) {
        Ok(s) => toml::from_str(&s).map_err(|e| format!("{}: {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Config::default(),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    validate(&cfg).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(cfg)
}

fn validate(cfg: &Config) -> Result<(), String> {
    if !cfg.subscription && !cfg.default_model.contains('/') {
        return Err("without a subscription, set default_model to a proxy model id (e.g. gpt/gpt-6)".into());
    }
    if !cfg.subscription && !cfg.auto_mode_model.is_empty() && !cfg.auto_mode_model.contains('/') {
        return Err("without a subscription, auto_mode_model must be a proxy model id".into());
    }
    Ok(())
}

/// Environment for Claude Code, for `ccp` to pass on. Empty with a subscription unless
/// `auto_mode_model` is set.
fn launch_env(cfg: &Config) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if !cfg.subscription {
        // Any token stops Claude Code asking for a login; the router never sends it anywhere.
        env.push(("ANTHROPIC_AUTH_TOKEN".into(), "ccp-no-subscription".into()));
        // Anthropic's server-side review needs a Claude login.
        env.push(("CLAUDE_CODE_AUTO_MODE_SERVER".into(), "0".into()));
        env.push(("ANTHROPIC_DEFAULT_MODEL".into(), cfg.default_model.clone()));
    }
    let check = match (cfg.auto_mode_model.as_str(), cfg.subscription) {
        ("", true) => None, // Claude Code's default check model, on the subscription
        ("", false) => Some(NO_CHECK_MODEL.to_string()),
        (m, _) => Some(m.to_string()),
    };
    if let Some(m) = check {
        env.push(("CLAUDE_CODE_AUTO_MODE_MODEL".into(), m));
    }
    env
}

fn read_key(cfg: &Config) -> Result<String, String> {
    let p = expand(&cfg.proxy_key_file);
    let k = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    let k = k.trim().to_string();
    if k.is_empty() {
        return Err(format!("{} is empty", p.display()));
    }
    Ok(k)
}

fn glob(pattern: &str, s: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => s.starts_with(prefix),
        None => pattern == s,
    }
}

// ---------------------------------------------------------------- state

struct State {
    cfg: Config,
    proxy_key: HeaderValue,
    client: HttpClient,
    /// Unix seconds until which the subscription is paused (limit reached).
    paused_until: Mutex<Option<u64>>,
    /// Claude Code sessions with Fast mode on (forgotten when the router restarts).
    fast_sessions: Mutex<std::collections::HashSet<String>>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl State {
    fn paused(&self) -> Option<u64> {
        let mut p = self.paused_until.lock().unwrap();
        match *p {
            Some(t) if t > now() => Some(t),
            Some(_) => {
                *p = None;
                eprintln!("ccp-router: subscription limit reset, back to Anthropic");
                None
            }
            None => None,
        }
    }
}

fn client() -> HttpClient {
    let https = hyper_rustls::HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .enable_http2()
        .build();
    Client::builder(TokioExecutor::new()).pool_idle_timeout(Duration::from_secs(90)).build(https)
}

// ---------------------------------------------------------------- routing

#[derive(Debug, Clone, PartialEq)]
enum Route {
    Anthropic,
    Proxy(String),
}

/// Pure routing decision, separate so it can be tested.
fn decide(cfg: &Config, model: Option<&str>, class: Option<&str>, paused: bool) -> Route {
    if let Some(m) = model
        && m.contains('/') {
            return Route::Proxy(m.to_string());
        }
    if let Some(target) = class.and_then(|c| cfg.classes.get(c)) {
        return Route::Proxy(target.clone());
    }
    if !cfg.subscription && model.is_some() {
        return Route::Proxy(cfg.default_model.clone());
    }
    match (model, paused, cfg.on_limit.as_str()) {
        (Some(m), true, "api-key") => Route::Proxy(format!("{}{}", cfg.api_prefix, m)),
        (Some(_), true, "deny") | (None, _, _) | (_, false, _) => Route::Anthropic,
        (Some(_), true, target) => Route::Proxy(target.to_string()),
    }
}

const HOP_BY_HOP: [&str; 9] = [
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
    "transfer-encoding", "upgrade", "host",
];

fn copy_headers(src: &HeaderMap, drop: &[&str]) -> HeaderMap {
    let mut out = HeaderMap::with_capacity(src.len());
    for (k, v) in src {
        let name = k.as_str();
        if HOP_BY_HOP.contains(&name) || drop.contains(&name) {
            continue;
        }
        out.append(k.clone(), v.clone());
    }
    out
}

/// Remove anthropic-beta values that only make sense on Anthropic with a claude.ai login.
fn filter_beta(v: &str) -> String {
    v.split(',')
        .map(str::trim)
        .filter(|b| !b.is_empty() && !b.starts_with("oauth-") && !b.starts_with("dangerous-tool-use"))
        .collect::<Vec<_>>()
        .join(",")
}

const FAST: &str = ":fast";

/// Body for the proxy route: new model, no safety-review request, no account metadata, and
/// deferred tools resolved the way Anthropic's server would (see `resolve_deferred_tools`).
/// `speed: "fast"` (a faster, dearer tier) goes out only for a `:fast` id, or for a model listed in
/// `fast` when the session has Fast mode on; never because Claude Code sent it.
fn proxy_body(bytes: &Bytes, model: &str, cfg: &Config, fast_session: bool) -> Bytes {
    match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(mut o)) => {
            o.remove("safeguards");
            o.remove("metadata");
            o.remove("speed");
            let (model, suffix) = match model.strip_suffix(FAST) {
                Some(base) => (base, true),
                None => (model, false),
            };
            if suffix || (fast_session && cfg.fast.iter().any(|f| glob(f, model))) {
                o.insert("speed".into(), Value::String("fast".into()));
            }
            o.insert("model".into(), Value::String(model.to_string()));
            let used = resolve_deferred_tools(&mut o);
            let max = cfg.max_tools.iter().filter(|(p, _)| model.starts_with(p.as_str())).map(|(_, n)| *n).min();
            if let Some(max) = max {
                trim_tools(&mut o, max, &used, &cfg.keep_mcp);
            }
            Bytes::from(serde_json::to_vec(&Value::Object(o)).unwrap_or_default())
        }
        _ => bytes.clone(),
    }
}

/// Claude Code sends most MCP tools with `defer_loading: true`; the model finds them with its
/// ToolSearch tool, and Anthropic's server expands the `tool_reference` blocks in the result.
/// Other providers know neither (and OpenAI-style APIs take at most 128 tools), so: drop the
/// deferred tools nobody has asked for yet, keep the ones a `tool_reference` or earlier
/// `tool_use` names (without the flag), and turn each `tool_reference` into a short text block.
fn resolve_deferred_tools(o: &mut serde_json::Map<String, Value>) -> std::collections::HashSet<String> {
    let mut wanted = std::collections::HashSet::new();
    if let Some(msgs) = o.get_mut("messages").and_then(Value::as_array_mut) {
        for m in msgs.iter_mut() {
            let Some(content) = m.get_mut("content").and_then(Value::as_array_mut) else { continue };
            for block in content.iter_mut() {
                if block.get("type").and_then(Value::as_str) == Some("tool_use")
                    && let Some(n) = block.get("name").and_then(Value::as_str) {
                        wanted.insert(n.to_string());
                    }
                let Some(inner) = block.get_mut("content").and_then(Value::as_array_mut) else { continue };
                for c in inner.iter_mut() {
                    if c.get("type").and_then(Value::as_str) == Some("tool_reference") {
                        let name = c.get("tool_name").and_then(Value::as_str).unwrap_or("").to_string();
                        *c = json!({"type": "text", "text": format!("Tool {name} is now available.")});
                        wanted.insert(name);
                    }
                }
            }
        }
    }
    if let Some(tools) = o.get_mut("tools").and_then(Value::as_array_mut) {
        let before = tools.len();
        let deferred_in = tools.iter().filter(|t| t.get("defer_loading").and_then(Value::as_bool) == Some(true)).count();
        let ts_in = tools.iter().any(|t| t.get("name").and_then(Value::as_str) == Some("ToolSearch"));
        tools.retain_mut(|t| {
            let deferred = t.get("defer_loading").and_then(Value::as_bool) == Some(true);
            if !deferred {
                return true;
            }
            let keep = t.get("name").and_then(Value::as_str).is_some_and(|n| wanted.contains(n));
            if keep
                && let Some(obj) = t.as_object_mut() {
                    obj.remove("defer_loading");
                }
            keep
        });
        if std::env::var_os("CCP_TOOL_LOG").is_some() {
            eprintln!("tools: {before} in ({deferred_in} deferred, ToolSearch {ts_in}), {} out", tools.len());
        }
    }
    wanted
}

/// Cut the tool list to `max` for providers with a limit. Order of preference: Claude Code's
/// own tools, tools already used in this conversation, MCP servers listed in `keep_mcp` (in that
/// order), then the rest as Claude Code sent them.
fn trim_tools(o: &mut serde_json::Map<String, Value>, max: usize, used: &std::collections::HashSet<String>, keep_mcp: &[String]) {
    let Some(tools) = o.get_mut("tools").and_then(Value::as_array_mut) else { return };
    if tools.len() <= max {
        return;
    }
    let rank = |t: &Value| -> (usize, usize) {
        let name = t.get("name").and_then(Value::as_str).unwrap_or("");
        if !name.starts_with("mcp__") {
            return (0, 0);
        }
        if used.contains(name) {
            return (1, 0);
        }
        let server = name.trim_start_matches("mcp__").split("__").next().unwrap_or("");
        match keep_mcp.iter().position(|k| k == server) {
            Some(i) => (2, i),
            None => (3, 0),
        }
    };
    let total = tools.len();
    let mut indexed: Vec<(usize, Value)> = std::mem::take(tools).into_iter().enumerate().collect();
    indexed.sort_by_key(|(i, t)| (rank(t), *i));
    indexed.truncate(max);
    indexed.sort_by_key(|(i, _)| *i);
    *tools = indexed.into_iter().map(|(_, t)| t).collect();
    eprintln!("ccp-router: sent {max} of {total} tools (provider limit); built-in tools kept first");
}

fn error_response(status: StatusCode, msg: &str) -> Response<Body> {
    let body = json!({"type": "error", "error": {"type": "api_error", "message": format!("ccp-router: {msg}")}});
    let mut r = Response::new(full(Bytes::from(body.to_string())));
    *r.status_mut() = status;
    r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
    r
}

fn full(b: Bytes) -> Body {
    Full::new(b).map_err(|never| match never {}).boxed()
}

fn upstream_uri(base: &str, path: &str) -> Result<hyper::Uri, String> {
    format!("{}{}", base.trim_end_matches('/'), path).parse().map_err(|e| format!("bad upstream url: {e}"))
}

async fn send(st: &State, method: Method, uri: hyper::Uri, headers: HeaderMap, body: Bytes) -> Response<Body> {
    let mut req = Request::new(Full::new(body));
    *req.method_mut() = method;
    *req.uri_mut() = uri;
    *req.headers_mut() = headers;
    match st.client.request(req).await {
        Ok(resp) => {
            let (mut parts, body) = resp.into_parts();
            parts.headers = copy_headers(&parts.headers, &[]);
            Response::from_parts(parts, body.boxed())
        }
        Err(e) => error_response(StatusCode::BAD_GATEWAY, &format!("upstream unreachable: {e}")),
    }
}

/// Note a subscription limit from Anthropic's response headers.
fn watch_limit(st: &State, resp: &Response<Body>) {
    let h = resp.headers();
    let status = h.get("anthropic-ratelimit-unified-status").and_then(|v| v.to_str().ok());
    if resp.status() == StatusCode::TOO_MANY_REQUESTS && status == Some("rejected") {
        let reset = h
            .get("anthropic-ratelimit-unified-reset")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|t| *t > now())
            .unwrap_or_else(|| now() + 15 * 60);
        let mut p = st.paused_until.lock().unwrap();
        if *p != Some(reset) {
            eprintln!("ccp-router: subscription limit reached until {reset} (unix); on_limit = {}", st.cfg.on_limit);
        }
        *p = Some(reset);
    } else if resp.status().is_success() {
        *st.paused_until.lock().unwrap() = None;
    }
}

async fn handle(req: Request<Incoming>, st: Arc<State>) -> Result<Response<Body>, hyper::Error> {
    let started = Instant::now();
    let (parts, body) = req.into_parts();
    let path = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());

    if let Some(cmd) = path.strip_prefix("/_ccp/") {
        return Ok(internal(cmd, &parts.method, &st).await);
    }

    let bytes = body.collect().await?.to_bytes();
    let model = if bytes.is_empty() {
        None
    } else {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|v| v.get("model").and_then(Value::as_str).map(String::from))
    };
    let class = parts.headers.get("x-claude-code-request-class").and_then(|v| v.to_str().ok()).map(String::from);
    let route = decide(&st.cfg, model.as_deref(), class.as_deref(), st.paused().is_some());
    let fast_session = parts
        .headers
        .get("x-claude-code-session-id")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| st.fast_sessions.lock().unwrap().contains(s));
    let fast = match &route {
        Route::Proxy(m) => m.ends_with(FAST) || (fast_session && st.cfg.fast.iter().any(|f| glob(f, m))),
        Route::Anthropic => false,
    };

    let resp = match &route {
        Route::Proxy(m) if m == NO_CHECK_MODEL => error_response(
            StatusCode::BAD_REQUEST,
            "auto mode has no safety-check model: set auto_mode_model in ccp's router.toml, or use Manual mode",
        ),
        Route::Anthropic => match upstream_uri(&st.cfg.anthropic_url, &path) {
            Ok(uri) => {
                // Without a subscription only model-less calls get here; send no credentials.
                let drop: &[&str] = if st.cfg.subscription { &[] } else { &["authorization", "x-api-key", "cookie"] };
                let headers = copy_headers(&parts.headers, drop);
                let r = send(&st, parts.method.clone(), uri, headers, bytes).await;
                watch_limit(&st, &r);
                r
            }
            Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &e),
        },
        Route::Proxy(target) => match upstream_uri(&st.cfg.proxy_url, &path) {
            Ok(uri) => {
                let mut headers =
                    copy_headers(&parts.headers, &["authorization", "x-api-key", "cookie", "anthropic-beta", "content-length"]);
                if let Some(beta) = parts.headers.get("anthropic-beta").and_then(|v| v.to_str().ok()) {
                    let kept = filter_beta(beta);
                    if !kept.is_empty()
                        && let Ok(v) = HeaderValue::from_str(&kept) {
                            headers.insert(HeaderName::from_static("anthropic-beta"), v);
                        }
                }
                headers.insert(HeaderName::from_static("x-api-key"), st.proxy_key.clone());
                let body = if bytes.is_empty() { bytes } else { proxy_body(&bytes, target, &st.cfg, fast_session) };
                send(&st, parts.method.clone(), uri, headers, body).await
            }
            Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &e),
        },
    };

    let where_ = match &route {
        Route::Anthropic => "anthropic".to_string(),
        Route::Proxy(m) if m == NO_CHECK_MODEL => "refused (no auto_mode_model)".to_string(),
        Route::Proxy(m) if fast => format!("proxy {m} (fast)"),
        Route::Proxy(m) => format!("proxy {m}"),
    };
    eprintln!(
        "{} {} model={} class={} -> {} {} {}ms",
        parts.method,
        parts.uri.path(),
        model.as_deref().unwrap_or("-"),
        class.as_deref().unwrap_or("-"),
        where_,
        resp.status().as_u16(),
        started.elapsed().as_millis()
    );
    Ok(resp)
}

async fn internal(cmd: &str, method: &Method, st: &State) -> Response<Body> {
    if let Some(session) = cmd.strip_prefix("fast/") {
        // Fast mode for one Claude Code session: POST toggles, GET reads (for status lines).
        if session.is_empty() || !session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return error_response(StatusCode::BAD_REQUEST, "bad session id");
        }
        let mut set = st.fast_sessions.lock().unwrap();
        let on = match *method {
            Method::POST if set.remove(session) => false,
            Method::POST => set.insert(session.to_string()),
            _ => set.contains(session),
        };
        let body = json!({"fast": on, "models": st.cfg.fast});
        let mut r = Response::new(full(Bytes::from(body.to_string())));
        r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
        return r;
    }
    match cmd {
        "status" => {
            let body = json!({"paused_until": st.paused(), "subscription": st.cfg.subscription, "on_limit": st.cfg.on_limit, "proxy_url": st.cfg.proxy_url});
            let mut r = Response::new(full(Bytes::from(body.to_string())));
            r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
            r
        }
        _ => error_response(StatusCode::NOT_FOUND, "unknown internal path"),
    }
}

// ---------------------------------------------------------------- picker

async fn proxy_models(cfg: &Config, key: &str) -> Result<Vec<(String, String)>, String> {
    let c = client();
    let mut req = Request::new(Full::new(Bytes::new()));
    *req.uri_mut() = upstream_uri(&cfg.proxy_url, "/v1/models")?;
    req.headers_mut().insert("x-api-key", HeaderValue::from_str(key).map_err(|e| e.to_string())?);
    req.headers_mut().insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
    let resp = tokio::time::timeout(Duration::from_secs(10), c.request(req))
        .await
        .map_err(|_| "model proxy timed out".to_string())?
        .map_err(|e| format!("model proxy unreachable: {e}"))?;
    let status = resp.status();
    let body = resp.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
    if !status.is_success() {
        return Err(format!("model proxy returned {status}"));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let data = v.get("data").and_then(Value::as_array).ok_or("no data in model list")?;
    Ok(data
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_string();
            let name = m.get("display_name").and_then(Value::as_str).unwrap_or(&id).to_string();
            Some((id, name))
        })
        .collect())
}

fn build_picker(cfg: &Config, models: &[(String, String)]) -> Value {
    let p = &cfg.picker;
    let bare = |id: &str| id.split_once('/').map(|x| x.1).unwrap_or(id).to_string();
    let behaves = |id: &str| -> String {
        match p.tiers.iter().find(|t| glob(&t.pattern, id)) {
            Some(t) if t.behaves_as == "self" => bare(id),
            Some(t) => t.behaves_as.clone(),
            None if bare(id).starts_with("claude-") => bare(id),
            None => p.default_behaves_as.clone(),
        }
    };
    // Group: position in `sources`, else after them, by prefix.
    let group = |id: &str| -> (usize, String, String, String) {
        let prefix = id.split_once('/').map(|x| format!("{}/", x.0)).unwrap_or_default();
        match p.sources.iter().position(|s| id.starts_with(&s.prefix)) {
            Some(i) => (i, prefix, p.sources[i].label.clone(), p.sources[i].description.clone()),
            None => (p.sources.len(), prefix.clone(), prefix.trim_end_matches('/').to_string(), String::new()),
        }
    };
    let mut rows: Vec<((usize, String), String, Value)> = Vec::new();
    for (id, name) in models {
        // Ids without a prefix would be routed to Anthropic, not the proxy: leave them out.
        if !id.contains('/') || p.hide.iter().any(|h| glob(h, id)) {
            continue;
        }
        let (i, prefix, label, desc) = group(id);
        let row = json!({"model": id, "label": format!("{label} · {name}"), "description": desc, "behavesAs": behaves(id)});
        rows.push(((i, prefix), name.to_lowercase(), row));
    }
    for e in &p.extra {
        let (i, prefix, _, desc) = group(&e.model);
        let desc = e.description.clone().unwrap_or(desc);
        let base = e.model.split('(').next().unwrap_or(&e.model);
        let row = json!({"model": e.model, "label": e.label, "description": desc, "behavesAs": behaves(base)});
        rows.push(((i, prefix), e.label.to_lowercase(), row));
    }
    rows.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    // Without a subscription Claude Code's own rows (Opus, Sonnet, ...) would only be default_model.
    json!({"modelPicker": {"replaceBuiltInOptions": !cfg.subscription, "options": rows.into_iter().map(|r| r.2).collect::<Vec<_>>()}})
}

// ---------------------------------------------------------------- main

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cfg = match load_config() {
        Ok(c) => c,
        Err(e) => die(&format!("config: {e}")),
    };
    match args.first().map(String::as_str) {
        None | Some("serve") => serve(cfg).await,
        Some("picker") => {
            let out = args.get(1).unwrap_or_else(|| die("usage: ccp-router picker <out.json>"));
            let key = read_key(&cfg).unwrap_or_else(|e| die(&e));
            let models = proxy_models(&cfg, &key).await.unwrap_or_else(|e| die(&e));
            for (id, _) in &models {
                if id.contains("claude-fable") {
                    eprintln!("ccp-router: {id}: Claude Code hides ids containing \"claude-fable\" on plans without Fable; give it another name on the proxy (e.g. fable-5-2)");
                }
            }
            let picker = build_picker(&cfg, &models);
            let n = picker["modelPicker"]["options"].as_array().map(Vec::len).unwrap_or(0);
            let tmp = format!("{out}.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&picker).unwrap()).unwrap_or_else(|e| die(&e.to_string()));
            std::fs::rename(&tmp, out).unwrap_or_else(|e| die(&e.to_string()));
            println!("{n} proxy models in the picker");
        }
        Some("check") => {
            println!("config ok: {}", config_path().display());
        }
        Some("addr") => println!("{}", cfg.listen),
        Some("env") => {
            for (k, v) in launch_env(&cfg) {
                println!("{k}={v}");
            }
        }
        Some("fast") => {
            let session = args.get(1).filter(|s| !s.is_empty()).unwrap_or_else(|| die("usage: ccp-router fast <session-id>"));
            let c = client();
            let uri = upstream_uri(&format!("http://{}", cfg.listen), &format!("/_ccp/fast/{session}")).unwrap_or_else(|e| die(&e));
            let mut req = Request::new(Full::new(Bytes::new()));
            *req.method_mut() = Method::POST;
            *req.uri_mut() = uri;
            let resp = c.request(req).await.unwrap_or_else(|_| die("the router isn't running (start a ccp session first)"));
            let ok = resp.status().is_success();
            let body = resp.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
            if !ok {
                die(&String::from_utf8_lossy(&body));
            }
            let v: Value = serde_json::from_slice(&body).unwrap_or_default();
            let models: Vec<&str> = v["models"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            match (v["fast"].as_bool(), models.is_empty()) {
                (Some(_), true) => println!("Fast mode: no models listed under `fast` in {}", config_path().display()),
                (Some(true), false) => println!("Fast mode on for this session: {} (faster, uses more of your plan)", models.join(", ")),
                _ => println!("Fast mode off for this session"),
            }
        }
        Some(other) => die(&format!("unknown command {other}; use serve, picker <out.json>, fast <session-id>, env, addr or check")),
    }
}

fn die(msg: &str) -> ! {
    eprintln!("ccp-router: {msg}");
    std::process::exit(1)
}

async fn serve(cfg: Config) {
    let key = read_key(&cfg).unwrap_or_else(|e| die(&e));
    let proxy_key = HeaderValue::from_str(&key).unwrap_or_else(|_| die("proxy key has invalid characters"));
    let addr: std::net::SocketAddr = cfg.listen.parse().unwrap_or_else(|e| die(&format!("listen: {e}")));
    if !addr.ip().is_loopback() {
        die("listen must be a loopback address");
    }
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap_or_else(|e| die(&format!("bind {addr}: {e}")));
    eprintln!("ccp-router listening on {addr}; proxy {}; subscription {}; on_limit {}", cfg.proxy_url, cfg.subscription, cfg.on_limit);
    let st = Arc::new(State {
        cfg,
        proxy_key,
        client: client(),
        paused_until: Mutex::new(None),
        fast_sessions: Mutex::new(Default::default()),
    });
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("accept: {e}");
                continue;
            }
        };
        let st = st.clone();
        tokio::spawn(async move {
            let svc = service_fn(move |req| handle(req, st.clone()));
            if let Err(e) = http1::Builder::new().keep_alive(true).serve_connection(TokioIo::new(stream), svc).await
                && !e.is_incomplete_message() {
                    eprintln!("connection: {e}");
                }
        });
    }
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(on_limit: &str) -> Config {
        Config { on_limit: on_limit.into(), ..Config::default() }
    }

    #[test]
    fn routes() {
        let c = cfg("deny");
        assert_eq!(decide(&c, Some("claude-opus-5-5"), None, false), Route::Anthropic);
        assert_eq!(decide(&c, Some("local/qwen3"), None, false), Route::Proxy("local/qwen3".into()));
        assert_eq!(decide(&c, Some("api/claude-opus-5-5"), None, false), Route::Proxy("api/claude-opus-5-5".into()));
        assert_eq!(decide(&c, None, None, true), Route::Anthropic);
        // deny: limit changes nothing
        assert_eq!(decide(&c, Some("claude-opus-5-5"), None, true), Route::Anthropic);
        // api-key: same model on the API key
        let c = cfg("api-key");
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), None, true), Route::Proxy("api/claude-haiku-5-5".into()));
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), None, false), Route::Anthropic);
        // a proxy model
        let c = cfg("local/qwen3");
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), None, true), Route::Proxy("local/qwen3".into()));
        // a prefixed model is never rerouted
        assert_eq!(decide(&c, Some("gpt/gpt-6"), None, true), Route::Proxy("gpt/gpt-6".into()));
    }

    #[test]
    fn no_subscription() {
        let c = Config { subscription: false, default_model: "gpt/gpt-6".into(), ..Config::default() };
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), None, false), Route::Proxy("gpt/gpt-6".into()));
        assert_eq!(decide(&c, Some("local/qwen3"), None, false), Route::Proxy("local/qwen3".into()));
        assert_eq!(decide(&c, None, None, false), Route::Anthropic);
        // launch environment
        let get = |c: &Config, k: &str| launch_env(c).into_iter().find(|(n, _)| n == k).map(|(_, v)| v);
        assert!(launch_env(&Config::default()).is_empty());
        assert!(get(&c, "ANTHROPIC_AUTH_TOKEN").is_some());
        assert_eq!(get(&c, "CLAUDE_CODE_AUTO_MODE_SERVER").as_deref(), Some("0"));
        assert_eq!(get(&c, "ANTHROPIC_DEFAULT_MODEL").as_deref(), Some("gpt/gpt-6"));
        assert_eq!(get(&c, "CLAUDE_CODE_AUTO_MODE_MODEL").as_deref(), Some(NO_CHECK_MODEL));
        let m = Config { auto_mode_model: "gpt/gpt-6-mini".into(), ..c.clone() };
        assert_eq!(get(&m, "CLAUDE_CODE_AUTO_MODE_MODEL").as_deref(), Some("gpt/gpt-6-mini"));
        // settings that can't work
        assert!(validate(&m).is_ok());
        assert!(validate(&Config { subscription: false, ..Config::default() }).is_err());
        assert!(validate(&Config { auto_mode_model: "claude-sonnet-5".into(), ..c.clone() }).is_err());
        // the picker drops Anthropic's own rows without a subscription
        assert_eq!(build_picker(&c, &[])["modelPicker"]["replaceBuiltInOptions"], true);
        assert_eq!(build_picker(&Config::default(), &[])["modelPicker"]["replaceBuiltInOptions"], false);
    }

    #[test]
    fn classes() {
        let mut c = cfg("deny");
        c.classes.insert("title".into(), "local/qwen3-small".into());
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), Some("title"), false), Route::Proxy("local/qwen3-small".into()));
        assert_eq!(decide(&c, Some("claude-haiku-5-5"), Some("main"), false), Route::Anthropic);
    }

    #[test]
    fn beta_filter() {
        assert_eq!(filter_beta("oauth-2025-04-20, dangerous-tool-use-2026-09-03,context-1m-2025-08-07"), "context-1m-2025-08-07");
        assert_eq!(filter_beta("oauth-2025-04-20"), "");
    }

    #[test]
    fn body_rewrite() {
        let b = Bytes::from(r#"{"model":"claude-x","safeguards":{"a":1},"metadata":{"user_id":"u"},"messages":[]}"#);
        let out: Value = serde_json::from_slice(&proxy_body(&b, "local/qwen3", &Config::default(), false)).unwrap();
        assert_eq!(out["model"], "local/qwen3");
        assert!(out.get("safeguards").is_none() && out.get("metadata").is_none());
        assert!(out.get("messages").is_some());
    }

    #[test]
    fn fast_mode() {
        let speed = |model: &str, cfg: &Config, session: bool| -> (Value, Value) {
            let b = Bytes::from(r#"{"model":"claude-x","speed":"fast","messages":[]}"#);
            let out: Value = serde_json::from_slice(&proxy_body(&b, model, cfg, session)).unwrap();
            (out["model"].clone(), out.get("speed").cloned().unwrap_or(Value::Null))
        };
        let c = Config { fast: vec!["gpt/gpt-6".into()], ..Config::default() };
        // a :fast id, session or not
        assert_eq!(speed("gpt/gpt-5:fast", &c, false), (json!("gpt/gpt-5"), json!("fast")));
        // session on: only listed models
        assert_eq!(speed("gpt/gpt-6", &c, true), (json!("gpt/gpt-6"), json!("fast")));
        assert_eq!(speed("gpt/gpt-5", &c, true), (json!("gpt/gpt-5"), Value::Null));
        // session off: never, even though Claude Code sent speed
        assert_eq!(speed("gpt/gpt-6", &c, false), (json!("gpt/gpt-6"), Value::Null));
    }

    #[test]
    fn deferred_tools() {
        let b = Bytes::from(r#"{"model":"x","tools":[{"name":"Bash"},{"name":"mcp__a__b","defer_loading":true},{"name":"mcp__a__c","defer_loading":true},{"name":"mcp__a__d","defer_loading":true}],
          "messages":[{"role":"assistant","content":[{"type":"tool_use","id":"1","name":"mcp__a__d","input":{}}]},
                      {"role":"user","content":[{"type":"tool_result","tool_use_id":"1","content":[{"type":"tool_reference","tool_name":"mcp__a__b"}]}]}]}"#);
        let out: Value = serde_json::from_slice(&proxy_body(&b, "local/x", &Config::default(), false)).unwrap();
        let names: Vec<&str> = out["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Bash", "mcp__a__b", "mcp__a__d"]);
        assert!(out["tools"][1].get("defer_loading").is_none());
        assert_eq!(out["messages"][1]["content"][0]["content"][0]["type"], "text");
    }

    #[test]
    fn tool_limit() {
        let mut tools = vec![json!({"name": "Bash"}), json!({"name": "Read"})];
        for i in 0..200 {
            tools.push(json!({"name": format!("mcp__big__t{i}")}));
        }
        tools.push(json!({"name": "mcp__fav__x"}));
        tools.push(json!({"name": "mcp__used__y"}));
        let body = json!({"model": "m", "tools": tools, "messages": [{"role": "assistant", "content": [{"type": "tool_use", "id": "1", "name": "mcp__used__y", "input": {}}]}]});
        let cfg = Config {
            keep_mcp: vec!["fav".into()],
            max_tools: HashMap::from([("gpt/".to_string(), 128)]),
            ..Config::default()
        };
        let out: Value = serde_json::from_slice(&proxy_body(&Bytes::from(body.to_string()), "gpt/gpt-6", &cfg, false)).unwrap();
        let names: Vec<&str> = out["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names.len(), 128);
        assert!(names.contains(&"Bash") && names.contains(&"mcp__fav__x") && names.contains(&"mcp__used__y"));
        // no limit for other prefixes
        let out: Value = serde_json::from_slice(&proxy_body(&Bytes::from(body.to_string()), "local/qwen", &cfg, false)).unwrap();
        assert_eq!(out["tools"].as_array().unwrap().len(), 204);
    }

    #[test]
    fn picker_rows() {
        let mut c = Config::default();
        c.picker.sources = vec![Source { prefix: "api/".into(), label: "API".into(), description: "API credit".into() }];
        c.picker.tiers = vec![Tier { pattern: "gpt/*".into(), behaves_as: "claude-opus-5-5".into() }];
        let models = vec![
            ("local/qwen".to_string(), "Qwen".to_string()),
            ("api/claude-opus-5-5".to_string(), "Opus 5.5".to_string()),
            ("gpt/big".to_string(), "Big".to_string()),
            ("unprefixed".to_string(), "U".to_string()),
        ];
        let p = build_picker(&c, &models);
        let rows = p["modelPicker"]["options"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["label"], "API · Opus 5.5");
        assert_eq!(rows[0]["description"], "API credit");
        assert_eq!(rows[0]["behavesAs"], "claude-opus-5-5");
        assert_eq!(rows[1]["label"], "gpt · Big");
        assert_eq!(rows[1]["behavesAs"], "claude-opus-5-5");
        assert_eq!(rows[2]["label"], "local · Qwen");
        assert_eq!(rows[2]["behavesAs"], "claude-sonnet-5-5");
        assert_eq!(p["modelPicker"]["replaceBuiltInOptions"], false);
    }
}
