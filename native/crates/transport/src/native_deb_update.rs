//! Read-only discovery of the desktop package owned by the queried host.

use serde::Deserialize;

use crate::client::ServerClient;
use crate::error::TransportError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeDebUpdate {
    pub current_version: String,
    pub channel: String,
    pub offer: Option<NativeDebOffer>,
}

/// Manifest metadata, not a downloaded file or permission to install one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeDebOffer {
    pub package: String,
    pub architecture: String,
    pub version: String,
    pub filename: String,
    pub size: u64,
    pub sha512: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    update_owner: String,
    package_manager: String,
    install_blocked: String,
    channel: String,
    current_version: String,
    available: bool,
    version: Option<String>,
    artifact: Option<Artifact>,
}

#[derive(Deserialize)]
struct Artifact {
    package: String,
    architecture: String,
    version: String,
    name: String,
    size: u64,
    sha512: String,
}

fn version_label(version: &str) -> bool {
    version.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+:~-".contains(&b))
}

fn sha512_label(value: &str) -> bool {
    // A 64-byte digest ends in one byte encoded as two characters and "==".
    let bytes = value.as_bytes();
    bytes.len() == 88
        && bytes[..85]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"+/".contains(b))
        && b"AQgw".contains(&bytes[85])
        && &bytes[86..] == b"=="
}

impl Artifact {
    fn offer(self, version: &str) -> Result<NativeDebOffer, TransportError> {
        let package_char = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
        let filename_version = version
            .split_once(':')
            .filter(|(epoch, _)| !epoch.is_empty() && epoch.bytes().all(|b| b.is_ascii_digit()))
            .map_or(version, |(_, rest)| rest);
        let filename = format!(
            "{}_{filename_version}_{}.deb",
            self.package, self.architecture
        );
        if self.version != version
            || !version_label(version)
            || self.package.len() < 2
            || !package_char(self.package.as_bytes()[0])
            || !self
                .package
                .bytes()
                .all(|b| package_char(b) || b"+.-".contains(&b))
            || !matches!(self.architecture.as_str(), "amd64" | "arm64")
            || self.name != filename
            || !(1..=(1 << 53) - 1).contains(&self.size)
            || !sha512_label(&self.sha512)
        {
            return Err(TransportError::Malformed(
                "invalid native Debian offer".into(),
            ));
        }
        Ok(NativeDebOffer {
            package: self.package,
            architecture: self.architecture,
            version: self.version,
            filename: self.name,
            size: self.size,
            sha512: self.sha512,
        })
    }
}

impl ServerClient {
    /// Reads this host's Debian desktop offer. A window checking its own
    /// desktop needs the app-owned managed host, independently of its session
    /// server. The HTTP response grants no local package authority.
    pub async fn native_deb_update(&self) -> Result<NativeDebUpdate, TransportError> {
        let mut url = self.endpoint().url("api/openchamber/update-check");
        url.query_pairs_mut()
            .append_pair("appType", "desktop-native")
            .append_pair("reportUsage", "false");
        let check: Check = self.get_json(url, None).await?;
        if check.update_owner != "native-desktop"
            || check.package_manager != "apt"
            || check.install_blocked != "desktop-host"
            || !matches!(check.channel.as_str(), "stable" | "canary")
            || !version_label(&check.current_version)
        {
            return Err(TransportError::Malformed(
                "expected a native Debian package check".into(),
            ));
        }
        let offer = match (check.available, check.version, check.artifact) {
            (false, None, None) => None,
            (true, Some(version), Some(artifact)) if version != check.current_version => {
                Some(artifact.offer(&version)?)
            }
            _ => {
                return Err(TransportError::Malformed(
                    "inconsistent native Debian offer".into(),
                ));
            }
        };
        Ok(NativeDebUpdate {
            current_version: check.current_version,
            channel: check.channel,
            offer,
        })
    }
}
