//! The per-tool view of an agent's permission rules, as
//! `packages/ui/src/components/sections/agents/agentPermissionModel.ts`
//! builds it.
//!
//! OpenCode 2 stores an ordered list of `{ action, resource, effect }` rules
//! where the last match wins. The editor shows one row per tool with
//! inherit, allow, ask or deny, plus resource patterns under a row. Because
//! the order is part of the policy, a save edits the list it was read from in
//! place: a changed effect replaces the rule where it stands, a removed row
//! drops its rules, rules the view cannot show (an `*` action with a resource
//! pattern) stay untouched, and only new rules are inserted, at a position
//! that changes nothing but the tool they belong to.

/// What a rule decides.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PermissionEffect {
    Allow,
    Ask,
    Deny,
}

impl PermissionEffect {
    /// The config spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }
}

/// The three effects in the order the editor offers them.
pub const EFFECTS: [PermissionEffect; 3] = [
    PermissionEffect::Allow,
    PermissionEffect::Ask,
    PermissionEffect::Deny,
];

/// One entry of an agent's ordered `permissions` list.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct PermissionRule {
    pub action: String,
    pub resource: String,
    pub effect: PermissionEffect,
}

impl PermissionRule {
    pub fn new(action: &str, resource: &str, effect: PermissionEffect) -> Self {
        Self {
            action: action.to_owned(),
            resource: resource.to_owned(),
            effect,
        }
    }
}

/// Permission actions the built-in OpenCode 2 tools check, in the order the
/// editor lists them.
pub const BUILTIN_ACTIONS: [&str; 12] = [
    "shell",
    "edit",
    "read",
    "glob",
    "grep",
    "patch",
    "webfetch",
    "websearch",
    "skill",
    "subagent",
    "question",
    "external_directory",
];

/// OpenChamber's own agent tools, shown so their rules are discoverable.
pub const OPENCHAMBER_ACTIONS: [&str; 10] = [
    "openchamber",
    "openchamber_schedule",
    "openchamber_web",
    "openchamber_memory",
    "openchamber_knowledge",
    "openchamber_notify",
    "openchamber_usage",
    "openchamber_render",
    "openchamber_image",
    "openchamber_secret",
];

/// OpenCode 1 keys OpenCode 2 no longer checks. Their rules are inert, so
/// the editor neither shows nor writes them back.
const LEGACY_ACTIONS: [&str; 11] = [
    "bash",
    "task",
    "write",
    "list",
    "lsp",
    "todowrite",
    "todoread",
    "multiedit",
    "doom_loop",
    "plan_enter",
    "plan_exit",
];

/// Tools whose rules commonly need resource patterns; others can still add them.
const PATTERN_HINT_ACTIONS: [&str; 10] = [
    "shell",
    "edit",
    "read",
    "glob",
    "grep",
    "patch",
    "webfetch",
    "skill",
    "subagent",
    "external_directory",
];

fn is_legacy_action(action: &str) -> bool {
    LEGACY_ACTIONS.contains(&action)
}

/// The ordered base policy every agent starts with, from OpenCode's
/// `Agent.Info.default` (checked at v2.0.29).
fn opencode_default_rules() -> [PermissionRule; 4] {
    [
        PermissionRule::new("*", "*", PermissionEffect::Allow),
        PermissionRule::new("read", "*.env", PermissionEffect::Ask),
        PermissionRule::new("read", "*.env.*", PermissionEffect::Ask),
        PermissionRule::new("read", "*.env.example", PermissionEffect::Allow),
    ]
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternRule {
    pub pattern: String,
    pub effect: PermissionEffect,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct KeyState {
    /// The tool's own `*` rule; `None` lets lower layers decide.
    pub effect: Option<PermissionEffect>,
    /// Resource patterns for the tool, in stable order.
    pub patterns: Vec<PatternRule>,
}

/// The editor's view of one agent's rules.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PermissionModel {
    /// The agent's `*` / `*` rule.
    pub global: Option<PermissionEffect>,
    /// One entry per tool in the order the reference's object keeps them:
    /// first appearance, with a removed and re-added key at the end.
    pub keys: Vec<(String, KeyState)>,
    /// The stored list this view was read from, in evaluation order.
    pub source: Vec<PermissionRule>,
}

impl PermissionModel {
    /// Reads the stored list into the per-tool view (`parseRules`). Legacy
    /// keys are dropped; for duplicate resources the last rule wins.
    pub fn parse(rules: &[PermissionRule]) -> Self {
        let mut model = Self {
            global: None,
            keys: Vec::new(),
            source: rules.to_vec(),
        };
        for rule in rules {
            if is_legacy_action(&rule.action) {
                continue;
            }
            if rule.action == "*" {
                if rule.resource == "*" {
                    model.global = Some(rule.effect);
                }
                continue;
            }
            let mut state = model.key(&rule.action).cloned().unwrap_or_default();
            if rule.resource == "*" {
                state.effect = Some(rule.effect);
            } else if let Some(existing) = state
                .patterns
                .iter_mut()
                .find(|entry| entry.pattern == rule.resource)
            {
                existing.effect = rule.effect;
            } else {
                state.patterns.push(PatternRule {
                    pattern: rule.resource.clone(),
                    effect: rule.effect,
                });
            }
            model.set_key(&rule.action, state);
        }
        model
    }

    pub fn key(&self, key: &str) -> Option<&KeyState> {
        self.keys
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, state)| state)
    }

    /// Replaces the key where it stands, or adds it last.
    fn set_key(&mut self, key: &str, state: KeyState) {
        match self.keys.iter_mut().find(|(name, _)| name == key) {
            Some(entry) => entry.1 = state,
            None => self.keys.push((key.to_owned(), state)),
        }
    }

    fn remove_key(&mut self, key: &str) {
        self.keys.retain(|(name, _)| name != key);
    }

    /// `setKeyEffect`: a key with no effect and no patterns leaves the view.
    pub fn set_key_effect(&mut self, key: &str, effect: Option<PermissionEffect>) {
        let mut state = self.key(key).cloned().unwrap_or_default();
        state.effect = effect;
        if state.effect.is_none() && state.patterns.is_empty() {
            self.remove_key(key);
        } else {
            self.set_key(key, state);
        }
    }

    /// `setPattern`: sets pattern `index` of `key`, appending past the end.
    pub fn set_pattern(
        &mut self,
        key: &str,
        index: usize,
        pattern: &str,
        effect: PermissionEffect,
    ) {
        let mut state = self.key(key).cloned().unwrap_or_default();
        let entry = PatternRule {
            pattern: pattern.to_owned(),
            effect,
        };
        match state.patterns.get_mut(index) {
            Some(existing) => *existing = entry,
            None => state.patterns.push(entry),
        }
        self.set_key(key, state);
    }

    /// `addPattern`: a blank pattern that allows, written once it is named.
    pub fn add_pattern(&mut self, key: &str) {
        let mut state = self.key(key).cloned().unwrap_or_default();
        state.patterns.push(PatternRule {
            pattern: String::new(),
            effect: PermissionEffect::Allow,
        });
        self.set_key(key, state);
    }

    /// `removePattern`: a key left with nothing leaves the view.
    pub fn remove_pattern(&mut self, key: &str, index: usize) {
        let Some(mut state) = self.key(key).cloned() else {
            return;
        };
        if index < state.patterns.len() {
            state.patterns.remove(index);
        }
        if state.effect.is_none() && state.patterns.is_empty() {
            self.remove_key(key);
        } else {
            self.set_key(key, state);
        }
    }

    /// `addCustomKey`: a tool the list does not know yet starts at ask.
    /// Returns whether the key was added.
    pub fn add_custom_key(&mut self, key: &str) -> bool {
        let key = key.trim();
        if key.is_empty() || key == "*" || self.key(key).is_some() {
            return false;
        }
        self.set_key(
            key,
            KeyState {
                effect: Some(PermissionEffect::Ask),
                patterns: Vec::new(),
            },
        );
        true
    }

    /// The effect the view wants for every (action, resource) it shows.
    /// Blank patterns are dropped; a pattern listed twice keeps its last effect.
    fn wanted(&self) -> Vec<((String, String), PermissionEffect)> {
        let mut wanted: Vec<((String, String), PermissionEffect)> = Vec::new();
        let mut put = |key: (String, String), effect| match wanted
            .iter_mut()
            .find(|(existing, _)| *existing == key)
        {
            Some(entry) => entry.1 = effect,
            None => wanted.push((key, effect)),
        };
        if let Some(global) = self.global {
            put(("*".into(), "*".into()), global);
        }
        for (action, state) in &self.keys {
            if let Some(effect) = state.effect {
                put((action.clone(), "*".into()), effect);
            }
            for entry in &state.patterns {
                let pattern = entry.pattern.trim();
                if !pattern.is_empty() {
                    put((action.clone(), pattern.to_owned()), entry.effect);
                }
            }
        }
        wanted
    }

    /// Writes the view back as the stored list with the edits applied in
    /// place (`serializeRules`): a new agent wildcard goes first, a new tool
    /// wildcard right before that tool's first rule (or last), and a new
    /// pattern last.
    pub fn serialize(&self) -> Vec<PermissionRule> {
        let wanted = self.wanted();
        let lookup = |action: &str, resource: &str| {
            wanted
                .iter()
                .find(|((a, r), _)| a == action && r == resource)
                .map(|(_, effect)| *effect)
        };
        let mut emitted: Vec<(String, String)> = Vec::new();
        let mut rules: Vec<PermissionRule> = Vec::new();
        for rule in &self.source {
            if is_legacy_action(&rule.action) {
                continue;
            }
            if rule.action == "*" && rule.resource != "*" {
                rules.push(rule.clone());
                continue;
            }
            let Some(effect) = lookup(&rule.action, &rule.resource) else {
                continue;
            };
            rules.push(PermissionRule::new(&rule.action, &rule.resource, effect));
            emitted.push((rule.action.clone(), rule.resource.clone()));
        }
        let was_emitted = |emitted: &[(String, String)], action: &str, resource: &str| {
            emitted.iter().any(|(a, r)| a == action && r == resource)
        };
        if let Some(global) = self.global
            && !was_emitted(&emitted, "*", "*")
        {
            rules.insert(0, PermissionRule::new("*", "*", global));
        }
        for (action, state) in &self.keys {
            if let Some(effect) = state.effect
                && !was_emitted(&emitted, action, "*")
            {
                let wildcard = PermissionRule::new(action, "*", effect);
                match rules.iter().position(|rule| &rule.action == action) {
                    Some(first) => rules.insert(first, wildcard),
                    None => rules.push(wildcard),
                }
            }
            for entry in &state.patterns {
                let pattern = entry.pattern.trim();
                if pattern.is_empty() || was_emitted(&emitted, action, pattern) {
                    continue;
                }
                let Some(effect) = lookup(action, pattern) else {
                    continue;
                };
                emitted.push((action.clone(), pattern.to_owned()));
                rules.push(PermissionRule::new(action, pattern, effect));
            }
        }
        rules
    }

    /// Whether two views would write the same list (`modelsEqual`).
    pub fn writes_same(&self, other: &Self) -> bool {
        self.serialize() == other.serialize()
    }
}

/// What OpenCode decides for `action` from the layers below the agent's own
/// row: the defaults, the global config and the agent's `*` rule. Only
/// tool-wide rules count; the last one wins.
pub fn effective_effect(
    action: &str,
    global: &[PermissionRule],
    agent_global: Option<PermissionEffect>,
) -> PermissionEffect {
    let agent = agent_global.map(|effect| PermissionRule::new("*", "*", effect));
    let mut effect = PermissionEffect::Ask;
    for rule in opencode_default_rules()
        .iter()
        .chain(global)
        .chain(agent.iter())
    {
        if rule.resource == "*" && (rule.action == "*" || rule.action == action) {
            effect = rule.effect;
        }
    }
    effect
}

/// Whether a row offers resource patterns.
pub fn supports_patterns(key: &str, state: Option<&KeyState>) -> bool {
    PATTERN_HINT_ACTIONS.contains(&key) || state.is_some_and(|state| !state.patterns.is_empty())
}

/// The tool rows: built-in and OpenChamber tools, then whatever else the
/// agent names that is not an MCP server's row.
pub fn tool_keys(model: &PermissionModel, mcp_keys: &[String]) -> Vec<String> {
    let mut keys: Vec<String> = BUILTIN_ACTIONS
        .iter()
        .chain(OPENCHAMBER_ACTIONS.iter())
        .map(|key| (*key).to_owned())
        .collect();
    for (key, _) in &model.keys {
        if !keys.contains(key) && !mcp_keys.contains(key) {
            keys.push(key.clone());
        }
    }
    keys
}

/// `formatKeyLabel`: `external_directory` reads "External Directory".
pub fn key_label(key: &str) -> String {
    key.split(['_', '-'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().chain(chars).collect::<String>())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::PermissionEffect::{Allow, Ask, Deny};
    use super::*;

    fn rule(action: &str, resource: &str, effect: PermissionEffect) -> PermissionRule {
        PermissionRule::new(action, resource, effect)
    }

    /// OpenCode's `Wildcard.match`: `*` any run, `?` one character, and a
    /// trailing ` *` also matching nothing.
    fn wildcard(input: &str, pattern: &str) -> bool {
        fn glob(input: &[char], pattern: &[char]) -> bool {
            match pattern.split_first() {
                None => input.is_empty(),
                Some(('*', rest)) => (0..=input.len()).any(|skip| glob(&input[skip..], rest)),
                Some(('?', rest)) => !input.is_empty() && glob(&input[1..], rest),
                Some((literal, rest)) => input.first() == Some(literal) && glob(&input[1..], rest),
            }
        }
        let input: Vec<char> = input.chars().collect();
        let full: Vec<char> = pattern.chars().collect();
        glob(&input, &full)
            || pattern
                .strip_suffix(" *")
                .is_some_and(|base| glob(&input, &base.chars().collect::<Vec<_>>()))
    }

    /// OpenCode's `Permission.evaluate`: the last matching rule decides.
    fn decide(rules: &[PermissionRule], action: &str, resource: &str) -> PermissionEffect {
        rules
            .iter()
            .rev()
            .find(|entry| wildcard(action, &entry.action) && wildcard(resource, &entry.resource))
            .map_or(Ask, |entry| entry.effect)
    }

    fn pattern(pattern: &str, effect: PermissionEffect) -> PatternRule {
        PatternRule {
            pattern: pattern.into(),
            effect,
        }
    }

    fn key_mut<'a>(model: &'a mut PermissionModel, key: &str) -> &'a mut KeyState {
        &mut model
            .keys
            .iter_mut()
            .find(|(name, _)| name == key)
            .expect("key")
            .1
    }

    #[test]
    fn agent_permission_an_empty_ruleset_round_trips_to_nothing() {
        assert_eq!(PermissionModel::parse(&[]), PermissionModel::default());
        assert!(PermissionModel::parse(&[]).serialize().is_empty());
    }

    #[test]
    fn agent_permission_wildcards_and_patterns_round_trip() {
        let rules = vec![
            rule("*", "*", Allow),
            rule("shell", "*", Ask),
            rule("shell", "git status *", Allow),
            rule("shell", "git push *", Deny),
        ];
        let model = PermissionModel::parse(&rules);
        assert_eq!(model.global, Some(Allow));
        assert_eq!(
            model.key("shell"),
            Some(&KeyState {
                effect: Some(Ask),
                patterns: vec![pattern("git status *", Allow), pattern("git push *", Deny)],
            })
        );
        assert_eq!(model.serialize(), rules);
    }

    #[test]
    fn agent_permission_stored_order_is_kept_even_when_a_pattern_is_inert() {
        let rules = vec![rule("shell", "git push *", Deny), rule("shell", "*", Allow)];
        assert_eq!(PermissionModel::parse(&rules).serialize(), rules);
    }

    #[test]
    fn agent_permission_the_last_of_two_tool_wildcards_counts() {
        let model = PermissionModel::parse(&[rule("edit", "*", Allow), rule("edit", "*", Deny)]);
        assert_eq!(model.key("edit").and_then(|state| state.effect), Some(Deny));
    }

    #[test]
    fn agent_permission_legacy_keys_are_dropped() {
        let model = PermissionModel::parse(&[
            rule("doom_loop", "*", Ask),
            rule("bash", "*", Allow),
            rule("shell", "*", Allow),
        ]);
        let keys: Vec<_> = model.keys.iter().map(|(key, _)| key.as_str()).collect();
        assert_eq!(keys, ["shell"]);
    }

    #[test]
    fn agent_permission_mcp_and_plugin_tools_keep_their_rows() {
        let model = PermissionModel::parse(&[rule("playwright_click", "*", Ask)]);
        assert_eq!(
            model.key("playwright_click"),
            Some(&KeyState {
                effect: Some(Ask),
                patterns: Vec::new()
            })
        );
    }

    #[test]
    fn agent_permission_blank_patterns_are_not_written() {
        let mut model = PermissionModel::parse(&[rule("read", "*", Allow)]);
        key_mut(&mut model, "read")
            .patterns
            .push(pattern("   ", Deny));
        assert_eq!(model.serialize(), [rule("read", "*", Allow)]);
    }

    #[test]
    fn agent_permission_equality_compares_what_would_be_written() {
        let a = PermissionModel::parse(&[rule("shell", "*", Ask)]);
        let mut b = PermissionModel::parse(&[rule("shell", "*", Ask)]);
        key_mut(&mut b, "shell").patterns.push(pattern("", Allow));
        assert!(a.writes_same(&b));
    }

    fn stored() -> Vec<PermissionRule> {
        vec![rule("shell", "git push *", Allow), rule("*", "*", Ask)]
    }

    #[test]
    fn agent_permission_an_unchanged_model_writes_the_list_verbatim() {
        assert_eq!(PermissionModel::parse(&stored()).serialize(), stored());
    }

    #[test]
    fn agent_permission_editing_read_leaves_git_push_asking() {
        assert_eq!(decide(&stored(), "shell", "git push origin"), Ask);
        let mut model = PermissionModel::parse(&stored());
        model.set_key_effect("read", Some(Allow));
        let written = model.serialize();
        assert_eq!(decide(&written, "shell", "git push origin"), Ask);
        assert_eq!(decide(&written, "read", "src/index.ts"), Allow);
        let mut expected = stored();
        expected.push(rule("read", "*", Allow));
        assert_eq!(written, expected);
    }

    #[test]
    fn agent_permission_a_changed_effect_replaces_the_rule_in_place() {
        let mut model = PermissionModel::parse(&stored());
        model.global = Some(Deny);
        assert_eq!(
            model.serialize(),
            [rule("shell", "git push *", Allow), rule("*", "*", Deny)]
        );
    }

    #[test]
    fn agent_permission_rules_the_view_cannot_show_survive() {
        let rules = vec![
            rule("*", "*", Allow),
            rule("*", "private/*", Deny),
            rule("read", "*", Allow),
        ];
        let mut model = PermissionModel::parse(&rules);
        assert_eq!(model.global, Some(Allow));
        assert_eq!(model.keys.len(), 1);
        key_mut(&mut model, "read").effect = Some(Ask);
        let written = model.serialize();
        assert_eq!(
            written,
            [
                rule("*", "*", Allow),
                rule("*", "private/*", Deny),
                rule("read", "*", Ask)
            ]
        );
        assert_eq!(decide(&written, "edit", "private/keys.txt"), Deny);
        assert_eq!(decide(&written, "shell", "private/x"), Deny);
    }

    #[test]
    fn agent_permission_a_new_agent_wildcard_goes_first() {
        let mut model = PermissionModel::parse(&[rule("shell", "*", Deny)]);
        model.global = Some(Allow);
        let written = model.serialize();
        assert_eq!(written, [rule("*", "*", Allow), rule("shell", "*", Deny)]);
        assert_eq!(decide(&written, "shell", "rm -rf /"), Deny);
        assert_eq!(decide(&written, "edit", "a.ts"), Allow);
    }

    #[test]
    fn agent_permission_a_new_tool_wildcard_goes_before_its_patterns() {
        let mut model =
            PermissionModel::parse(&[rule("*", "*", Allow), rule("shell", "git push *", Deny)]);
        model.set_key_effect("shell", Some(Ask));
        let written = model.serialize();
        assert_eq!(
            written,
            [
                rule("*", "*", Allow),
                rule("shell", "*", Ask),
                rule("shell", "git push *", Deny)
            ]
        );
        assert_eq!(decide(&written, "shell", "git push origin"), Deny);
        assert_eq!(decide(&written, "shell", "ls"), Ask);
        assert_eq!(decide(&written, "edit", "a.ts"), Allow);
    }

    #[test]
    fn agent_permission_a_new_pattern_goes_last() {
        let mut model = PermissionModel::parse(&stored());
        model.add_pattern("shell");
        model.set_pattern("shell", 1, "rm *", Deny);
        let written = model.serialize();
        let mut expected = stored();
        expected.push(rule("shell", "rm *", Deny));
        assert_eq!(written, expected);
        assert_eq!(decide(&written, "shell", "rm -rf tmp"), Deny);
        assert_eq!(decide(&written, "shell", "git push origin"), Ask);
    }

    #[test]
    fn agent_permission_removing_a_pattern_drops_only_that_rule() {
        let mut model = PermissionModel::parse(&stored());
        model.remove_pattern("shell", 0);
        assert_eq!(model.serialize(), [rule("*", "*", Ask)]);
        assert!(
            model.key("shell").is_none(),
            "an emptied row leaves the view"
        );
    }

    #[test]
    fn agent_permission_duplicate_rules_all_take_the_edit_in_place() {
        let rules = vec![
            rule("edit", "*", Allow),
            rule("*", "private/*", Deny),
            rule("edit", "*", Deny),
        ];
        let mut model = PermissionModel::parse(&rules);
        model.set_key_effect("edit", Some(Ask));
        assert_eq!(
            model.serialize(),
            [
                rule("edit", "*", Ask),
                rule("*", "private/*", Deny),
                rule("edit", "*", Ask)
            ]
        );
    }

    #[test]
    fn agent_permission_custom_keys_start_at_ask_once() {
        let mut model = PermissionModel::default();
        assert!(!model.add_custom_key("  "));
        assert!(!model.add_custom_key("*"));
        assert!(model.add_custom_key(" playwright_* "));
        assert!(!model.add_custom_key("playwright_*"));
        assert_eq!(model.serialize(), [rule("playwright_*", "*", Ask)]);
        assert_eq!(
            tool_keys(&model, &[]).last().map(String::as_str),
            Some("playwright_*")
        );
        assert_eq!(
            tool_keys(&model, &["playwright_*".into()]).len(),
            22,
            "an MCP server's row is listed with the servers"
        );
    }

    #[test]
    fn agent_permission_effective_effect_follows_the_layers() {
        assert_eq!(effective_effect("shell", &[], None), Allow);
        assert_eq!(effective_effect("external_directory", &[], None), Allow);
        assert_eq!(
            effective_effect(
                "external_directory",
                &[rule("external_directory", "*", Ask)],
                None
            ),
            Ask
        );
        assert_eq!(
            effective_effect("shell", &[rule("shell", "*", Deny)], None),
            Deny
        );
        assert_eq!(
            effective_effect("shell", &[rule("shell", "*", Deny)], Some(Ask)),
            Ask
        );
        assert_eq!(
            effective_effect("read", &[rule("read", "*.env", Deny)], None),
            Allow,
            "pattern rules do not decide the tool-wide answer"
        );
    }

    #[test]
    fn agent_permission_labels_and_pattern_rows() {
        assert_eq!(key_label("external_directory"), "External Directory");
        assert_eq!(key_label("openchamber-web__x"), "Openchamber Web X");
        assert!(supports_patterns("shell", None));
        assert!(!supports_patterns("question", None));
        assert!(supports_patterns(
            "question",
            Some(&KeyState {
                effect: None,
                patterns: vec![pattern("x", Allow)]
            })
        ));
    }
}
