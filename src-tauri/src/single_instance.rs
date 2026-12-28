use std::fs;
use std::thread;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SingleInstanceCommand {
    Show,
    New,
    OpenFolder,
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
        }
    }

    #[cfg(any(unix, test))]
    fn from_wire(raw: &str) -> Option<Self> {
        match raw.trim() {
            "SHOW" => Some(Self::Show),
            "NEW" => Some(Self::New),
            "OPEN_FOLDER" => Some(Self::OpenFolder),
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
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let s = arg.as_ref();
        if let Some(val) = s.strip_prefix("--action=") {
            cmd = parse_action_value(val);
        } else if s == "--action" {
            if let Some(next_arg) = iter.next() {
                cmd = parse_action_value(next_arg.as_ref());
            }
        }
    }
    cmd
}

#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100;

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
fn resolve_single_instance_socket_path_from_env(
    xdg_runtime_dir: Option<std::path::PathBuf>,
    xdg_data_home: Option<std::path::PathBuf>,
    home: Option<std::path::PathBuf>,
    temp_dir: std::path::PathBuf,
    uid: u32,
) -> std::path::PathBuf {
    if let Some(runtime_dir) = xdg_runtime_dir.filter(|p| !p.as_os_str().is_empty() && p.is_dir()) {
        let candidate = runtime_dir.join("com.purrfectsoftwareltd.pdm.sock");
        if fits_unix_socket_path(&candidate) {
            return candidate;
        }
    }

    if let Some(data_home) = xdg_data_home.filter(|p| !p.as_os_str().is_empty()) {
        let app_dir = data_home.join("com.purrfectsoftwareltd.pdm");
        let candidate = app_dir.join("pdm.sock");
        if fits_unix_socket_path(&candidate)
            && fs::create_dir_all(&app_dir).is_ok()
            && app_dir.is_dir()
        {
            return candidate;
        }
    }

    if let Some(home_dir) = home.filter(|p| !p.as_os_str().is_empty()) {
        let app_dir = home_dir.join(".local/share/com.purrfectsoftwareltd.pdm");
        let candidate = app_dir.join("pdm.sock");
        if fits_unix_socket_path(&candidate)
            && fs::create_dir_all(&app_dir).is_ok()
            && app_dir.is_dir()
        {
            return candidate;
        }
    }

    let temp_candidate = temp_dir.join(format!("com.purrfectsoftwareltd.pdm-{}.sock", uid));
    if fits_unix_socket_path(&temp_candidate) && is_safe_temp_dir(&temp_dir) {
        return temp_candidate;
    }

    let tmp_root = std::path::Path::new("/tmp");
    if is_safe_temp_dir(tmp_root) {
        return tmp_root.join(format!("pdm-{}.sock", uid));
    }

    std::path::PathBuf::from(format!("/var/tmp/pdm-{}.sock", uid))
}

#[cfg(unix)]
pub(crate) fn resolve_single_instance_socket_path() -> std::path::PathBuf {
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
                let _ = fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600));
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
pub(crate) fn spawn_single_instance_server<F>(
    listener: std::os::unix::net::UnixListener,
    on_command: F,
) where
    F: Fn(SingleInstanceCommand) + Send + 'static,
{
    thread::spawn(move || {
        use std::io::{Read, Write};
        for stream in listener.incoming() {
            match stream {
                Ok(mut stream) => {
                    let timeout = Some(std::time::Duration::from_secs(2));
                    let _ = stream.set_read_timeout(timeout);
                    let _ = stream.set_write_timeout(timeout);

                    let mut buf = [0u8; 256];
                    let mut total = 0usize;
                    loop {
                        if total >= buf.len() {
                            break;
                        }
                        match stream.read(&mut buf[total..]) {
                            Ok(0) => break,
                            Ok(n) => {
                                total += n;
                                if buf[..total].contains(&b'\n') {
                                    break;
                                }
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }

                    let raw = String::from_utf8_lossy(&buf[..total]);
                    let first_line = raw.lines().next().unwrap_or("");
                    if let Some(cmd) = SingleInstanceCommand::from_wire(first_line) {
                        on_command(cmd);
                        let _ = stream.write_all(b"OK\n");
                    } else {
                        let _ = stream.write_all(b"ERR\n");
                    }
                    let _ = stream.flush();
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

#[cfg(unix)]
pub(crate) enum SingleInstanceStartup {
    ExitAlreadyRunning,
    Primary {
        rx: Option<std::sync::mpsc::Receiver<SingleInstanceCommand>>,
        cleanup_guard: Option<std::sync::Arc<std::sync::Mutex<Option<SingleInstanceCleanupGuard>>>>,
    },
}

#[cfg(unix)]
pub(crate) fn init_single_instance(
    initial_cli_command: SingleInstanceCommand,
) -> SingleInstanceStartup {
    let socket_path = resolve_single_instance_socket_path();
    match acquire_or_forward_single_instance(&socket_path, initial_cli_command) {
        Ok(SingleInstanceAcquireResult::ForwardedToExisting) => {
            SingleInstanceStartup::ExitAlreadyRunning
        }
        Ok(SingleInstanceAcquireResult::Primary {
            listener,
            cleanup_guard,
        }) => {
            // Start accepting IPC connections immediately before Tauri/WebKit init
            // so concurrent launches never time out waiting for .setup().
            let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<SingleInstanceCommand>();
            spawn_single_instance_server(listener, move |cmd| {
                let _ = cmd_tx.send(cmd);
            });
            SingleInstanceStartup::Primary {
                rx: Some(cmd_rx),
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
        );
        assert_eq!(p1, runtime_dir.join("com.purrfectsoftwareltd.pdm.sock"));

        let p2 = resolve_single_instance_socket_path_from_env(
            None,
            Some(data_home.clone()),
            Some(home_dir.clone()),
            temp_dir.clone(),
            1000,
        );
        assert_eq!(p2, data_home.join("com.purrfectsoftwareltd.pdm/pdm.sock"));

        let p3 =
            resolve_single_instance_socket_path_from_env(None, None, None, temp_dir.clone(), 1042);
        assert_eq!(p3, temp_dir.join("com.purrfectsoftwareltd.pdm-1042.sock"));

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
        );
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
}
