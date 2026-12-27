//! Native desktop audio recording (microphone, system audio, or both mixed) with live
//! metering, pause/resume, and speech-optimized compression into the graph's `assets/`.
//!
//! - **macOS**: `AudioToolbox` (`AudioQueueNewInput`) for microphone + `CoreAudio` Process Tap
//!   (`CATapDescription` + `AudioHardwareCreateProcessTap`, macOS 14.2+) for system audio,
//!   compressed natively via `/usr/bin/afconvert` to 32 kbps AAC `.m4a`.
//! - **Linux**: PipeWire / PulseAudio (`parecord` / `pw-record`) on `@DEFAULT_SOURCE@` and
//!   `@DEFAULT_MONITOR@`, compressed via `ffmpeg` (32 kbps Opus `.ogg`) or `opusenc`.
//! - **iOS / other**: handled in the webview via `MediaRecorder`; `voice_capabilities` reports
//!   what the native backend supports on the current platform.

use crate::{App, Res, err};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const SAMPLE_RATE: u32 = 16_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaptureSource {
    Mic,
    System,
    #[serde(rename = "mic+system")]
    MicAndSystem,
}

impl CaptureSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mic => "mic",
            Self::System => "system",
            Self::MicAndSystem => "mic+system",
        }
    }

    pub fn wants_mic(self) -> bool {
        matches!(self, Self::Mic | Self::MicAndSystem)
    }

    pub fn wants_system(self) -> bool {
        matches!(self, Self::System | Self::MicAndSystem)
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct VoiceCapabilities {
    /// Native Rust microphone capture is available on this OS.
    pub native_mic: bool,
    /// Native desktop system audio capture (for online calls) is available on this OS.
    pub native_system: bool,
    /// Active transcription backend (CLI or API), if configured/installed.
    pub transcribe_backend: Option<String>,
    /// Default voice note tag from `[voice] tag` (default `"voice"`).
    pub tag: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct RecordedVoice {
    /// Saved relative path inside the graph, e.g. `assets/voice-20261227-190512.m4a`.
    pub path: String,
    /// Duration in seconds.
    pub duration_secs: u64,
    /// Compressed file size in bytes.
    pub bytes: usize,
    /// Capture source (`mic`, `system`, `mic+system`).
    pub source: String,
}

#[derive(Clone, Serialize)]
struct VoiceLevel {
    /// Normalized RMS amplitude in `0.0..=1.0`.
    level: f32,
    /// Elapsed recorded seconds (excluding paused time).
    elapsed_secs: u64,
    paused: bool,
}

struct MixerBuffers {
    mic: VecDeque<i16>,
    sys: VecDeque<i16>,
}

struct SharedCapture {
    buffers: Mutex<MixerBuffers>,
    paused: AtomicBool,
    stop: AtomicBool,
    samples_written: AtomicU64,
    wants_mic: bool,
    wants_sys: bool,
}

impl SharedCapture {
    fn new(source: CaptureSource) -> Arc<Self> {
        Arc::new(Self {
            buffers: Mutex::new(MixerBuffers {
                mic: VecDeque::with_capacity(SAMPLE_RATE as usize),
                sys: VecDeque::with_capacity(SAMPLE_RATE as usize),
            }),
            paused: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            samples_written: AtomicU64::new(0),
            wants_mic: source.wants_mic(),
            wants_sys: source.wants_system(),
        })
    }

    fn push_mic(&self, samples: &[i16]) {
        if self.stop.load(Ordering::Relaxed) || self.paused.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut b) = self.buffers.lock() {
            // Cap buffer to ~4 s to avoid unbounded growth if disk stalls.
            let max_len = SAMPLE_RATE as usize * 4;
            if b.mic.len() > max_len {
                let drop_n = b.mic.len() - max_len;
                b.mic.drain(..drop_n);
            }
            b.mic.extend(samples.iter().copied());
        }
    }

    fn push_sys(&self, samples: &[i16]) {
        if self.stop.load(Ordering::Relaxed) || self.paused.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut b) = self.buffers.lock() {
            let max_len = SAMPLE_RATE as usize * 4;
            if b.sys.len() > max_len {
                let drop_n = b.sys.len() - max_len;
                b.sys.drain(..drop_n);
            }
            b.sys.extend(samples.iter().copied());
        }
    }
}

struct ActiveSession {
    source: CaptureSource,
    shared: Arc<SharedCapture>,
    pcm_path: PathBuf,
    flusher: Option<std::thread::JoinHandle<()>>,
    backend: PlatformBackend,
}

#[derive(Default)]
pub(crate) struct RecorderState {
    session: Mutex<Option<ActiveSession>>,
}

impl RecorderState {
    pub(crate) fn stop_if_active(&self) {
        if let Ok(mut guard) = self.session.lock()
            && let Some(sess) = guard.take()
        {
            cleanup_session(sess);
        }
    }
}

fn cleanup_session(mut sess: ActiveSession) {
    sess.shared.stop.store(true, Ordering::SeqCst);
    sess.backend.stop();
    if let Some(h) = sess.flusher.take() {
        let _ = h.join();
    }
    let _ = std::fs::remove_file(&sess.pcm_path);
}

fn temp_stem() -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("ntpd-rec-{}-{ts}", std::process::id()))
}

fn spawn_flusher(
    app: AppHandle,
    shared: Arc<SharedCapture>,
    pcm_path: PathBuf,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let file = std::fs::File::create(&pcm_path)?;
    Ok(std::thread::spawn(move || {
        let mut writer = std::io::BufWriter::new(file);
        let mut mixed = Vec::<i16>::with_capacity(2048);
        let mut raw_bytes = Vec::<u8>::with_capacity(4096);
        let max_lag = (SAMPLE_RATE as usize) / 4; // 250ms max lag when mixing two streams

        loop {
            let stopping = shared.stop.load(Ordering::Relaxed);
            let paused = shared.paused.load(Ordering::Relaxed);
            mixed.clear();

            if let Ok(mut b) = shared.buffers.lock() {
                if paused {
                    b.mic.clear();
                    b.sys.clear();
                } else {
                    match (shared.wants_mic, shared.wants_sys) {
                        (true, false) => {
                            mixed.extend(b.mic.drain(..));
                        }
                        (false, true) => {
                            mixed.extend(b.sys.drain(..));
                        }
                        (true, true) => {
                            let common = b.mic.len().min(b.sys.len());
                            for _ in 0..common {
                                let a = b.mic.pop_front().unwrap_or(0) as i32;
                                let c = b.sys.pop_front().unwrap_or(0) as i32;
                                mixed.push(soft_mix(a, c));
                            }
                            // If one stream is silent/lagging (e.g. no system audio playing yet
                            // on a macOS process tap), keep advancing the active stream so the
                            // user's mic is never stalled.
                            if b.mic.len() > max_lag || (stopping && !b.mic.is_empty()) {
                                let extra = if stopping { b.mic.len() } else { b.mic.len() - max_lag / 2 };
                                for _ in 0..extra {
                                    mixed.push(b.mic.pop_front().unwrap_or(0));
                                }
                            } else if b.sys.len() > max_lag || (stopping && !b.sys.is_empty()) {
                                let extra = if stopping { b.sys.len() } else { b.sys.len() - max_lag / 2 };
                                for _ in 0..extra {
                                    mixed.push(b.sys.pop_front().unwrap_or(0));
                                }
                            }
                        }
                        (false, false) => {}
                    }
                }
            }

            let level = if paused || mixed.is_empty() {
                0.0
            } else {
                raw_bytes.clear();
                let mut sum_sq: f64 = 0.0;
                for &s in &mixed {
                    raw_bytes.extend_from_slice(&s.to_le_bytes());
                    let f = (s as f64) / 32768.0;
                    sum_sq += f * f;
                }
                let _ = writer.write_all(&raw_bytes);
                shared
                    .samples_written
                    .fetch_add(mixed.len() as u64, Ordering::Relaxed);
                let rms = (sum_sq / mixed.len() as f64).sqrt() as f32;
                // Mild perceptual boost for voice metering.
                (rms * 3.2).clamp(0.0, 1.0)
            };

            let elapsed_secs =
                shared.samples_written.load(Ordering::Relaxed) / SAMPLE_RATE as u64;
            let _ = app.emit(
                "voice-level",
                VoiceLevel {
                    level,
                    elapsed_secs,
                    paused,
                },
            );

            if stopping {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = writer.flush();
    }))
}

#[inline]
fn soft_mix(a: i32, b: i32) -> i16 {
    let sum = a + b;
    sum.clamp(i16::MIN as i32, i16::MAX as i32) as i16
}

fn write_wav_from_pcm(pcm_path: &Path, wav_path: &Path) -> std::io::Result<u64> {
    let pcm = std::fs::read(pcm_path)?;
    let data_len = pcm.len() as u32;
    let sample_count = (pcm.len() / 2) as u64;
    let byte_rate = SAMPLE_RATE * 2;
    let mut f = std::fs::File::create(wav_path)?;
    f.write_all(b"RIFF")?;
    f.write_all(&(36u32.saturating_add(data_len)).to_le_bytes())?;
    f.write_all(b"WAVE")?;
    f.write_all(b"fmt ")?;
    f.write_all(&16u32.to_le_bytes())?; // PCM chunk size
    f.write_all(&1u16.to_le_bytes())?; // PCM format
    f.write_all(&1u16.to_le_bytes())?; // mono
    f.write_all(&SAMPLE_RATE.to_le_bytes())?;
    f.write_all(&byte_rate.to_le_bytes())?;
    f.write_all(&2u16.to_le_bytes())?; // block align
    f.write_all(&16u16.to_le_bytes())?; // bits per sample
    f.write_all(b"data")?;
    f.write_all(&data_len.to_le_bytes())?;
    f.write_all(&pcm)?;
    f.flush()?;
    Ok(sample_count / SAMPLE_RATE as u64)
}

/// Compresses `wav_path` to a small speech-bitrate file (~32 kbps, ~14 MB/hour), returning
/// `(ext, bytes)`. Falls back to WAV only if no encoder is available.
fn compress_speech(wav_path: &Path) -> std::io::Result<(&'static str, Vec<u8>)> {
    let stem = wav_path.with_extension("");

    // 1. macOS built-in `afconvert` -> 32 kbps AAC `.m4a` (zero external dependencies).
    #[cfg(target_os = "macos")]
    {
        let m4a = stem.with_extension("m4a");
        let ok = Command::new("/usr/bin/afconvert")
            .args([
                "-f",
                "m4af",
                "-d",
                "aac",
                "-b",
                "32000",
                "-c",
                "1",
            ])
            .arg(wav_path)
            .arg(&m4a)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok && m4a.is_file() {
            let bytes = std::fs::read(&m4a)?;
            let _ = std::fs::remove_file(&m4a);
            if !bytes.is_empty() {
                return Ok(("m4a", bytes));
            }
        }
        let _ = std::fs::remove_file(&m4a);
    }

    // 2. `ffmpeg` -> 32 kbps Opus `.ogg` (universal on Linux/macOS/Windows when installed).
    {
        let ogg = stem.with_extension("ogg");
        let ok = Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
            ])
            .arg(wav_path)
            .args([
                "-c:a",
                "libopus",
                "-b:a",
                "32k",
                "-vbr",
                "on",
                "-application",
                "voip",
                "-ac",
                "1",
                "-ar",
                "16000",
            ])
            .arg(&ogg)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok && ogg.is_file() {
            let bytes = std::fs::read(&ogg)?;
            let _ = std::fs::remove_file(&ogg);
            if !bytes.is_empty() {
                return Ok(("ogg", bytes));
            }
        }
        let _ = std::fs::remove_file(&ogg);
    }

    // 3. `opusenc` -> 32 kbps `.ogg`.
    {
        let ogg = stem.with_extension("ogg");
        let ok = Command::new("opusenc")
            .args(["--quiet", "--bitrate", "32", "--speech"])
            .arg(wav_path)
            .arg(&ogg)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok && ogg.is_file() {
            let bytes = std::fs::read(&ogg)?;
            let _ = std::fs::remove_file(&ogg);
            if !bytes.is_empty() {
                return Ok(("ogg", bytes));
            }
        }
        let _ = std::fs::remove_file(&ogg);
    }

    // 4. `ffmpeg` -> 32 kbps AAC `.m4a`.
    {
        let m4a = stem.with_extension("m4a");
        let ok = Command::new("ffmpeg")
            .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(wav_path)
            .args(["-c:a", "aac", "-b:a", "32k", "-ac", "1"])
            .arg(&m4a)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok && m4a.is_file() {
            let bytes = std::fs::read(&m4a)?;
            let _ = std::fs::remove_file(&m4a);
            if !bytes.is_empty() {
                return Ok(("m4a", bytes));
            }
        }
        let _ = std::fs::remove_file(&m4a);
    }

    // 5. Fallback: uncompressed 16 kHz mono WAV.
    let bytes = std::fs::read(wav_path)?;
    Ok(("wav", bytes))
}

// ============================================================================
// macOS native backend: AudioToolbox (mic) + CoreAudio Process Tap (system)
// ============================================================================

#[cfg(target_os = "macos")]
mod platform {
    use super::{CaptureSource, SAMPLE_RATE, SharedCapture};
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2_foundation::NSString;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::Arc;
    use std::sync::atomic::Ordering;

    type OSStatus = i32;
    type AudioObjectID = u32;
    type AudioQueueRef = *mut c_void;
    type AudioDeviceIOProcID = *mut c_void;

    const K_AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    const K_LINEAR_PCM_FLAG_IS_FLOAT: u32 = 1 << 0;
    const K_LINEAR_PCM_FLAG_IS_SIGNED_INTEGER: u32 = 1 << 2;
    const K_LINEAR_PCM_FLAG_IS_PACKED: u32 = 1 << 3;
    const K_AUDIO_TAP_PROPERTY_FORMAT: u32 = u32::from_be_bytes(*b"tfmt");
    const K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL: u32 = u32::from_be_bytes(*b"glob");
    const K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN: u32 = 0;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct AudioStreamBasicDescription {
        sample_rate: f64,
        format_id: u32,
        format_flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels_per_frame: u32,
        bits_per_channel: u32,
        reserved: u32,
    }

    #[repr(C)]
    struct AudioQueueBuffer {
        capacity: u32,
        data: *mut c_void,
        byte_size: u32,
        user_data: *mut c_void,
        packet_desc_capacity: u32,
        packet_descs: *mut c_void,
        packet_desc_count: u32,
    }

    #[repr(C)]
    struct AudioObjectPropertyAddress {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[repr(C)]
    struct AudioBuffer {
        number_channels: u32,
        data_byte_size: u32,
        data: *mut c_void,
    }

    #[repr(C)]
    struct AudioBufferList {
        number_buffers: u32,
        buffers: [AudioBuffer; 1],
    }

    type AudioQueueInputCallback = extern "C" fn(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
        in_start_time: *const c_void,
        in_num_packets: u32,
        in_packet_descs: *const c_void,
    );

    type AudioDeviceIOProc = extern "C" fn(
        in_device: AudioObjectID,
        in_now: *const c_void,
        in_input_data: *const AudioBufferList,
        in_input_time: *const c_void,
        out_output_data: *mut AudioBufferList,
        in_output_time: *const c_void,
        in_client_data: *mut c_void,
    ) -> OSStatus;

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioQueueNewInput(
            in_format: *const AudioStreamBasicDescription,
            in_callback: AudioQueueInputCallback,
            in_user_data: *mut c_void,
            in_run_loop: *const c_void,
            in_run_loop_mode: *const c_void,
            in_flags: u32,
            out_aq: *mut AudioQueueRef,
        ) -> OSStatus;
        fn AudioQueueAllocateBuffer(
            in_aq: AudioQueueRef,
            in_byte_size: u32,
            out_buffer: *mut *mut AudioQueueBuffer,
        ) -> OSStatus;
        fn AudioQueueEnqueueBuffer(
            in_aq: AudioQueueRef,
            in_buffer: *mut AudioQueueBuffer,
            in_num_packet_descs: u32,
            in_packet_descs: *const c_void,
        ) -> OSStatus;
        fn AudioQueueStart(in_aq: AudioQueueRef, in_start_time: *const c_void) -> OSStatus;
        fn AudioQueueStop(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
        fn AudioQueueDispose(in_aq: AudioQueueRef, in_immediate: u8) -> OSStatus;
    }

    #[link(name = "CoreAudio", kind = "framework")]
    unsafe extern "C" {
        fn AudioHardwareCreateProcessTap(
            in_description: *mut AnyObject,
            out_tap_id: *mut AudioObjectID,
        ) -> OSStatus;
        fn AudioHardwareDestroyProcessTap(in_tap_id: AudioObjectID) -> OSStatus;
        fn AudioHardwareCreateAggregateDevice(
            in_description: *mut AnyObject,
            out_device_id: *mut AudioObjectID,
        ) -> OSStatus;
        fn AudioHardwareDestroyAggregateDevice(in_device_id: AudioObjectID) -> OSStatus;
        fn AudioObjectGetPropertyData(
            in_object_id: AudioObjectID,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_size: u32,
            in_qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> OSStatus;
        fn AudioDeviceCreateIOProcID(
            in_device: AudioObjectID,
            in_proc: AudioDeviceIOProc,
            in_client_data: *mut c_void,
            out_proc_id: *mut AudioDeviceIOProcID,
        ) -> OSStatus;
        fn AudioDeviceDestroyIOProcID(
            in_device: AudioObjectID,
            in_proc_id: AudioDeviceIOProcID,
        ) -> OSStatus;
        fn AudioDeviceStart(in_device: AudioObjectID, in_proc_id: AudioDeviceIOProcID) -> OSStatus;
        fn AudioDeviceStop(in_device: AudioObjectID, in_proc_id: AudioDeviceIOProcID) -> OSStatus;
    }

    pub fn capabilities() -> (bool, bool) {
        let has_tap = AnyClass::get(c"CATapDescription").is_some();
        (true, has_tap)
    }

    struct MicCapture {
        queue: AudioQueueRef,
        ctx: *mut Arc<SharedCapture>,
    }

    unsafe impl Send for MicCapture {}

    extern "C" fn mic_callback(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: *mut AudioQueueBuffer,
        _in_start_time: *const c_void,
        _in_num_packets: u32,
        _in_packet_descs: *const c_void,
    ) {
        if in_user_data.is_null() || in_buffer.is_null() {
            return;
        }
        unsafe {
            let shared = &*(in_user_data as *const Arc<SharedCapture>);
            let buf = &*in_buffer;
            if buf.byte_size > 0 && !buf.data.is_null() {
                let count = (buf.byte_size as usize) / 2;
                let samples = std::slice::from_raw_parts(buf.data as *const i16, count);
                shared.push_mic(samples);
            }
            if !shared.stop.load(Ordering::Relaxed) {
                let _ = AudioQueueEnqueueBuffer(in_aq, in_buffer, 0, ptr::null());
            }
        }
    }

    impl MicCapture {
        fn start(shared: Arc<SharedCapture>) -> Result<Self, String> {
            let format = AudioStreamBasicDescription {
                sample_rate: SAMPLE_RATE as f64,
                format_id: K_AUDIO_FORMAT_LINEAR_PCM,
                format_flags: K_LINEAR_PCM_FLAG_IS_SIGNED_INTEGER | K_LINEAR_PCM_FLAG_IS_PACKED,
                bytes_per_packet: 2,
                frames_per_packet: 1,
                bytes_per_frame: 2,
                channels_per_frame: 1,
                bits_per_channel: 16,
                reserved: 0,
            };
            let ctx = Box::into_raw(Box::new(shared));
            let mut queue: AudioQueueRef = ptr::null_mut();
            let status = unsafe {
                AudioQueueNewInput(
                    &format,
                    mic_callback,
                    ctx as *mut c_void,
                    ptr::null(),
                    ptr::null(),
                    0,
                    &mut queue,
                )
            };
            if status != 0 || queue.is_null() {
                unsafe { drop(Box::from_raw(ctx)) };
                return Err(format!(
                    "не удалось открыть микрофон (AudioQueueNewInput: {status}). Проверьте доступ к микрофону в Системных настройках."
                ));
            }
            // 3 buffers of ~100 ms each (1600 samples * 2 bytes = 3200 bytes).
            for _ in 0..3 {
                let mut buf: *mut AudioQueueBuffer = ptr::null_mut();
                let st = unsafe { AudioQueueAllocateBuffer(queue, 3200, &mut buf) };
                if st != 0 || buf.is_null() {
                    unsafe {
                        AudioQueueDispose(queue, 1);
                        drop(Box::from_raw(ctx));
                    }
                    return Err(format!("AudioQueueAllocateBuffer failed ({st})"));
                }
                let st = unsafe { AudioQueueEnqueueBuffer(queue, buf, 0, ptr::null()) };
                if st != 0 {
                    unsafe {
                        AudioQueueDispose(queue, 1);
                        drop(Box::from_raw(ctx));
                    }
                    return Err(format!("AudioQueueEnqueueBuffer failed ({st})"));
                }
            }
            let st = unsafe { AudioQueueStart(queue, ptr::null()) };
            if st != 0 {
                unsafe {
                    AudioQueueDispose(queue, 1);
                    drop(Box::from_raw(ctx));
                }
                return Err(format!(
                    "не удалось запустить запись с микрофона (AudioQueueStart: {st}). Проверьте разрешение для микрофона."
                ));
            }
            Ok(Self { queue, ctx })
        }

        fn stop(self) {
            unsafe {
                let _ = AudioQueueStop(self.queue, 1);
                let _ = AudioQueueDispose(self.queue, 1);
                drop(Box::from_raw(self.ctx));
            }
        }
    }

    struct TapContext {
        shared: Arc<SharedCapture>,
        src_rate: f64,
        channels: usize,
        is_float: bool,
        phase: f64,
    }

    struct SystemTapCapture {
        tap_id: AudioObjectID,
        agg_id: AudioObjectID,
        proc_id: AudioDeviceIOProcID,
        ctx: *mut TapContext,
    }

    unsafe impl Send for SystemTapCapture {}

    extern "C" fn tap_io_proc(
        _in_device: AudioObjectID,
        _in_now: *const c_void,
        in_input_data: *const AudioBufferList,
        _in_input_time: *const c_void,
        _out_output_data: *mut AudioBufferList,
        _in_output_time: *const c_void,
        in_client_data: *mut c_void,
    ) -> OSStatus {
        if in_input_data.is_null() || in_client_data.is_null() {
            return 0;
        }
        unsafe {
            let ctx = &mut *(in_client_data as *mut TapContext);
            if ctx.shared.stop.load(Ordering::Relaxed)
                || ctx.shared.paused.load(Ordering::Relaxed)
            {
                return 0;
            }
            let list = &*in_input_data;
            if list.number_buffers == 0 {
                return 0;
            }
            let buf = &list.buffers[0];
            if buf.data.is_null() || buf.data_byte_size == 0 {
                return 0;
            }

            let step = (ctx.src_rate / SAMPLE_RATE as f64).max(0.25);
            let ch = (buf.number_channels as usize).max(ctx.channels).max(1);
            let mut out = Vec::with_capacity(512);

            if ctx.is_float {
                let total_floats = (buf.data_byte_size as usize) / 4;
                let frames = total_floats / ch;
                if frames == 0 {
                    return 0;
                }
                let data = std::slice::from_raw_parts(buf.data as *const f32, total_floats);
                let mut pos = ctx.phase;
                while (pos as usize) < frames {
                    let idx = pos as usize;
                    let mut acc = 0.0f32;
                    for c in 0..ch {
                        acc += data[idx * ch + c];
                    }
                    let mono = (acc / ch as f32).clamp(-1.0, 1.0);
                    out.push((mono * 32767.0) as i16);
                    pos += step;
                }
                ctx.phase = pos - frames as f64;
            } else {
                let total_i16 = (buf.data_byte_size as usize) / 2;
                let frames = total_i16 / ch;
                if frames == 0 {
                    return 0;
                }
                let data = std::slice::from_raw_parts(buf.data as *const i16, total_i16);
                let mut pos = ctx.phase;
                while (pos as usize) < frames {
                    let idx = pos as usize;
                    let mut acc = 0i32;
                    for c in 0..ch {
                        acc += data[idx * ch + c] as i32;
                    }
                    out.push((acc / ch as i32).clamp(i16::MIN as i32, i16::MAX as i32) as i16);
                    pos += step;
                }
                ctx.phase = pos - frames as f64;
            }

            if !out.is_empty() {
                ctx.shared.push_sys(&out);
            }
        }
        0
    }

    impl SystemTapCapture {
        fn start(shared: Arc<SharedCapture>) -> Result<Self, String> {
            let Some(tap_cls) = AnyClass::get(c"CATapDescription") else {
                return Err(
                    "захват системного звука требует macOS 14.2 или новее (CoreAudio Process Tap)"
                        .into(),
                );
            };
            let ns_array_cls =
                AnyClass::get(c"NSArray").ok_or("NSArray class missing")?;
            let ns_dict_cls =
                AnyClass::get(c"NSMutableDictionary").ok_or("NSMutableDictionary missing")?;
            let ns_num_cls = AnyClass::get(c"NSNumber").ok_or("NSNumber missing")?;

            unsafe {
                let empty_arr: *mut AnyObject = msg_send![ns_array_cls, array];
                let raw_desc: *mut AnyObject = msg_send![tap_cls, alloc];
                let tap_desc: *mut AnyObject =
                    msg_send![raw_desc, initMonoGlobalTapButExcludeProcesses: empty_arr];
                if tap_desc.is_null() {
                    return Err("не удалось создать CATapDescription".into());
                }
                let tap_name = NSString::from_str("ntpd-voice");
                let _: () = msg_send![tap_desc, setName: &*tap_name];
                let _: () = msg_send![tap_desc, setPrivate: Bool::YES];
                let _: () = msg_send![tap_desc, setMuteBehavior: 0isize]; // CATapUnmuted

                let mut tap_id: AudioObjectID = 0;
                let st = AudioHardwareCreateProcessTap(tap_desc, &mut tap_id);
                if st != 0 || tap_id == 0 {
                    let _: () = msg_send![tap_desc, release];
                    return Err(format!(
                        "не удалось перехватить системный звук (OSStatus {st}). Разрешите запись системного звука в Системных настройках → Конфиденциальность → Запись экрана и системного аудио."
                    ));
                }

                // Read the tap's UUID string for the aggregate device description.
                let uuid_obj: *mut AnyObject = msg_send![tap_desc, UUID];
                let uuid_str: *mut AnyObject = msg_send![uuid_obj, UUIDString];

                // Query tap stream format (sample rate, float vs int, channels).
                let addr = AudioObjectPropertyAddress {
                    selector: K_AUDIO_TAP_PROPERTY_FORMAT,
                    scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                    element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
                };
                let mut asbd = AudioStreamBasicDescription::default();
                let mut size = std::mem::size_of::<AudioStreamBasicDescription>() as u32;
                let fmt_st = AudioObjectGetPropertyData(
                    tap_id,
                    &addr,
                    0,
                    ptr::null(),
                    &mut size,
                    &mut asbd as *mut _ as *mut c_void,
                );
                let src_rate = if fmt_st == 0 && asbd.sample_rate >= 8000.0 {
                    asbd.sample_rate
                } else {
                    48_000.0
                };
                let channels = if fmt_st == 0 && asbd.channels_per_frame > 0 {
                    asbd.channels_per_frame as usize
                } else {
                    1
                };
                let is_float = if fmt_st == 0 {
                    (asbd.format_flags & K_LINEAR_PCM_FLAG_IS_FLOAT) != 0
                } else {
                    true
                };

                // Build aggregate device dictionary with the tap attached.
                let yes_num: *mut AnyObject = msg_send![ns_num_cls, numberWithBool: Bool::YES];
                let no_num: *mut AnyObject = msg_send![ns_num_cls, numberWithBool: Bool::NO];

                let sub_tap: *mut AnyObject = msg_send![ns_dict_cls, dictionary];
                let k_uid = NSString::from_str("uid");
                let k_drift = NSString::from_str("drift");
                let _: () = msg_send![sub_tap, setObject: uuid_str, forKey: &*k_uid];
                let _: () = msg_send![sub_tap, setObject: yes_num, forKey: &*k_drift];

                let taps_arr: *mut AnyObject =
                    msg_send![ns_array_cls, arrayWithObject: sub_tap];

                let agg_dict: *mut AnyObject = msg_send![ns_dict_cls, dictionary];
                let k_name = NSString::from_str("name");
                let k_private = NSString::from_str("private");
                let k_stacked = NSString::from_str("stacked");
                let k_taps = NSString::from_str("taps");
                let k_autostart = NSString::from_str("tapautostart");

                let agg_name = NSString::from_str("ntpd-system-audio");
                let agg_uid = NSString::from_str(&format!(
                    "dev.ntpd.system-tap.{}",
                    std::process::id()
                ));
                let _: () = msg_send![agg_dict, setObject: &*agg_name, forKey: &*k_name];
                let _: () = msg_send![agg_dict, setObject: &*agg_uid, forKey: &*k_uid];
                let _: () = msg_send![agg_dict, setObject: yes_num, forKey: &*k_private];
                let _: () = msg_send![agg_dict, setObject: no_num, forKey: &*k_stacked];
                let _: () = msg_send![agg_dict, setObject: yes_num, forKey: &*k_autostart];
                let _: () = msg_send![agg_dict, setObject: taps_arr, forKey: &*k_taps];

                let mut agg_id: AudioObjectID = 0;
                let agg_st = AudioHardwareCreateAggregateDevice(agg_dict, &mut agg_id);
                let _: () = msg_send![tap_desc, release];
                if agg_st != 0 || agg_id == 0 {
                    let _ = AudioHardwareDestroyProcessTap(tap_id);
                    return Err(format!(
                        "не удалось создать агрегатное аудиоустройство для системного звука (OSStatus {agg_st})"
                    ));
                }

                let ctx = Box::into_raw(Box::new(TapContext {
                    shared,
                    src_rate,
                    channels,
                    is_float,
                    phase: 0.0,
                }));
                let mut proc_id: AudioDeviceIOProcID = ptr::null_mut();
                let proc_st = AudioDeviceCreateIOProcID(
                    agg_id,
                    tap_io_proc,
                    ctx as *mut c_void,
                    &mut proc_id,
                );
                if proc_st != 0 || proc_id.is_null() {
                    let _ = AudioHardwareDestroyAggregateDevice(agg_id);
                    let _ = AudioHardwareDestroyProcessTap(tap_id);
                    drop(Box::from_raw(ctx));
                    return Err(format!("AudioDeviceCreateIOProcID failed ({proc_st})"));
                }

                let start_st = AudioDeviceStart(agg_id, proc_id);
                if start_st != 0 {
                    let _ = AudioDeviceDestroyIOProcID(agg_id, proc_id);
                    let _ = AudioHardwareDestroyAggregateDevice(agg_id);
                    let _ = AudioHardwareDestroyProcessTap(tap_id);
                    drop(Box::from_raw(ctx));
                    return Err(format!(
                        "не удалось запустить захват системного звука (AudioDeviceStart: {start_st})"
                    ));
                }

                Ok(Self {
                    tap_id,
                    agg_id,
                    proc_id,
                    ctx,
                })
            }
        }

        fn stop(self) {
            unsafe {
                let _ = AudioDeviceStop(self.agg_id, self.proc_id);
                let _ = AudioDeviceDestroyIOProcID(self.agg_id, self.proc_id);
                let _ = AudioHardwareDestroyAggregateDevice(self.agg_id);
                let _ = AudioHardwareDestroyProcessTap(self.tap_id);
                drop(Box::from_raw(self.ctx));
            }
        }
    }

    pub struct PlatformBackend {
        mic: Option<MicCapture>,
        sys: Option<SystemTapCapture>,
    }

    impl PlatformBackend {
        pub fn start(source: CaptureSource, shared: Arc<SharedCapture>) -> Result<Self, String> {
            let mic = if source.wants_mic() {
                Some(MicCapture::start(Arc::clone(&shared))?)
            } else {
                None
            };
            let sys = if source.wants_system() {
                match SystemTapCapture::start(shared) {
                    Ok(s) => Some(s),
                    Err(e) => {
                        if let Some(m) = mic {
                            m.stop();
                        }
                        return Err(e);
                    }
                }
            } else {
                None
            };
            Ok(Self { mic, sys })
        }

        pub fn stop(self) {
            if let Some(m) = self.mic {
                m.stop();
            }
            if let Some(s) = self.sys {
                s.stop();
            }
        }
    }
}

// ============================================================================
// Linux native backend: PipeWire / PulseAudio (`parecord`)
// ============================================================================

#[cfg(target_os = "linux")]
mod platform {
    use super::{CaptureSource, SAMPLE_RATE, SharedCapture};
    use std::io::Read;
    use std::process::{Child, Command, Stdio};
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use std::thread::JoinHandle;

    fn has_bin(name: &str) -> bool {
        std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).any(|d| d.join(name).is_file()))
            .unwrap_or(false)
    }

    pub fn capabilities() -> (bool, bool) {
        let ok = has_bin("parecord");
        (ok, ok)
    }

    struct StreamChild {
        child: Child,
        reader: Option<JoinHandle<()>>,
    }

    impl StreamChild {
        fn spawn(
            device: &str,
            shared: Arc<SharedCapture>,
            is_mic: bool,
        ) -> Result<Self, String> {
            let mut child = Command::new("parecord")
                .args([
                    "--raw",
                    "--format=s16le",
                    &format!("--rate={SAMPLE_RATE}"),
                    "--channels=1",
                    "--latency-msec=40",
                    &format!("--device={device}"),
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("не удалось запустить parecord ({device}): {e}"))?;
            let mut stdout = child.stdout.take().ok_or("parecord stdout missing")?;
            let reader = std::thread::spawn(move || {
                let mut buf = [0u8; 3200];
                let mut samples = Vec::with_capacity(1600);
                while !shared.stop.load(Ordering::Relaxed) {
                    match stdout.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let pairs = n / 2;
                            samples.clear();
                            for i in 0..pairs {
                                samples.push(i16::from_le_bytes([buf[i * 2], buf[i * 2 + 1]]));
                            }
                            if is_mic {
                                shared.push_mic(&samples);
                            } else {
                                shared.push_sys(&samples);
                            }
                        }
                    }
                }
            });
            Ok(Self {
                child,
                reader: Some(reader),
            })
        }

        fn stop(mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            if let Some(h) = self.reader.take() {
                let _ = h.join();
            }
        }
    }

    pub struct PlatformBackend {
        mic: Option<StreamChild>,
        sys: Option<StreamChild>,
    }

    impl PlatformBackend {
        pub fn start(source: CaptureSource, shared: Arc<SharedCapture>) -> Result<Self, String> {
            if !has_bin("parecord") {
                return Err(
                    "для нативной записи на Linux требуется `parecord` (пакет pipewire-pulse или pulseaudio-utils)"
                        .into(),
                );
            }
            let mic = if source.wants_mic() {
                Some(StreamChild::spawn(
                    "@DEFAULT_SOURCE@",
                    Arc::clone(&shared),
                    true,
                )?)
            } else {
                None
            };
            let sys = if source.wants_system() {
                match StreamChild::spawn("@DEFAULT_MONITOR@", shared, false) {
                    Ok(s) => Some(s),
                    Err(e) => {
                        if let Some(m) = mic {
                            m.stop();
                        }
                        return Err(e);
                    }
                }
            } else {
                None
            };
            Ok(Self { mic, sys })
        }

        pub fn stop(self) {
            if let Some(m) = self.mic {
                m.stop();
            }
            if let Some(s) = self.sys {
                s.stop();
            }
        }
    }
}

// ============================================================================
// Fallback (iOS / Windows): WebView MediaRecorder handles recording
// ============================================================================

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    use super::{CaptureSource, SharedCapture};
    use std::sync::Arc;

    pub fn capabilities() -> (bool, bool) {
        (false, false)
    }

    pub struct PlatformBackend;

    impl PlatformBackend {
        pub fn start(_source: CaptureSource, _shared: Arc<SharedCapture>) -> Result<Self, String> {
            Err("нативная запись недоступна на этой платформе; используется запись через браузер".into())
        }

        pub fn stop(self) {}
    }
}

use platform::PlatformBackend;

// ============================================================================
// Tauri commands
// ============================================================================

#[tauri::command]
pub(crate) async fn voice_capabilities(state: State<'_, App>) -> Res<VoiceCapabilities> {
    let (native_mic, native_system) = platform::capabilities();
    let cfg = state
        .with(|c| Ok(c.voice_config()))
        .unwrap_or_default();
    let transcribe_backend = ntpd_api::detect_transcribe_backend(&cfg);
    Ok(VoiceCapabilities {
        native_mic,
        native_system,
        transcribe_backend,
        tag: cfg.tag,
    })
}

#[tauri::command]
pub(crate) async fn voice_start(
    app: AppHandle,
    rec: State<'_, RecorderState>,
    source: CaptureSource,
) -> Res<()> {
    let mut guard = rec.session.lock().unwrap();
    if guard.is_some() {
        return Err("запись уже идёт".into());
    }
    let shared = SharedCapture::new(source);
    let pcm_path = temp_stem().with_extension("pcm");
    let backend = PlatformBackend::start(source, Arc::clone(&shared))?;
    let flusher = match spawn_flusher(app, Arc::clone(&shared), pcm_path.clone()) {
        Ok(h) => h,
        Err(e) => {
            shared.stop.store(true, Ordering::SeqCst);
            backend.stop();
            let _ = std::fs::remove_file(&pcm_path);
            return Err(e.to_string());
        }
    };
    *guard = Some(ActiveSession {
        source,
        shared,
        pcm_path,
        flusher: Some(flusher),
        backend,
    });
    Ok(())
}

#[tauri::command]
pub(crate) async fn voice_pause(rec: State<'_, RecorderState>, paused: bool) -> Res<()> {
    let guard = rec.session.lock().unwrap();
    let Some(sess) = guard.as_ref() else {
        return Err("нет активной записи".into());
    };
    sess.shared.paused.store(paused, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub(crate) async fn voice_cancel(rec: State<'_, RecorderState>) -> Res<()> {
    let sess = rec.session.lock().unwrap().take();
    if let Some(s) = sess {
        cleanup_session(s);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn voice_stop(
    state: State<'_, App>,
    rec: State<'_, RecorderState>,
) -> Res<RecordedVoice> {
    let sess = rec
        .session
        .lock()
        .unwrap()
        .take()
        .ok_or("нет активной записи")?;

    let source = sess.source;
    let pcm_path = sess.pcm_path.clone();

    // Stop capture + compress off the UI thread.
    let (ext, bytes, duration_secs) = tauri::async_runtime::spawn_blocking(move || -> Res<(&'static str, Vec<u8>, u64)> {
        sess.shared.stop.store(true, Ordering::SeqCst);
        sess.backend.stop();
        if let Some(h) = sess.flusher {
            let _ = h.join();
        }
        let wav_path = pcm_path.with_extension("wav");
        let duration_secs = write_wav_from_pcm(&pcm_path, &wav_path).map_err(err)?;
        let _ = std::fs::remove_file(&pcm_path);
        let compressed = compress_speech(&wav_path);
        let _ = std::fs::remove_file(&wav_path);
        let (ext, bytes) = compressed.map_err(err)?;
        Ok((ext, bytes, duration_secs))
    })
    .await
    .map_err(err)??;

    let path = state.with(|c| c.save_asset_named("voice", ext, &bytes))?;
    Ok(RecordedVoice {
        path,
        duration_secs,
        bytes: bytes.len(),
        source: source.as_str().to_owned(),
    })
}

#[tauri::command]
pub(crate) async fn transcribe_voice(
    state: State<'_, App>,
    asset_path: String,
    language: Option<String>,
) -> Res<ntpd_api::TranscribeResult> {
    let (abs_path, cfg) = state.with(|c| Ok((c.resolve_asset_path(&asset_path)?, c.voice_config())))?;
    tauri::async_runtime::spawn_blocking(move || {
        ntpd_api::voice::transcribe_file(&abs_path, &cfg, language.as_deref()).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Scans Apple Voice Memos (iPhone iCloud sync folder on macOS, or a custom folder of exported
/// recordings) and marks recordings already imported into the current graph.
#[tauri::command]
pub(crate) async fn voice_memos_list(
    state: State<'_, App>,
    dir: Option<String>,
) -> Res<ntpd_api::VoiceMemosScan> {
    let custom = dir
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    state.with(|c| Ok(c.scan_voice_memos(custom.as_deref())))
}

/// Imports selected iPhone Voice Memos into `assets/voice-*` and creates `#voice` blocks
/// (either in the recording date's journal or on `target_page`).
#[tauri::command]
pub(crate) async fn voice_memos_import(
    state: State<'_, App>,
    items: Vec<ntpd_api::VoiceMemoItem>,
    target_page: Option<String>,
    compress: bool,
) -> Res<Vec<ntpd_api::ImportedVoiceMemo>> {
    let core_arc = Arc::clone(&state.core);
    tauri::async_runtime::spawn_blocking(move || -> Res<Vec<ntpd_api::ImportedVoiceMemo>> {
        let mut guard = core_arc.lock().unwrap();
        let core = guard.as_mut().ok_or("no graph is open")?;
        let mut results = Vec::with_capacity(items.len());
        for item in &items {
            results.push(
                core.import_voice_memo(item, target_page.as_deref(), compress)
                    .map_err(err)?,
            );
        }
        Ok(results)
    })
    .await
    .map_err(err)?
}

/// On iOS, files shared via "Voice Memos → Share → Open in ntpd" land in `Documents/Inbox/`.
/// Imports any pending audio files there into the open graph and cleans up the Inbox copies.
#[tauri::command]
pub(crate) async fn voice_inbox_import(
    app: AppHandle,
    state: State<'_, App>,
) -> Res<Vec<ntpd_api::ImportedVoiceMemo>> {
    #[cfg(not(mobile))]
    {
        let _ = (app, state);
        return Ok(Vec::new());
    }
    #[cfg(mobile)]
    {
        use tauri::Manager;
        let Ok(docs) = app.path().document_dir() else {
            return Ok(Vec::new());
        };
        let inbox = docs.join("Inbox");
        if !inbox.is_dir() {
            return Ok(Vec::new());
        }
        let scan = state.with(|c| Ok(c.scan_voice_memos(Some(&inbox))))?;
        if scan.items.is_empty() {
            return Ok(Vec::new());
        }
        let core_arc = Arc::clone(&state.core);
        let items = scan.items;
        tauri::async_runtime::spawn_blocking(move || -> Res<Vec<ntpd_api::ImportedVoiceMemo>> {
            let mut guard = core_arc.lock().unwrap();
            let core = guard.as_mut().ok_or("no graph is open")?;
            let mut imported = Vec::new();
            for item in &items {
                let res = core.import_voice_memo(item, None, false).map_err(err)?;
                let _ = std::fs::remove_file(&item.file_path);
                imported.push(res);
            }
            Ok(imported)
        })
        .await
        .map_err(err)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_and_speech_compression_roundtrip() {
        let stem = temp_stem();
        let pcm = stem.with_extension("pcm");
        let wav = stem.with_extension("wav");
        // 1 second of quiet 440 Hz tone at 16 kHz mono.
        let mut raw = Vec::with_capacity(SAMPLE_RATE as usize * 2);
        for i in 0..SAMPLE_RATE {
            let t = i as f32 / SAMPLE_RATE as f32;
            let sample = ((t * 440.0 * std::f32::consts::TAU).sin() * 4000.0) as i16;
            raw.extend_from_slice(&sample.to_le_bytes());
        }
        std::fs::write(&pcm, &raw).unwrap();
        let secs = write_wav_from_pcm(&pcm, &wav).unwrap();
        assert_eq!(secs, 1);
        let (ext, bytes) = compress_speech(&wav).unwrap();
        assert!(!bytes.is_empty());
        #[cfg(target_os = "macos")]
        assert_eq!(ext, "m4a");
        let _ = std::fs::remove_file(&pcm);
        let _ = std::fs::remove_file(&wav);
    }
}
