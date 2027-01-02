use std::fs;
use std::thread;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SingleInstanceCommand {
    Show,
    New,
    OpenFolder,
    Background,
}

pub(crate) const MAX_PENDING_EXTENSION_EVENTS: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PendingExtensionEvent {
    pub event: String,
    pub payload: serde_json::Value,
}

#[derive(Default)]
struct PendingExtensionEventsInner {
    ready: bool,
    queue: std::collections::VecDeque<PendingExtensionEvent>,
}

#[derive(Default)]
pub(crate) struct PendingExtensionEventsState {
    inner: std::sync::Mutex<PendingExtensionEventsInner>,
}

impl PendingExtensionEventsState {
    /// Returns `true` when the frontend is ready and the caller should emit immediately.
    /// Otherwise queues the event (dropping the oldest when full) and returns `false`.
    pub(crate) fn enqueue_if_not_ready(&self, event: &str, payload: serde_json::Value) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return true;
        };
        if guard.ready {
            return true;
        }
        if guard.queue.len() >= MAX_PENDING_EXTENSION_EVENTS {
            guard.queue.pop_front();
        }
        guard.queue.push_back(PendingExtensionEvent {
            event: event.to_string(),
            payload,
        });
        false
    }

    pub(crate) fn mark_ready_and_drain(&self) -> Result<Vec<PendingExtensionEvent>, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Pending extension events lock poisoned".to_string())?;
        guard.ready = true;
        Ok(guard.queue.drain(..).collect())
    }

    pub(crate) fn mark_not_ready(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.ready = false;
        }
    }
}

#[tauri::command]
pub fn take_pending_extension_events(
    state: tauri::State<std::sync::Arc<PendingExtensionEventsState>>,
) -> Result<Vec<PendingExtensionEvent>, String> {
    state.mark_ready_and_drain()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SingleInstanceIpcMessage {
    Command(SingleInstanceCommand),
    ExtDownload(serde_json::Value),
    ExtDownloadBatch(serde_json::Value),
    ExtGrabMedia(serde_json::Value),
}

#[derive(Default)]
pub(crate) struct StartupActionInner {
    pub(crate) pending: Option<SingleInstanceCommand>,
    pub(crate) frontend_ready: bool,
}

pub(crate) struct StartupActionState {
    pub(crate) inner: std::sync::Mutex<StartupActionInner>,
}

impl StartupActionState {
    pub(crate) fn new(initial: SingleInstanceCommand) -> Self {
        let pending = if initial == SingleInstanceCommand::New {
            Some(SingleInstanceCommand::New)
        } else {
            None
        };
        Self {
            inner: std::sync::Mutex::new(StartupActionInner {
                pending,
                frontend_ready: false,
            }),
        }
    }

    pub(crate) fn mark_not_ready(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.frontend_ready = false;
        }
    }
}

#[tauri::command]
pub fn take_pending_startup_action(state: tauri::State<StartupActionState>) -> Option<String> {
    if let Ok(mut guard) = state.inner.lock() {
        guard.frontend_ready = true;
        if let Some(SingleInstanceCommand::New) = guard.pending.take() {
            return Some("new".to_string());
        }
    }
    None
}

impl SingleInstanceCommand {
    #[cfg(any(unix, test))]
    fn to_wire(self) -> &'static str {
        match self {
            Self::Show => "SHOW",
            Self::New => "NEW",
            Self::OpenFolder => "OPEN_FOLDER",
            Self::Background => "BACKGROUND",
        }
    }

    #[cfg(any(unix, test))]
    fn from_wire(raw: &str) -> Option<Self> {
        match raw.trim() {
            "SHOW" => Some(Self::Show),
            "NEW" => Some(Self::New),
            "OPEN_FOLDER" => Some(Self::OpenFolder),
            "BACKGROUND" => Some(Self::Background),
            _ => None,
        }
    }
}

fn parse_action_value(value: &str) -> SingleInstanceCommand {
    let v = value.trim();
    if v.eq_ignore_ascii_case("new") {
        SingleInstanceCommand::New
    } else if v.eq_ignore_ascii_case("open-folder") || v.eq_ignore_ascii_case("open_folder") {
        SingleInstanceCommand::OpenFolder
    } else {
        SingleInstanceCommand::Show
    }
}

pub(crate) fn parse_single_instance_command<I, S>(args: I) -> SingleInstanceCommand
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut cmd = SingleInstanceCommand::Show;
    let mut background = false;
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let s = arg.as_ref();
        if s == "--background" {
            background = true;
        } else if let Some(val) = s.strip_prefix("--action=") {
            cmd = parse_action_value(val);
        } else if s == "--action" {
            if let Some(next_arg) = iter.next() {
                cmd = parse_action_value(next_arg.as_ref());
            }
        }
    }
    if background && cmd == SingleInstanceCommand::Show {
        SingleInstanceCommand::Background
    } else {
        cmd
    }
}

#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100;

#[cfg(unix)]
const MAX_IPC_LINE_BYTES: usize = crate::native_messaging::MAX_NMH_MESSAGE_BYTES + 1024;

#[cfg(unix)]
fn fits_unix_socket_path(path: &std::path::Path) -> bool {
    path.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES
}

#[cfg(unix)]
fn is_safe_temp_dir(path: &std::path::Path) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return false;
    }
    let owner = meta.uid();
    let euid = unsafe { libc::geteuid() };
    let mode = meta.permissions().mode();
    let owner_ok = owner == 0 || owner == euid;
    let sticky_if_world_writable = (mode & 0o002 == 0) || (mode & 0o1000 != 0);
    owner_ok && sticky_if_world_writable
}

#[cfg(unix)]
fn ensure_private_app_dir_0700(dir: &std::path::Path) -> bool {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    if fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .is_err()
    {
        return false;
    }
    let euid = unsafe { libc::geteuid() };
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != euid {
        return false;
    }
    if fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).is_err() {
        return false;
    }
    let Ok(after) = fs::symlink_metadata(dir) else {
        return false;
    };
    !after.file_type().is_symlink()
        && after.is_dir()
        && after.uid() == euid
        && (after.permissions().mode() & 0o777) == 0o700
}

#[cfg(unix)]
fn resolve_single_instance_socket_path_with_fallbacks(
    xdg_runtime_dir: Option<std::path::PathBuf>,
    xdg_data_home: Option<std::path::PathBuf>,
    home: Option<std::path::PathBuf>,
    temp_dir: std::path::PathBuf,
    uid: u32,
    fallbacks: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    if let Some(runtime_dir) = xdg_runtime_dir.filter(|p| !p.as_os_str().is_empty() && p.is_dir()) {
        let candidate = runtime_dir.join("com.purrfectsoftwareltd.pdm.sock");
        if fits_unix_socket_path(&candidate) {
            return Ok(candidate);
        }
    }

    if let Some(data_home) = xdg_data_home.filter(|p| !p.as_os_str().is_empty()) {
        let app_dir = data_home.join("com.purrfectsoftwareltd.pdm");
        let candidate = app_dir.join("pdm.sock");
        if fits_unix_socket_path(&candidate) && ensure_private_app_dir_0700(&app_dir) {
            return Ok(candidate);
        }
    }

    if let Some(home_dir) = home.filter(|p| !p.as_os_str().is_empty()) {
        let app_dir = home_dir.join(".local/share/com.purrfectsoftwareltd.pdm");
        let candidate = app_dir.join("pdm.sock");
        if fits_unix_socket_path(&candidate) && ensure_private_app_dir_0700(&app_dir) {
            return Ok(candidate);
        }
    }

    for root in std::iter::once(temp_dir.as_path()).chain(fallbacks.iter().map(|p| p.as_path())) {
        let private_dir = root.join(format!("pdm-ipc-{}", uid));
        let candidate = private_dir.join("pdm.sock");
        if fits_unix_socket_path(&candidate)
            && is_safe_temp_dir(root)
            && ensure_private_app_dir_0700(&private_dir)
        {
            return Ok(candidate);
        }
    }

    Err("Failed to resolve a safe private single-instance IPC socket directory".to_string())
}

#[cfg(unix)]
#[cfg_attr(not(test), allow(dead_code))]
fn resolve_single_instance_socket_path_from_env(
    xdg_runtime_dir: Option<std::path::PathBuf>,
    xdg_data_home: Option<std::path::PathBuf>,
    home: Option<std::path::PathBuf>,
    temp_dir: std::path::PathBuf,
    uid: u32,
) -> Result<std::path::PathBuf, String> {
    let fallbacks = [
        std::path::PathBuf::from("/tmp"),
        std::path::PathBuf::from("/var/tmp"),
    ];
    resolve_single_instance_socket_path_with_fallbacks(
        xdg_runtime_dir,
        xdg_data_home,
        home,
        temp_dir,
        uid,
        &fallbacks,
    )
}

#[cfg(unix)]
pub(crate) fn resolve_single_instance_socket_path() -> Result<std::path::PathBuf, String> {
    resolve_single_instance_socket_path_from_env(
        std::env::var_os("XDG_RUNTIME_DIR").map(std::path::PathBuf::from),
        std::env::var_os("XDG_DATA_HOME").map(std::path::PathBuf::from),
        std::env::var_os("HOME").map(std::path::PathBuf::from),
        std::env::temp_dir(),
        unsafe { libc::geteuid() },
    )
}

#[cfg(unix)]
pub(crate) struct SingleInstanceCleanupGuard {
    socket_path: std::path::PathBuf,
    inode: Option<(u64, u64)>,
}

#[cfg(unix)]
impl Drop for SingleInstanceCleanupGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::MetadataExt;
        if let Some((expected_dev, expected_ino)) = self.inode {
            if let Ok(meta) = fs::symlink_metadata(&self.socket_path) {
                if meta.dev() == expected_dev && meta.ino() == expected_ino {
                    let _ = fs::remove_file(&self.socket_path);
                }
            }
        } else {
            let _ = fs::remove_file(&self.socket_path);
        }
    }
}

#[cfg(unix)]
pub(crate) enum SingleInstanceAcquireResult {
    Primary {
        listener: std::os::unix::net::UnixListener,
        cleanup_guard: SingleInstanceCleanupGuard,
    },
    ForwardedToExisting,
}

#[cfg(unix)]
enum ForwardSocketError {
    StaleSocket,
    ConnectFailed(std::io::Error),
    Io(std::io::Error),
    UnexpectedResponse(String),
}

#[cfg(unix)]
struct SingleInstanceLockFile {
    _file: fs::File,
}

#[cfg(unix)]
fn acquire_single_instance_lock(
    socket_path: &std::path::Path,
) -> std::io::Result<SingleInstanceLockFile> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;

    let mut lock_os = socket_path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = std::path::PathBuf::from(lock_os);

    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&lock_path)?;

    let fd = file.as_raw_fd();
    loop {
        let rc = unsafe { libc::flock(fd, libc::LOCK_EX) };
        if rc == 0 {
            return Ok(SingleInstanceLockFile { _file: file });
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

#[cfg(unix)]
fn send_command_on_stream(
    mut stream: std::os::unix::net::UnixStream,
    command: SingleInstanceCommand,
) -> Result<(), ForwardSocketError> {
    use std::io::{Read, Write};
    use std::net::Shutdown;

    let timeout = Some(std::time::Duration::from_secs(5));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);

    let payload = format!("{}\n", command.to_wire());
    stream
        .write_all(payload.as_bytes())
        .map_err(ForwardSocketError::Io)?;
    stream.flush().map_err(ForwardSocketError::Io)?;
    let _ = stream.shutdown(Shutdown::Write);

    let mut resp = [0u8; 64];
    let mut total = 0usize;
    loop {
        if total >= resp.len() {
            break;
        }
        match stream.read(&mut resp[total..]) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if resp[..total].contains(&b'\n') {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(ForwardSocketError::Io(e)),
        }
    }

    let reply = String::from_utf8_lossy(&resp[..total]);
    if reply.trim() == "OK" {
        Ok(())
    } else {
        Err(ForwardSocketError::UnexpectedResponse(reply.into_owned()))
    }
}

#[cfg(unix)]
pub(crate) fn acquire_or_forward_single_instance(
    socket_path: &std::path::Path,
    command: SingleInstanceCommand,
) -> Result<SingleInstanceAcquireResult, String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};

    if let Some(parent) = socket_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    for attempt in 0..5 {
        let lock_guard = acquire_single_instance_lock(socket_path).map_err(|e| {
            format!(
                "Failed to acquire single-instance lock for {}: {}",
                socket_path.display(),
                e
            )
        })?;

        match UnixListener::bind(socket_path) {
            Ok(listener) => {
                if let Err(err) =
                    fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600))
                {
                    drop(listener);
                    let _ = fs::remove_file(socket_path);
                    drop(lock_guard);
                    return Err(format!(
                        "Failed to set 0600 permissions on single-instance socket {}: {}",
                        socket_path.display(),
                        err
                    ));
                }
                let inode = fs::symlink_metadata(socket_path)
                    .ok()
                    .map(|m| (m.dev(), m.ino()));
                drop(lock_guard);
                return Ok(SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard: SingleInstanceCleanupGuard {
                        socket_path: socket_path.to_path_buf(),
                        inode,
                    },
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                let connect_result = match UnixStream::connect(socket_path) {
                    Ok(stream) => Ok(stream),
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound
                        ) =>
                    {
                        Err(ForwardSocketError::StaleSocket)
                    }
                    Err(err) => Err(ForwardSocketError::ConnectFailed(err)),
                };

                match connect_result {
                    Err(ForwardSocketError::StaleSocket) => {
                        // Safe under LOCK_EX: no competing process can bind/reclaim concurrently.
                        let _ = fs::remove_file(socket_path);
                        drop(lock_guard);
                        continue;
                    }
                    Err(ForwardSocketError::ConnectFailed(err)) => {
                        drop(lock_guard);
                        if attempt < 4 {
                            std::thread::sleep(std::time::Duration::from_millis(50));
                            continue;
                        }
                        return Err(format!(
                            "Failed to connect to existing single-instance socket {}: {}",
                            socket_path.display(),
                            err
                        ));
                    }
                    Ok(stream) => {
                        // Release LOCK_EX before waiting for peer response so concurrent waiters aren't serialized.
                        drop(lock_guard);
                        match send_command_on_stream(stream, command) {
                            Ok(()) => return Ok(SingleInstanceAcquireResult::ForwardedToExisting),
                            Err(ForwardSocketError::UnexpectedResponse(ref resp))
                                if resp.is_empty() && attempt < 4 =>
                            {
                                std::thread::sleep(std::time::Duration::from_millis(25));
                                continue;
                            }
                            Err(ForwardSocketError::Io(ref err))
                                if matches!(
                                    err.kind(),
                                    std::io::ErrorKind::ConnectionReset
                                        | std::io::ErrorKind::BrokenPipe
                                ) && attempt < 4 =>
                            {
                                std::thread::sleep(std::time::Duration::from_millis(25));
                                continue;
                            }
                            Err(ForwardSocketError::Io(err)) => {
                                return Err(format!(
                                    "I/O error communicating with existing single-instance socket {}: {}",
                                    socket_path.display(),
                                    err
                                ));
                            }
                            Err(ForwardSocketError::UnexpectedResponse(resp)) => {
                                return Err(format!(
                                    "Unexpected response from existing single-instance socket {}: {:?}",
                                    socket_path.display(),
                                    resp
                                ));
                            }
                            Err(
                                ForwardSocketError::StaleSocket
                                | ForwardSocketError::ConnectFailed(_),
                            ) => {
                                unreachable!()
                            }
                        }
                    }
                    Err(ForwardSocketError::Io(_) | ForwardSocketError::UnexpectedResponse(_)) => {
                        unreachable!()
                    }
                }
            }
            Err(e) => {
                drop(lock_guard);
                return Err(format!(
                    "Failed to bind single-instance socket {}: {}",
                    socket_path.display(),
                    e
                ));
            }
        }
    }

    Err(format!(
        "Exhausted retries acquiring single-instance socket {}",
        socket_path.display()
    ))
}

#[cfg(unix)]
pub(crate) fn send_ipc_line_to_path(
    socket_path: &std::path::Path,
    line: &str,
) -> Result<Option<String>, String> {
    use std::io::{Read, Write};
    use std::net::Shutdown;
    use std::os::unix::net::UnixStream;

    let trimmed = line.strip_suffix('\n').unwrap_or(line);
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("IPC line must not contain embedded newline characters".to_string());
    }
    if trimmed.len() + 1 > MAX_IPC_LINE_BYTES {
        return Err(format!(
            "IPC line exceeds maximum size of {} bytes",
            MAX_IPC_LINE_BYTES
        ));
    }

    let mut stream = match UnixStream::connect(socket_path) {
        Ok(s) => s,
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(None);
        }
        Err(err) => {
            return Err(format!(
                "Failed to connect to single-instance socket {}: {}",
                socket_path.display(),
                err
            ));
        }
    };

    let timeout = Some(std::time::Duration::from_secs(5));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);

    let payload = format!("{}\n", trimmed);
    stream
        .write_all(payload.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|err| format!("Failed to write IPC line: {}", err))?;
    let _ = stream.shutdown(Shutdown::Write);

    let mut resp = [0u8; 256];
    let mut total = 0usize;
    loop {
        if total >= resp.len() {
            break;
        }
        match stream.read(&mut resp[total..]) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if resp[..total].contains(&b'\n') {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Failed to read IPC response: {}", e)),
        }
    }

    Ok(Some(
        String::from_utf8_lossy(&resp[..total]).trim().to_string(),
    ))
}

#[cfg(unix)]
pub(crate) fn send_ipc_line(line: &str) -> Result<Option<String>, String> {
    let socket_path = resolve_single_instance_socket_path()?;
    send_ipc_line_to_path(&socket_path, line)
}

#[cfg(unix)]
fn parse_ipc_line(line: &str) -> Result<Option<SingleInstanceIpcMessage>, ()> {
    let trimmed = line.trim();
    if trimmed == "PING" {
        return Ok(None);
    }
    if let Some(cmd) = SingleInstanceCommand::from_wire(trimmed) {
        return Ok(Some(SingleInstanceIpcMessage::Command(cmd)));
    }
    if let Some(raw_json) = trimmed.strip_prefix("EXT_DOWNLOAD ") {
        let value: serde_json::Value = serde_json::from_str(raw_json).map_err(|_| ())?;
        let validated = crate::bridge::validate_download_payload_value(&value).map_err(|_| ())?;
        return Ok(Some(SingleInstanceIpcMessage::ExtDownload(validated)));
    }
    if let Some(raw_json) = trimmed.strip_prefix("EXT_DOWNLOAD_BATCH ") {
        let value: serde_json::Value = serde_json::from_str(raw_json).map_err(|_| ())?;
        let validated = crate::bridge::validate_batch_download_payload(&value).map_err(|_| ())?;
        return Ok(Some(SingleInstanceIpcMessage::ExtDownloadBatch(validated)));
    }
    if let Some(raw_json) = trimmed.strip_prefix("EXT_GRAB_MEDIA ") {
        let value: serde_json::Value = serde_json::from_str(raw_json).map_err(|_| ())?;
        let validated = crate::bridge::validate_grab_media_payload(&value).map_err(|_| ())?;
        return Ok(Some(SingleInstanceIpcMessage::ExtGrabMedia(validated)));
    }
    Err(())
}

#[cfg(target_os = "linux")]
fn verify_peer_uid(stream: &std::os::unix::net::UnixStream) -> bool {
    use std::os::unix::io::AsRawFd;
    let mut cred = libc::ucred {
        pid: 0,
        uid: u32::MAX,
        gid: u32::MAX,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 || len as usize != std::mem::size_of::<libc::ucred>() {
        return false;
    }
    cred.uid == unsafe { libc::geteuid() }
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
fn verify_peer_uid(stream: &std::os::unix::net::UnixStream) -> bool {
    use std::os::unix::io::AsRawFd;
    let mut uid: libc::uid_t = libc::uid_t::MAX;
    let mut gid: libc::gid_t = libc::gid_t::MAX;
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
    if rc != 0 {
        return false;
    }
    uid == unsafe { libc::geteuid() }
}

#[cfg(all(
    unix,
    not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))
))]
fn verify_peer_uid(_stream: &std::os::unix::net::UnixStream) -> bool {
    false
}

#[cfg(unix)]
const MAX_IPC_WORKERS: usize = 1;
#[cfg(unix)]
const IPC_QUEUE_CAPACITY: usize = 16;
#[cfg(unix)]
const IPC_IO_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);
#[cfg(unix)]
const IPC_RATE_LIMIT_PER_SEC: f64 = 5.0;
#[cfg(unix)]
const IPC_RATE_LIMIT_BURST: f64 = 15.0;

#[cfg(unix)]
struct TokenBucketLimiter {
    tokens: f64,
    capacity: f64,
    refill_per_sec: f64,
    last_refill: std::time::Instant,
}

#[cfg(unix)]
impl TokenBucketLimiter {
    fn new(refill_per_sec: f64, capacity: f64, now: std::time::Instant) -> Self {
        Self {
            tokens: capacity,
            capacity,
            refill_per_sec,
            last_refill: now,
        }
    }

    fn try_consume(&mut self, now: std::time::Instant) -> bool {
        let elapsed = now
            .saturating_duration_since(self.last_refill)
            .as_secs_f64();
        if elapsed > 0.0 {
            self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
            self.last_refill = now;
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

#[cfg(unix)]
fn handle_ipc_stream<F>(
    mut stream: std::os::unix::net::UnixStream,
    on_message: &F,
    limiter: &std::sync::Mutex<TokenBucketLimiter>,
) where
    F: Fn(SingleInstanceIpcMessage) + Send + Sync + 'static,
{
    use std::io::{Read, Write};
    if !verify_peer_uid(&stream) {
        log::warn!("Rejected single-instance IPC connection from mismatched UID");
        return;
    }
    let _ = stream.set_read_timeout(Some(IPC_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IPC_IO_TIMEOUT));

    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut too_large = false;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if let Some(pos) = chunk[..n].iter().position(|&b| b == b'\n') {
                    if buf.len() + pos > MAX_IPC_LINE_BYTES {
                        too_large = true;
                    } else {
                        buf.extend_from_slice(&chunk[..pos]);
                    }
                    break;
                }
                if buf.len() + n > MAX_IPC_LINE_BYTES {
                    too_large = true;
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }

    if too_large {
        let _ = stream.write_all(b"ERR\n");
        let _ = stream.flush();
        return;
    }

    let raw = String::from_utf8_lossy(&buf);
    let first_line = raw.lines().next().unwrap_or("");
    match parse_ipc_line(first_line) {
        Ok(None) => {
            let _ = stream.write_all(b"PONG\n");
        }
        Ok(Some(msg)) => {
            let allowed = limiter
                .lock()
                .map(|mut g| g.try_consume(std::time::Instant::now()))
                .unwrap_or(true);
            if !allowed {
                log::warn!("Rate-limited single-instance IPC message");
                let _ = stream.write_all(b"ERR_RATE_LIMIT\n");
            } else {
                on_message(msg);
                let _ = stream.write_all(b"OK\n");
            }
        }
        Err(()) => {
            let _ = stream.write_all(b"ERR\n");
        }
    }
    let _ = stream.flush();
}

#[cfg(unix)]
pub(crate) fn spawn_single_instance_ipc_server<F>(
    listener: std::os::unix::net::UnixListener,
    on_message: F,
) where
    F: Fn(SingleInstanceIpcMessage) + Send + Sync + 'static,
{
    let (job_tx, job_rx) =
        std::sync::mpsc::sync_channel::<std::os::unix::net::UnixStream>(IPC_QUEUE_CAPACITY);
    let shared_rx = std::sync::Arc::new(std::sync::Mutex::new(job_rx));
    let on_message = std::sync::Arc::new(on_message);
    let limiter = std::sync::Arc::new(std::sync::Mutex::new(TokenBucketLimiter::new(
        IPC_RATE_LIMIT_PER_SEC,
        IPC_RATE_LIMIT_BURST,
        std::time::Instant::now(),
    )));

    for idx in 0..MAX_IPC_WORKERS {
        let rx_clone = std::sync::Arc::clone(&shared_rx);
        let cb_clone = std::sync::Arc::clone(&on_message);
        let lim_clone = std::sync::Arc::clone(&limiter);
        let _ = thread::Builder::new()
            .name(format!("pdm-ipc-worker-{}", idx))
            .spawn(move || loop {
                let stream = {
                    let Ok(guard) = rx_clone.lock() else {
                        break;
                    };
                    match guard.recv() {
                        Ok(s) => s,
                        Err(_) => break,
                    }
                };
                handle_ipc_stream(stream, cb_clone.as_ref(), lim_clone.as_ref());
            });
    }

    thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    if let Err(std::sync::mpsc::TrySendError::Full(_)) = job_tx.try_send(stream) {
                        log::warn!("Single-instance IPC worker pool saturated; dropping request");
                    }
                }
                Err(e) => {
                    log::warn!("Single-instance socket accept error: {}", e);
                    if matches!(e.kind(), std::io::ErrorKind::InvalidInput)
                        || e.raw_os_error() == Some(libc::EBADF)
                    {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
        }
    });
}

#[cfg(all(unix, test))]
pub(crate) fn spawn_single_instance_server<F>(
    listener: std::os::unix::net::UnixListener,
    on_command: F,
) where
    F: Fn(SingleInstanceCommand) + Send + Sync + 'static,
{
    spawn_single_instance_ipc_server(listener, move |msg| {
        if let SingleInstanceIpcMessage::Command(cmd) = msg {
            on_command(cmd);
        }
    });
}

#[cfg(unix)]
pub(crate) enum SingleInstanceStartup {
    ExitAlreadyRunning,
    Primary {
        rx: Option<std::sync::mpsc::Receiver<SingleInstanceIpcMessage>>,
        cleanup_guard: Option<std::sync::Arc<std::sync::Mutex<Option<SingleInstanceCleanupGuard>>>>,
    },
}

#[cfg(unix)]
pub(crate) fn init_single_instance(
    initial_cli_command: SingleInstanceCommand,
) -> SingleInstanceStartup {
    match resolve_single_instance_socket_path().and_then(|socket_path| {
        acquire_or_forward_single_instance(&socket_path, initial_cli_command)
    }) {
        Ok(SingleInstanceAcquireResult::ForwardedToExisting) => {
            SingleInstanceStartup::ExitAlreadyRunning
        }
        Ok(SingleInstanceAcquireResult::Primary {
            listener,
            cleanup_guard,
        }) => {
            // Start accepting IPC connections immediately before Tauri/WebKit init
            // so concurrent launches never time out waiting for .setup().
            let (msg_tx, msg_rx) = std::sync::mpsc::channel::<SingleInstanceIpcMessage>();
            spawn_single_instance_ipc_server(listener, move |msg| {
                let _ = msg_tx.send(msg);
            });
            SingleInstanceStartup::Primary {
                rx: Some(msg_rx),
                cleanup_guard: Some(std::sync::Arc::new(std::sync::Mutex::new(Some(
                    cleanup_guard,
                )))),
            }
        }
        Err(err) => {
            log::warn!(
                "Single-instance guard unavailable, continuing startup: {}",
                err
            );
            eprintln!(
                "Single-instance guard unavailable, continuing startup: {}",
                err
            );
            SingleInstanceStartup::Primary {
                rx: None,
                cleanup_guard: None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_parse_single_instance_command() {
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager"]),
            SingleInstanceCommand::Show
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--disable-dmabuf"]),
            SingleInstanceCommand::Show
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--action=new"]),
            SingleInstanceCommand::New
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--action", "NEW"]),
            SingleInstanceCommand::New
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--action=open-folder"]),
            SingleInstanceCommand::OpenFolder
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--action", "open-folder"]),
            SingleInstanceCommand::OpenFolder
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--action=unknown"]),
            SingleInstanceCommand::Show
        );
        assert_eq!(
            parse_single_instance_command(["purrfect-download-manager", "--background"]),
            SingleInstanceCommand::Background
        );
        assert_eq!(
            parse_single_instance_command([
                "purrfect-download-manager",
                "--background",
                "--action=show"
            ]),
            SingleInstanceCommand::Background
        );
        assert_eq!(
            parse_single_instance_command([
                "purrfect-download-manager",
                "--background",
                "--action=new"
            ]),
            SingleInstanceCommand::New
        );
        assert_eq!(
            parse_single_instance_command(std::iter::empty::<&str>()),
            SingleInstanceCommand::Show
        );
    }

    #[test]
    fn test_single_instance_command_wire_roundtrip() {
        for cmd in [
            SingleInstanceCommand::Show,
            SingleInstanceCommand::New,
            SingleInstanceCommand::OpenFolder,
            SingleInstanceCommand::Background,
        ] {
            let wire = cmd.to_wire();
            assert_eq!(SingleInstanceCommand::from_wire(wire), Some(cmd));
            assert_eq!(
                SingleInstanceCommand::from_wire(&format!(" {} \n", wire)),
                Some(cmd)
            );
        }
        assert_eq!(SingleInstanceCommand::from_wire("INVALID"), None);
        assert_eq!(SingleInstanceCommand::from_wire(""), None);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_single_instance_socket_path() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_sock_path_{}", std::process::id()));
        let runtime_dir = temp_dir.join("runtime");
        let data_home = temp_dir.join("data");
        let home_dir = temp_dir.join("home");
        fs::create_dir_all(&runtime_dir).unwrap();

        let p1 = resolve_single_instance_socket_path_from_env(
            Some(runtime_dir.clone()),
            Some(data_home.clone()),
            Some(home_dir.clone()),
            temp_dir.clone(),
            1000,
        )
        .unwrap();
        assert_eq!(p1, runtime_dir.join("com.purrfectsoftwareltd.pdm.sock"));

        let p2 = resolve_single_instance_socket_path_from_env(
            None,
            Some(data_home.clone()),
            Some(home_dir.clone()),
            temp_dir.clone(),
            1000,
        )
        .unwrap();
        assert_eq!(p2, data_home.join("com.purrfectsoftwareltd.pdm/pdm.sock"));

        let p3 = resolve_single_instance_socket_path_with_fallbacks(
            None,
            None,
            None,
            temp_dir.clone(),
            1042,
            &[],
        )
        .unwrap();
        assert_eq!(p3, temp_dir.join("pdm-ipc-1042/pdm.sock"));
        {
            use std::os::unix::fs::PermissionsExt;
            let parent_mode = fs::symlink_metadata(p3.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(parent_mode, 0o700);
        }

        // Symlinked fallback dir must be rejected directly and via injectable fallback root
        let sym_temp = temp_dir.join("sym_fallback");
        fs::create_dir_all(&sym_temp).unwrap();
        let sym_target = temp_dir.join("sym_target");
        fs::create_dir_all(&sym_target).unwrap();
        let sym_ipc = sym_temp.join("pdm-ipc-1042");
        std::os::unix::fs::symlink(&sym_target, &sym_ipc).unwrap();
        assert!(!ensure_private_app_dir_0700(&sym_ipc));

        let safe_alt = temp_dir.join("safe_alt_fallback");
        fs::create_dir_all(&safe_alt).unwrap();
        let p4 = resolve_single_instance_socket_path_with_fallbacks(
            None,
            None,
            None,
            sym_temp.clone(),
            1042,
            std::slice::from_ref(&safe_alt),
        )
        .unwrap();
        assert_eq!(p4, safe_alt.join("pdm-ipc-1042/pdm.sock"));

        // When all candidate roots are rejected, resolution fails closed with Err
        let err = resolve_single_instance_socket_path_with_fallbacks(
            None,
            None,
            None,
            sym_temp,
            1042,
            &[],
        );
        assert!(err.is_err());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_single_instance_handoff_to_alive_instance() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_ipc_alive_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let sock_path = temp_dir.join("pdm.sock");

        let (tx, rx) = std::sync::mpsc::channel();
        let guard =
            match acquire_or_forward_single_instance(&sock_path, SingleInstanceCommand::Show) {
                Ok(SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard,
                }) => {
                    spawn_single_instance_server(listener, move |cmd| {
                        let _ = tx.send(cmd);
                    });
                    cleanup_guard
                }
                Ok(SingleInstanceAcquireResult::ForwardedToExisting) => {
                    panic!("Expected primary instance acquisition");
                }
                Err(e) => panic!("Failed to acquire primary socket: {}", e),
            };

        assert!(sock_path.exists());

        // Invalid wire commands must return ERR without firing callback or crashing listener
        {
            use std::io::{Read, Write};
            use std::os::unix::net::UnixStream;
            let mut bad_stream = UnixStream::connect(&sock_path).unwrap();
            bad_stream.write_all(b"BOGUS\n").unwrap();
            bad_stream.flush().unwrap();
            let mut resp = String::new();
            bad_stream.read_to_string(&mut resp).unwrap();
            assert_eq!(resp.trim(), "ERR");
            assert!(rx.try_recv().is_err());
        }

        for cmd in [
            SingleInstanceCommand::New,
            SingleInstanceCommand::OpenFolder,
            SingleInstanceCommand::Show,
        ] {
            let res = acquire_or_forward_single_instance(&sock_path, cmd).unwrap();
            assert!(matches!(
                res,
                SingleInstanceAcquireResult::ForwardedToExisting
            ));
            let received = rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("Primary instance should receive forwarded command");
            assert_eq!(received, cmd);
        }

        drop(guard);
        assert!(!sock_path.exists());
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_single_instance_reclaims_stale_socket() {
        use std::os::unix::net::UnixListener;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_ipc_stale_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let sock_path = temp_dir.join("pdm.sock");

        // Simulate a crashed prior instance leaving a dead socket file behind
        let stale_listener = UnixListener::bind(&sock_path).unwrap();
        drop(stale_listener);
        assert!(sock_path.exists());

        let guard =
            match acquire_or_forward_single_instance(&sock_path, SingleInstanceCommand::Show) {
                Ok(SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard,
                }) => {
                    drop(listener);
                    cleanup_guard
                }
                Ok(SingleInstanceAcquireResult::ForwardedToExisting) => {
                    panic!("Stale socket should have been reclaimed");
                }
                Err(e) => panic!("Failed to reclaim stale socket: {}", e),
            };

        drop(guard);
        assert!(!sock_path.exists());
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_single_instance_concurrent_stale_socket_race() {
        use std::os::unix::net::UnixListener;
        use std::sync::{Arc, Barrier, Mutex};

        for round in 0..10 {
            let temp_dir = std::env::temp_dir().join(format!(
                "pdm_test_ipc_race_{}_{}",
                std::process::id(),
                round
            ));
            let _ = fs::remove_dir_all(&temp_dir);
            fs::create_dir_all(&temp_dir).unwrap();
            let sock_path = temp_dir.join("pdm.sock");

            // Leave a dead stale socket file behind before concurrent startup
            let stale = UnixListener::bind(&sock_path).unwrap();
            drop(stale);

            let workers = 8usize;
            let barrier = Arc::new(Barrier::new(workers));
            let (tx, rx) = std::sync::mpsc::channel();
            let primary_guards = Arc::new(Mutex::new(Vec::new()));
            let forwarded_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let errors = Arc::new(Mutex::new(Vec::new()));

            let mut handles = Vec::with_capacity(workers);
            for i in 0..workers {
                let b = Arc::clone(&barrier);
                let sp = sock_path.clone();
                let tx_i = tx.clone();
                let guards = Arc::clone(&primary_guards);
                let fwd = Arc::clone(&forwarded_count);
                let errs = Arc::clone(&errors);
                handles.push(std::thread::spawn(move || {
                    b.wait();
                    match acquire_or_forward_single_instance(&sp, SingleInstanceCommand::New) {
                        Ok(SingleInstanceAcquireResult::Primary {
                            listener,
                            cleanup_guard,
                        }) => {
                            spawn_single_instance_server(listener, move |cmd| {
                                let _ = tx_i.send(cmd);
                            });
                            guards.lock().unwrap().push((i, cleanup_guard));
                        }
                        Ok(SingleInstanceAcquireResult::ForwardedToExisting) => {
                            fwd.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        Err(e) => {
                            errs.lock().unwrap().push((i, e));
                        }
                    }
                }));
            }
            drop(tx);

            for h in handles {
                h.join().unwrap();
            }

            let err_list = errors.lock().unwrap();
            assert!(
                err_list.is_empty(),
                "Round {}: unexpected errors during concurrent startup: {:?}",
                round,
                *err_list
            );
            let mut guards = primary_guards.lock().unwrap();
            assert_eq!(
                guards.len(),
                1,
                "Round {}: expected exactly 1 primary instance, got {}",
                round,
                guards.len()
            );
            assert_eq!(
                forwarded_count.load(std::sync::atomic::Ordering::SeqCst),
                workers - 1,
                "Round {}: expected {} forwarded instances",
                round,
                workers - 1
            );

            for _ in 0..(workers - 1) {
                let cmd = rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("Primary should receive every forwarded command");
                assert_eq!(cmd, SingleInstanceCommand::New);
            }

            guards.clear();
            let _ = fs::remove_dir_all(temp_dir);
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_single_instance_socket_path_enforces_sun_len_limit() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_sunlen_{}", std::process::id()));
        fs::create_dir_all(&temp_dir).unwrap();
        let overlong_runtime = temp_dir.join("a".repeat(90));
        fs::create_dir_all(&overlong_runtime).unwrap();

        let resolved = resolve_single_instance_socket_path_from_env(
            Some(overlong_runtime),
            None,
            None,
            temp_dir.clone(),
            1000,
        )
        .unwrap();
        assert!(fits_unix_socket_path(&resolved));
        assert!(resolved.starts_with(&temp_dir));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_cleanup_guard_does_not_unlink_replaced_socket_inode() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_inode_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let sock_path = temp_dir.join("pdm.sock");

        let guard1 =
            match acquire_or_forward_single_instance(&sock_path, SingleInstanceCommand::Show)
                .unwrap()
            {
                SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard,
                } => {
                    drop(listener);
                    cleanup_guard
                }
                SingleInstanceAcquireResult::ForwardedToExisting => panic!("Expected primary"),
            };

        // Keep the original socket inode linked via rename so filesystems like ext4
        // cannot immediately reuse the freed inode for the replacement socket.
        let old_sock_path = temp_dir.join("pdm.sock.old");
        fs::rename(&sock_path, &old_sock_path).unwrap();
        let guard2 =
            match acquire_or_forward_single_instance(&sock_path, SingleInstanceCommand::Show)
                .unwrap()
            {
                SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard,
                } => {
                    drop(listener);
                    cleanup_guard
                }
                SingleInstanceAcquireResult::ForwardedToExisting => {
                    panic!("Expected second primary")
                }
            };
        assert!(guard1.inode.is_some());
        assert!(guard2.inode.is_some());
        assert_ne!(guard1.inode, guard2.inode);

        // Dropping stale guard1 must NOT remove guard2's socket file
        drop(guard1);
        assert!(sock_path.exists());

        drop(guard2);
        assert!(!sock_path.exists());
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_ipc_ping_and_ext_commands() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_ipc_ext_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let sock_path = temp_dir.join("pdm.sock");

        // Non-existent socket returns Ok(None)
        assert_eq!(send_ipc_line_to_path(&sock_path, "PING").unwrap(), None);

        let (tx, rx) = std::sync::mpsc::channel();
        let guard =
            match acquire_or_forward_single_instance(&sock_path, SingleInstanceCommand::Show)
                .unwrap()
            {
                SingleInstanceAcquireResult::Primary {
                    listener,
                    cleanup_guard,
                } => {
                    spawn_single_instance_ipc_server(listener, move |msg| {
                        let _ = tx.send(msg);
                    });
                    cleanup_guard
                }
                SingleInstanceAcquireResult::ForwardedToExisting => panic!("Expected primary"),
            };

        assert_eq!(
            send_ipc_line_to_path(&sock_path, "PING").unwrap(),
            Some("PONG".to_string())
        );
        assert!(rx.try_recv().is_err());

        assert_eq!(
            send_ipc_line_to_path(
                &sock_path,
                r#"EXT_DOWNLOAD {"url":"https://example.com/a.zip"}"#
            )
            .unwrap(),
            Some("OK".to_string())
        );
        assert!(matches!(
            rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(),
            SingleInstanceIpcMessage::ExtDownload(_)
        ));

        assert_eq!(
            send_ipc_line_to_path(
                &sock_path,
                r#"EXT_DOWNLOAD_BATCH {"urls":["https://example.com/1.zip","https://example.com/2.zip"]}"#
            )
            .unwrap(),
            Some("OK".to_string())
        );
        assert!(matches!(
            rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(),
            SingleInstanceIpcMessage::ExtDownloadBatch(_)
        ));

        assert_eq!(
            send_ipc_line_to_path(
                &sock_path,
                r#"EXT_GRAB_MEDIA {"pageUrl":"https://example.com/watch"}"#
            )
            .unwrap(),
            Some("OK".to_string())
        );
        assert!(matches!(
            rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(),
            SingleInstanceIpcMessage::ExtGrabMedia(_)
        ));

        // Invalid JSON / invalid URL rejected cleanly
        assert_eq!(
            send_ipc_line_to_path(&sock_path, r#"EXT_DOWNLOAD {"url":"file:///etc/passwd"}"#)
                .unwrap(),
            Some("ERR".to_string())
        );
        assert!(send_ipc_line_to_path(&sock_path, "PING\nSHOW").is_err());

        drop(guard);
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_pending_extension_events_queue_drain_ready_and_cap() {
        let state = PendingExtensionEventsState::default();

        // Queues events while frontend is not ready
        assert!(!state.enqueue_if_not_ready(
            "browser-download",
            serde_json::json!({ "url": "https://example.com/0.zip" })
        ));
        for i in 1..=(MAX_PENDING_EXTENSION_EVENTS + 5) {
            assert!(!state.enqueue_if_not_ready(
                "browser-download",
                serde_json::json!({ "url": format!("https://example.com/{}.zip", i) })
            ));
        }

        // First drain marks ready and returns capped oldest-dropped queue
        let drained = state.mark_ready_and_drain().unwrap();
        assert_eq!(drained.len(), MAX_PENDING_EXTENSION_EVENTS);
        assert_eq!(
            drained[0].payload["url"],
            serde_json::json!("https://example.com/6.zip")
        );
        assert_eq!(
            drained[MAX_PENDING_EXTENSION_EVENTS - 1].payload["url"],
            serde_json::json!(format!(
                "https://example.com/{}.zip",
                MAX_PENDING_EXTENSION_EVENTS + 5
            ))
        );

        // Subsequent drains are empty
        assert!(state.mark_ready_and_drain().unwrap().is_empty());

        // Once ready, enqueue_if_not_ready returns true for immediate emit
        assert!(state.enqueue_if_not_ready(
            "browser-grab-media",
            serde_json::json!({ "pageUrl": "https://example.com/watch" })
        ));
        assert!(state.mark_ready_and_drain().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn test_token_bucket_rate_limiter() {
        let t0 = std::time::Instant::now();
        let mut limiter = TokenBucketLimiter::new(5.0, 15.0, t0);
        for _ in 0..15 {
            assert!(limiter.try_consume(t0));
        }
        // 16th immediate event is rate-limited
        assert!(!limiter.try_consume(t0));
        // After 200ms at 5/sec, exactly 1 token refills
        assert!(limiter.try_consume(t0 + std::time::Duration::from_millis(200)));
        assert!(!limiter.try_consume(t0 + std::time::Duration::from_millis(200)));
    }
}
