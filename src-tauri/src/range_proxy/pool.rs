use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};

pub const MAX_CONCURRENT_PROXY_REQUESTS: usize = 64;

pub(super) struct WorkerPoolInner {
    pub(super) queue: VecDeque<tiny_http::Request>,
    pub(super) active_workers: usize,
    pub(super) idle_workers: usize,
    pub(super) shutdown: bool,
}

pub(super) struct ProxyWorkerPool {
    pub(super) inner: Mutex<WorkerPoolInner>,
    pub(super) condvar: Condvar,
    pub(super) active_requests: Arc<AtomicUsize>,
}

impl ProxyWorkerPool {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(WorkerPoolInner {
                queue: VecDeque::new(),
                active_workers: 0,
                idle_workers: 0,
                shutdown: false,
            }),
            condvar: Condvar::new(),
            active_requests: Arc::new(AtomicUsize::new(0)),
        })
    }

    pub(super) fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.shutdown = true;
            self.condvar.notify_all();
        }
    }
}

pub(super) struct ActiveRequestGuard(pub(super) Arc<AtomicUsize>);

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}


pub(super) fn try_acquire_request_slot(active_requests: &AtomicUsize) -> bool {
    let mut current = active_requests.load(Ordering::Acquire);
    loop {
        if current >= MAX_CONCURRENT_PROXY_REQUESTS {
            return false;
        }
        match active_requests.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
}

