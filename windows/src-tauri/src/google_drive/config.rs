#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn portable_backup_excludes_private_settings_and_credential_bearing_urls() {
        let settings = Settings {
            opens_extension: "9012".into(),
            opens_sip_ws_url: "wss://ramal.sip.opens.com.br/ws?token=private_value".into(),
            custom_url: "https://example.test/?key=private_value".into(),
            ..Settings::default()
        };
        let json = serde_json::to_value(Backup::new(&settings)).unwrap();
        assert_eq!(json["preferences"]["opensExtension"], "9012");
        assert!(json["preferences"].get("opensSipWsUrl").is_none());
        assert!(!json.to_string().contains("private_value"));
        assert!(json["preferences"].get("opensSipMicrophone").is_none());
    }

    #[test]
    fn restore_merges_only_supported_fields_and_rejects_incompatible_versions() {
        let bytes = serde_json::to_vec(&json!({"version": 1, "preferences": {
            "soundVolume": 0.55, "access_token": "private", "opensSipPassword": "private",
            "opensSipWsUrl": "wss://ramal.sip.opens.com.br/token-in-path",
        }}))
        .unwrap();
        let backup = Backup::decode(&bytes).unwrap();
        let mut local = Settings {
            sound_volume: 0.15,
            opens_sip_microphone: true,
            opens_extension: "9012".into(),
            ..Settings::default()
        };
        let local_ws = local.opens_sip_ws_url.clone();
        backup.preferences.apply(&mut local);
        assert_eq!(local.sound_volume, 0.55);
        assert_eq!(local.opens_extension, "9012");
        assert_eq!(local.opens_sip_ws_url, local_ws);
        assert!(local.opens_sip_microphone);
        assert!(Backup::decode(br#"{"version":9,"preferences":{"soundVolume":0.5}}"#).is_err());
    }
}
use serde::{Deserialize, Serialize};

use crate::{
    opens::PhoneMode,
    settings::{IslandEdge, Settings},
    shortcuts,
};

const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
pub(super) struct Backup {
    version: u32,
    pub(super) preferences: Preferences,
}

impl Backup {
    pub(super) fn new(settings: &Settings) -> Self {
        let mut preferences = Preferences::snapshot(settings);
        preferences.sanitize();
        Self {
            version: VERSION,
            preferences,
        }
    }

    pub(super) fn decode(bytes: &[u8]) -> Result<Self, super::Error> {
        let mut backup: Self =
            serde_json::from_slice(bytes).map_err(|_| super::Error::InvalidBackup)?;
        if backup.version != VERSION {
            return Err(super::Error::InvalidBackup);
        }
        backup.preferences.sanitize();
        if backup.preferences == Preferences::default() {
            return Err(super::Error::InvalidBackup);
        }
        Ok(backup)
    }
}

// Only these typed fields can cross the Drive boundary, in either direction.
// Optional fields let old backups restore without resetting newer local preferences.
macro_rules! portable_preferences {
    ($($field:ident: $ty:ty),+ $(,)?) => {
        #[derive(Default, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub(super) struct Preferences {
            $(#[serde(skip_serializing_if = "Option::is_none")]
            $field: Option<$ty>,)+
        }

        impl Preferences {
            fn snapshot(settings: &Settings) -> Self {
                Self { $($field: Some(settings.$field.clone()),)+ }
            }

            pub(super) fn apply(self, settings: &mut Settings) -> bool {
                let mut changed = false;
                $(if let Some(value) = self.$field {
                    if settings.$field != value {
                        settings.$field = value;
                        changed = true;
                    }
                })+
                changed
            }
        }
    };
}

portable_preferences! {
    opens_extension: String,
    opens_tech_channel: String,
    opens_phone_mode: PhoneMode,
    opens_sip_ws_url: String,
    opens_sip_domain: String,
    sound_enabled: bool,
    sound_volume: f64,
    game_mode_quiet: bool,
    auto_close_interval: f64,
    compact_to_clock_interval: f64,
    clock_to_hidden_interval: f64,
    absence_interval: f64,
    open_on_hover: bool,
    alerts_from_all_pills: bool,
    island_edge: IslandEdge,
    island_vertical_offset: i32,
    screen: String,
    show_system_controls: bool,
    show_clock: bool,
    closed_island: String,
    click_opens_window: bool,
    shortcuts: shortcuts::Bindings,
}

impl Preferences {
    fn sanitize(&mut self) {
        self.opens_extension = self.opens_extension.take().filter(|value| {
            value.len() <= 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        });
        self.opens_tech_channel = self
            .opens_tech_channel
            .take()
            .filter(|value| matches!(value.as_str(), "" | "SIP" | "PJSIP"));
        self.opens_sip_ws_url = self
            .opens_sip_ws_url
            .take()
            .and_then(|value| portable_ws(&value));
        self.opens_sip_domain = self.opens_sip_domain.take().filter(|value| sip_host(value));
        self.sound_volume = self
            .sound_volume
            .filter(|value| (0.0..=1.0).contains(value));
        for duration in [
            &mut self.auto_close_interval,
            &mut self.compact_to_clock_interval,
            &mut self.clock_to_hidden_interval,
            &mut self.absence_interval,
        ] {
            *duration = duration.filter(|value| (0.0..=86_400.0).contains(value));
        }
        self.island_vertical_offset = self
            .island_vertical_offset
            .map(crate::island::clamp_vertical_offset);
        self.screen = self
            .screen
            .take()
            .filter(|value| matches!(value.as_str(), "primary" | "cursor"));
        self.closed_island = self.closed_island.take().filter(|value| {
            matches!(
                value.as_str(),
                "mochi" | "time" | "datetime" | "claude" | "music" | "empty" | "hidden"
            )
        });
        if let Some(bindings) = &mut self.shortcuts {
            let was_empty = bindings.is_empty();
            bindings.retain(|id, binding| {
                shortcuts::find(id).is_some()
                    && (binding.keys.is_empty()
                        || (binding.keys.len() <= 64 && shortcuts::parse(&binding.keys).is_some()))
            });
            if !was_empty && bindings.is_empty() {
                self.shortcuts = None;
            }
        }
    }
}

fn sip_host(host: &str) -> bool {
    host.len() <= 253
        && host
            .to_ascii_lowercase()
            .strip_suffix(".sip.opens.com.br")
            .is_some_and(|prefix| {
                prefix.split('.').all(|label| {
                    !label.is_empty()
                        && label.len() <= 63
                        && !label.starts_with('-')
                        && !label.ends_with('-')
                        && label
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                })
            })
}

fn portable_ws(value: &str) -> Option<String> {
    let url = reqwest::Url::parse(value).ok()?;
    (url.scheme() == "wss"
        && url.host_str().is_some_and(sip_host)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "/" | "/ws" | "/sip" | "/sip/ws" | "/websocket"))
    .then(|| url.into())
}
