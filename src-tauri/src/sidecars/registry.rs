use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri_plugin_shell::process::CommandChild;

struct RegisteredSidecarChild {
    token: u64,
    child: Option<CommandChild>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Clone, Default)]
pub struct SidecarProcessRegistry {
    next_token: Arc<AtomicU64>,
    children: Arc<Mutex<HashMap<String, RegisteredSidecarChild>>>,
}

impl SidecarProcessRegistry {
    fn alloc_token(&self) -> u64 {
        self.next_token.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub(super) fn register(&self, task_id: &str, child: CommandChild) -> (u64, Arc<AtomicBool>) {
        let token = self.alloc_token();
        let cancelled = Arc::new(AtomicBool::new(false));
        let replaced = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(
                task_id.to_string(),
                RegisteredSidecarChild {
                    token,
                    child: Some(child),
                    cancelled: Arc::clone(&cancelled),
                },
            )
        };
        if let Some(mut old) = replaced {
            old.cancelled.store(true, Ordering::Release);
            if let Some(prev_child) = old.child.take() {
                kill_child_process_tree(prev_child);
            }
        }
        (token, cancelled)
    }

    pub(super) fn take_child_for_token(&self, task_id: &str, token: u64) -> Option<CommandChild> {
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        let entry = guard.get_mut(task_id)?;
        if entry.token != token {
            return None;
        }
        entry.child.take()
    }

    fn remove_for_token(&self, task_id: &str, token: u64) -> bool {
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        if guard.get(task_id).is_some_and(|e| e.token == token) {
            guard.remove(task_id);
            true
        } else {
            false
        }
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        let entry = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.remove(task_id)
        };
        if let Some(mut registered) = entry {
            registered.cancelled.store(true, Ordering::Release);
            if let Some(child) = registered.child.take() {
                kill_child_process_tree(child);
            }
            true
        } else {
            false
        }
    }

    pub fn kill_all(&self) {
        let entries: Vec<RegisteredSidecarChild> = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        for mut registered in entries {
            registered.cancelled.store(true, Ordering::Release);
            if let Some(child) = registered.child.take() {
                kill_child_process_tree(child);
            }
        }
    }

    #[cfg(test)]
    pub(super) fn is_registered(&self, task_id: &str) -> bool {
        let guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        guard.contains_key(task_id)
    }

    #[cfg(test)]
    pub(super) fn insert_token_only(&self, task_id: &str) -> u64 {
        let token = self.alloc_token();
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(
            task_id.to_string(),
            RegisteredSidecarChild {
                token,
                child: None,
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );
        token
    }
}

pub(super) struct RegistryCleanupGuard<'a> {
    pub(super) registry: &'a SidecarProcessRegistry,
    pub(super) task_id: String,
    pub(super) token: u64,
}

impl Drop for RegistryCleanupGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove_for_token(&self.task_id, self.token);
    }
}


pub(super) fn parse_proc_children_pids(raw: &str, self_pid: u32) -> Vec<u32> {
    raw.split_whitespace()
        .filter_map(|tok| tok.parse::<u32>().ok())
        .filter(|&pid| pid > 1 && pid != self_pid)
        .collect()
}

#[cfg(target_os = "linux")]
pub(super) fn collect_linux_descendant_pids(root_pid: u32) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};

    const MAX_DESCENDANTS: usize = 128;
    let self_pid = std::process::id();
    let mut descendants = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);

    while let Some(pid) = queue.pop_front() {
        if descendants.len() >= MAX_DESCENDANTS {
            break;
        }
        let task_dir = PathBuf::from(format!("/proc/{}/task", pid));
        let Ok(tasks) = fs::read_dir(&task_dir) else {
            continue;
        };
        for task_entry in tasks.flatten() {
            let children_path = task_entry.path().join("children");
            let Ok(contents) = fs::read_to_string(&children_path) else {
                continue;
            };
            for child_pid in parse_proc_children_pids(&contents, self_pid) {
                if visited.insert(child_pid) {
                    descendants.push(child_pid);
                    if descendants.len() >= MAX_DESCENDANTS {
                        break;
                    }
                    queue.push_back(child_pid);
                }
            }
        }
    }

    descendants
}

pub(super) fn kill_child_process_tree(child: tauri_plugin_shell::process::CommandChild) {
    #[cfg(target_os = "linux")]
    let descendants = collect_linux_descendant_pids(child.pid());

    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let root_pid = child.pid();
        if root_pid > 1 {
            // Best-effort descendant cleanup on non-Linux Unix (e.g., macOS) where /proc is unavailable.
            let _ = std::process::Command::new("pkill")
                .args(["-KILL", "-P", &root_pid.to_string()])
                .status();
        }
    }

    let _ = child.kill();

    #[cfg(target_os = "linux")]
    for desc_pid in descendants.into_iter().rev() {
        if let Ok(raw_pid) = libc::pid_t::try_from(desc_pid) {
            if raw_pid > 1 {
                // SAFETY: sending SIGKILL to a validated descendant PID (> 1, != self).
                unsafe {
                    libc::kill(raw_pid, libc::SIGKILL);
                }
            }
        }
    }
}

pub(super) fn wait_for_signal_or_deadline(
    signal: &(std::sync::Mutex<bool>, std::sync::Condvar),
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    let (lock, cvar) = signal;
    let mut guard = match lock.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    while !*guard {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        let (next_guard, wait_res) = match cvar.wait_timeout(guard, remaining) {
            Ok(res) => res,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard = next_guard;
        if *guard {
            return true;
        }
        if wait_res.timed_out() && Instant::now() >= deadline {
            return false;
        }
    }
    true
}

