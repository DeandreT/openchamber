//! A pasted MCP server snippet read into the editor's fields (`mcpImport.ts`).
//!
//! Accepts the shapes the reference does: `{ "mcpServers": { name: … } }`,
//! OpenCode 2's `{ "mcp": { "servers": { name: … } } }`, OpenCode 1's
//! `{ "mcp": { name: … } }`, `{ name: … }` and a bare server entry. Both
//! OpenCode versions' spellings are read; the result is in OpenCode 2's terms.
//! The error texts are the reference's own English sentences.

use openchamber_native_transport::mcp_config::{McpKind, McpProtocol};
use serde_json::{Map, Value};

/// One server read from a paste (`ImportedMcpResult`). Number fields are the
/// form's text: empty when the paste names no positive number.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ImportedMcp {
    /// `None` when the paste names no server.
    pub(crate) name: Option<String>,
    pub(crate) kind: McpKind,
    pub(crate) command: Vec<String>,
    pub(crate) url: String,
    pub(crate) environment: Vec<(String, String)>,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) oauth_enabled: bool,
    pub(crate) oauth_client_id: String,
    pub(crate) oauth_client_secret: String,
    pub(crate) oauth_scope: String,
    pub(crate) oauth_redirect_uri: String,
    pub(crate) oauth_callback_port: String,
    pub(crate) oauth_auth_server_metadata_url: String,
    pub(crate) timeout_startup: String,
    pub(crate) timeout_catalog: String,
    pub(crate) timeout_execution: String,
    /// `None` leaves Code Mode to OpenCode.
    pub(crate) codemode: Option<bool>,
    pub(crate) disabled: bool,
    pub(crate) protocol: McpProtocol,
}

type Object = Map<String, Value>;

/// The first of `keys` that holds a non-blank string, trimmed.
fn read_string(source: Option<&Object>, keys: &[&str]) -> String {
    source
        .and_then(|source| {
            keys.iter().find_map(|key| {
                source
                    .get(*key)?
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
        })
        .unwrap_or_default()
        .to_owned()
}

/// The first of `keys` that reads as a positive whole number.
fn read_numeric(source: Option<&Object>, keys: &[&str]) -> String {
    source
        .and_then(|source| {
            keys.iter()
                .map(|key| positive_integer(source.get(*key)))
                .find(|value| !value.is_empty())
        })
        .unwrap_or_default()
}

/// `Number(text)` for a non-blank string: decimal, `Infinity`, or a
/// `0x`/`0o`/`0b` integer. `None` where JavaScript gives `NaN`.
fn js_number(text: &str) -> Option<f64> {
    let text = text.trim();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = text
            .strip_prefix(prefix)
            .or_else(|| text.strip_prefix(&prefix.to_uppercase()))
        {
            return u128::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    let unsigned = text.trim_start_matches(['+', '-']);
    if unsigned == "Infinity" {
        return Some(if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    // Rust also reads `inf` and `nan`, which JavaScript does not.
    if !unsigned.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return None;
    }
    text.parse().ok()
}

/// A positive number as a whole-number string (`positiveInteger`).
fn positive_integer(value: Option<&Value>) -> String {
    let number = match value {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) if !text.trim().is_empty() => js_number(text),
        _ => None,
    };
    number
        .filter(|number| number.is_finite() && *number > 0.0)
        .map(|number| number.floor().to_string())
        .unwrap_or_default()
}

fn string_array(value: Option<&Value>) -> Option<Vec<String>> {
    value?
        .as_array()?
        .iter()
        .map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn build_command(raw: &Object) -> Vec<String> {
    let args = string_array(raw.get("args"));
    if let Some(command) = string_array(raw.get("command")) {
        return [command, args.unwrap_or_default()].concat();
    }
    if let Some(command) = raw
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|command| !command.is_empty())
    {
        let parts = command.split_whitespace().map(str::to_owned).collect();
        return [parts, args.unwrap_or_default()].concat();
    }
    args.unwrap_or_default()
}

/// The first of `keys` holding an object with string values (`buildEnv`).
fn build_env(raw: &Object, keys: &[&str]) -> Vec<(String, String)> {
    for key in keys {
        let Some(record) = raw.get(*key).and_then(Value::as_object) else {
            continue;
        };
        let entries: Vec<(String, String)> = record
            .iter()
            .filter(|(key, _)| !key.is_empty())
            .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
            .collect();
        if !entries.is_empty() {
            return entries;
        }
    }
    Vec::new()
}

/// JavaScript truthiness.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// OpenCode 2 says `disabled`, OpenCode 1 said `enabled`; neither means on.
fn build_disabled(raw: &Object) -> bool {
    match raw.get("disabled") {
        Some(Value::Bool(disabled)) => *disabled,
        _ => raw.get("enabled").is_some_and(|enabled| !truthy(enabled)),
    }
}

fn build_result(name: Option<String>, kind: McpKind, raw: &Object) -> ImportedMcp {
    // OAuth is snake_case in OpenCode 2 and camelCase in OpenCode 1.
    let oauth = raw.get("oauth").and_then(Value::as_object);
    let oauth_client_id = read_string(oauth, &["client_id", "clientId"]);
    let oauth_client_secret = read_string(oauth, &["client_secret", "clientSecret"]);
    let oauth_scope = read_string(oauth, &["scope"]);
    let oauth_redirect_uri = read_string(oauth, &["redirect_uri", "redirectUri"]);
    let oauth_callback_port = read_numeric(oauth, &["callback_port", "callbackPort"]);
    let oauth_auth_server_metadata_url = read_string(
        oauth,
        &["auth_server_metadata_url", "authServerMetadataUrl"],
    );
    let oauth_enabled = oauth.is_some()
        && [
            &oauth_client_id,
            &oauth_client_secret,
            &oauth_scope,
            &oauth_redirect_uri,
            &oauth_callback_port,
            &oauth_auth_server_metadata_url,
        ]
        .iter()
        .any(|field| !field.is_empty());
    // OpenCode 1's single timeout covered the whole request.
    let (timeout_startup, timeout_catalog, timeout_execution) = match raw.get("timeout") {
        Some(Value::Object(timeout)) => (
            positive_integer(timeout.get("startup")),
            positive_integer(timeout.get("catalog")),
            positive_integer(timeout.get("execution")),
        ),
        other => (String::new(), String::new(), positive_integer(other)),
    };
    ImportedMcp {
        name,
        kind,
        command: build_command(raw),
        url: raw
            .get("url")
            .and_then(Value::as_str)
            .map(|url| url.trim().to_owned())
            .unwrap_or_default(),
        environment: build_env(raw, &["env", "environment"]),
        headers: build_env(raw, &["headers"]),
        oauth_enabled,
        oauth_client_id,
        oauth_client_secret,
        oauth_scope,
        oauth_redirect_uri,
        oauth_callback_port,
        oauth_auth_server_metadata_url,
        timeout_startup,
        timeout_catalog,
        timeout_execution,
        codemode: raw.get("codemode").and_then(Value::as_bool),
        disabled: build_disabled(raw),
        protocol: raw
            .get("protocol")
            .and_then(Value::as_str)
            .and_then(McpProtocol::from_wire)
            .unwrap_or_default(),
    }
}

fn infer_kind(entry: &Object) -> McpKind {
    match entry.get("type").and_then(Value::as_str) {
        Some("remote") => McpKind::Remote,
        Some("local") => McpKind::Local,
        _ if entry
            .get("url")
            .and_then(Value::as_str)
            .is_some_and(|url| !url.trim().is_empty()) =>
        {
            McpKind::Remote
        }
        _ => McpKind::Local,
    }
}

fn is_server_config(value: &Object) -> bool {
    matches!(
        value.get("type").and_then(Value::as_str),
        Some("local" | "remote")
    ) || value.get("command").is_some_and(Value::is_array)
        || value.get("url").is_some_and(Value::is_string)
        || value.get("args").is_some_and(Value::is_array)
}

/// The one server of a `mcpServers` or `mcp` record, as `label` names it in
/// the errors.
fn single_entry(record: &Object, label: &str, not_an_object: &str) -> Result<ImportedMcp, String> {
    let mut entries = record.iter();
    let (Some((name, entry)), None) = (entries.next(), entries.next()) else {
        return Err(if record.is_empty() {
            format!("{label} object is empty")
        } else {
            format!(
                "Paste one server at a time. Found {} servers in {label}",
                record.len()
            )
        });
    };
    let entry = entry.as_object().ok_or_else(|| not_an_object.to_owned())?;
    Ok(build_result(Some(name.clone()), infer_kind(entry), entry))
}

/// Reads `raw` as one MCP server (`parseImportedMcpSnippet`). The name of a
/// bare server entry without one is `fallback_name`.
pub(crate) fn parse_imported_mcp_snippet(
    raw: &str,
    fallback_name: &str,
) -> Result<ImportedMcp, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("No JSON content provided".to_owned());
    }
    let parsed: Value =
        serde_json::from_str(trimmed).map_err(|error| format!("Invalid JSON: {error}"))?;
    let Some(object) = parsed.as_object() else {
        return Err("Expected a JSON object, not an array or primitive".to_owned());
    };
    if let Some(servers) = object.get("mcpServers").and_then(Value::as_object) {
        return single_entry(servers, "mcpServers", "Server entry is not a valid object");
    }
    let section = object.get("mcp");
    let mcp = section
        .and_then(|section| section.get("servers"))
        .filter(|servers| servers.is_object())
        .or(section);
    if let Some(mcp) = mcp.and_then(Value::as_object) {
        return single_entry(mcp, "mcp", "Server entry in mcp is not a valid object");
    }
    let mut named = object
        .iter()
        .filter(|(key, value)| *key != "mcpServers" && value.is_object());
    if let (Some((name, entry)), None) = (named.next(), named.next())
        && let Some(entry) = entry.as_object()
        && is_server_config(entry)
    {
        return Ok(build_result(Some(name.clone()), infer_kind(entry), entry));
    }
    if is_server_config(object) {
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(fallback_name);
        return Ok(build_result(
            Some(name.to_owned()),
            infer_kind(object),
            object,
        ));
    }
    Err("No recognizable MCP server configuration found in JSON".to_owned())
}

/// A server name as typed (`normalizeMcpServerName`): lowercase letters,
/// digits, `-` and `_`; anything else becomes `-`, one per UTF-16 unit as the
/// reference's regular expression counts.
pub(crate) fn normalize_server_name(value: &str) -> String {
    let mut name = String::with_capacity(value.len());
    for character in value.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() || "-_".contains(character)
        {
            name.push(character);
        } else {
            name.extend(std::iter::repeat_n('-', character.len_utf16()));
        }
    }
    name
}

/// An imported name must also start and end with a letter or digit
/// (`normalizeImportedMcpServerName`).
fn normalize_imported_server_name(value: &str) -> String {
    normalize_server_name(value.trim())
        .trim_matches(['-', '_'])
        .to_owned()
}

/// What an import puts into the form (`applyImportedMcpToDraft`): every
/// field comes from the paste, and a field of the other transport is cleared.
/// A new server takes the paste's name; an existing one keeps its own.
pub(crate) fn apply_imported(
    imported: &ImportedMcp,
    current_name: &str,
    is_new_server: bool,
) -> ImportedMcp {
    let imported_name = imported
        .name
        .as_deref()
        .filter(|name| !name.is_empty())
        .map(normalize_imported_server_name)
        .filter(|name| !name.is_empty());
    let name = match imported_name {
        Some(name) if is_new_server => name,
        _ => current_name.to_owned(),
    };
    let local = imported.kind == McpKind::Local;
    let remote_only = |value: &String| if local { String::new() } else { value.clone() };
    ImportedMcp {
        name: Some(name),
        kind: imported.kind,
        command: if local {
            imported.command.clone()
        } else {
            Vec::new()
        },
        url: remote_only(&imported.url),
        environment: imported.environment.clone(),
        headers: if local {
            Vec::new()
        } else {
            imported.headers.clone()
        },
        oauth_enabled: !local && imported.oauth_enabled,
        oauth_client_id: remote_only(&imported.oauth_client_id),
        oauth_client_secret: remote_only(&imported.oauth_client_secret),
        oauth_scope: remote_only(&imported.oauth_scope),
        oauth_redirect_uri: remote_only(&imported.oauth_redirect_uri),
        oauth_callback_port: remote_only(&imported.oauth_callback_port),
        oauth_auth_server_metadata_url: remote_only(&imported.oauth_auth_server_metadata_url),
        // `startup` only means something for a server OpenCode spawns.
        timeout_startup: if local {
            imported.timeout_startup.clone()
        } else {
            String::new()
        },
        timeout_catalog: imported.timeout_catalog.clone(),
        timeout_execution: imported.timeout_execution.clone(),
        codemode: imported.codemode,
        disabled: imported.disabled,
        protocol: imported.protocol,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn parse(value: Value) -> ImportedMcp {
        parse_imported_mcp_snippet(&value.to_string(), "").expect("an import")
    }

    fn refusal(raw: &str) -> String {
        parse_imported_mcp_snippet(raw, "").expect_err("a refusal")
    }

    fn pairs(entries: &[(&str, &str)]) -> Vec<(String, String)> {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn imports_the_opencode_mcp_wrapper() {
        let result = parse(json!({
            "$schema": "https://opencode.ai/config.json",
            "mcp": {"stitch": {
                "type": "remote",
                "url": "https://stitch.googleapis.com/mcp",
                "enabled": true,
                "headers": {"X-Goog-Api-Key": "test-key"},
            }},
        }));
        assert_eq!(result.name.as_deref(), Some("stitch"));
        assert_eq!(result.kind, McpKind::Remote);
        assert_eq!(result.url, "https://stitch.googleapis.com/mcp");
        assert!(!result.disabled);
        assert_eq!(result.headers, pairs(&[("X-Goog-Api-Key", "test-key")]));
    }

    #[test]
    fn a_v1_paste_is_read() {
        let result = parse(json!({"mcp": {"legacyRemote": {
            "type": "remote",
            "url": "https://legacy.example/mcp",
            "enabled": false,
            "timeout": 12000,
            "oauth": {"clientId": "abc", "clientSecret": "shh", "scope": "read",
                      "redirectUri": "http://localhost/cb"},
        }}}));
        assert!(result.disabled);
        assert_eq!(result.timeout_execution, "12000");
        assert_eq!(result.timeout_catalog, "");
        assert!(result.oauth_enabled);
        assert_eq!(result.oauth_client_id, "abc");
        assert_eq!(result.oauth_client_secret, "shh");
        assert_eq!(result.oauth_redirect_uri, "http://localhost/cb");
    }

    #[test]
    fn a_v2_paste_is_read() {
        let result = parse(json!({"mcp": {"servers": {"nativeRemote": {
            "type": "remote",
            "url": "https://native.example/mcp",
            "disabled": true,
            "codemode": true,
            "timeout": {"catalog": 30000, "execution": 45000},
            "protocol": "auto",
            "oauth": {"client_id": "id", "client_secret": "secret", "scope": "all",
                      "callback_port": 4242,
                      "auth_server_metadata_url":
                          "https://auth.example/.well-known/oauth-authorization-server"},
        }}}}));
        assert_eq!(result.name.as_deref(), Some("nativeRemote"));
        assert!(result.disabled);
        assert_eq!(result.codemode, Some(true));
        assert_eq!(result.timeout_catalog, "30000");
        assert_eq!(result.timeout_execution, "45000");
        assert!(result.oauth_enabled);
        assert_eq!(result.oauth_client_id, "id");
        assert_eq!(result.oauth_client_secret, "secret");
        assert_eq!(result.oauth_callback_port, "4242");
        assert_eq!(
            result.oauth_auth_server_metadata_url,
            "https://auth.example/.well-known/oauth-authorization-server"
        );
        assert_eq!(result.protocol, McpProtocol::Auto);
    }

    #[test]
    fn a_paste_without_codemode_leaves_the_choice_to_opencode() {
        let result = parse(json!({"mcp": {"servers": {"plain": {
            "type": "remote", "url": "https://x.example/mcp"
        }}}}));
        assert_eq!(result.codemode, None);
        assert_eq!(result.protocol, McpProtocol::Legacy);
    }

    #[test]
    fn a_local_v2_server_keeps_its_startup_timeout() {
        let result = parse(json!({"mcp": {"servers": {"local": {
            "type": "local",
            "command": ["npx", "@playwright/mcp"],
            "timeout": {"startup": 8000, "execution": 20000},
        }}}}));
        assert_eq!(result.kind, McpKind::Local);
        assert_eq!(result.timeout_startup, "8000");
        assert_eq!(result.timeout_execution, "20000");
        assert!(!result.disabled);
    }

    #[test]
    fn the_mcp_servers_wrapper_joins_command_and_args() {
        let result = parse(json!({"mcpServers": {"localTool": {
            "command": "node server.js", "args": ["--stdio"],
        }}}));
        assert_eq!(result.name.as_deref(), Some("localTool"));
        assert_eq!(result.kind, McpKind::Local);
        assert_eq!(result.command, ["node", "server.js", "--stdio"]);
    }

    #[test]
    fn several_servers_are_refused() {
        let error = refusal(
            &json!({"mcp": {
                "one": {"type": "remote", "url": "https://one.example/mcp"},
                "two": {"type": "remote", "url": "https://two.example/mcp"},
            }})
            .to_string(),
        );
        assert_eq!(error, "Paste one server at a time. Found 2 servers in mcp");
        assert_eq!(
            refusal(r#"{"mcpServers": {"a": {}, "b": {}, "c": {}}}"#),
            "Paste one server at a time. Found 3 servers in mcpServers"
        );
    }

    #[test]
    fn each_malformed_paste_has_the_reference_reason() {
        assert_eq!(refusal("  \n "), "No JSON content provided");
        assert!(refusal("{nope").starts_with("Invalid JSON: "));
        assert_eq!(
            refusal("[1]"),
            "Expected a JSON object, not an array or primitive"
        );
        assert_eq!(
            refusal("\"text\""),
            "Expected a JSON object, not an array or primitive"
        );
        assert_eq!(
            refusal(r#"{"mcpServers": {}}"#),
            "mcpServers object is empty"
        );
        assert_eq!(
            refusal(r#"{"mcpServers": {"a": 1}}"#),
            "Server entry is not a valid object"
        );
        assert_eq!(refusal(r#"{"mcp": {}}"#), "mcp object is empty");
        assert_eq!(
            refusal(r#"{"mcp": {"servers": "x"}}"#),
            "Server entry in mcp is not a valid object"
        );
        assert_eq!(
            refusal(r#"{"a": {"note": 1}}"#),
            "No recognizable MCP server configuration found in JSON"
        );
        assert_eq!(
            refusal(r#"{"a": {"url": "x"}, "b": {"url": "y"}}"#),
            "No recognizable MCP server configuration found in JSON"
        );
    }

    #[test]
    fn a_named_entry_and_a_bare_entry_are_read() {
        let named = parse(json!({"files": {"command": ["npx", "files"], "args": ["-y"]}}));
        assert_eq!(named.name.as_deref(), Some("files"));
        assert_eq!(named.command, ["npx", "files", "-y"]);

        let bare = parse_imported_mcp_snippet(r#"{"url": " https://bare.test "}"#, "fallback")
            .expect("bare entry");
        assert_eq!(bare.name.as_deref(), Some("fallback"));
        assert_eq!(bare.kind, McpKind::Remote);
        assert_eq!(bare.url, "https://bare.test");
        let titled = parse(json!({"name": " titled ", "args": ["x"]}));
        assert_eq!(titled.name.as_deref(), Some("titled"));
        assert_eq!(titled.kind, McpKind::Local);
    }

    #[test]
    fn fields_follow_the_reference_coercions() {
        let result = parse(json!({"mcpServers": {"s": {
            "command": ["run"],
            "env": {"EMPTY": {}},
            "environment": {"B": "2", "A": "1", "N": 3},
            "timeout": " 1.9e3 ",
            "enabled": 0,
            "oauth": {"client_id": "  ", "callbackPort": "0x10"},
            "protocol": "AUTO",
        }}}));
        // The first record with string values wins, in the paste's order.
        assert_eq!(result.environment, pairs(&[("B", "2"), ("A", "1")]));
        assert_eq!(result.timeout_execution, "1900");
        assert!(result.disabled, "`enabled: 0` is falsy");
        assert_eq!(result.oauth_client_id, "");
        assert_eq!(result.oauth_callback_port, "16");
        assert!(result.oauth_enabled);
        assert_eq!(result.protocol, McpProtocol::Legacy);

        let off = parse(json!({"mcpServers": {"s": {"url": "https://x", "oauth": true}}}));
        assert!(!off.oauth_enabled, "only an object configures OAuth");
        let empty = parse(json!({"mcpServers": {"s": {"url": "https://x", "oauth": {}}}}));
        assert!(!empty.oauth_enabled);
        let negative = parse(json!({"mcpServers": {"s": {"args": [], "timeout": -5}}}));
        assert_eq!(negative.timeout_execution, "");
        assert_eq!(js_number("inf"), None);
        assert_eq!(js_number("-Infinity"), Some(f64::NEG_INFINITY));
    }

    #[test]
    fn a_new_server_takes_the_imported_name_in_the_accepted_form() {
        let result = parse(json!({"mcpServers": {"Roblox_Studio": {
            "command": "cmd.exe", "args": ["/c", "cd /d %LOCALAPPDATA%\\Roblox && .\\mcp.bat"],
        }}}));
        assert_eq!(
            apply_imported(&result, "", true).name.as_deref(),
            Some("roblox_studio")
        );
        let spaced = parse(json!({"mcpServers": {" My Server_ ": {"command": "x"}}}));
        assert_eq!(
            apply_imported(&spaced, "", true).name.as_deref(),
            Some("my-server")
        );
        let other = parse(json!({"mcpServers": {"Other": {"command": "x"}}}));
        assert_eq!(
            apply_imported(&other, "current", false).name.as_deref(),
            Some("current")
        );
        let unusable = parse(json!({"mcpServers": {"__": {"command": "x"}}}));
        assert_eq!(
            apply_imported(&unusable, "draft", true).name.as_deref(),
            Some("draft")
        );
    }

    #[test]
    fn an_import_clears_the_other_transports_fields() {
        let remote = parse(json!({"mcpServers": {"r": {
            "url": "https://r.test", "command": ["ignored"], "headers": {"H": "v"},
            "timeout": {"startup": 1000, "catalog": 2000},
            "oauth": {"client_id": "id"},
        }}}));
        let applied = apply_imported(&remote, "", true);
        assert!(applied.command.is_empty());
        assert_eq!(applied.headers, pairs(&[("H", "v")]));
        assert_eq!(applied.timeout_startup, "");
        assert_eq!(applied.timeout_catalog, "2000");
        assert!(applied.oauth_enabled);

        let local = parse(json!({"mcpServers": {"l": {
            "type": "local", "command": ["x"], "url": "https://ignored",
            "headers": {"H": "v"}, "oauth": {"client_id": "id"},
        }}}));
        let applied = apply_imported(&local, "", true);
        assert_eq!(applied.url, "");
        assert!(applied.headers.is_empty());
        assert!(!applied.oauth_enabled);
        assert_eq!(applied.oauth_client_id, "");
    }

    #[test]
    fn names_are_normalized_per_utf16_unit() {
        assert_eq!(normalize_server_name("My Server!"), "my-server-");
        assert_eq!(normalize_server_name("a😀b"), "a--b");
        assert_eq!(normalize_imported_server_name("  -_Ok_-  "), "ok");
    }
}
