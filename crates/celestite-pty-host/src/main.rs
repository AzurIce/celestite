use std::collections::HashMap;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};

const PROTOCOL_VERSION: &str = "0.1.0";
const READ_CHUNK_SIZE: usize = 16 * 1024;
const HIGH_WATER_BYTES: usize = 256 * 1024;
const LOW_WATER_BYTES: usize = 64 * 1024;
const READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const KILL_GRACE_PERIOD: Duration = Duration::from_millis(120);

#[derive(Debug, Deserialize)]
struct CreateParams {
    #[serde(rename = "reqId")]
    req_id: String,
    #[serde(rename = "sessionId")]
    session_id: String,
    shell: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: String,
    cols: u16,
    rows: u16,
    #[serde(default)]
    env: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum HostRequest {
    Create(CreateParams),
    Write {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "dataB64")]
        data_b64: String,
    },
    Resize {
        #[serde(rename = "sessionId")]
        session_id: String,
        cols: u16,
        rows: u16,
    },
    Ack {
        #[serde(rename = "sessionId")]
        session_id: String,
        bytes: usize,
    },
    Kill {
        #[serde(rename = "reqId")]
        req_id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Shutdown,
}

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
enum HostEvent {
    Ready {
        version: String,
    },
    Created {
        #[serde(rename = "reqId")]
        req_id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
        pid: Option<u32>,
    },
    Data {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "dataB64")]
        data_b64: String,
        bytes: usize,
    },
    Exit {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<u32>,
        signal: Option<String>,
    },
    Killed {
        #[serde(rename = "reqId")]
        req_id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Error {
        #[serde(rename = "reqId")]
        req_id: Option<String>,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        message: String,
    },
}

struct FlowState {
    unacked_bytes: usize,
    closed: bool,
    reader_done: bool,
}

struct FlowControl {
    state: Mutex<FlowState>,
    cv: Condvar,
}

impl FlowControl {
    fn new() -> Self {
        Self {
            state: Mutex::new(FlowState {
                unacked_bytes: 0,
                closed: false,
                reader_done: false,
            }),
            cv: Condvar::new(),
        }
    }

    fn record_sent(&self, bytes: usize) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.unacked_bytes = st.unacked_bytes.saturating_add(bytes);
    }

    fn wait_for_capacity(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            return false;
        }
        if st.unacked_bytes >= HIGH_WATER_BYTES {
            while !st.closed && st.unacked_bytes > LOW_WATER_BYTES {
                st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
            }
        }
        !st.closed
    }

    fn ack(&self, bytes: usize) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.unacked_bytes = st.unacked_bytes.saturating_sub(bytes);
        if st.unacked_bytes <= LOW_WATER_BYTES {
            self.cv.notify_all();
        }
    }

    fn mark_reader_done(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.reader_done = true;
        self.cv.notify_all();
    }

    fn wait_reader_done(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.reader_done && !st.closed {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next, res) = self
                .cv
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = next;
            if res.timed_out() {
                break;
            }
        }
    }

    fn close(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        self.cv.notify_all();
    }
}

struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    flow: Arc<FlowControl>,
}

type SessionMap = Arc<Mutex<HashMap<String, Arc<Session>>>>;
type EventWriter = Arc<Mutex<BufWriter<io::Stdout>>>;

fn emit(out: &EventWriter, event: &HostEvent) {
    let Ok(line) = serde_json::to_string(event) else {
        return;
    };
    let mut guard = out.lock().unwrap_or_else(|e| e.into_inner());
    let _ = writeln!(guard, "{line}");
    let _ = guard.flush();
}

#[cfg(unix)]
fn send_signal_to_process_group(pid: u32, signal: libc::c_int) {
    if pid == 0 {
        return;
    }
    let pgid = -(pid as libc::pid_t);
    unsafe {
        // Ignore ESRCH when process group has already exited.
        let _ = libc::kill(pgid, signal);
    }
}

fn terminate_session(session: &Arc<Session>, wait_grace: bool) {
    session.flow.close();

    #[cfg(unix)]
    if let Some(pid) = session.pid {
        send_signal_to_process_group(pid, libc::SIGHUP);
        if wait_grace {
            thread::sleep(KILL_GRACE_PERIOD);
        }
        send_signal_to_process_group(pid, libc::SIGTERM);
        if wait_grace {
            thread::sleep(Duration::from_millis(60));
        }
        send_signal_to_process_group(pid, libc::SIGKILL);
    }

    if let Ok(mut killer) = session.killer.lock() {
        let _ = killer.kill();
    }
}

fn terminate_all_sessions(sessions: &SessionMap) {
    let active: Vec<Arc<Session>> = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.drain().map(|(_, s)| s).collect()
    };
    if active.is_empty() {
        return;
    }

    #[cfg(unix)]
    {
        for s in &active {
            s.flow.close();
            if let Some(pid) = s.pid {
                send_signal_to_process_group(pid, libc::SIGHUP);
            }
        }
        thread::sleep(KILL_GRACE_PERIOD);
        for s in &active {
            if let Some(pid) = s.pid {
                send_signal_to_process_group(pid, libc::SIGKILL);
            }
            if let Ok(mut killer) = s.killer.lock() {
                let _ = killer.kill();
            }
        }
    }

    #[cfg(not(unix))]
    {
        for s in &active {
            terminate_session(s, false);
        }
    }
}

fn clamp_dimension(val: u16, fallback: u16) -> u16 {
    if val == 0 {
        fallback
    } else {
        val.clamp(2, 1000)
    }
}

fn handle_create(sessions: &SessionMap, out: &EventWriter, params: CreateParams) {
    let CreateParams {
        req_id,
        session_id,
        shell,
        args,
        cwd,
        cols,
        rows,
        env,
    } = params;
    {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(&session_id) {
            emit(
                out,
                &HostEvent::Error {
                    req_id: Some(req_id),
                    session_id: Some(session_id),
                    message: "Session ID already exists".to_string(),
                },
            );
            return;
        }
    }

    let pty_system = native_pty_system();
    let size = PtySize {
        rows: clamp_dimension(rows, 24),
        cols: clamp_dimension(cols, 80),
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = match pty_system.openpty(size) {
        Ok(pair) => pair,
        Err(err) => {
            emit(
                out,
                &HostEvent::Error {
                    req_id: Some(req_id),
                    session_id: Some(session_id),
                    message: format!("Failed to open PTY: {err}"),
                },
            );
            return;
        }
    };

    let mut cmd = CommandBuilder::new(&shell);
    cmd.args(&args);
    if !cwd.is_empty() {
        cmd.cwd(&cwd);
    }
    if !env.is_empty() {
        cmd.env_clear();
        for (k, v) in env {
            cmd.env(k, v);
        }
    }

    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(err) => {
            emit(
                out,
                &HostEvent::Error {
                    req_id: Some(req_id),
                    session_id: Some(session_id),
                    message: format!("Failed to spawn shell '{shell}': {err}"),
                },
            );
            return;
        }
    };

    // Release slave side immediately in the parent so master receives EOF once the child exits.
    drop(pair.slave);

    let pid = child.process_id();
    let killer = child.clone_killer();

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(err) => {
            let _ = child.kill();
            emit(
                out,
                &HostEvent::Error {
                    req_id: Some(req_id),
                    session_id: Some(session_id),
                    message: format!("Failed to clone PTY reader: {err}"),
                },
            );
            return;
        }
    };

    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(err) => {
            let _ = child.kill();
            emit(
                out,
                &HostEvent::Error {
                    req_id: Some(req_id),
                    session_id: Some(session_id),
                    message: format!("Failed to take PTY writer: {err}"),
                },
            );
            return;
        }
    };

    let flow = Arc::new(FlowControl::new());
    let session = Arc::new(Session {
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
        pid,
        flow: Arc::clone(&flow),
    });

    {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(session_id.clone(), Arc::clone(&session));
    }

    emit(
        out,
        &HostEvent::Created {
            req_id,
            session_id: session_id.clone(),
            pid,
        },
    );

    // PTY stdout reader thread (respects backpressure via FlowControl).
    let reader_out = Arc::clone(out);
    let reader_flow = Arc::clone(&flow);
    let reader_sid = session_id.clone();
    thread::Builder::new()
        .name(format!("pty-read-{reader_sid}"))
        .spawn(move || {
            let mut buf = [0u8; READ_CHUNK_SIZE];
            loop {
                if !reader_flow.wait_for_capacity() {
                    break;
                }
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data_b64 = BASE64.encode(&buf[..n]);
                        reader_flow.record_sent(n);
                        emit(
                            &reader_out,
                            &HostEvent::Data {
                                session_id: reader_sid.clone(),
                                data_b64,
                                bytes: n,
                            },
                        );
                    }
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            reader_flow.mark_reader_done();
        })
        .ok();

    // Child process exit waiter thread (drains reader briefly before emitting Exit).
    let waiter_sessions = Arc::clone(sessions);
    let waiter_out = Arc::clone(out);
    let waiter_flow = Arc::clone(&flow);
    let waiter_sid = session_id;
    thread::Builder::new()
        .name(format!("pty-wait-{waiter_sid}"))
        .spawn(move || {
            let (exit_code, signal) = match child.wait() {
                Ok(status) => (
                    Some(status.exit_code()),
                    status.signal().map(|s| s.to_string()),
                ),
                Err(_) => (None, None),
            };
            waiter_flow.wait_reader_done(READER_DRAIN_TIMEOUT);
            waiter_flow.close();
            {
                let mut guard = waiter_sessions.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&waiter_sid);
            }
            emit(
                &waiter_out,
                &HostEvent::Exit {
                    session_id: waiter_sid,
                    exit_code,
                    signal,
                },
            );
        })
        .ok();
}

fn handle_write(sessions: &SessionMap, out: &EventWriter, session_id: String, data_b64: String) {
    let bytes = match BASE64.decode(data_b64.as_bytes()) {
        Ok(b) => b,
        Err(err) => {
            emit(
                out,
                &HostEvent::Error {
                    req_id: None,
                    session_id: Some(session_id),
                    message: format!("Invalid base64 payload: {err}"),
                },
            );
            return;
        }
    };

    let session = {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&session_id).cloned()
    };

    let Some(session) = session else {
        return;
    };

    if let Ok(mut writer) = session.writer.lock() {
        let _ = writer.write_all(&bytes);
        let _ = writer.flush();
    }
}

fn handle_resize(
    sessions: &SessionMap,
    out: &EventWriter,
    session_id: String,
    cols: u16,
    rows: u16,
) {
    let session = {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&session_id).cloned()
    };

    let Some(session) = session else {
        return;
    };

    let size = PtySize {
        rows: clamp_dimension(rows, 24),
        cols: clamp_dimension(cols, 80),
        pixel_width: 0,
        pixel_height: 0,
    };

    if let Ok(master) = session.master.lock()
        && let Err(err) = master.resize(size)
    {
        emit(
            out,
            &HostEvent::Error {
                req_id: None,
                session_id: Some(session_id),
                message: format!("Failed to resize PTY: {err}"),
            },
        );
    }
}

fn handle_ack(sessions: &SessionMap, session_id: String, bytes: usize) {
    let session = {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&session_id).cloned()
    };
    if let Some(session) = session {
        session.flow.ack(bytes);
    }
}

fn handle_kill(sessions: &SessionMap, out: &EventWriter, req_id: String, session_id: String) {
    let removed = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&session_id)
    };
    if let Some(session) = removed {
        terminate_session(&session, true);
    }
    emit(out, &HostEvent::Killed { req_id, session_id });
}

fn main() {
    let sessions: SessionMap = Arc::new(Mutex::new(HashMap::new()));
    let out: EventWriter = Arc::new(Mutex::new(BufWriter::new(io::stdout())));

    emit(
        &out,
        &HostEvent::Ready {
            version: PROTOCOL_VERSION.to_string(),
        },
    );

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: HostRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                emit(
                    &out,
                    &HostEvent::Error {
                        req_id: None,
                        session_id: None,
                        message: format!("Malformed request JSON: {err}"),
                    },
                );
                continue;
            }
        };

        match req {
            HostRequest::Create(params) => handle_create(&sessions, &out, params),
            HostRequest::Write {
                session_id,
                data_b64,
            } => handle_write(&sessions, &out, session_id, data_b64),
            HostRequest::Resize {
                session_id,
                cols,
                rows,
            } => handle_resize(&sessions, &out, session_id, cols, rows),
            HostRequest::Ack { session_id, bytes } => handle_ack(&sessions, session_id, bytes),
            HostRequest::Kill { req_id, session_id } => {
                handle_kill(&sessions, &out, req_id, session_id)
            }
            HostRequest::Shutdown => break,
        }
    }

    terminate_all_sessions(&sessions);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flow_control_pauses_above_high_water_and_resumes_on_ack() {
        let flow = Arc::new(FlowControl::new());
        flow.record_sent(HIGH_WATER_BYTES);

        let flow_clone = Arc::clone(&flow);
        let handle = thread::spawn(move || flow_clone.wait_for_capacity());

        thread::sleep(Duration::from_millis(20));
        flow.ack(HIGH_WATER_BYTES - LOW_WATER_BYTES);

        assert!(handle.join().unwrap());
    }

    #[test]
    fn flow_control_unblocks_immediately_on_close() {
        let flow = Arc::new(FlowControl::new());
        flow.record_sent(HIGH_WATER_BYTES + 1024);

        let flow_clone = Arc::clone(&flow);
        let handle = thread::spawn(move || flow_clone.wait_for_capacity());

        thread::sleep(Duration::from_millis(20));
        flow.close();

        assert!(!handle.join().unwrap());
    }

    #[test]
    fn clamp_dimension_bounds() {
        assert_eq!(clamp_dimension(0, 80), 80);
        assert_eq!(clamp_dimension(1, 80), 2);
        assert_eq!(clamp_dimension(120, 80), 120);
        assert_eq!(clamp_dimension(5000, 80), 1000);
    }
}
