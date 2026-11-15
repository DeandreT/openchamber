//! Settings → Routing: OpenChamber's routing state and the config the page
//! edits (`GET`/`PUT /api/routing`), as `routingApi.ts` reads and writes them.
//! The server owns the config; a save answers with the whole state again.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::client::ServerClient;
use crate::error::TransportError;
use crate::files::{self, read_answer};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRef {
    #[serde(rename = "providerID")]
    pub provider_id: String,
    #[serde(rename = "modelID")]
    pub model_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutingCategory {
    pub id: String,
    pub builtin: bool,
    pub enabled: bool,
    pub name: String,
    pub description: String,
    pub model: Option<ModelRef>,
    pub variant: Option<String>,
    pub agent: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutingFallback {
    pub model: ModelRef,
    pub variant: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SafetyNet {
    pub enabled: bool,
    pub threshold: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingConfig {
    pub enabled: bool,
    pub fallback: Option<RoutingFallback>,
    pub min_confidence: f64,
    /// Absent from servers before "Try to preserve cache usage", which
    /// refuse it in a save.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_cache: Option<bool>,
    pub safety_net: SafetyNet,
    pub categories: Vec<RoutingCategory>,
}

impl RoutingConfig {
    /// Whether `self` is `draft` as the server stores it: the server trims
    /// names and descriptions (`isStoredFormOf`).
    pub fn is_stored_form_of(&self, draft: &Self) -> bool {
        let trimmed = |config: &Self| {
            let mut config = config.clone();
            for category in &mut config.categories {
                category.name = category.name.trim().to_owned();
                category.description = category.description.trim().to_owned();
            }
            config
        };
        trimmed(self) == trimmed(draft)
    }
}

/// A shipped category's text, for Reset and Restore.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct BuiltinCategory {
    pub id: String,
    pub name: String,
    pub description: String,
}

/// `/api/routing` as `routingStateSchema` reads it, from any server version.
#[derive(Clone, Debug, PartialEq)]
pub struct RoutingState {
    pub available: bool,
    pub auto_ready: bool,
    pub jev_available: bool,
    pub enterprise_mode: bool,
    /// The classification provider answering now; an unknown one reads as none.
    pub classifier: Option<String>,
    pub config: Option<RoutingConfig>,
    pub builtins: Vec<BuiltinCategory>,
}

impl RoutingState {
    /// A server without routing (404), never an empty config.
    pub const UNAVAILABLE: Self = Self {
        available: false,
        auto_ready: false,
        jev_available: false,
        enterprise_mode: false,
        classifier: None,
        config: None,
        builtins: Vec::new(),
    };

    /// The composer's readiness this state stands for.
    pub fn readiness(&self) -> crate::catalog::Routing {
        use openchamber_native_core::send_config::AutoRouting;
        crate::catalog::Routing {
            auto: if !self.available {
                AutoRouting::Unavailable
            } else if self.auto_ready {
                AutoRouting::Ready
            } else {
                AutoRouting::NotReady
            },
            safety_net: self.available && self.jev_available,
            enterprise_mode: self.enterprise_mode,
        }
    }
}

const SOURCES: [&str; 7] = [
    "off",
    "zen-promo",
    "zen-key",
    "openrouter",
    "vercel",
    "typesafe",
    "custom",
];

#[derive(Deserialize)]
struct ClassifierWire {
    effective: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateWire {
    available: bool,
    auto_ready: bool,
    #[serde(default = "always")]
    jev_available: bool,
    #[serde(default)]
    enterprise_mode: bool,
    #[serde(default)]
    classifier: Option<ClassifierWire>,
    #[serde(default)]
    classification: Option<ClassifierWire>,
    config: Option<RoutingConfig>,
    builtins: Vec<BuiltinCategory>,
}

fn always() -> bool {
    true
}

impl StateWire {
    fn state(self) -> Result<RoutingState, TransportError> {
        let names_valid = |id: &str, name: &str, description: &str| {
            !id.is_empty() && !name.is_empty() && !description.is_empty()
        };
        let config_valid = self.config.as_ref().is_none_or(|config| {
            config.categories.iter().all(|category| {
                names_valid(&category.id, &category.name, &category.description)
                    && category.model.as_ref().is_none_or(|model| {
                        !model.provider_id.is_empty() && !model.model_id.is_empty()
                    })
            })
        });
        if !config_valid
            || !self
                .builtins
                .iter()
                .all(|builtin| names_valid(&builtin.id, &builtin.name, &builtin.description))
        {
            return Err(TransportError::Malformed(
                "unrecognized routing state".to_owned(),
            ));
        }
        let classifier = self
            .classification
            .or(self.classifier)
            .and_then(|classifier| classifier.effective)
            .and_then(|effective| effective.as_str().map(str::to_owned))
            .filter(|effective| SOURCES.contains(&effective.as_str()));
        Ok(RoutingState {
            available: self.available,
            auto_ready: self.auto_ready,
            jev_available: self.jev_available,
            enterprise_mode: self.enterprise_mode,
            classifier,
            config: self.config,
            builtins: self.builtins,
        })
    }
}

/// Why a routing request failed: the server's explanation when it gave one.
#[derive(Debug, thiserror::Error)]
pub enum RoutingError {
    #[error("{}", message.clone().unwrap_or_else(|| format!("Routing request failed ({status})")))]
    Refused {
        status: u16,
        message: Option<String>,
    },
    #[error(transparent)]
    Transport(#[from] TransportError),
}

impl ServerClient {
    /// The whole routing state; a server without routing answers unavailable.
    pub async fn routing_state(&self) -> Result<RoutingState, RoutingError> {
        let response = self
            .authorized(Method::GET, self.endpoint().url("api/routing"))
            .send()
            .await
            .map_err(TransportError::from_request)?;
        read_state(response).await
    }

    /// Saves the config and returns the state the server now has.
    pub async fn save_routing_config(
        &self,
        config: &RoutingConfig,
    ) -> Result<RoutingState, RoutingError> {
        let response = self
            .authorized(Method::PUT, self.endpoint().url("api/routing"))
            .json(&json!({ "config": config }))
            .send()
            .await
            .map_err(TransportError::from_request)?;
        read_state(response).await
    }
}

async fn read_state(response: reqwest::Response) -> Result<RoutingState, RoutingError> {
    match read_answer(response).await? {
        Ok(bytes) => Ok(files::parse::<StateWire>(&bytes)?.state()?),
        Err(refusal) if refusal.status.as_u16() == 404 => Ok(RoutingState::UNAVAILABLE),
        Err(refusal) => Err(RoutingError::Refused {
            status: refusal.status.as_u16(),
            message: refusal.message.filter(|message| !message.is_empty()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn config() -> Value {
        json!({
            "enabled": true,
            "fallback": {"model": {"providerID": "p", "modelID": "m"}, "variant": null},
            "minConfidence": 0.5,
            "safetyNet": {"enabled": false, "threshold": 0.7},
            "categories": [{
                "id": "trivial", "builtin": true, "enabled": true, "name": "Trivial",
                "description": "Small work", "model": null, "variant": null, "agent": null
            }],
        })
    }

    fn state(value: Value) -> Result<RoutingState, TransportError> {
        serde_json::from_value::<StateWire>(value)
            .map_err(|error| TransportError::Malformed(error.to_string()))?
            .state()
    }

    #[test]
    fn routing_settings_state_reads_every_server_version() {
        let old = state(json!({
            "available": true, "autoReady": false, "tokenPresent": false,
            "jevSource": "zen-free", "config": config(), "builtins": [],
        }))
        .expect("pre-classifier server");
        assert!(old.jev_available, "old servers always answered through zen");
        assert!(!old.enterprise_mode);
        assert_eq!(old.config.as_ref().expect("fixture").preserve_cache, None);

        let new = state(json!({
            "available": true, "autoReady": true, "jevAvailable": false, "enterpriseMode": true,
            "classifier": {"effective": "typesafe"},
            "classification": {"effective": "a-newer-source"},
            "config": config(), "builtins": [{"id": "trivial", "name": "Trivial", "description": "d"}],
        }))
        .expect("current server");
        assert_eq!(
            new.classifier, None,
            "the full picture wins, unknown reads as none"
        );
        assert!(new.enterprise_mode && !new.jev_available);

        let mut broken = config();
        broken["categories"][0]["description"] = json!("");
        assert!(
            state(json!({"available": true, "autoReady": false, "config": broken, "builtins": []}))
                .is_err()
        );
    }

    #[test]
    fn routing_settings_config_round_trips_without_inventing_fields() {
        let parsed: RoutingConfig = serde_json::from_value(config()).expect("config");
        assert_eq!(serde_json::to_value(&parsed).expect("fixture"), config());
        let mut stored = parsed.clone();
        stored.categories[0].name = "Trivial ".into();
        assert!(parsed.is_stored_form_of(&stored));
        stored.categories[0].enabled = false;
        assert!(!parsed.is_stored_form_of(&stored));
    }
}
