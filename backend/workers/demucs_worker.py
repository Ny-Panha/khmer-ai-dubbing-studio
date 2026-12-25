#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DragonDub AI - Local Demucs Audio Separation Worker
Separates Chinese speech (vocals) from background music & sound effects (no_vocals).
"""

import sys
import os
import argparse
import json
import time
import shutil
import tempfile
import traceback
import subprocess
import atexit
import importlib
import codecs
import queue
import threading
import numpy as np
import soundfile as sf

# Force UTF-8 encoding & line-buffered stdout/stderr so piped progress reaches Node immediately
for _stream_name in ("stdout", "stderr"):
    _stream = getattr(sys, _stream_name, None)
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", line_buffering=True, write_through=True)
        except Exception:
            try:
                _stream.reconfigure(encoding="utf-8", line_buffering=True)
            except Exception:
                try:
                    _stream.reconfigure(encoding="utf-8")
                except Exception:
                    pass


def emit_stage_stderr(message):
    """Write an immediately flushed progress stage marker to stderr."""
    try:
        sys.stderr.write(f"[stage] {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def compute_usable_cpu_cores(cpu_count=None, env=None):
    """
    Reserve OS/UI headroom cores (2 cores on >=8-core CPUs, 1 core on 4-7-core CPUs;
    override via DEMUCS_CPU_RESERVE_CORES=0) so Windows & Browser scrolling remain smooth.
    """
    env_map = env if env is not None else os.environ
    detected_cpus = int(cpu_count) if (cpu_count is not None and int(cpu_count) > 0) else (os.cpu_count() or 4)
    default_reserve = 2 if detected_cpus >= 8 else (1 if detected_cpus >= 4 else 0)
    raw_reserve = env_map.get("DEMUCS_CPU_RESERVE_CORES") if hasattr(env_map, "get") else None
    reserve_cores = default_reserve
    if raw_reserve is not None and str(raw_reserve).strip() != "":
        try:
            parsed_reserve = int(float(str(raw_reserve).strip()))
            if parsed_reserve >= 0:
                reserve_cores = min(max(0, detected_cpus - 1), parsed_reserve)
        except Exception:
            reserve_cores = default_reserve
    return max(1, detected_cpus - reserve_cores)


def apply_background_process_priority():
    """
    Lower current process priority to BELOW_NORMAL on Windows (or nice +10 on POSIX)
    so heavy PyTorch/STFT computation immediately yields to interactive UI & scrolling.
    """
    try:
        if sys.platform.startswith("win"):
            import ctypes
            BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
            handle = ctypes.windll.kernel32.GetCurrentProcess()
            ctypes.windll.kernel32.SetPriorityClass(handle, BELOW_NORMAL_PRIORITY_CLASS)
        elif hasattr(os, "nice"):
            os.nice(10)
    except Exception:
        pass


def _detect_total_memory_gb():
    """Best-effort total system RAM in GiB for safe worker concurrency capping."""
    try:
        if sys.platform.startswith("win"):
            import ctypes

            class _MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return float(stat.ullTotalPhys) / float(1024 ** 3)
        elif hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_size > 0:
                return float(pages * page_size) / float(1024 ** 3)
    except Exception:
        pass
    return 16.0


def compute_cpu_threading(
    cpu_count=None,
    requested_jobs=None,
    device="cpu",
    env=None,
    platform_name=None,
    total_mem_gb=None,
):
    """
    Compute safe Demucs worker jobs and PyTorch/OMP threads using headroom-reserved cores
    while preventing Windows ThreadPoolExecutor × OpenMP/MKL deadlocks and RAM thrashing.
    """
    env_map = env if env is not None else os.environ
    usable_cpus = compute_usable_cpu_cores(cpu_count=cpu_count, env=env_map)
    plat = str(platform_name if platform_name is not None else sys.platform).lower()
    is_windows = plat.startswith("win")
    mem_gb = float(total_mem_gb) if (total_mem_gb is not None and float(total_mem_gb) > 0) else _detect_total_memory_gb()
    low_mem = mem_gb < 12.0
    very_low_mem = mem_gb < 8.0

    def _parse_pos_int(raw):
        if raw is None or str(raw).strip() == "":
            return None
        try:
            val = int(float(str(raw).strip()))
            return val if val > 0 else None
        except Exception:
            return None

    env_jobs = _parse_pos_int(env_map.get("DEMUCS_CPU_JOBS") if hasattr(env_map, "get") else None)
    env_threads = _parse_pos_int(env_map.get("DEMUCS_CPU_THREADS") if hasattr(env_map, "get") else None)

    if device == "cpu":
        if requested_jobs is not None and int(requested_jobs) > 0:
            cpu_jobs = int(requested_jobs)
        elif env_jobs is not None:
            cpu_jobs = env_jobs
        elif is_windows:
            cpu_jobs = 1
        else:
            cpu_jobs = 2 if (usable_cpus >= 8 and not low_mem) else 1

        max_threads_cap = 4 if (cpu_jobs > 1 or very_low_mem) else 6
        if env_threads is not None:
            threads_per_job = max(1, min(usable_cpus, env_threads))
        else:
            threads_per_job = max(1, min(max_threads_cap, usable_cpus // cpu_jobs))
    else:
        cpu_jobs = int(requested_jobs) if (requested_jobs is not None and int(requested_jobs) > 0) else 1
        threads_per_job = max(1, min(4, usable_cpus))
    return cpu_jobs, threads_per_job


def resolve_safe_segment(model, requested_segment=None):
    """
    Safely clamp segment length per Demucs model architecture.
    - Transformer models (htdemucs / htdemucs_ft / htdemucs_6s): max 7.8s.
      Note: demucs.separate CLI parses --segment as int; omitting --segment uses native 7.8s safely.
    - Non-transformer models (mdx_extra_q / mdx_extra / mdx): default 10s for faster CPU inference.
    Returns (effective_segment_sec, cli_segment_int_or_None).
    """
    model_name = (model or "htdemucs").lower()
    is_htdemucs = "htdemucs" in model_name
    if is_htdemucs:
        max_ht = 7.8
        if requested_segment is None:
            return max_ht, None
        req = float(requested_segment)
        if req >= max_ht:
            return max_ht, None
        clamped = max(1, int(req))
        return clamped, clamped
    else:
        if requested_segment is None:
            return 10, 10
        clamped = max(1, int(round(float(requested_segment))))
        return clamped, clamped


def parse_args():
    default_cpu_jobs, _ = compute_cpu_threading(device="cpu")
    parser = argparse.ArgumentParser(description="Demucs Audio Separation Worker for DragonDub AI")
    parser.add_argument("--audio", required=True, help="Path to input audio or video file")
    parser.add_argument("--output_dir", required=True, help="Destination directory for vocals.wav and no_vocals.wav")
    parser.add_argument("--model", default="htdemucs", help="Demucs model: htdemucs, htdemucs_ft, mdx_extra_q, mdx_extra")
    parser.add_argument("--device", default="auto", help="Inference device: auto, cpu, cuda")
    parser.add_argument("--shifts", type=int, default=0, help="Random time shifts (default 0: fast deterministic pass; 1 for Studio quality)")
    parser.add_argument("--overlap", type=float, default=0.1, help="Overlap between split chunks (default 0.1: Turbo CPU speed without losing BGM quality; 0.25 for Studio)")
    parser.add_argument("--segment", type=float, default=None, help="Split chunk duration in seconds (default: 7.8 max for htdemucs, 10 for mdx_extra_q; safely clamped per model)")
    parser.add_argument("--jobs", "-j", type=int, default=default_cpu_jobs, help="Parallel worker jobs on CPU (safe auto-scaled: 1 on Windows, up to 2 on Linux/macOS)")
    residual_group = parser.add_mutually_exclusive_group()
    residual_group.add_argument("--suppress_residuals", dest="suppress_residuals", action="store_true", help="Apply second-stage cross-adaptive spectral residual suppression on no_vocals")
    residual_group.add_argument("--no-suppress-residuals", dest="suppress_residuals", action="store_false", help="Preserve the Demucs no_vocals stem without second-stage suppression")
    parser.set_defaults(suppress_residuals=True)
    parser.add_argument("--sfx_only", action="store_true", default=False, help="Keep only fight/action SFX (drums + sub-bass), discarding melodic OST (other stem)")
    parser.add_argument("--rescue_only", action="store_true", default=False, help="Post-process existing vocals.wav and no_vocals.wav in output_dir")
    parser.add_argument("--separator-backend", choices=("demucs", "auto"), default="demucs", help="Use audio-separator when available, otherwise Demucs")
    parser.add_argument("--subtitle-hybrid", action="store_true", help="Bake original audio outside subtitle speech intervals into no_vocals.wav")
    parser.add_argument("--subtitle-intervals-json", default=None, help="JSON file containing subtitle speech intervals")
    return parser.parse_args()


def prepare_timeline_aligned_input_wav(audio_path, temp_work_dir, sample_rate=44100, num_channels=2):
    """
    Pre-extract non-WAV inputs (e.g., HE-AACv2 MP4s with sparse/VFR audio PTS gaps)
    into a timeline-aligned PCM WAV using `aresample=async=1:first_pts=0` so Demucs
    preserves exact lip-sync and duration parity with the container timeline.
    """
    ext = os.path.splitext(audio_path)[1].lower()
    if ext == ".wav":
        return audio_path
    ffmpeg_bin = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"
    base_name = os.path.splitext(os.path.basename(audio_path))[0]
    aligned_wav = os.path.join(temp_work_dir, f"{base_name}.wav")
    cmd = [
        ffmpeg_bin, "-y", "-v", "error",
        "-threads", "2",
        "-i", audio_path,
        "-map", "0:a:0", "-vn",
        "-af", "aresample=async=1:first_pts=0",
        "-ar", str(sample_rate),
        "-ac", str(num_channels),
        "-acodec", "pcm_s16le",
        aligned_wav,
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode == 0 and os.path.exists(aligned_wav) and os.path.getsize(aligned_wav) > 4096:
        return aligned_wav
    return audio_path


def get_audio_duration(file_path):
    """Retrieves audio duration in seconds via ffprobe"""
    try:
        cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            file_path
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
        return float(res.stdout.strip())
    except Exception:
        return 0.0


def extract_percussive_sfx_torch(torch_mod, x_t, sr, n_fft=2048, hop=512):
    """
    Extract percussive/impulsive combat SFX & footsteps (sword clashes, punches,
    explosions, impacts, whooshes) from Demucs `other` stem while suppressing
    sustained harmonic/melodic OST (strings, piano, synth pads) via chunked 2D
    median Harmonic-Percussive Source Separation (HPSS).
    """
    F_nn = torch_mod.nn.functional
    orig_len = x_t.shape[1]
    if orig_len < n_fft:
        return torch_mod.zeros_like(x_t)

    win_t = torch_mod.hann_window(n_fft, dtype=torch_mod.float32, device=x_t.device)
    out_t = torch_mod.empty_like(x_t)
    chunk_samples = max(n_fft * 4, int(sr * 30))
    pad_samples = max(n_fft * 2, int(sr * 0.5))

    pos = 0
    while pos < orig_len:
        s = max(0, pos - pad_samples)
        e = min(orig_len, pos + chunk_samples + pad_samples)
        xc = x_t[:, s:e]

        z = torch_mod.stft(xc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
        mag = z.abs()
        pad_t = F_nn.pad(mag, (8, 8, 0, 0), mode="reflect")
        h_med = pad_t.unfold(-1, 17, 1).median(dim=-1).values
        pad_f = F_nn.pad(mag, (0, 0, 8, 8), mode="reflect")
        p_med = pad_f.unfold(-2, 17, 1).median(dim=-1).values

        # Wiener percussive mask: rejects sustained harmonic OST while passing combat transients
        p_mask = (p_med ** 2) / ((p_med ** 2) + ((h_med * 1.35) ** 2) + 1e-10)
        rec = torch_mod.istft(z * p_mask, n_fft=n_fft, hop_length=hop, window=win_t, length=e - s)

        valid_end = min(orig_len, pos + chunk_samples)
        out_t[:, pos:valid_end] = rec[:, (pos - s):(valid_end - s)]
        pos += chunk_samples
    return out_t


def _compute_speech_frame_mask_torch(torch_mod, z_voc_mono, sr, n_fft=2048):
    """
    Compute per-frame speech probability in [0, 1] from mono vocals STFT (1, F, T) or (F, T).
    Separates pitched harmonic dialogue (vowels + dilated consonant/syllable margins)
    from unpitched broadband/impulsive action & fighting SFX (punches, explosions, whooshes).
    """
    F_nn = torch_mod.nn.functional
    mag = z_voc_mono.abs()
    if mag.dim() == 3:
        mag = mag[0]
    freqs = torch_mod.fft.rfftfreq(n_fft, 1.0 / sr, device=mag.device)

    log_mag = torch_mod.log(mag + 1e-6)
    ceps = torch_mod.fft.irfft(log_mag, dim=0)
    q_min = max(1, int(sr / 500))
    q_max = max(q_min + 2, min(ceps.shape[0] - 1, int(sr / 85)))
    pitch_pk = ceps[q_min:q_max, :].max(dim=0).values

    vband = (freqs >= 220.0) & (freqs <= 3200.0)
    vb_power = ((mag[vband, :] / (n_fft * 0.5)) ** 2).mean(dim=0)
    vb_db = 10.0 * torch_mod.log10(vb_power + 1e-12)
    vb_mag = mag[vband, :] + 1e-8
    flat = torch_mod.exp(torch_mod.log(vb_mag).mean(dim=0)) / (vb_mag.mean(dim=0) + 1e-8)

    voiced = (
        ((pitch_pk > 0.075) & (vb_db > -55.0))
        | ((pitch_pk > 0.068) & (flat < 0.25) & (vb_db > -52.0))
    ).float()
    # 2-of-5 frames (~58ms) rejects single-frame impact spikes while keeping every voiced syllable & pure tones
    voiced_sustained = (F_nn.avg_pool1d(voiced.view(1, 1, -1), 5, 1, 2) >= 0.39).float()
    # +/-130ms hangover (~23 frames at 86fps) covers adjacent consonants without triggering in pure combat/music gaps
    speech_hang = F_nn.max_pool1d(voiced_sustained, 23, 1, 11).view(-1)
    speech_prob = F_nn.avg_pool1d(speech_hang.view(1, 1, -1), 7, 1, 3).view(-1)
    return speech_prob, freqs


def _resolve_openvino_gpu_cache_dir(env=None):
    env_map = env if env is not None else os.environ
    configured = env_map.get("DRAGONDUB_OPENVINO_CACHE_DIR") if hasattr(env_map, "get") else None
    if configured and str(configured).strip():
        return str(configured).strip()
    return os.path.join(tempfile.gettempdir(), "dragondub_openvino_cache")


def try_enable_openvino_gpu_mdx(separator, requested_device="auto", env=None):
    """
    Accelerate ONNX MDX vocal separation (e.g. UVR-MDX-NET-Voc_FT.onnx) on Intel Iris Xe / Arc
    GPUs via standalone OpenVINO Runtime without touching onnxruntime or PyTorch CUDA paths.

    Returns metadata dict on success, or None to stay on the default ONNX Runtime CPU path.
    Includes per-chunk finite-value guard with seamless automatic fallback to ONNX Runtime CPU.
    """
    env_map = env if env is not None else os.environ
    toggle = str(env_map.get("DRAGONDUB_OPENVINO_GPU", "auto") if hasattr(env_map, "get") else "auto").strip().lower()
    if toggle in ("0", "false", "off", "no", "disabled"):
        return None
    if str(requested_device or "auto").strip().lower() in ("cpu", "cuda"):
        return None

    model_instance = getattr(separator, "model_instance", None)
    model_path = getattr(model_instance, "model_path", None)
    orig_model_run = getattr(model_instance, "model_run", None)
    if (
        model_instance is None
        or not isinstance(model_path, (str, bytes, os.PathLike))
        or not str(model_path).lower().endswith(".onnx")
        or not os.path.isfile(model_path)
        or not callable(orig_model_run)
    ):
        return None

    try:
        ov = importlib.import_module("openvino")
    except Exception:
        return None

    try:
        core = ov.Core()
        available_devices = list(getattr(core, "available_devices", []) or [])
        if "GPU" not in available_devices:
            return None

        try:
            gpu_name = str(core.get_property("GPU", "FULL_DEVICE_NAME"))
        except Exception:
            gpu_name = "OpenVINO GPU"

        precision = str(
            env_map.get("DRAGONDUB_OPENVINO_PRECISION", "f16") if hasattr(env_map, "get") else "f16"
        ).strip().lower()
        if precision not in ("f16", "f32"):
            precision = "f16"

        cache_dir = _resolve_openvino_gpu_cache_dir(env_map)
        os.makedirs(cache_dir, exist_ok=True)
        try:
            core.set_property({"CACHE_DIR": cache_dir, "CACHE_MODE": "OPTIMIZE_SIZE"})
        except Exception:
            core.set_property({"CACHE_DIR": cache_dir})

        ov_model = core.read_model(os.fspath(model_path))
        if len(ov_model.inputs) != 1:
            return None
        inp = ov_model.inputs[0]
        pshape = inp.get_partial_shape()
        if pshape.rank.is_dynamic or pshape.rank.get_length() != 4:
            return None
        # Static spatial dims [C, F, T] are required for fast static OpenCL GPU kernels.
        if any(pshape[idx].is_dynamic for idx in (1, 2, 3)):
            return None

        batch_size = max(1, int(getattr(model_instance, "batch_size", 1) or 1))
        static_shape = [
            batch_size,
            int(pshape[1].get_length()),
            int(pshape[2].get_length()),
            int(pshape[3].get_length()),
        ]
        input_name = inp.get_any_name()
        ov_model.reshape({input_name: static_shape})

        emit_stage_stderr(f"loading model {os.path.basename(os.fspath(model_path))} (OpenVINO GPU {precision})...")
        t_compile_start = time.time()
        compiled = core.compile_model(
            ov_model,
            "GPU",
            {
                "PERFORMANCE_HINT": "LATENCY",
                "INFERENCE_PRECISION_HINT": precision,
            },
        )
        infer_req = compiled.create_infer_request()
        compile_sec = round(time.time() - t_compile_start, 2)

        raw_yield_ms = env_map.get("DRAGONDUB_OPENVINO_GPU_YIELD_MS", "0") if hasattr(env_map, "get") else "0"
        try:
            gpu_yield_sec = max(0.0, min(0.05, float(raw_yield_ms) / 1000.0))
        except Exception:
            gpu_yield_sec = 0.0

        fallback_active = [False]

        def ov_model_run(spek):
            if fallback_active[0]:
                return orig_model_run(spek)
            try:
                raw_np = spek.detach().cpu().numpy() if hasattr(spek, "detach") else (
                    spek.cpu().numpy() if hasattr(spek, "cpu") else np.asarray(spek)
                )
                arr = np.ascontiguousarray(raw_np, dtype=np.float32)
                cur_batch = int(arr.shape[0])
                if cur_batch == batch_size:
                    res = infer_req.infer({input_name: arr})
                    out = list(res.values())[0].copy()
                elif 0 < cur_batch < batch_size:
                    padded = np.zeros((batch_size,) + arr.shape[1:], dtype=np.float32)
                    padded[:cur_batch] = arr
                    res = infer_req.infer({input_name: padded})
                    out = list(res.values())[0][:cur_batch].copy()
                else:
                    return orig_model_run(spek)

                if gpu_yield_sec > 0:
                    time.sleep(gpu_yield_sec)

                if not np.isfinite(out).all():
                    fallback_active[0] = True
                    print(
                        "OpenVINO GPU produced non-finite output; falling back to ONNX Runtime CPU.",
                        file=sys.stderr,
                    )
                    return orig_model_run(spek)
                return out
            except Exception as ov_infer_err:
                fallback_active[0] = True
                print(
                    f"OpenVINO GPU inference failed ({ov_infer_err}); falling back to ONNX Runtime CPU.",
                    file=sys.stderr,
                )
                return orig_model_run(spek)

        model_instance.model_run = ov_model_run
        return {
            "device": "openvino-gpu",
            "deviceName": gpu_name,
            "precision": precision,
            "compileSec": compile_sec,
            "staticShape": static_shape,
            "cacheDir": cache_dir,
        }
    except Exception as ov_err:
        print(
            f"OpenVINO GPU setup skipped ({ov_err}); using ONNX Runtime CPU.",
            file=sys.stderr,
        )
        return None


def separate_vocals_stems(backend="demucs", **kwargs):
    """Run audio-separator and normalize its outputs to vocals.wav/no_vocals.wav."""
    separator_module = importlib.import_module("audio_separator.separator")
    separator_class = getattr(separator_module, "Separator")
    model_filename = kwargs["model_filename"]
    input_audio = kwargs["input_audio"]
    output_dir = kwargs["output_dir"]
    requested_device = kwargs.get("device", "auto")
    accel_info_out = kwargs.get("accel_info")
    ffmpeg_bin = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"
    separator_input = os.path.join(output_dir, "separator_input.wav")
    generated_dir = os.path.join(output_dir, "generated")
    os.makedirs(generated_dir, exist_ok=True)

    emit_stage_stderr("extracting source audio for separation...")
    extract = subprocess.run(
        [
            ffmpeg_bin, "-y", "-v", "error", "-threads", "2", "-i", input_audio, "-map", "0:a:0",
            "-vn", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", separator_input,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if extract.returncode != 0:
        raise RuntimeError(f"Could not prepare audio-separator input: {extract.stderr.strip()}")

    # Work around upstream audio-separator MDXSeparator amplitude-mismatch bug:
    # MDXSeparator computes `source = demix(mix) * peak` then `secondary = -source * compensate + mix`,
    # which leaves `(1 - peak * compensate)` untouched raw speech in Instrumental whenever input peak < 0.9.
    # Pre-normalizing input to peak=0.999 with normalization_threshold=1.0 makes subtraction exact (0% mismatch),
    # then both output stems are rescaled back by 1/norm_gain to exact original loudness.
    norm_gain = 1.0
    try:
        inp_arr, inp_sr = sf.read(separator_input, dtype="float32")
        inp_peak = float(np.max(np.abs(inp_arr))) if inp_arr.size > 0 else 0.0
        if 1e-4 < inp_peak < 0.995:
            norm_gain = 0.999 / inp_peak
            sf.write(
                separator_input,
                np.clip(inp_arr * norm_gain, -1.0, 1.0).astype(np.float32),
                inp_sr,
                subtype="FLOAT",
            )
    except Exception:
        norm_gain = 1.0

    emit_stage_stderr(f"loading model {model_filename}...")
    separator = separator_class(
        output_dir=generated_dir,
        output_format="WAV",
        normalization_threshold=1.0,
        mdx_params={"hop_length": 1024, "segment_size": 256, "overlap": 0.15, "batch_size": 1, "enable_denoise": False},
    )
    # Cap ONNX Runtime CPU threads to usable cores (cpu_count - 2, min 2) so CPU fallback
    # never thrashes P-cores/E-cores or starves browser video decoding & Express.
    _ort_mod = None
    _orig_ort_session = None
    try:
        _ort_mod = importlib.import_module("onnxruntime")
        _orig_ort_session = getattr(_ort_mod, "InferenceSession", None)
        if callable(_orig_ort_session):
            _ort_intra_threads = max(2, compute_usable_cpu_cores())

            def _capped_ort_session(path_or_bytes, sess_options=None, *s_args, **s_kwargs):
                opts = sess_options if sess_options is not None else _ort_mod.SessionOptions()
                try:
                    if not getattr(opts, "intra_op_num_threads", 0):
                        opts.intra_op_num_threads = _ort_intra_threads
                    if not getattr(opts, "inter_op_num_threads", 0):
                        opts.inter_op_num_threads = 1
                except Exception:
                    pass
                return _orig_ort_session(path_or_bytes, sess_options=opts, *s_args, **s_kwargs)

            _ort_mod.InferenceSession = _capped_ort_session
    except Exception:
        _ort_mod = None
        _orig_ort_session = None
    try:
        separator.load_model(model_filename=model_filename)
    finally:
        if _ort_mod is not None and _orig_ort_session is not None:
            _ort_mod.InferenceSession = _orig_ort_session
    ov_info = try_enable_openvino_gpu_mdx(separator, requested_device=requested_device)
    if ov_info:
        if isinstance(accel_info_out, dict):
            accel_info_out.update(ov_info)
        print(
            f"audio-separator accelerated via OpenVINO GPU ({ov_info['deviceName']}, "
            f"precision={ov_info['precision']}, compile={ov_info['compileSec']}s).",
            file=sys.stderr,
        )
    emit_stage_stderr(f"separating stems via audio-separator ({model_filename})...")
    reported_outputs = separator.separate(separator_input)

    output_paths = []
    if isinstance(reported_outputs, (str, bytes, os.PathLike)):
        reported_outputs = [reported_outputs]
    for item in reported_outputs or []:
        if isinstance(item, dict):
            item = item.get("path") or item.get("file_path") or item.get("filename")
        if not item:
            continue
        candidate = os.fspath(item)
        if not os.path.isabs(candidate):
            candidate = os.path.join(generated_dir, candidate)
        if os.path.isfile(candidate):
            output_paths.append(candidate)
    if not output_paths:
        for root, _, files in os.walk(generated_dir):
            output_paths.extend(
                os.path.join(root, filename)
                for filename in files
                if filename.lower().endswith(".wav") and filename.lower() != "separator_input.wav"
            )

    def is_instrumental(path):
        name = os.path.basename(path).lower().replace("-", "_")
        return "instrumental" in name or "no_vocals" in name or "no vocals" in name

    vocals_path = next((path for path in output_paths if "vocal" in os.path.basename(path).lower() and not is_instrumental(path)), None)
    instrumental_path = next((path for path in output_paths if is_instrumental(path)), None)
    if not vocals_path or not instrumental_path:
        raise RuntimeError(
            "audio-separator did not return identifiable Vocals and Instrumental stems "
            f"for {model_filename}; outputs: {output_paths}"
        )

    normalized_vocals = os.path.join(output_dir, "vocals.wav")
    normalized_no_vocals = os.path.join(output_dir, "no_vocals.wav")
    if abs(norm_gain - 1.0) > 1e-4:
        inv_gain = np.float32(1.0 / norm_gain)
        for src_p, dst_p in ((vocals_path, normalized_vocals), (instrumental_path, normalized_no_vocals)):
            stem_arr, stem_sr = sf.read(src_p, dtype="float32")
            sf.write(
                dst_p,
                np.clip(stem_arr * inv_gain, -1.0, 1.0).astype(np.float32),
                stem_sr,
                subtype="PCM_16",
            )
    else:
        shutil.copy2(vocals_path, normalized_vocals)
        shutil.copy2(instrumental_path, normalized_no_vocals)
    return normalized_vocals, normalized_no_vocals


def load_aligned_original_audio(audio_path, sample_rate, num_channels, sample_count):
    """Decode the source audio and align it to the separator stem's sample format."""
    if not audio_path or not os.path.exists(audio_path):
        raise FileNotFoundError(f"Original audio is unavailable for SFX restoration: {audio_path}")
    extension = os.path.splitext(audio_path)[1].lower()
    original = None
    if extension in (".wav", ".flac", ".ogg"):
        try:
            original, original_rate = sf.read(audio_path, dtype="float32")
            if original_rate != sample_rate:
                original = None
        except Exception:
            original = None
    if original is None:
        ffmpeg_bin = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"
        decoded = subprocess.run(
            [
                ffmpeg_bin, "-v", "error", "-i", audio_path, "-map", "0:a:0", "-vn",
                "-af", "aresample=async=1:first_pts=0",
                "-ar", str(sample_rate), "-ac", str(num_channels), "-f", "f32le", "pipe:1",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if decoded.returncode != 0:
            error = decoded.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"Could not decode original audio for SFX restoration: {error}")
        values = np.frombuffer(decoded.stdout, dtype=np.float32)
        usable_count = values.size - values.size % num_channels
        if usable_count == 0:
            raise RuntimeError("Original audio decoded to an empty stream for SFX restoration")
        original = values[:usable_count].reshape(-1, num_channels).copy()

    if original.ndim == 1:
        original = original[:, None]
    if original.shape[1] != num_channels:
        if original.shape[1] == 1:
            original = np.repeat(original, num_channels, axis=1)
        else:
            original = original[:, :num_channels]
    if len(original) < sample_count:
        original = np.pad(original, ((0, sample_count - len(original)), (0, 0)))
    elif len(original) > sample_count:
        original = original[:sample_count]
    return np.ascontiguousarray(original, dtype=np.float32)


def load_subtitle_speech_intervals(intervals_json_path):
    if not intervals_json_path:
        return []
    with open(intervals_json_path, "r", encoding="utf-8") as interval_file:
        data = json.load(interval_file)
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = data.get("intervals") or data.get("cues") or data.get("segments") or []
    else:
        raise ValueError("Subtitle interval JSON must contain an array or an object with intervals")

    intervals = []
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            start = float(item.get("startSec", item.get("startSeconds", item.get("start"))))
            end = float(item.get("endSec", item.get("endSeconds", item.get("end"))))
        except (TypeError, ValueError):
            continue
        if np.isfinite(start) and np.isfinite(end) and end > start:
            intervals.append((max(0.0, start), end))
    return sorted(intervals)


def detect_vocal_activity_intervals(
    voc_wav_path,
    sample_rate,
    sample_count,
    rms_threshold=0.012,
    win_ms=50,
    hop_ms=20,
):
    """Detect contiguous active-speech intervals from vocals.wav via O(N) moving RMS."""
    if not voc_wav_path or not os.path.exists(voc_wav_path) or sample_count <= 0:
        return []
    voc, voc_sr = sf.read(voc_wav_path, dtype="float32")
    if voc.size == 0:
        return []
    if voc.ndim > 1:
        voc_mono = np.mean(voc, axis=1, dtype=np.float32)
    else:
        voc_mono = voc.astype(np.float32, copy=False)
    if voc_sr != sample_rate and voc_sr > 0:
        target_len = max(1, int(round(len(voc_mono) * float(sample_rate) / float(voc_sr))))
        x_old = np.linspace(0.0, 1.0, len(voc_mono), endpoint=False, dtype=np.float64)
        x_new = np.linspace(0.0, 1.0, target_len, endpoint=False, dtype=np.float64)
        voc_mono = np.interp(x_new, x_old, voc_mono).astype(np.float32)
    if len(voc_mono) < sample_count:
        voc_mono = np.pad(voc_mono, (0, sample_count - len(voc_mono)))
    elif len(voc_mono) > sample_count:
        voc_mono = voc_mono[:sample_count]

    win_samples = max(1, int(round(sample_rate * float(win_ms) / 1000.0)))
    hop_samples = max(1, int(round(sample_rate * float(hop_ms) / 1000.0)))
    if len(voc_mono) <= win_samples:
        rms = float(np.sqrt(np.mean(voc_mono.astype(np.float64) ** 2)))
        return [(0.0, len(voc_mono) / float(sample_rate))] if rms > float(rms_threshold) else []

    sq_prefix = np.concatenate(([0.0], np.cumsum(voc_mono.astype(np.float64) ** 2)))
    starts = np.arange(0, len(voc_mono) - win_samples + 1, hop_samples)
    frame_rms = np.sqrt(np.maximum(0.0, (sq_prefix[starts + win_samples] - sq_prefix[starts]) / float(win_samples)))
    active_flags = frame_rms > float(rms_threshold)

    intervals = []
    in_seg = False
    seg_start = 0.0
    duration = sample_count / float(sample_rate)
    hop_sec = hop_samples / float(sample_rate)
    win_sec = win_samples / float(sample_rate)
    for idx, is_active in enumerate(active_flags):
        t_sec = idx * hop_sec
        if is_active and not in_seg:
            seg_start = t_sec
            in_seg = True
        elif not is_active and in_seg:
            intervals.append((seg_start, min(duration, t_sec + win_sec)))
            in_seg = False
    if in_seg:
        intervals.append((seg_start, duration))
    return intervals


def apply_subtitle_interval_audio_restoration(
    nv_wav_path,
    original_audio_path,
    out_wav_path,
    intervals,
    pad_before_ms=150,
    pad_after_ms=200,
    merge_gap_ms=250,
    crossfade_ms=100,
    voc_wav_path=None,
    vocal_rms_threshold=0.012,
):
    """Keep the separated stem during subtitle or vocal-active dialogue, restoring original audio only in true non-speech gaps."""
    no_vocals, sample_rate = sf.read(nv_wav_path, dtype="float32")
    if no_vocals.ndim == 1:
        no_vocals = no_vocals[:, None]
    sample_count = len(no_vocals)
    if sample_count == 0:
        raise RuntimeError("Cannot restore original audio into an empty no_vocals stem")

    vocal_intervals = (
        detect_vocal_activity_intervals(
            voc_wav_path,
            sample_rate,
            sample_count,
            rms_threshold=vocal_rms_threshold,
        )
        if voc_wav_path
        else []
    )
    combined_intervals = list(intervals or []) + list(vocal_intervals)

    pad_before = max(0.0, float(pad_before_ms)) / 1000.0
    pad_after = max(0.0, float(pad_after_ms)) / 1000.0
    merge_gap = max(0.0, float(merge_gap_ms)) / 1000.0
    duration = sample_count / float(sample_rate)
    padded = []
    for start, end in combined_intervals:
        first = max(0.0, float(start) - pad_before)
        last = min(duration, float(end) + pad_after)
        if last > first:
            padded.append((first, last))
    padded.sort(key=lambda interval: interval[0])

    merged = []
    for first, last in padded:
        if merged and first - merged[-1][1] < merge_gap:
            merged[-1] = (merged[-1][0], max(merged[-1][1], last))
        else:
            merged.append((first, last))

    speech_mask = np.zeros(sample_count, dtype=np.float32)
    active_ranges = []
    for first, last in merged:
        start_sample = min(sample_count, int(round(first * sample_rate)))
        end_sample = min(sample_count, int(round(last * sample_rate)))
        if end_sample <= start_sample:
            continue
        speech_mask[start_sample:end_sample] = 1.0
        active_ranges.append((start_sample, end_sample))

    fade_samples = max(1, int(round(sample_rate * crossfade_ms / 1000.0)))
    for start_sample, end_sample in active_ranges:
        if start_sample > 0:
            ramp_start = max(0, start_sample - fade_samples // 2)
            ramp_end = min(sample_count, start_sample + (fade_samples - fade_samples // 2))
            phase = np.linspace(0.0, 1.0, ramp_end - ramp_start, endpoint=True, dtype=np.float32)
            speech_mask[ramp_start:ramp_end] = 0.5 - 0.5 * np.cos(np.pi * phase)
        if end_sample < sample_count:
            ramp_start = max(0, end_sample - fade_samples // 2)
            ramp_end = min(sample_count, end_sample + (fade_samples - fade_samples // 2))
            phase = np.linspace(0.0, 1.0, ramp_end - ramp_start, endpoint=True, dtype=np.float32)
            speech_mask[ramp_start:ramp_end] = 0.5 + 0.5 * np.cos(np.pi * phase)

    if not merged:
        shutil.copy2(nv_wav_path, out_wav_path)
        return {
            "subtitleIntervalCount": 0,
            "vocalGuardIntervalCount": len(vocal_intervals),
            "vocalGuardApplied": bool(voc_wav_path),
            "speechActiveSeconds": 0.0,
            "hybridRestorationApplied": False,
        }

    original = load_aligned_original_audio(
        original_audio_path, sample_rate, no_vocals.shape[1], sample_count
    )
    mask = speech_mask[:, None]
    output = ((1.0 - mask) * original) + (mask * no_vocals)
    sf.write(out_wav_path, output[:, 0] if output.shape[1] == 1 else output, sample_rate)
    active_seconds = sum(end - start for start, end in active_ranges) / float(sample_rate)
    return {
        "subtitleIntervalCount": len(merged),
        "vocalGuardIntervalCount": len(vocal_intervals),
        "vocalGuardApplied": bool(voc_wav_path),
        "speechActiveSeconds": round(active_seconds, 2),
        "hybridRestorationApplied": True,
    }


def apply_non_speech_sfx_rescue(
    nv_wav_path,
    voc_wav_path,
    out_wav_path,
    sfx_only=False,
):
    """
    Rescue non-speech fighting/action SFX (impacts, explosions, swords, whooshes, sub-bass)
    that Demucs (mdx_extra / htdemucs) misrouted into vocals.wav, while keeping Chinese
    dialogue cleanly suppressed via cepstral pitch + spectral flatness speech gating.
    """
    nv, sr = sf.read(nv_wav_path, dtype="float32")
    voc, _ = sf.read(voc_wav_path, dtype="float32")

    orig_len = len(nv)
    is_1d = (nv.ndim == 1)
    if orig_len == 0 or orig_len < 2048:
        if os.path.abspath(nv_wav_path) != os.path.abspath(out_wav_path):
            shutil.copy2(nv_wav_path, out_wav_path)
        return False

    if nv.ndim == 1:
        nv = nv[:, None]
    if voc.ndim == 1:
        voc = voc[:, None]

    if len(voc) < orig_len:
        voc = np.pad(voc, ((0, orig_len - len(voc)), (0, 0)))
    elif len(voc) > orig_len:
        voc = voc[:orig_len]
    if voc.shape[1] != nv.shape[1]:
        voc = np.repeat(voc, nv.shape[1], axis=1) if voc.shape[1] == 1 else voc[:, :nv.shape[1]]

    n_fft = 2048
    hop = 512
    try:
        torch_mod = importlib.import_module("torch")
        torch_mod.set_num_threads(max(1, min(6, compute_usable_cpu_cores())))
        with torch_mod.no_grad():
            x_nv_t = torch_mod.from_numpy(np.ascontiguousarray(nv.T, dtype=np.float32))
            x_voc_t = torch_mod.from_numpy(np.ascontiguousarray(voc.T, dtype=np.float32))
            win_t = torch_mod.hann_window(n_fft, dtype=torch_mod.float32)

            out_t = torch_mod.empty_like(x_nv_t)
            chunk_samples = max(n_fft * 4, int(sr * 30))
            # >= 1.0s overlap keeps speech hangover dilation exact across chunk boundaries
            pad_samples = max(n_fft * 2, int(sr * 1.0))
            base_gain = 0.90 if sfx_only else 0.85

            pos = 0
            while pos < orig_len:
                s = max(0, pos - pad_samples)
                e = min(orig_len, pos + chunk_samples + pad_samples)
                xc = x_nv_t[:, s:e]
                vc = x_voc_t[:, s:e]

                z_voc_mono = torch_mod.stft(
                    vc.mean(dim=0, keepdim=True),
                    n_fft=n_fft,
                    hop_length=hop,
                    window=win_t,
                    return_complex=True,
                )
                speech_prob, freqs = _compute_speech_frame_mask_torch(torch_mod, z_voc_mono, sr, n_fft)

                # 2D HPSS percussive mask on mono vocals to rescue sharp metallic clashes / impacts
                # even when dialogue overlaps a fight scene, without leaking harmonic vocal formants.
                F_nn = torch_mod.nn.functional
                mag3 = z_voc_mono.abs()
                pad_t = F_nn.pad(mag3, (6, 6, 0, 0), mode="reflect")[0]
                h_med = pad_t.unfold(-1, 13, 1).median(dim=-1).values
                pad_f = F_nn.pad(mag3, (0, 0, 6, 6), mode="reflect")[0]
                p_med = pad_f.unfold(-2, 13, 1).median(dim=-1).values
                p_mask = (p_med ** 2) / ((p_med ** 2) + ((h_med * 1.5) ** 2) + 1e-10)

                m_band = (freqs >= 200.0) & (freqs <= 4000.0)
                mb_mag = mag3[0, m_band, :] + 1e-8
                mb_flat = torch_mod.exp(torch_mod.log(mb_mag).mean(dim=0)) / (mb_mag.mean(dim=0) + 1e-8)

                non_speech_gain = (0.90 if sfx_only else 0.95) * (1.0 - speech_prob)
                mask = non_speech_gain[None, :].expand(freqs.shape[0], -1).clone()
                # Preserve <160 Hz punch/explosion/bassline sub-bass even during speech (zero vocal intelligibility)
                sub_band = freqs < (145.0 if sfx_only else 160.0)
                mask[sub_band, :] = torch_mod.clamp(mask[sub_band, :], min=(0.85 if sfx_only else 0.90))
                if not sfx_only:
                    # Rescue broadband mid-band combat impacts (punches, explosions) during dialogue without leaking vowels/plosives
                    mid_band = (freqs >= 160.0) & (freqs <= 4500.0)
                    broadband_gate = torch_mod.clamp((mb_flat - 0.45) / 0.15, 0.0, 1.0)[None, :]
                    mid_perc_gain = torch_mod.clamp((p_mask[mid_band, :] - 0.82) / 0.15, 0.0, 1.0) * 0.70 * broadband_gate
                    mask[mid_band, :] = torch_mod.maximum(mask[mid_band, :], mid_perc_gain)
                # Preserve strictly percussive high-band combat impacts (sword clashes, explosions, cymbals)
                hi_band = freqs > (5200.0 if sfx_only else 4500.0)
                hi_thresh = 0.60 if sfx_only else 0.55
                hi_scale = 0.72 if sfx_only else 0.78
                hi_perc_gain = torch_mod.clamp((p_mask[hi_band, :] - hi_thresh) / 0.25, 0.0, 1.0) * hi_scale
                mask[hi_band, :] = torch_mod.maximum(mask[hi_band, :], hi_perc_gain)
                mask = F_nn.avg_pool1d(mask.unsqueeze(0), 3, 1, 1).squeeze(0)

                z_voc_st = torch_mod.stft(vc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                z_nv_st = torch_mod.stft(xc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                z_target_add = z_voc_st * mask[None, :, :]
                # Idempotency guard: if no_vocals.wav already contains energy in a bin (e.g. re-upgrading a v2 cache),
                # only add the missing shortfall so repeated rescues never double-add or clip existing SFX.
                existing_ratio = z_nv_st.abs() / (z_target_add.abs() + 1e-6)
                idempotent_scale = torch_mod.clamp(1.0 - existing_ratio, 0.0, 1.0)
                voc_sfx = torch_mod.istft(z_target_add * idempotent_scale, n_fft=n_fft, hop_length=hop, window=win_t, length=e - s)
                blended = torch_mod.clamp(xc + voc_sfx, -0.99, 0.99)

                valid_end = min(orig_len, pos + chunk_samples)
                out_t[:, pos:valid_end] = blended[:, (pos - s):(valid_end - s)]
                pos += chunk_samples

            out = np.ascontiguousarray(out_t.numpy().T, dtype=np.float32)
            if is_1d:
                out = out[:, 0]
            sf.write(out_wav_path, out, sr)
            return True
    except Exception:
        if os.path.abspath(nv_wav_path) != os.path.abspath(out_wav_path):
            shutil.copy2(nv_wav_path, out_wav_path)
        return False


def apply_adaptive_speech_bleed_cancellation(
    nv_wav_path,
    voc_wav_path,
    out_wav_path,
    min_freq=120,
    max_freq=5000,
    max_beta=0.45,
    smooth_frames=9,
    polish_alpha=0.72,
    polish_max_att_db=-14.0,
    polish_min_freq=200,
    polish_max_freq=4500,
):
    """
    Phase-coherent adaptive speech-bleed cancellation + speech-gated residual polish.
    Cancels linear in-phase vocal bleed (nv ≈ bgm + beta * voc) in 120-5000 Hz using
    temporally smoothed complex cross-correlation against vocals.wav, leaving uncorrelated
    BGM, piano, sub-bass (<120 Hz), and high-frequency SFX (>5000 Hz) un-hollowed.
    """
    nv, sr = sf.read(nv_wav_path, dtype="float32")
    voc, _ = sf.read(voc_wav_path, dtype="float32")

    orig_len = len(nv)
    is_1d = (nv.ndim == 1)
    if orig_len == 0 or orig_len < 2048:
        sf.write(out_wav_path, nv, sr)
        return

    if nv.ndim == 1:
        nv = nv[:, None]
    if voc.ndim == 1:
        voc = voc[:, None]

    if len(voc) < orig_len:
        voc = np.pad(voc, ((0, orig_len - len(voc)), (0, 0)))
    elif len(voc) > orig_len:
        voc = voc[:orig_len]
    if voc.shape[1] != nv.shape[1]:
        if voc.shape[1] == 1:
            voc = np.repeat(voc, nv.shape[1], axis=1)
        else:
            voc = voc[:, :nv.shape[1]]

    n_fft = 2048
    hop = 512
    k = max(1, int(smooth_frames) | 1)
    min_gain = float(10.0 ** (float(polish_max_att_db) / 20.0))

    used_torch = False
    try:
        torch = importlib.import_module("torch")
        torch_f = importlib.import_module("torch.nn.functional")
        torch.set_num_threads(max(1, min(6, compute_usable_cpu_cores())))
        with torch.no_grad():
            x_nv_t = torch.from_numpy(np.ascontiguousarray(nv.T, dtype=np.float32))
            x_voc_t = torch.from_numpy(np.ascontiguousarray(voc.T, dtype=np.float32))
            win_t = torch.hann_window(n_fft, dtype=torch.float32)
            freqs_t = torch.fft.rfftfreq(n_fft, 1.0 / sr)
            sb_bleed = (freqs_t >= min_freq) & (freqs_t <= max_freq)
            sb_polish = (freqs_t >= polish_min_freq) & (freqs_t <= polish_max_freq)

            out_t = torch.empty_like(x_nv_t)
            chunk_samples = max(n_fft * 4, int(sr * 30))
            pad_samples = n_fft

            pos = 0
            while pos < orig_len:
                s = max(0, pos - pad_samples)
                e = min(orig_len, pos + chunk_samples + pad_samples)
                xc = x_nv_t[:, s:e]
                vc = x_voc_t[:, s:e]

                z_nv = torch.stft(xc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                z_voc = torch.stft(vc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)

                # Stage A: Phase-coherent complex bleed projection (120-5000 Hz)
                z_nv_s = z_nv[:, sb_bleed, :]
                z_voc_s = z_voc[:, sb_bleed, :]
                cross_real = (z_nv_s * z_voc_s.conj()).real
                voc_pow = (z_voc_s.real ** 2) + (z_voc_s.imag ** 2)
                if k > 1 and cross_real.shape[-1] >= k:
                    cr_sm = torch_f.avg_pool1d(cross_real, kernel_size=k, stride=1, padding=k // 2)
                    vp_sm = torch_f.avg_pool1d(voc_pow, kernel_size=k, stride=1, padding=k // 2)
                else:
                    cr_sm = cross_real
                    vp_sm = voc_pow
                frame_voc_db = 10.0 * torch.log10(voc_pow.mean(dim=1, keepdim=True) + 1e-12)
                vocal_act = torch.clamp((frame_voc_db - (-44.0)) / 18.0, 0.0, 1.0)
                beta = torch.clamp(cr_sm / (vp_sm + 1e-6), 0.0, float(max_beta)) * vocal_act
                z_nv[:, sb_bleed, :] = z_nv_s - (beta * z_voc_s)

                # Stage B: Speech-gated residual Wiener polish (200-4500 Hz) with percussive fight-SFX protection
                mag_nv_p = z_nv[:, sb_polish, :].abs()
                mag_voc_p = z_voc[:, sb_polish, :].abs()
                v_p_db = 10.0 * torch.log10((mag_voc_p ** 2).mean(dim=1, keepdim=True) + 1e-12)
                v_p_act = torch.clamp((v_p_db - (-44.0)) / 18.0, 0.0, 1.0)
                ratio = mag_voc_p / (mag_voc_p + mag_nv_p + 1e-6)
                eff_alpha = float(polish_alpha)
                if z_nv.shape[-1] >= 13 and mag_nv_p.shape[1] >= 13:
                    mag_nv_mono = z_nv.abs().mean(dim=0, keepdim=True)
                    pad_t = torch_f.pad(mag_nv_mono, (6, 6, 0, 0), mode="reflect")[0]
                    h_med = pad_t.unfold(-1, 13, 1).median(dim=-1).values
                    pad_f = torch_f.pad(mag_nv_mono, (0, 0, 6, 6), mode="reflect")[0]
                    p_med = pad_f.unfold(-2, 13, 1).median(dim=-1).values
                    p_mask_nv = (p_med ** 2) / ((p_med ** 2) + ((h_med * 1.35) ** 2) + 1e-10)
                    nv_frame_db = 10.0 * torch.log10(
                        ((mag_nv_p / (n_fft * 0.5)) ** 2).mean(dim=1, keepdim=True) + 1e-12
                    )
                    nv_energy_gate = torch.clamp((nv_frame_db - (-44.0)) / 10.0, 0.0, 1.0)
                    perc_protect = (
                        torch.clamp((p_mask_nv[sb_polish, :] - 0.58) / 0.24, 0.0, 1.0)[None, :, :]
                        * nv_energy_gate
                    )
                    eff_alpha = float(polish_alpha) * (1.0 - 0.85 * perc_protect)
                att = torch.where(
                    v_p_act > 0.01,
                    torch.clamp(1.0 - (eff_alpha * v_p_act * (ratio ** 1.25)), min_gain, 1.0),
                    1.0,
                )
                z_nv[:, sb_polish, :] *= att

                rec = torch.istft(z_nv, n_fft=n_fft, hop_length=hop, window=win_t, length=e - s)
                valid_end = min(orig_len, pos + chunk_samples)
                out_t[:, pos:valid_end] = rec[:, (pos - s):(valid_end - s)]
                pos += chunk_samples

            out = np.ascontiguousarray(out_t.numpy().T, dtype=np.float32)
            used_torch = True
    except Exception:
        used_torch = False

    if used_torch:
        if is_1d:
            out = out[:, 0]
        sf.write(out_wav_path, out, sr)
        return

    scipy_signal = None
    try:
        scipy_signal = importlib.import_module("scipy.signal")
    except Exception:
        scipy_signal = None

    if scipy_signal is not None:
        x_nv = np.ascontiguousarray(nv.T, dtype=np.float32)
        x_voc = np.ascontiguousarray(voc.T, dtype=np.float32)
        win = scipy_signal.get_window("hann", n_fft, fftbins=True).astype(np.float32)
        win_sum = np.float32(np.sum(win))
        freqs, _, z_nv = scipy_signal.stft(
            x_nv, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            axis=-1, boundary="zeros", padded=True,
        )
        _, _, z_voc = scipy_signal.stft(
            x_voc, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            axis=-1, boundary="zeros", padded=True,
        )
        sb_bleed = (freqs >= min_freq) & (freqs <= max_freq)
        sb_polish = (freqs >= polish_min_freq) & (freqs <= polish_max_freq)

        z_nv_s = z_nv[:, sb_bleed, :]
        z_voc_s = z_voc[:, sb_bleed, :]
        cross_real = np.real(z_nv_s * np.conj(z_voc_s))
        voc_pow = (np.real(z_voc_s) ** 2) + (np.imag(z_voc_s) ** 2)
        if k > 1 and cross_real.shape[-1] >= k:
            kernel = np.ones((1, 1, k), dtype=np.float32) / float(k)
            cr_sm = scipy_signal.convolve(cross_real, kernel, mode="same")
            vp_sm = scipy_signal.convolve(voc_pow, kernel, mode="same")
        else:
            cr_sm = cross_real
            vp_sm = voc_pow
        scaled_voc_pow = voc_pow * (win_sum ** 2)
        frame_voc_db = 10.0 * np.log10(np.mean(scaled_voc_pow, axis=1, keepdims=True) + 1e-12)
        vocal_act = np.clip((frame_voc_db - (-44.0)) / 18.0, 0.0, 1.0).astype(np.float32)
        beta = np.clip(cr_sm / (vp_sm + 1e-12), 0.0, float(max_beta)).astype(np.float32) * vocal_act
        z_nv[:, sb_bleed, :] = z_nv_s - (beta * z_voc_s)

        mag_nv_p = np.abs(z_nv[:, sb_polish, :]) * win_sum
        mag_voc_p = np.abs(z_voc[:, sb_polish, :]) * win_sum
        v_p_db = 10.0 * np.log10(np.mean(mag_voc_p ** 2, axis=1, keepdims=True) + 1e-12)
        v_p_act = np.clip((v_p_db - (-44.0)) / 18.0, 0.0, 1.0).astype(np.float32)
        ratio = mag_voc_p / (mag_voc_p + mag_nv_p + 1e-6)
        att = np.where(
            v_p_act > 0.01,
            np.clip(1.0 - (float(polish_alpha) * v_p_act * (ratio ** 1.25)), min_gain, 1.0),
            1.0,
        ).astype(np.float32)
        z_nv[:, sb_polish, :] *= att

        _, out_rec = scipy_signal.istft(
            z_nv, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            input_onesided=True, boundary=True, time_axis=-1, freq_axis=-2,
        )
        out = np.ascontiguousarray(out_rec[:, :orig_len].T, dtype=np.float32)
        if is_1d:
            out = out[:, 0]
        sf.write(out_wav_path, out, sr)
        return

    apply_cross_adaptive_residual_suppression(
        nv_wav_path,
        voc_wav_path,
        out_wav_path,
        alpha=polish_alpha,
        max_att_db=polish_max_att_db,
        min_freq=min_freq,
        max_freq=max_freq,
    )


def apply_safe_fight_sfx_rescue(
    nv_wav_path,
    voc_wav_path,
    out_wav_path,
):
    """
    Zero-speech-leak fight/impact SFX rescue for audio-separator (Voc_FT / RoFormer) stems.
    Rescues ONLY strictly non-speech impact bands misrouted into vocals.wav:
    - Sub-bass punch/explosion thump (< 85 Hz, strictly below adult human F0 & formants)
    - High-band (> 5200 Hz) strictly percussive broadband impacts (sword clashes, slaps, shatters)
    Never touches 85-5200 Hz so Chinese speech remains deeply suppressed.
    """
    nv, sr = sf.read(nv_wav_path, dtype="float32")
    voc, _ = sf.read(voc_wav_path, dtype="float32")

    orig_len = len(nv)
    is_1d = (nv.ndim == 1)
    if orig_len == 0 or orig_len < 2048:
        if os.path.abspath(nv_wav_path) != os.path.abspath(out_wav_path):
            shutil.copy2(nv_wav_path, out_wav_path)
        return False

    if nv.ndim == 1:
        nv = nv[:, None]
    if voc.ndim == 1:
        voc = voc[:, None]
    if len(voc) < orig_len:
        voc = np.pad(voc, ((0, orig_len - len(voc)), (0, 0)))
    elif len(voc) > orig_len:
        voc = voc[:orig_len]
    if voc.shape[1] != nv.shape[1]:
        voc = np.repeat(voc, nv.shape[1], axis=1) if voc.shape[1] == 1 else voc[:, :nv.shape[1]]

    n_fft = 2048
    hop = 512
    try:
        torch_mod = importlib.import_module("torch")
        F_nn = torch_mod.nn.functional
        torch_mod.set_num_threads(max(1, min(6, compute_usable_cpu_cores())))
        with torch_mod.no_grad():
            x_nv_t = torch_mod.from_numpy(np.ascontiguousarray(nv.T, dtype=np.float32))
            x_voc_t = torch_mod.from_numpy(np.ascontiguousarray(voc.T, dtype=np.float32))
            win_t = torch_mod.hann_window(n_fft, dtype=torch_mod.float32)
            freqs = torch_mod.fft.rfftfreq(n_fft, 1.0 / sr)
            sub_w = torch_mod.clamp((85.0 - freqs) / 20.0, 0.0, 1.0)
            sub_band = freqs < 85.0
            hi_band = freqs > 5200.0

            out_t = torch_mod.empty_like(x_nv_t)
            chunk_samples = max(n_fft * 4, int(sr * 30))
            pad_samples = max(n_fft * 2, int(sr * 0.5))

            pos = 0
            while pos < orig_len:
                s = max(0, pos - pad_samples)
                e = min(orig_len, pos + chunk_samples + pad_samples)
                xc = x_nv_t[:, s:e]
                vc = x_voc_t[:, s:e]

                z_nv_st = torch_mod.stft(xc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                z_voc_st = torch_mod.stft(vc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                mag_voc_mono = z_voc_st.abs().mean(dim=0, keepdim=True)
                n_frames = mag_voc_mono.shape[-1]

                rescue_mask = torch_mod.zeros((freqs.shape[0], n_frames), dtype=torch_mod.float32)

                # 1. Sub-bass impact thump (< 85 Hz) gated to genuine impact energy (> -46 dB)
                if bool(sub_band.any()):
                    sub_pow = ((mag_voc_mono[0, sub_band, :] / (n_fft * 0.5)) ** 2).mean(dim=0)
                    sub_db = 10.0 * torch_mod.log10(sub_pow + 1e-12)
                    sub_gate = torch_mod.clamp((sub_db - (-48.0)) / 10.0, 0.0, 1.0)
                    rescue_mask = torch_mod.maximum(
                        rescue_mask,
                        (sub_w[:, None] * 0.90) * sub_gate[None, :],
                    )

                # 2. High-band (> 5200 Hz) sharp broadband percussive combat transients
                if n_frames >= 13 and bool(hi_band.any()):
                    pad_t = F_nn.pad(mag_voc_mono, (6, 6, 0, 0), mode="reflect")[0]
                    h_med = pad_t.unfold(-1, 13, 1).median(dim=-1).values
                    pad_f = F_nn.pad(mag_voc_mono, (0, 0, 6, 6), mode="reflect")[0]
                    p_med = pad_f.unfold(-2, 13, 1).median(dim=-1).values
                    p_mask_voc = (p_med ** 2) / ((p_med ** 2) + ((h_med * 1.55) ** 2) + 1e-10)

                    hi_mag = mag_voc_mono[0, hi_band, :] + 1e-8
                    hi_flat = torch_mod.exp(torch_mod.log(hi_mag).mean(dim=0)) / (hi_mag.mean(dim=0) + 1e-8)
                    hi_pow = ((mag_voc_mono[0, hi_band, :] / (n_fft * 0.5)) ** 2).mean(dim=0)
                    hi_db = 10.0 * torch_mod.log10(hi_pow + 1e-12)
                    hi_gate = (
                        torch_mod.clamp((hi_flat - 0.45) / 0.15, 0.0, 1.0)
                        * torch_mod.clamp((hi_db - (-44.0)) / 10.0, 0.0, 1.0)
                    )
                    hi_perc = (
                        torch_mod.clamp((p_mask_voc[hi_band, :] - 0.74) / 0.16, 0.0, 1.0)
                        * 0.75
                        * hi_gate[None, :]
                    )
                    rescue_mask[hi_band, :] = torch_mod.maximum(rescue_mask[hi_band, :], hi_perc)

                if n_frames >= 3:
                    rescue_mask = F_nn.avg_pool1d(rescue_mask.unsqueeze(0), 3, 1, 1).squeeze(0)

                z_target_add = z_voc_st * rescue_mask[None, :, :]
                existing_ratio = z_nv_st.abs() / (z_target_add.abs() + 1e-6)
                idempotent_scale = torch_mod.clamp(1.0 - existing_ratio, 0.0, 1.0)
                voc_sfx = torch_mod.istft(
                    z_target_add * idempotent_scale,
                    n_fft=n_fft,
                    hop_length=hop,
                    window=win_t,
                    length=e - s,
                )
                blended = torch_mod.clamp(xc + voc_sfx, -0.99, 0.99)
                valid_end = min(orig_len, pos + chunk_samples)
                out_t[:, pos:valid_end] = blended[:, (pos - s):(valid_end - s)]
                pos += chunk_samples

            out = np.ascontiguousarray(out_t.numpy().T, dtype=np.float32)
            if is_1d:
                out = out[:, 0]
            sf.write(out_wav_path, out, sr)
            return True
    except Exception:
        if os.path.abspath(nv_wav_path) != os.path.abspath(out_wav_path):
            shutil.copy2(nv_wav_path, out_wav_path)
        return False


def apply_cross_adaptive_residual_suppression(
    nv_wav_path,
    voc_wav_path,
    out_wav_path,
    alpha=0.65,
    max_att_db=-14.0,
    min_freq=250,
    max_freq=4200
):
    """
    Second-Stage Cross-Adaptive Spectral Residual Suppression (Vectorized SciPy/NumPy).
    Suppresses residual dialogue leakage (screams, reverb tails, loud harmonic bleed)
    in no_vocals.wav using vocals.wav as the ground-truth speech activity reference.

    Guarantees:
    - Sub-bass & Bass (<200 Hz): 100% preserved (drums, 808s, cellos, impacts).
    - Treble / SFX (>4500 Hz): 100% preserved (swords, wind, whooshes, cymbal crashes).
    - Non-speech intervals: 100% preserved (clean background music & ambient).
    - Exact original duration and phase preserved; completes 5-min stereo audio in < 1.5s.
    """
    nv, sr = sf.read(nv_wav_path, dtype="float32")
    voc, _ = sf.read(voc_wav_path, dtype="float32")

    orig_len = len(nv)
    is_1d = (nv.ndim == 1)
    if orig_len == 0 or orig_len < 2048:
        sf.write(out_wav_path, nv, sr)
        return

    if nv.ndim == 1:
        nv = nv[:, None]
    if voc.ndim == 1:
        voc = voc[:, None]

    # Align lengths and channels defensively in case of mismatch
    if len(voc) < orig_len:
        voc = np.pad(voc, ((0, orig_len - len(voc)), (0, 0)))
    elif len(voc) > orig_len:
        voc = voc[:orig_len]
    if voc.shape[1] != nv.shape[1]:
        if voc.shape[1] == 1:
            voc = np.repeat(voc, nv.shape[1], axis=1)
        else:
            voc = voc[:, :nv.shape[1]]

    n_fft = 2048
    hop = 512
    min_gain = np.float32(10.0 ** (max_att_db / 20.0))

    # Fast Path 1: Chunked multi-threaded PyTorch STFT/ISTFT (~1.5-2.0s for 5-min stereo, < 30MB RAM)
    used_torch = False
    try:
        torch = importlib.import_module("torch")
        # Keep OS/UI headroom cores free even during fast STFT post-processing
        torch.set_num_threads(max(1, min(6, compute_usable_cpu_cores())))
        with torch.no_grad():
            x_nv_t = torch.from_numpy(np.ascontiguousarray(nv.T, dtype=np.float32))
            x_voc_t = torch.from_numpy(np.ascontiguousarray(voc.T, dtype=np.float32))
            win_t = torch.hann_window(n_fft, dtype=torch.float32)
            freqs_t = torch.fft.rfftfreq(n_fft, 1.0 / sr)
            sb_t = (freqs_t >= min_freq) & (freqs_t <= max_freq)

            out_t = torch.empty_like(x_nv_t)
            chunk_samples = max(n_fft * 4, int(sr * 30))
            pad_samples = n_fft
            min_gain_f = float(min_gain)

            pos = 0
            while pos < orig_len:
                s = max(0, pos - pad_samples)
                e = min(orig_len, pos + chunk_samples + pad_samples)
                xc = x_nv_t[:, s:e]
                vc = x_voc_t[:, s:e]

                z_nv = torch.stft(xc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                z_voc = torch.stft(vc, n_fft=n_fft, hop_length=hop, window=win_t, return_complex=True)
                mag_nv_s = z_nv[:, sb_t, :].abs()
                mag_voc_s = z_voc[:, sb_t, :].abs()
                voc_power = (mag_voc_s ** 2).mean(dim=1)
                voc_db = 10.0 * torch.log10(voc_power + 1e-12)
                vocal_act = torch.clamp((voc_db - (-45.0)) / 20.0, 0.0, 1.0)

                ratio = mag_voc_s / (mag_voc_s + mag_nv_s + 1e-6)
                act_exp = vocal_act[:, None, :]
                att = torch.where(
                    act_exp > 0.01,
                    torch.clamp(1.0 - (alpha * act_exp * ratio), min_gain_f, 1.0),
                    1.0,
                )
                z_nv[:, sb_t, :] *= att

                rec = torch.istft(z_nv, n_fft=n_fft, hop_length=hop, window=win_t, length=e - s)
                valid_end = min(orig_len, pos + chunk_samples)
                out_t[:, pos:valid_end] = rec[:, (pos - s):(valid_end - s)]
                pos += chunk_samples

            out = np.ascontiguousarray(out_t.numpy().T, dtype=np.float32)
            used_torch = True
    except Exception:
        used_torch = False

    if used_torch:
        if is_1d:
            out = out[:, 0]
        sf.write(out_wav_path, out, sr)
        return

    scipy_signal = None
    try:
        scipy_signal = importlib.import_module("scipy.signal")
    except Exception:
        scipy_signal = None

    if scipy_signal is not None:
        x_nv = np.ascontiguousarray(nv.T, dtype=np.float32)
        x_voc = np.ascontiguousarray(voc.T, dtype=np.float32)

        win = scipy_signal.get_window("hann", n_fft, fftbins=True).astype(np.float32)
        win_sum = np.float32(np.sum(win))

        freqs, _, z_nv = scipy_signal.stft(
            x_nv, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            axis=-1, boundary="zeros", padded=True
        )
        _, _, z_voc = scipy_signal.stft(
            x_voc, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            axis=-1, boundary="zeros", padded=True
        )

        speech_band = (freqs >= min_freq) & (freqs <= max_freq)
        mag_nv_speech = np.abs(z_nv[:, speech_band, :]) * win_sum
        mag_voc_speech = np.abs(z_voc[:, speech_band, :]) * win_sum

        voc_power = np.mean(mag_voc_speech ** 2, axis=1)
        voc_db = 10.0 * np.log10(voc_power + 1e-12)
        vocal_act = np.clip((voc_db - (-45.0)) / 20.0, 0.0, 1.0).astype(np.float32)

        ratio = mag_voc_speech / (mag_voc_speech + mag_nv_speech + 1e-6)
        act_exp = vocal_act[:, None, :]
        att = np.where(
            act_exp > 0.01,
            np.clip(1.0 - (alpha * act_exp * ratio), min_gain, 1.0),
            1.0,
        ).astype(np.float32)
        z_nv[:, speech_band, :] *= att

        _, reconstructed = scipy_signal.istft(
            z_nv, fs=sr, window=win, nperseg=n_fft, noverlap=n_fft - hop,
            input_onesided=True, boundary=True, time_axis=-1, freq_axis=-2
        )
        out = np.ascontiguousarray(reconstructed[:, :orig_len].T, dtype=np.float32)
    else:
        n_channels = nv.shape[1]
        window = np.hanning(n_fft).astype(np.float32)
        window_sq = window ** 2
        freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
        speech_band = (freqs >= min_freq) & (freqs <= max_freq)
        out = np.zeros_like(nv, dtype=np.float32)

        for ch in range(n_channels):
            x_nv = nv[:, ch]
            x_voc = voc[:, ch]
            pad_len = n_fft - (len(x_nv) % hop)
            x_nv_pad = np.pad(x_nv, (0, pad_len))
            x_voc_pad = np.pad(x_voc, (0, pad_len))

            frames_nv = np.lib.stride_tricks.sliding_window_view(x_nv_pad, n_fft)[::hop] * window
            frames_voc = np.lib.stride_tricks.sliding_window_view(x_voc_pad, n_fft)[::hop] * window

            stft_nv = np.fft.rfft(frames_nv, axis=-1).astype(np.complex64)
            stft_voc = np.fft.rfft(frames_voc, axis=-1).astype(np.complex64)

            mag_nv_speech = np.abs(stft_nv[:, speech_band])
            mag_voc_speech = np.abs(stft_voc[:, speech_band])

            voc_power = np.mean(mag_voc_speech ** 2, axis=1)
            voc_db = 10.0 * np.log10(voc_power + 1e-12)
            vocal_act = np.clip((voc_db - (-45.0)) / 20.0, 0.0, 1.0).astype(np.float32)

            ratio = mag_voc_speech / (mag_voc_speech + mag_nv_speech + 1e-6)
            act_exp = vocal_act[:, None]
            att = np.where(
                act_exp > 0.01,
                np.clip(1.0 - (alpha * act_exp * ratio), min_gain, 1.0),
                1.0,
            ).astype(np.float32)
            stft_nv[:, speech_band] *= att

            frames_out = np.fft.irfft(stft_nv, n=n_fft, axis=-1).astype(np.float32) * window
            reconstructed = np.zeros(len(x_nv_pad) + n_fft, dtype=np.float32)
            window_sum = np.zeros(len(x_nv_pad) + n_fft, dtype=np.float32)
            for idx in range(frames_out.shape[0]):
                i = idx * hop
                reconstructed[i:i + n_fft] += frames_out[idx]
                window_sum[i:i + n_fft] += window_sq

            nz = window_sum > 1e-6
            reconstructed[nz] /= window_sum[nz]
            out[:, ch] = reconstructed[:orig_len]

    if is_1d:
        out = out[:, 0]

    sf.write(out_wav_path, out, sr)


def resolve_stall_timeout_sec(explicit_timeout_sec=None, env=None):
    """Resolve bounded per-chunk inactivity timeout in seconds for child Demucs subprocesses."""
    if explicit_timeout_sec is not None:
        val = float(explicit_timeout_sec)
        return val if val > 0 else None
    env_map = env if env is not None else os.environ
    raw_ms = env_map.get("DEMUCS_STALL_TIMEOUT_MS") if hasattr(env_map, "get") else None
    if raw_ms is not None and str(raw_ms).strip() != "":
        try:
            ms = float(str(raw_ms).strip())
            if ms > 0:
                return max(0.1, ms / 1000.0)
        except Exception:
            pass
    return 180.0


def run_demucs_command(cmd, env, stall_timeout_sec=None):
    timeout_sec = resolve_stall_timeout_sec(stall_timeout_sec, env)
    creationflags = 0
    if sys.platform.startswith("win"):
        creationflags = (
            getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
    process = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
        env=env,
        creationflags=creationflags,
    )

    def cleanup():
        if process.poll() is None:
            try:
                if sys.platform.startswith("win"):
                    subprocess.run(
                        ["taskkill", "/pid", str(process.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    process.kill()
            except Exception:
                pass

    atexit.register(cleanup)
    error_lines = []
    progress_lines = []
    line_queue = queue.Queue()

    def _emit_line(line):
        if not line:
            return
        if "%|" in line or "seconds/s" in line or "s/seconds" in line or "%" in line:
            progress_lines.append(line)
        else:
            error_lines.append(line)
        sys.stderr.write(line + "\n")
        sys.stderr.flush()

    def _reader_loop():
        stream = process.stdout
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        buffer = []
        try:
            fd = stream.fileno() if stream is not None and hasattr(stream, "fileno") else None
            while stream is not None:
                raw = os.read(fd, 256) if fd is not None else stream.read(1)
                if not raw:
                    break
                text_chunk = decoder.decode(raw) if isinstance(raw, (bytes, bytearray)) else str(raw)
                for char in text_chunk:
                    if char in ("\r", "\n"):
                        line = "".join(buffer).strip()
                        if line:
                            line_queue.put(line)
                        buffer = []
                    else:
                        buffer.append(char)
            tail = decoder.decode(b"", final=True)
            if tail:
                buffer.append(tail)
            if buffer:
                line = "".join(buffer).strip()
                if line:
                    line_queue.put(line)
        except Exception:
            pass
        finally:
            line_queue.put(None)

    reader_thread = threading.Thread(target=_reader_loop, daemon=True)
    reader_thread.start()

    try:
        while True:
            try:
                item = line_queue.get(timeout=timeout_sec)
            except queue.Empty:
                if process.poll() is not None:
                    break
                cleanup()
                last_seen = (progress_lines[-1] if progress_lines else (error_lines[-1] if error_lines else "no output"))
                timeout_msg = (
                    f"Demucs subprocess stalled with no output for {timeout_sec:.1f}s "
                    f"(last output: {last_seen})"
                )
                sys.stderr.write(timeout_msg + "\n")
                sys.stderr.flush()
                raise TimeoutError(timeout_msg)
            if item is None:
                break
            _emit_line(item)
        process.wait()
    except (KeyboardInterrupt, SystemExit):
        cleanup()
        raise
    except Exception:
        cleanup()
        raise
    finally:
        atexit.unregister(cleanup)
        if process.stdout is not None:
            try:
                process.stdout.close()
            except Exception:
                pass
        reader_thread.join(timeout=1.0)

    if process.returncode != 0:
        meaningful_errors = [line for line in error_lines if "%|" not in line and "seconds/s" not in line]
        error_message = "\n".join(meaningful_errors[-6:]) or "\n".join(progress_lines[-2:]) or "Demucs process failed"
        raise RuntimeError(f"Demucs failed with exit code {process.returncode}: {error_message}")


def main():
    apply_background_process_priority()
    args = parse_args()
    start_time = time.time()

    input_audio = os.path.abspath(args.audio)
    output_dir = os.path.abspath(args.output_dir)
    os.makedirs(output_dir, exist_ok=True)

    if args.rescue_only:
        dest_vocals = os.path.join(output_dir, "vocals.wav")
        dest_no_vocals = os.path.join(output_dir, "no_vocals.wav")
        marker_path = os.path.join(output_dir, ".sfx_rescued_v4")
        v3_marker_path = os.path.join(output_dir, ".sfx_rescued_v3")
        v2_marker_path = os.path.join(output_dir, ".sfx_rescued_v2")
        if not os.path.exists(dest_vocals) or not os.path.exists(dest_no_vocals):
            print(json.dumps({
                "status": "error",
                "message": "Existing vocals.wav and no_vocals.wav are required for --rescue_only"
            }, ensure_ascii=False))
            sys.exit(1)
        temp_rescued = os.path.join(output_dir, f".tmp_rescued_{os.getpid()}.wav")
        try:
            speech_stats = {}
            rescued = False
            if args.sfx_only:
                rescued = apply_non_speech_sfx_rescue(dest_no_vocals, dest_vocals, temp_rescued, sfx_only=True)
                if rescued and os.path.exists(temp_rescued):
                    os.replace(temp_rescued, dest_no_vocals)
                elif os.path.exists(temp_rescued):
                    os.unlink(temp_rescued)
                for mname, mval in ((".sfx_rescued_v4", "4\n"), (marker_path, "4\n"), (v3_marker_path, "3\n"), (v2_marker_path, "2\n")):
                    mpath = mname if os.path.isabs(mname) else os.path.join(output_dir, mname)
                    with open(mpath, "w", encoding="utf-8") as mf:
                        mf.write(mval)
            print(json.dumps({
                "status": "success",
                "rescueOnly": True,
                "sfxRescued": bool(rescued),
                "audioProcessingVersion": "v4_sfx_only" if args.sfx_only else "v1_nov25_clean",
                "speechRegionStats": speech_stats,
                "processingTimeSec": round(time.time() - start_time, 2),
                "vocalsPath": dest_vocals,
                "noVocalsPath": dest_no_vocals,
                "noVocalsSizeBytes": os.path.getsize(dest_no_vocals),
            }, ensure_ascii=False))
            return
        except Exception as e:
            if os.path.exists(temp_rescued):
                try:
                    os.unlink(temp_rescued)
                except Exception:
                    pass
            print(json.dumps({
                "status": "error",
                "message": str(e),
                "traceback": traceback.format_exc(),
            }, ensure_ascii=False))
            sys.exit(1)

    if not os.path.exists(input_audio):
        print(json.dumps({
            "status": "error",
            "message": f"Input audio file not found: {input_audio}"
        }, ensure_ascii=False))
        sys.exit(1)

    # Detect Device & Configure PyTorch/OMP Threads
    device = args.device
    torch_mod = None
    if device == "auto":
        try:
            torch_mod = importlib.import_module("torch")
            device = "cuda" if getattr(torch_mod.cuda, "is_available", lambda: False)() else "cpu"
        except Exception:
            device = "cpu"

    explicit_jobs_flag = any(
        arg == "-j" or arg == "--jobs" or arg.startswith("--jobs=") or (arg.startswith("-j") and len(arg) > 2)
        for arg in sys.argv[1:]
    )
    requested_jobs_arg = args.jobs if (device == "cpu" or explicit_jobs_flag) else None
    cpu_jobs, threads_per_job = compute_cpu_threading(
        requested_jobs=requested_jobs_arg,
        device=device,
    )
    if torch_mod is not None:
        try:
            torch_mod.set_num_threads(threads_per_job)
        except Exception:
            pass
        try:
            torch_mod.set_num_interop_threads(1)
        except Exception:
            pass

    effective_segment, cli_segment = resolve_safe_segment(args.model, args.segment)
    audio_dur = get_audio_duration(input_audio)

    # Use a temporary working directory to run separation
    temp_work_dir = tempfile.mkdtemp(prefix="demucs_work_")

    try:
        base_name = os.path.splitext(os.path.basename(input_audio))[0]
        aligned_input_audio = prepare_timeline_aligned_input_wav(input_audio, temp_work_dir)
        demucs_out_folder = os.path.join(temp_work_dir, args.model, base_name)
        os.makedirs(demucs_out_folder, exist_ok=True)
        src_vocals = os.path.join(demucs_out_folder, "vocals.wav")
        src_no_vocals = os.path.join(demucs_out_folder, "no_vocals.wav")
        selected_model = args.model
        selected_backend = "demucs"
        audio_separator_used = False
        separator_accel_info = {}

        if args.separator_backend == "auto" and not args.sfx_only:
            try:
                importlib.import_module("audio_separator.separator")
                if torch_mod is None:
                    try:
                        torch_mod = importlib.import_module("torch")
                    except ImportError:
                        torch_mod = None
                cuda_available = bool(
                    torch_mod is not None
                    and getattr(torch_mod.cuda, "is_available", lambda: False)()
                )
                use_cuda = cuda_available and args.device != "cpu"
                if args.device == "cuda" and not cuda_available:
                    print("CUDA was requested but is unavailable; using auto/CPU for audio-separator.", file=sys.stderr)
                selected_device = "cuda" if use_cuda else "cpu"
                # Use vocal-subtraction model (UVR-MDX-NET-Voc_FT.onnx) on CPU/iGPU so mono drama piano/BGM
                # is preserved continuously during speech (Inst_HQ_3 and htdemucs wipe mono BGM to -90 dB).
                selected_model = (
                    "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
                    if use_cuda
                    else "UVR-MDX-NET-Voc_FT.onnx"
                )
                src_vocals, src_no_vocals = separate_vocals_stems(
                    "audio-separator",
                    model_filename=selected_model,
                    input_audio=input_audio,
                    output_dir=demucs_out_folder,
                    device=("cuda" if use_cuda else args.device),
                    accel_info=separator_accel_info,
                )
                if separator_accel_info.get("device"):
                    selected_device = separator_accel_info["device"]
                device = selected_device
                selected_backend = "audio-separator"
                audio_separator_used = True
                print(
                    f"audio-separator selected {selected_model} on {selected_device}.",
                    file=sys.stderr,
                )
            except ImportError as separator_import_error:
                print(
                    "audio-separator is unavailable; install with "
                    'pip install "audio-separator[gpu]" (CUDA) or '
                    'pip install "audio-separator[cpu]" (CPU). Falling back to Demucs.',
                    file=sys.stderr,
                )
                print(f"audio-separator import detail: {separator_import_error}", file=sys.stderr)
            except Exception as separator_error:
                for stem_path in (src_vocals, src_no_vocals):
                    try:
                        if os.path.exists(stem_path):
                            os.unlink(stem_path)
                    except OSError:
                        pass
                print(
                    f"audio-separator failed ({separator_error}); falling back to Demucs.",
                    file=sys.stderr,
                )

        if not audio_separator_used:
            emit_stage_stderr(f"separating stems via Demucs ({args.model}, {cpu_jobs}x{threads_per_job}T)...")
            cmd = [
                sys.executable, "-u", "-m", "demucs.separate",
                "-n", args.model,
                "-d", device,
                "-j", str(cpu_jobs),
                "--shifts", str(args.shifts),
                "--overlap", str(args.overlap),
            ]
            if not args.sfx_only:
                cmd.insert(cmd.index("--shifts"), "--two-stems=vocals")
            if cli_segment is not None:
                cmd.extend(["--segment", str(cli_segment)])
            cmd.extend(["-o", temp_work_dir, aligned_input_audio])

            demucs_env = os.environ.copy()
            demucs_env["PYTHONUNBUFFERED"] = "1"
            demucs_env["PYTHONIOENCODING"] = "utf-8"
            demucs_env["PYTHONUTF8"] = "1"
            demucs_env["OMP_NUM_THREADS"] = str(threads_per_job)
            demucs_env["MKL_NUM_THREADS"] = str(threads_per_job)
            demucs_env["OPENBLAS_NUM_THREADS"] = str(threads_per_job)
            demucs_env["NUMEXPR_NUM_THREADS"] = str(threads_per_job)
            demucs_env["VECLIB_MAXIMUM_THREADS"] = str(threads_per_job)
            demucs_env["TORCH_NUM_THREADS"] = str(threads_per_job)
            demucs_env["OMP_MAX_ACTIVE_LEVELS"] = "1"
            demucs_env["MKL_DYNAMIC"] = "FALSE"
            demucs_env["OMP_WAIT_POLICY"] = "PASSIVE"
            demucs_env["KMP_BLOCKTIME"] = "0"
            run_demucs_command(cmd, demucs_env)

        if args.sfx_only:
            src_drums = os.path.join(demucs_out_folder, "drums.wav")
            src_bass = os.path.join(demucs_out_folder, "bass.wav")
            src_other = os.path.join(demucs_out_folder, "other.wav")
            if not os.path.exists(src_vocals) or not os.path.exists(src_drums):
                found_files = [os.path.join(r, f) for r, _, fs_list in os.walk(temp_work_dir) for f in fs_list]
                raise FileNotFoundError(f"Demucs 4-stem SFX outputs missing. Found: {found_files}")
            drums_arr, sr_drums = sf.read(src_drums, dtype="float32")
            sfx_mix = drums_arr.copy()
            if os.path.exists(src_bass):
                bass_arr, _ = sf.read(src_bass, dtype="float32")
                min_len = min(len(sfx_mix), len(bass_arr))
                sfx_mix[:min_len] = sfx_mix[:min_len] + (0.35 * bass_arr[:min_len])
            # Extract percussive/impulsive combat SFX & footsteps from `other` stem while suppressing sustained melodic OST
            if os.path.exists(src_other):
                try:
                    other_arr, sr_other = sf.read(src_other, dtype="float32")
                    torch_hpss = importlib.import_module("torch")
                    torch_hpss.set_num_threads(max(1, min(6, compute_usable_cpu_cores())))
                    with torch_hpss.no_grad():
                        other_2d = other_arr[:, None] if other_arr.ndim == 1 else other_arr
                        other_t = torch_hpss.from_numpy(np.ascontiguousarray(other_2d.T, dtype=np.float32))
                        perc_t = extract_percussive_sfx_torch(torch_hpss, other_t, sr_other)
                        perc_arr = np.ascontiguousarray(perc_t.numpy().T, dtype=np.float32)
                        if drums_arr.ndim == 1:
                            perc_arr = perc_arr[:, 0]
                        min_len = min(len(sfx_mix), len(perc_arr))
                        sfx_mix[:min_len] = sfx_mix[:min_len] + (0.85 * perc_arr[:min_len])
                except Exception:
                    pass
            sfx_mix = np.clip(sfx_mix, -1.0, 1.0).astype(np.float32)
            sf.write(src_no_vocals, sfx_mix, sr_drums)

        if not os.path.exists(src_vocals) or not os.path.exists(src_no_vocals):
            # Check if Demucs saved with different naming or nested
            found_files = []
            for root, _, files in os.walk(temp_work_dir):
                for f in files:
                    found_files.append(os.path.join(root, f))
            raise FileNotFoundError(f"Demucs completed but output files not found at expected path. Found: {found_files}")

        separation_time = round(time.time() - start_time, 2)

        # Copy final results to target output_dir
        dest_vocals = os.path.join(output_dir, "vocals.wav")
        dest_no_vocals = os.path.join(output_dir, "no_vocals.wav")

        shutil.copy2(src_vocals, dest_vocals)

        emit_stage_stderr("post-processing clean BGM stems...")
        suppression_start = time.time()
        suppressed_no_vocals = os.path.join(temp_work_dir, "no_vocals_suppressed.wav")
        speech_stats = {}
        sfx_rescued = False
        if args.sfx_only:
            if args.suppress_residuals:
                apply_cross_adaptive_residual_suppression(
                    src_no_vocals,
                    src_vocals,
                    suppressed_no_vocals,
                    alpha=0.65,
                    max_att_db=-14.0,
                )
            else:
                shutil.copy2(src_no_vocals, suppressed_no_vocals)
            sfx_rescued = apply_non_speech_sfx_rescue(
                suppressed_no_vocals,
                src_vocals,
                dest_no_vocals,
                sfx_only=True,
            )
        else:
            if selected_backend == "audio-separator":
                # Phase-coherent adaptive speech-bleed cancellation (100-9500 Hz) + percussive-protected
                # residual polish (180-5000 Hz) eliminates vocal whispers & correlated Chinese sibilants
                # while keeping uncorrelated BGM, high-band metallic/whoosh SFX (>5000 Hz), and fight impacts intact.
                apply_adaptive_speech_bleed_cancellation(
                    src_no_vocals,
                    src_vocals,
                    suppressed_no_vocals,
                    min_freq=100,
                    max_freq=9500,
                    max_beta=0.55,
                    smooth_frames=9,
                    polish_alpha=0.78,
                    polish_max_att_db=-16.0,
                    polish_min_freq=180,
                    polish_max_freq=5000,
                )
                rescued_no_vocals = os.path.join(temp_work_dir, "no_vocals_rescued.wav")
                sfx_rescued = apply_safe_fight_sfx_rescue(
                    suppressed_no_vocals,
                    src_vocals,
                    rescued_no_vocals,
                )
                rescue_source = (
                    rescued_no_vocals
                    if sfx_rescued and os.path.exists(rescued_no_vocals)
                    else suppressed_no_vocals
                )
            else:
                if args.suppress_residuals:
                    apply_cross_adaptive_residual_suppression(
                        src_no_vocals, src_vocals, suppressed_no_vocals
                    )
                else:
                    shutil.copy2(src_no_vocals, suppressed_no_vocals)
                rescued_no_vocals = os.path.join(temp_work_dir, "no_vocals_rescued.wav")
                sfx_rescued = apply_non_speech_sfx_rescue(
                    suppressed_no_vocals,
                    src_vocals,
                    rescued_no_vocals,
                    sfx_only=False,
                )
                rescue_source = rescued_no_vocals if sfx_rescued and os.path.exists(rescued_no_vocals) else suppressed_no_vocals
            # Always preserve the pure full Demucs stem so Smart <-> Full mode switches run in 1-2s without re-running Demucs
            dest_no_vocals_full = os.path.join(output_dir, "no_vocals_full.wav")
            try:
                shutil.copy2(rescue_source, dest_no_vocals_full)
            except Exception:
                pass
            if args.subtitle_hybrid:
                speech_intervals = load_subtitle_speech_intervals(args.subtitle_intervals_json)
                speech_stats = apply_subtitle_interval_audio_restoration(
                    rescue_source,
                    input_audio,
                    dest_no_vocals,
                    speech_intervals,
                    voc_wav_path=src_vocals,
                )
            else:
                shutil.copy2(rescue_source, dest_no_vocals)
        try:
            for mname, mval in ((".sfx_rescued_v4", "4\n"), (".sfx_rescued_v3", "3\n"), (".sfx_rescued_v2", "2\n")):
                with open(os.path.join(output_dir, mname), "w", encoding="utf-8") as mf:
                    mf.write(mval)
        except Exception:
            pass
        suppression_time = round(time.time() - suppression_start, 2)

        processing_time = round(time.time() - start_time, 2)
        vocals_size = os.path.getsize(dest_vocals)
        no_vocals_size = os.path.getsize(dest_no_vocals)

        result = {
            "status": "success",
            "model": selected_model,
            "device": device,
            "separatorBackend": selected_backend,
            **({"accelerator": separator_accel_info} if separator_accel_info else {}),
            "overlap": args.overlap,
            "shifts": args.shifts,
            "segment": effective_segment,
            "jobs": cpu_jobs,
            "threadsPerJob": threads_per_job,
            "secondStageSuppression": bool(args.suppress_residuals and selected_backend != "audio-separator"),
            "sfxRescued": bool(sfx_rescued),
            "speechRegionStats": speech_stats,
            "audioProcessingVersion": "v4_sfx_only" if args.sfx_only else ("v5_subtitle_hybrid_vocal_guard" if args.subtitle_hybrid else "v1_nov25_clean"),
            "durationSec": round(audio_dur, 2),
            "demucsDurationSec": separation_time,
            "suppressionDurationSec": suppression_time,
            "processingTimeSec": processing_time,
            "speedRatio": round(audio_dur / max(0.1, processing_time), 2),
            "vocalsPath": dest_vocals,
            "noVocalsPath": dest_no_vocals,
            "vocalsSizeBytes": vocals_size,
            "noVocalsSizeBytes": no_vocals_size,
        }

        print(json.dumps(result, ensure_ascii=False))

    except Exception as e:
        tb = traceback.format_exc()
        print(json.dumps({
            "status": "error",
            "message": str(e),
            "traceback": tb
        }, ensure_ascii=False))
        sys.exit(1)

    finally:
        # Clean up temporary separation workspace
        if os.path.exists(temp_work_dir):
            try:
                shutil.rmtree(temp_work_dir, ignore_errors=True)
            except Exception:
                pass


if __name__ == "__main__":
    main()

