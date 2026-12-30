//! Offline Markdown notes and explicit, timestamp-based Google Drive sync.

mod format;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, FileTimes, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;

use crate::{
    google_auth,
    google_drive::{self, Drive},
};
use format::{direction, is_markdown, note_filename, summary, tags, Direction};

const MAX_NOTE_BYTES: usize = 2 * 1024 * 1024;
const SYNC_DEADLINE: Duration = Duration::from_secs(120);
static LOCAL: Mutex<()> = Mutex::new(());
static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
enum Error {
    Name,
    UnsafePath,
    NotFound,
    Duplicate,
    TooLarge,
    InvalidText,
    InvalidTime,
    LocalChanged,
    Local,
    Unauthenticated,
    Busy,
    Timeout,
    Drive(google_drive::Error),
    Session(String),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::NotFound,
            io::ErrorKind::InvalidData => Self::InvalidText,
            _ => Self::Local,
        }
    }
}

impl From<google_drive::Error> for Error {
    fn from(error: google_drive::Error) -> Self {
        match error {
            google_drive::Error::NotAuthenticated => Self::Unauthenticated,
            google_drive::Error::Missing => Self::Session(
                "Uma nota ou pasta do Vault mudou no Google Drive. Tente sincronizar novamente."
                    .into(),
            ),
            other => Self::Drive(other),
        }
    }
}

impl From<Error> for String {
    fn from(error: Error) -> Self {
        match error {
            Error::Name => "Informe um nome de nota válido para o Windows.",
            Error::UnsafePath => {
                "O Vault aceita apenas arquivos e pastas locais sem redirecionamento."
            }
            Error::NotFound => "A nota não foi encontrada no Vault.",
            Error::Duplicate => {
                "Há duas notas com o mesmo nome no Vault. Renomeie uma delas e tente novamente."
            }
            Error::TooLarge => "A nota ultrapassa o limite de 2 MB.",
            Error::InvalidText => "A nota precisa estar em Markdown UTF-8.",
            Error::InvalidTime => "Não foi possível identificar a data de modificação da nota.",
            Error::LocalChanged => "Uma nota local mudou durante a sincronização. Tente novamente.",
            Error::Local => "Não foi possível acessar os arquivos do Vault.",
            Error::Unauthenticated => "Entre com Google para sincronizar o Vault.",
            Error::Busy => "Já existe uma sincronização do Vault em andamento.",
            Error::Timeout => {
                "O tempo de sincronização do Vault acabou. Tente novamente para continuar."
            }
            Error::Drive(error) => return error.into(),
            Error::Session(message) => return message,
        }
        .into()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stamp {
    modified: SystemTime,
    size: u64,
}

#[derive(Clone)]
struct LocalFile {
    filename: String,
    stamp: Stamp,
}

#[derive(Serialize)]
pub struct NoteMetadata {
    id: String,
    filename: String,
    title: String,
    tags: Vec<String>,
    /// Unix time in milliseconds.
    updated_at: i64,
    preview: String,
}

impl NoteMetadata {
    fn new(filename: String, content: &str, stamp: Stamp) -> Result<Self, Error> {
        let (title, preview) = summary(content, &filename);
        Ok(Self {
            id: filename.clone(),
            filename,
            title,
            tags: tags(content),
            updated_at: millis(stamp.modified)?,
            preview,
        })
    }
}

#[derive(Default, Serialize)]
pub struct SyncSummary {
    uploaded: usize,
    downloaded: usize,
    unchanged: usize,
    /// Unix time in milliseconds.
    synced_at: u64,
}

struct Vault {
    root: PathBuf,
}

impl Vault {
    fn open() -> Result<Self, Error> {
        let parent = crate::platform::local_dir();
        match fs::symlink_metadata(&parent) {
            Ok(meta) if !meta.is_dir() || redirected(&meta) => return Err(Error::UnsafePath),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let root = parent.join("vault");
        match fs::symlink_metadata(&root) {
            Ok(meta) if meta.is_dir() && !redirected(&meta) => {}
            Ok(_) => return Err(Error::UnsafePath),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                crate::platform::ensure_private_dir(&root)?;
            }
            Err(error) => return Err(error.into()),
        }
        Ok(Self { root })
    }

    fn inventory(&self) -> Result<BTreeMap<String, LocalFile>, Error> {
        let mut notes = BTreeMap::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let Some(filename) = entry
                .file_name()
                .into_string()
                .ok()
                .filter(|name| is_markdown(name) && note_filename(name).is_some())
            else {
                continue;
            };
            let meta = fs::symlink_metadata(entry.path())?;
            if !meta.is_file() || redirected(&meta) {
                continue;
            }
            let stamp = stamp(&meta)?;
            if notes
                .insert(name_key(&filename), LocalFile { filename, stamp })
                .is_some()
            {
                return Err(Error::Duplicate);
            }
        }
        Ok(notes)
    }

    fn existing(&self, filename: &str) -> Result<LocalFile, Error> {
        self.inventory()?
            .remove(&name_key(filename))
            .ok_or(Error::NotFound)
    }

    fn read(&self, entry: &LocalFile) -> Result<String, Error> {
        let path = self.root.join(&entry.filename);
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options
                .custom_flags(windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT.0);
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let file = options.open(&path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || redirected(&meta) {
            return Err(Error::UnsafePath);
        }
        if stamp(&meta)? != entry.stamp {
            return Err(Error::LocalChanged);
        }
        if entry.stamp.size > MAX_NOTE_BYTES as u64 {
            return Err(Error::TooLarge);
        }
        let mut text = String::new();
        (&file)
            .take(MAX_NOTE_BYTES as u64 + 1)
            .read_to_string(&mut text)?;
        if text.len() > MAX_NOTE_BYTES {
            return Err(Error::TooLarge);
        }
        if stamp(&file.metadata()?)? != entry.stamp || note_stamp(&path)? != Some(entry.stamp) {
            return Err(Error::LocalChanged);
        }
        Ok(text)
    }

    fn write(
        &self,
        filename: &str,
        content: &str,
        modified: Option<SystemTime>,
        expected: Option<Stamp>,
    ) -> Result<Stamp, Error> {
        if content.len() > MAX_NOTE_BYTES {
            return Err(Error::TooLarge);
        }
        let path = self.root.join(filename);
        let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let temp = self.root.join(format!(
            ".pablin-vault-{}-{sequence}.tmp",
            std::process::id()
        ));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        let write = (|| {
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            drop(file);
            if let Some(modified) = modified {
                // Windows can finalize a write timestamp when the writing handle closes.
                let time_handle = OpenOptions::new().write(true).open(&temp)?;
                time_handle.set_times(FileTimes::new().set_modified(modified))?;
                time_handle.sync_all()?;
            }
            if note_stamp(&path)? != expected {
                return Err(Error::LocalChanged);
            }
            // Match Windows' filename behavior on a case-sensitive local filesystem too.
            #[cfg(not(windows))]
            if expected.is_none() && self.inventory()?.contains_key(&name_key(filename)) {
                return Err(Error::LocalChanged);
            }
            fs::rename(&temp, &path)?;
            note_stamp(&path)?.ok_or(Error::NotFound)
        })();
        if write.is_err() {
            let _ = fs::remove_file(&temp);
        }
        write
    }
}

fn name_key(filename: &str) -> String {
    filename.to_uppercase()
}

fn redirected(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT.0
            != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn stamp(meta: &Metadata) -> Result<Stamp, Error> {
    Ok(Stamp {
        modified: meta.modified()?,
        size: meta.len(),
    })
}

fn note_stamp(path: &Path) -> Result<Option<Stamp>, Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !redirected(&meta) => stamp(&meta).map(Some),
        Ok(_) => Err(Error::UnsafePath),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn millis(time: SystemTime) -> Result<i64, Error> {
    // Drive stores milliseconds and NTFS can report sub-millisecond precision.
    match time.duration_since(UNIX_EPOCH) {
        Ok(value) => i64::try_from(value.as_millis()).map_err(|_| Error::InvalidTime),
        Err(error) => {
            let nanos = error.duration().as_nanos().div_ceil(1_000_000);
            i64::try_from(nanos)
                .map(|ms| -ms)
                .map_err(|_| Error::InvalidTime)
        }
    }
}

fn drive_time(timestamp: i64) -> Result<DateTime<Utc>, Error> {
    DateTime::from_timestamp_millis(timestamp).ok_or(Error::InvalidTime)
}

async fn local<T: Send + 'static>(
    operation: impl FnOnce(Vault) -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCAL.lock().map_err(|_| Error::Local)?;
        operation(Vault::open()?)
    })
    .await
    .map_err(|_| Error::Local)?
}

#[tauri::command]
pub async fn vault_list_notes() -> Result<Vec<NoteMetadata>, String> {
    Ok(local(|vault| {
        let mut notes = Vec::new();
        for entry in vault.inventory()?.into_values() {
            let text = vault.read(&entry)?;
            notes.push(NoteMetadata::new(entry.filename, &text, entry.stamp)?);
        }
        notes.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.filename.cmp(&b.filename))
        });
        Ok(notes)
    })
    .await?)
}

#[tauri::command]
pub async fn vault_read_note(filename: String) -> Result<String, String> {
    let filename = note_filename(&filename).ok_or(Error::Name)?;
    Ok(local(move |vault| vault.read(&vault.existing(&filename)?)).await?)
}

#[tauri::command]
pub async fn vault_save_note(filename: String, content: String) -> Result<NoteMetadata, String> {
    let filename = note_filename(&filename).ok_or(Error::Name)?;
    Ok(local(move |vault| {
        let existing = vault.inventory()?.remove(&name_key(&filename));
        let name = existing
            .as_ref()
            .map_or(filename.as_str(), |file| file.filename.as_str());
        let stamp = vault.write(
            name,
            &content,
            None,
            existing.as_ref().map(|file| file.stamp),
        )?;
        NoteMetadata::new(name.to_owned(), &content, stamp)
    })
    .await?)
}

#[tauri::command]
pub async fn vault_delete_note(filename: String) -> Result<(), String> {
    let filename = note_filename(&filename).ok_or(Error::Name)?;
    Ok(local(move |vault| {
        let entry = vault.existing(&filename)?;
        fs::remove_file(vault.root.join(entry.filename))?;
        Ok(())
    })
    .await?)
}

async fn sync(drive: &Drive<'_>) -> Result<SyncSummary, Error> {
    let local_files = local(|vault| vault.inventory()).await?;
    let folder = drive.vault_folder().await?;
    let mut remote_files = BTreeMap::new();
    for file in drive.vault_notes(&folder).await? {
        let filename = note_filename(&file.name).ok_or(Error::Name)?;
        let time = file
            .modified_time
            .as_deref()
            .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
            .ok_or(Error::InvalidTime)?
            .timestamp_millis();
        if remote_files
            .insert(name_key(&filename), (file, time))
            .is_some()
        {
            return Err(Error::Duplicate);
        }
    }
    let keys: BTreeSet<_> = local_files.keys().chain(remote_files.keys()).collect();
    let mut result = SyncSummary::default();
    for key in keys {
        let from_disk = local_files.get(key);
        let from_drive = remote_files.get(key);
        let local_time = from_disk
            .map(|file| millis(file.stamp.modified))
            .transpose()?;
        let remote_time = from_drive.map(|(_, time)| *time);
        match direction(local_time, remote_time) {
            Direction::Unchanged => result.unchanged += 1,
            Direction::Upload => {
                let entry = from_disk.expect("upload requires a local note").clone();
                let filename = entry.filename.clone();
                let modified = drive_time(millis(entry.stamp.modified)?)?
                    .to_rfc3339_opts(SecondsFormat::Millis, true);
                let content = local(move |vault| vault.read(&entry)).await?;
                drive
                    .write_markdown(
                        &folder,
                        from_drive.map(|(file, _)| file),
                        &filename,
                        &content,
                        &modified,
                    )
                    .await?;
                result.uploaded += 1;
            }
            Direction::Download => {
                let (file, time) = from_drive.expect("download requires a Drive note");
                let content = drive.read_markdown(file, MAX_NOTE_BYTES).await?;
                let (name, previous) = match from_disk {
                    Some(entry) => (entry.filename.clone(), Some(entry.stamp)),
                    None => (file.name.clone(), None),
                };
                let modified = drive_time(*time)?.into();
                local(move |vault| vault.write(&name, &content, Some(modified), previous)).await?;
                result.downloaded += 1;
            }
        }
    }
    result.synced_at = crate::flow::store::now_ms();
    Ok(result)
}

#[tauri::command]
pub async fn vault_sync() -> Result<SyncSummary, String> {
    let _sync = SYNC.try_lock().map_err(|_| Error::Busy)?;
    let session = google_auth::drive_session(SYNC_DEADLINE)
        .await
        .map_err(Error::Session)?
        .ok_or(Error::Unauthenticated)?;
    let drive = Drive::new(session.token()).map_err(Error::from)?;
    Ok(tokio::time::timeout(SYNC_DEADLINE, sync(&drive))
        .await
        .map_err(|_| Error::Timeout)??)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_download_preserves_mtime_and_refuses_to_replace_a_local_edit() {
        let path = std::env::temp_dir().join(format!(
            "pablin-vault-test-{}-{}",
            std::process::id(),
            crate::flow::store::now_ms()
        ));
        fs::create_dir(&path).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_file(self.0.join("nota.md"));
                let _ = fs::remove_dir(&self.0);
            }
        }
        let scratch = Scratch(path);
        let vault = Vault {
            root: scratch.0.clone(),
        };
        let from_drive = DateTime::parse_from_rfc3339("2026-12-29T14:30:00.457-03:00").unwrap();
        let remote_ms = from_drive.timestamp_millis();
        let downloaded = vault
            .write(
                "nota.md",
                "# Título",
                Some(drive_time(remote_ms).unwrap().into()),
                None,
            )
            .unwrap();
        assert_eq!(millis(downloaded.modified).unwrap(), remote_ms);
        assert_eq!(
            vault.read(&vault.existing("NOTA.md").unwrap()).unwrap(),
            "# Título"
        );
        assert_eq!(
            direction(Some(millis(downloaded.modified).unwrap()), Some(remote_ms)),
            Direction::Unchanged
        );
        vault
            .write("nota.md", "edição offline", None, Some(downloaded))
            .unwrap();
        assert!(matches!(
            vault.write(
                "nota.md",
                "resposta antiga",
                Some(drive_time(remote_ms).unwrap().into()),
                Some(downloaded)
            ),
            Err(Error::LocalChanged)
        ));
        assert_eq!(
            vault.read(&vault.existing("nota.md").unwrap()).unwrap(),
            "edição offline"
        );
    }
}
