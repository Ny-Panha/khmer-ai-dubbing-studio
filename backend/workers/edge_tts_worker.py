#!/usr/bin/env python3
"""
Persistent asyncio Microsoft Edge TTS worker for DragonDub AI Studio.
Eliminates per-segment Python cold-start overhead (~2s/clip) by keeping
edge_tts + aiohttp imported in memory and serving concurrent synthesis
requests over newline-delimited JSON stdin/stdout.
"""
import asyncio
import json
import os
import sys
import traceback

try:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

try:
    import edge_tts
except Exception as exc:
    try:
        sys.stdout.write(json.dumps({"ready": False, "error": f"edge_tts import failed: {exc}"}) + "\n")
        sys.stdout.flush()
    except OSError:
        pass
    sys.exit(2)


_stdout_broken = False


def write_line(payload: dict) -> bool:
    global _stdout_broken
    if _stdout_broken:
        return False
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return True
    except (BrokenPipeError, OSError, ValueError):
        _stdout_broken = True
        return False


async def _synthesize_to_bytes(
    *,
    text: str,
    voice: str,
    rate: str,
    pitch: str,
    connect_timeout: int,
    receive_timeout: int,
) -> bytearray:
    # Buffer audio bytes in memory first and write to disk ONLY after audio is received.
    # Avoids leaving locked 0-byte temp files on Windows when a timeout or 1006 drop happens.
    # Do NOT reuse a shared aiohttp.TCPConnector across calls — Bing Speech WebSocket rejects
    # reused keep-alive sockets with close code 1006 (ConnectionClosedBeforeAudio).
    # max_retries=0 prevents hidden multi-second retry sleeps inside Python from burning the
    # Node per-attempt deadline; Node's retry loop handles fast retries & Khmer punctuation.
    comm = edge_tts.Communicate(
        text=text,
        voice=voice,
        rate=rate,
        pitch=pitch,
        connect_timeout=connect_timeout,
        receive_timeout=receive_timeout,
        max_retries=0,
    )
    audio_buf = bytearray()
    async for message in comm.stream():
        if message.get("type") == "audio":
            chunk = message.get("data")
            if chunk:
                audio_buf.extend(chunk)
    if not audio_buf:
        raise edge_tts.exceptions.NoAudioReceived("No audio was received")
    return audio_buf


async def handle_request(req: dict) -> None:
    req_id = req.get("id")
    text = str(req.get("text") or "")
    voice = str(req.get("voiceId") or "km-KH-PisethNeural")
    rate = str(req.get("rate") or "+0%")
    pitch = str(req.get("pitch") or "+0Hz")
    output_path = str(req.get("outputPath") or "")
    timeout_sec = max(2.0, min(30.0, float(req.get("timeoutMs") or 10000) / 1000.0))
    connect_timeout = max(3, min(6, int(timeout_sec)))
    receive_timeout = max(4, min(10, int(timeout_sec)))

    if not output_path:
        write_line({"id": req_id, "ok": False, "error": "Missing outputPath"})
        return

    try:
        audio_buf = await asyncio.wait_for(
            _synthesize_to_bytes(
                text=text,
                voice=voice,
                rate=rate,
                pitch=pitch,
                connect_timeout=connect_timeout,
                receive_timeout=receive_timeout,
            ),
            timeout=timeout_sec,
        )
        out_dir = os.path.dirname(output_path)
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
        with open(output_path, "wb") as fh:
            fh.write(audio_buf)
        write_line({"id": req_id, "ok": True, "outputPath": output_path})
    except asyncio.TimeoutError:
        write_line({
            "id": req_id,
            "ok": False,
            "code": "TTS_TIMEOUT",
            "status": 504,
            "error": "Python Edge TTS timed out",
        })
    except asyncio.CancelledError:
        write_line({
            "id": req_id,
            "ok": False,
            "code": "TTS_CANCELLED",
            "error": "Python Edge TTS request cancelled",
        })
        raise
    except Exception as exc:
        err_name = type(exc).__name__
        err_msg = f"{err_name}: {exc}"
        lower = err_msg.lower()
        is_empty = (
            "connectionclosedbeforeaudio" in lower
            or "close code 1006" in lower
            or "incompleteaudio" in lower
            or "noaudioreceived" in lower
            or "no audio was received" in lower
        )
        is_timeout = (
            "timeout" in lower
            or "timed out" in lower
            or "servertimeouterror" in lower
        )
        is_429 = ("429" in lower or "too many requests" in lower) or (not is_empty and "rate limit" in lower)
        payload = {
            "id": req_id,
            "ok": False,
            "error": (
                "Python Edge TTS returned 429"
                if is_429
                else (
                    "Python Edge TTS timed out"
                    if is_timeout
                    else (
                        "Python Edge TTS connection closed before audio (1006)"
                        if is_empty
                        else f"Python Edge TTS failed: {err_msg[:300]}"
                    )
                )
            ),
        }
        if is_429:
            payload["status"] = 429
        if is_timeout:
            payload["code"] = "TTS_TIMEOUT"
            payload["status"] = 504
        elif is_empty:
            payload["code"] = "TTS_EMPTY_STREAM"
        write_line(payload)


async def stdin_loop() -> None:
    loop = asyncio.get_running_loop()
    tasks: set[asyncio.Task] = set()
    tasks_by_id: dict[str, asyncio.Task] = {}

    def _read_line() -> str:
        try:
            return sys.stdin.readline()
        except (OSError, ValueError):
            return ""

    if not write_line({"ready": True}):
        return

    try:
        while not _stdout_broken:
            line = await loop.run_in_executor(None, _read_line)
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except Exception as exc:
                write_line({"id": None, "ok": False, "error": f"Invalid JSON request: {exc}"})
                continue
            if req.get("cmd") == "shutdown":
                break
            if req.get("cmd") == "cancel":
                task = tasks_by_id.get(str(req.get("id")))
                if task and not task.done():
                    task.cancel()
                continue
            t = asyncio.create_task(handle_request(req))
            tasks.add(t)
            req_id = req.get("id")
            if req_id is not None:
                tasks_by_id[str(req_id)] = t

            def cleanup_task(task: asyncio.Task, task_id: str = str(req_id) if req_id is not None else "") -> None:
                tasks.discard(task)
                if task_id and tasks_by_id.get(task_id) is task:
                    tasks_by_id.pop(task_id, None)

            t.add_done_callback(cleanup_task)
    finally:
        for t in list(tasks):
            if not t.done():
                t.cancel()
        if tasks:
            try:
                await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=2.0)
            except asyncio.TimeoutError:
                pass


if __name__ == "__main__":
    try:
        asyncio.run(stdin_loop())
    except KeyboardInterrupt:
        pass
    except Exception:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
