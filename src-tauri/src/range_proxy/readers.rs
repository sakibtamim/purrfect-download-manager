use std::io::{self, Read};
use std::sync::Arc;

use tauri_plugin_http::reqwest;
use tiny_http::{Response, StatusCode};

use super::http::{
    make_header, parse_content_range, push_nosniff_header, respond_status,
    sanitize_upstream_content_type, ContentRange, MAX_CONSECUTIVE_EMPTY_CHUNKS,
    MAX_TOTAL_RANGE_RETRIES, RETRY_RESET_PROGRESS_BYTES,
};
use super::{ProxyTarget, RangeProxyState, RANGE_CHUNK_SIZE_BYTES};

pub(super) fn checked_range_len(start: u64, end_inclusive: u64) -> Option<u64> {
    end_inclusive
        .checked_sub(start)
        .and_then(|diff| diff.checked_add(1))
}

pub(super) fn send_stream_response<R: Read + Send + 'static>(
    request: tiny_http::Request,
    has_range_header: bool,
    req_start: u64,
    actual_end: u64,
    total: u64,
    content_type: Option<&str>,
    reader: R,
) {
    let len_usize =
        match checked_range_len(req_start, actual_end).and_then(|n| usize::try_from(n).ok()) {
            Some(n) if n < usize::MAX => n,
            _ => {
                respond_status(request, 502, "Response size exceeds platform limits");
                return;
            }
        };

    let mut headers = Vec::new();
    push_nosniff_header(&mut headers);
    if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
        headers.push(h);
    }
    let safe_ct = sanitize_upstream_content_type(content_type);
    if let Some(h) = make_header(b"Content-Type", &safe_ct) {
        headers.push(h);
    }

    let status = if has_range_header {
        if let Some(h) = make_header(
            b"Content-Range",
            &format!("bytes {}-{}/{}", req_start, actual_end, total),
        ) {
            headers.push(h);
        }
        StatusCode(206)
    } else {
        StatusCode(200)
    };

    let resp = Response::new(status, headers, reader, Some(len_usize), None)
        .with_chunked_threshold(usize::MAX);
    let _ = request.respond(resp);
}

pub(super) struct UnboundedStreamReader {
    state: Arc<RangeProxyState>,
    resp: Option<reqwest::Response>,
    leftover: Vec<u8>,
    leftover_pos: usize,
    consecutive_empty_chunks: usize,
}

impl UnboundedStreamReader {
    pub(super) fn new(state: Arc<RangeProxyState>, resp: reqwest::Response) -> Self {
        Self {
            state,
            resp: Some(resp),
            leftover: Vec::new(),
            leftover_pos: 0,
            consecutive_empty_chunks: 0,
        }
    }
}

pub(super) fn record_empty_chunk(consecutive_empty_chunks: &mut usize) -> io::Result<()> {
    *consecutive_empty_chunks = consecutive_empty_chunks.saturating_add(1);
    if *consecutive_empty_chunks >= MAX_CONSECUTIVE_EMPTY_CHUNKS {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Upstream stream sent too many consecutive empty chunks",
        ));
    }
    Ok(())
}

impl Read for UnboundedStreamReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.leftover_pos < self.leftover.len() {
            let avail = self.leftover.len() - self.leftover_pos;
            let to_copy = avail.min(buf.len());
            buf[..to_copy]
                .copy_from_slice(&self.leftover[self.leftover_pos..self.leftover_pos + to_copy]);
            self.leftover_pos += to_copy;
            return Ok(to_copy);
        }
        let Some(ref mut resp) = self.resp else {
            return Ok(0);
        };
        loop {
            match self.state.runtime.block_on(async { resp.chunk().await }) {
                Ok(Some(bytes)) => {
                    if bytes.is_empty() {
                        if let Err(err) = record_empty_chunk(&mut self.consecutive_empty_chunks) {
                            self.resp = None;
                            return Err(err);
                        }
                        continue;
                    }
                    self.consecutive_empty_chunks = 0;
                    let to_copy = bytes.len().min(buf.len());
                    buf[..to_copy].copy_from_slice(&bytes[..to_copy]);
                    if to_copy < bytes.len() {
                        self.leftover.clear();
                        self.leftover.extend_from_slice(&bytes[to_copy..]);
                        self.leftover_pos = 0;
                    }
                    return Ok(to_copy);
                }
                Ok(None) => {
                    self.resp = None;
                    return Ok(0);
                }
                Err(e) => {
                    self.resp = None;
                    return Err(io::Error::other(e.to_string()));
                }
            }
        }
    }
}

pub(super) struct ChunkedRangeReader {
    state: Arc<RangeProxyState>,
    target: Arc<ProxyTarget>,
    pub(super) current_resp: Option<reqwest::Response>,
    leftover: Vec<u8>,
    leftover_pos: usize,
    next_offset: u64,
    end_inclusive: u64,
    current_chunk_end_inclusive: u64,
    expected_total: Option<u64>,
    single_200_mode: bool,
    skip_bytes: u64,
    pub(super) retries_for_current_pos: u8,
    pub(super) total_retries: usize,
    bytes_since_last_retry: u64,
    consecutive_empty_chunks: usize,
}

impl ChunkedRangeReader {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        state: Arc<RangeProxyState>,
        target: Arc<ProxyTarget>,
        initial_resp: reqwest::Response,
        start_offset: u64,
        end_inclusive: u64,
        current_chunk_end_inclusive: u64,
        expected_total: Option<u64>,
        single_200_mode: bool,
        skip_bytes: u64,
    ) -> Self {
        Self {
            state,
            target,
            current_resp: Some(initial_resp),
            leftover: Vec::new(),
            leftover_pos: 0,
            next_offset: start_offset,
            end_inclusive,
            current_chunk_end_inclusive,
            expected_total,
            single_200_mode,
            skip_bytes,
            retries_for_current_pos: 0,
            total_retries: 0,
            bytes_since_last_retry: 0,
            consecutive_empty_chunks: 0,
        }
    }

    pub(super) fn can_retry(&self) -> bool {
        self.retries_for_current_pos == 0 && self.total_retries < MAX_TOTAL_RANGE_RETRIES
    }

    fn record_retry(&mut self) {
        self.retries_for_current_pos = self.retries_for_current_pos.saturating_add(1);
        self.total_retries = self.total_retries.saturating_add(1);
        self.bytes_since_last_retry = 0;
        self.consecutive_empty_chunks = 0;
    }

    fn record_progress(&mut self, bytes: usize) {
        self.bytes_since_last_retry = self.bytes_since_last_retry.saturating_add(bytes as u64);
        if self.bytes_since_last_retry >= RETRY_RESET_PROGRESS_BYTES {
            self.retries_for_current_pos = 0;
        }
    }

    pub(super) fn open_next_chunk(&mut self) -> io::Result<()> {
        let chunk_end = self
            .end_inclusive
            .min(self.next_offset.saturating_add(RANGE_CHUNK_SIZE_BYTES - 1));
        let resp = self
            .state
            .fetch_upstream_range(&self.target, self.next_offset, chunk_end)
            .map_err(io::Error::other)?;

        let status = resp.status();
        if status != reqwest::StatusCode::PARTIAL_CONTENT {
            if status == reqwest::StatusCode::OK && self.next_offset == 0 {
                self.single_200_mode = true;
                self.current_chunk_end_inclusive = self.end_inclusive;
                self.current_resp = Some(resp);
                return Ok(());
            }
            return Err(io::Error::other(format!(
                "Unexpected upstream status {} for range {}-{}",
                status, self.next_offset, chunk_end
            )));
        }

        let parsed_cr = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range);

        let Some(ContentRange::Bytes { start, end, total }) = parsed_cr else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Upstream returned 206 without valid Content-Range for offset {}",
                    self.next_offset
                ),
            ));
        };

        let invalid_total = match (total, self.expected_total) {
            (Some(t), Some(expected)) => end >= t || t != expected,
            (Some(t), None) => end >= t,
            (None, Some(_)) => true,
            (None, None) => false,
        };

        if start != self.next_offset || invalid_total {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Upstream returned mismatched 206 Content-Range {}-{}/{:?} (expected start {}, total {:?})",
                    start, end, total, self.next_offset, self.expected_total
                ),
            ));
        }

        self.current_chunk_end_inclusive = end.min(self.end_inclusive);
        self.current_resp = Some(resp);
        Ok(())
    }
}

impl Read for ChunkedRangeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.next_offset > self.end_inclusive {
            return Ok(0);
        }

        if self.leftover_pos < self.leftover.len() {
            let remaining_u64 = checked_range_len(self.next_offset, self.end_inclusive)
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "Range length overflow")
                })?;
            let remaining_req = remaining_u64.min(buf.len() as u64) as usize;
            let avail = self.leftover.len() - self.leftover_pos;
            let to_copy = avail.min(remaining_req);
            buf[..to_copy]
                .copy_from_slice(&self.leftover[self.leftover_pos..self.leftover_pos + to_copy]);
            self.leftover_pos += to_copy;
            self.next_offset += to_copy as u64;
            self.record_progress(to_copy);
            return Ok(to_copy);
        }

        loop {
            if self.next_offset > self.end_inclusive {
                return Ok(0);
            }

            if self.current_resp.is_none() {
                if self.single_200_mode {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream 200 stream ended prematurely at offset {} (expected through {})",
                            self.next_offset, self.end_inclusive
                        ),
                    ));
                }
                if let Err(err) = self.open_next_chunk() {
                    if err.kind() != io::ErrorKind::InvalidData && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(err);
                }
            }

            let chunk_res = {
                let resp = self
                    .current_resp
                    .as_mut()
                    .expect("current_resp initialized above");
                self.state.runtime.block_on(async { resp.chunk().await })
            };

            match chunk_res {
                Ok(Some(bytes)) => {
                    if bytes.is_empty() {
                        if let Err(err) = record_empty_chunk(&mut self.consecutive_empty_chunks) {
                            self.current_resp = None;
                            return Err(err);
                        }
                        continue;
                    }
                    self.consecutive_empty_chunks = 0;
                    let mut slice: &[u8] = &bytes;
                    if self.skip_bytes > 0 {
                        let skip = (slice.len() as u64).min(self.skip_bytes) as usize;
                        slice = &slice[skip..];
                        self.skip_bytes -= skip as u64;
                        if slice.is_empty() {
                            continue;
                        }
                    }

                    let remaining_req = checked_range_len(self.next_offset, self.end_inclusive)
                        .ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidData, "Range length overflow")
                        })?;
                    let to_copy = (slice.len() as u64)
                        .min(buf.len() as u64)
                        .min(remaining_req) as usize;
                    buf[..to_copy].copy_from_slice(&slice[..to_copy]);

                    if to_copy < slice.len() && (to_copy as u64) < remaining_req {
                        self.leftover.clear();
                        self.leftover.extend_from_slice(&slice[to_copy..]);
                        self.leftover_pos = 0;
                    }

                    self.next_offset += to_copy as u64;
                    self.record_progress(to_copy);
                    return Ok(to_copy);
                }
                Ok(None) => {
                    self.current_resp = None;
                    if self.next_offset > self.end_inclusive {
                        return Ok(0);
                    }
                    // If the current bounded chunk finished cleanly, open the next bounded chunk
                    if !self.single_200_mode && self.next_offset > self.current_chunk_end_inclusive
                    {
                        self.retries_for_current_pos = 0;
                        continue;
                    }
                    // Otherwise upstream ended prematurely mid-chunk
                    if !self.single_200_mode && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream stream ended prematurely at offset {} (expected through {})",
                            self.next_offset, self.end_inclusive
                        ),
                    ));
                }
                Err(e) => {
                    self.current_resp = None;
                    if !self.single_200_mode && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream stream read error at offset {}: {}",
                            self.next_offset, e
                        ),
                    ));
                }
            }
        }
    }
}
