use std::collections::VecDeque;
use std::sync::Arc;
use tokio::sync::watch;

pub const MAX_FILE_BYTES: usize = 6 * 1024 * 1024;
pub const MAX_AUDIO_BYTES: usize = 16 * 1024 * 1024;
const MAX_CACHE_BYTES: usize = 12 * 1024 * 1024;
const MAX_ITEMS: usize = 8;
const MAX_PIXELS: u32 = 12_000_000;

pub static DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static CHAT: std::sync::LazyLock<watch::Sender<()>> = std::sync::LazyLock::new(|| watch::channel(()).0);

pub fn subscribe() -> watch::Receiver<()> {
    CHAT.subscribe()
}

pub fn chat_changed() {
    CHAT.send_modify(|_| {});
}

/// Binary IPC payload: MIME length, MIME bytes, then the decrypted audio.
pub fn audio_response(mut bytes: Vec<u8>, content_type: Option<&str>) -> Option<Vec<u8>> {
    let declared = content_type.and_then(|value| value.split(';').next()).unwrap_or("").trim();
    let mime = if bytes.starts_with(b"OggS") {
        "audio/ogg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        "audio/wav"
    } else if bytes.starts_with(b"fLaC") {
        "audio/flac"
    } else if bytes.get(4..8) == Some(b"ftyp") {
        "audio/mp4"
    } else if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        "audio/webm"
    } else if bytes.first() == Some(&0xff) && bytes.get(1).is_some_and(|byte| byte & 0xf6 == 0xf0) {
        "audio/aac"
    } else if bytes.starts_with(b"ID3")
        || bytes.first() == Some(&0xff) && bytes.get(1).is_some_and(|byte| byte & 0xe6 >= 0xe2)
    {
        "audio/mpeg"
    } else if declared.eq_ignore_ascii_case("audio/amr") && bytes.starts_with(b"#!AMR") {
        "audio/amr"
    } else {
        return None;
    };
    bytes.splice(..0, [mime.len() as u8].into_iter().chain(mime.bytes()));
    Some(bytes)
}

#[derive(Clone, Copy)]
#[repr(u8)]
enum Format {
    Jpeg = 1,
    Png = 2,
    Webp = 3,
    Gif = 4,
}

pub struct Visual {
    format: Format,
    bytes: Box<[u8]>,
}

impl Visual {
    pub fn parse(bytes: Vec<u8>) -> Option<Self> {
        if bytes.len() > MAX_FILE_BYTES {
            return None;
        }
        let (format, (width, height)) = dimensions(&bytes)?;
        if width == 0 || height == 0 || width > 8192 || height > 8192 || width.saturating_mul(height) > MAX_PIXELS {
            return None;
        }
        Some(Self { format, bytes: bytes.into_boxed_slice() })
    }

    /// Binary IPC: the first byte identifies the validated format, followed by the image.
    pub fn response(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.bytes.len() + 1);
        out.push(self.format as u8);
        out.extend_from_slice(&self.bytes);
        out
    }
}

#[derive(Default)]
pub struct Cache(VecDeque<(String, String, Arc<Visual>)>);

impl Cache {
    pub fn get(&mut self, chat: &str, id: &str) -> Option<Arc<Visual>> {
        let index = self.0.iter().position(|(c, i, _)| c == chat && i == id)?;
        let item = self.0.remove(index)?;
        let value = item.2.clone();
        self.0.push_back(item);
        Some(value)
    }

    pub fn insert(&mut self, chat: String, id: String, visual: Arc<Visual>) {
        self.0.push_back((chat, id, visual));
        let mut bytes: usize = self.0.iter().map(|(_, _, v)| v.bytes.len()).sum();
        while self.0.len() > MAX_ITEMS || bytes > MAX_CACHE_BYTES {
            if let Some((_, _, old)) = self.0.pop_front() {
                bytes -= old.bytes.len();
            }
        }
    }
}

// Read dimensions from raster headers without decoding them or trusting the gateway's MIME type.
fn dimensions(bytes: &[u8]) -> Option<(Format, (u32, u32))> {
    let le16 = |i| Some(u16::from_le_bytes(bytes.get(i..i + 2)?.try_into().ok()?) as u32);
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.get(12..16)? == b"IHDR" {
        let be32 = |i| Some(u32::from_be_bytes(bytes.get(i..i + 4)?.try_into().ok()?));
        return Some((Format::Png, (be32(16)?, be32(20)?)));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some((Format::Gif, (le16(6)?, le16(8)?)));
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        return Some((Format::Jpeg, jpeg_dimensions(&bytes[2..])?));
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12)? == b"WEBP" {
        let size = match bytes.get(12..16)? {
            b"VP8X" => {
                let le24 = |i| {
                    let v = bytes.get(i..i + 3)?;
                    Some(1 + u32::from_le_bytes([v[0], v[1], v[2], 0]))
                };
                (le24(24)?, le24(27)?)
            }
            b"VP8L" if bytes.get(20) == Some(&0x2f) => {
                let packed = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
                (1 + (packed & 0x3fff), 1 + ((packed >> 14) & 0x3fff))
            }
            b"VP8 " if bytes.get(23..26)? == b"\x9d\x01\x2a" => (le16(26)? & 0x3fff, le16(28)? & 0x3fff),
            _ => return None,
        };
        return Some((Format::Webp, size));
    }
    None
}

fn jpeg_dimensions(mut rest: &[u8]) -> Option<(u32, u32)> {
    while rest.first() == Some(&0xff) {
        let marker_at = rest.iter().position(|&byte| byte != 0xff)?;
        let marker = rest[marker_at];
        let body = rest.get(marker_at + 1..)?;
        if matches!(marker, 0xda | 0xd9) {
            return None;
        }
        let length = u16::from_be_bytes(body.get(..2)?.try_into().ok()?) as usize;
        let segment = body.get(..length)?;
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            let height = u16::from_be_bytes(segment.get(3..5)?.try_into().ok()?);
            let width = u16::from_be_bytes(segment.get(5..7)?.try_into().ok()?);
            return Some((width.into(), height.into()));
        }
        if length < 2 {
            return None;
        }
        rest = &body[length..];
    }
    None
}

#[cfg(windows)]
struct Export(std::path::PathBuf);

#[cfg(windows)]
impl Drop for Export {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(windows)]
static EXPORTS: std::sync::Mutex<VecDeque<Export>> = std::sync::Mutex::new(VecDeque::new());

#[cfg(windows)]
pub fn open_external(visual: &Visual) -> bool {
    use std::io::Write;
    use ring::rand::{generate, SystemRandom};
    let suffix = match visual.format {
        Format::Jpeg => ".jpg",
        Format::Png => ".png",
        Format::Webp => ".webp",
        Format::Gif => ".gif",
    };
    let Ok(random) = generate::<[u8; 16]>(&SystemRandom::new()) else { return false };
    let id = u128::from_ne_bytes(random.expose());
    let path = std::env::temp_dir().join(format!("coucou-whatsapp-{id:032x}{suffix}"));
    let Ok(mut file) = std::fs::File::create_new(&path) else {
        return false;
    };
    let export = Export(path);
    let written = file.write_all(&visual.bytes).is_ok();
    drop(file);
    if !written {
        return false;
    }
    let opened = export.0.to_str().is_some_and(crate::platform::open_shell_target);
    if opened {
        let mut exports = EXPORTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if exports.len() == 4 {
            exports.pop_front();
        }
        exports.push_back(export);
    }
    opened
}

pub fn clear_exports() {
    #[cfg(windows)]
    EXPORTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
}
