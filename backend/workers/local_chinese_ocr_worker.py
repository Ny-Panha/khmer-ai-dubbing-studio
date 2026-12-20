#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DragonDub AI - Local Chinese OCR Worker
High-speed local Chinese text recognition powered by RapidOCR (ONNXRuntime).
Extracts burned-in Chinese dialogue subtitles locally with sub-second latency per frame.
Supports persistent streaming mode (single model init) and legacy one-shot CLI.
Zero cloud API dependency, CPU & GPU compatible, Windows safe.
"""

import sys
import os
import argparse
import json
import time
import re
import traceback

# Force UTF-8 encoding on Windows to prevent console character corruption
if sys.platform.startswith("win"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass


def clean_chinese_text(text: str) -> str:
    """Strip decorative symbols, brackets, and watermark noise from raw Chinese OCR text."""
    if not text:
        return ""
    cleaned = str(text).strip()
    # Strip music notes ♪ ♫
    cleaned = re.sub(r"[♪♫♬♩]+", "", cleaned)
    # Strip episode badges like 《第一集》
    cleaned = re.sub(r"^《第[0-9一二三四五六七八九十百千万]+[集话章]》$", "", cleaned)
    # Strip decorative outer brackets 【...】
    cleaned = re.sub(r"^[【〖『\[]([^】〗』\]]+)[】〗』\]]$", r"\1", cleaned)
    # Strip trailing/leading HUD bullet/dash artifacts (e.g. "魔都空旷街区·")
    cleaned = re.sub(r"^[·•・\-—\s]+|[·•・\-—\s]+$", "", cleaned)
    cleaned = cleaned.strip()
    return cleaned


def parse_args():
    parser = argparse.ArgumentParser(description="DragonDub Local Chinese OCR Worker")
    parser.add_argument("--check", action="store_true", help="Check RapidOCR availability and exit")
    parser.add_argument("--persistent", action="store_true", help="Run in persistent JSON-lines streaming mode over stdin/stdout")
    parser.add_argument("--input_json", default="", help="Path to input JSON file containing frames to process")
    parser.add_argument("--output_json", default="", help="Path to write output JSON results")
    parser.add_argument("--det_limit_side_len", type=int, default=320, help="Max detection side length (default 320 for accuracy & speed balance)")
    parser.add_argument("--roi_ymin", type=float, default=0.80, help="Normalized Y min for bottom subtitle safe zone")
    parser.add_argument("--roi_ymax", type=float, default=0.97, help="Normalized Y max for bottom subtitle safe zone")
    parser.add_argument("--roi_xmin", type=float, default=0.12, help="Normalized X min for bottom-center subtitle safe zone")
    parser.add_argument("--roi_xmax", type=float, default=0.88, help="Normalized X max for bottom-center subtitle safe zone")
    parser.add_argument("--intra_op_num_threads", type=int, default=2, help="ONNXRuntime intra_op_num_threads (default 2 for optimal CPU performance)")
    return parser.parse_args()


def create_engine(rapidocr, det_limit_side_len, threads=None):
    if threads is None:
        raw_env = os.environ.get("RAPIDOCR_INTRA_OP_THREADS", "2")
        threads = int(raw_env) if raw_env.isdigit() else 2
    if threads < 0 or threads > 8:
        threads = 2
    import cv2
    cv2.setNumThreads(1)
    return rapidocr(det_limit_side_len=det_limit_side_len, intra_op_num_threads=threads, inter_op_num_threads=1)


def peak_rss_mb():
    if sys.platform == "win32":
        try:
            import psutil
            return round(psutil.Process().memory_info().peak_wset / 1048576, 2)
        except (ImportError, AttributeError):
            return None
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(peak / (1048576 if sys.platform == "darwin" else 1024), 2)


def check_engine():
    try:
        from rapidocr_onnxruntime import RapidOCR
        create_engine(RapidOCR, 320, threads=1)
        return {
            "available": True,
            "engine": "rapidocr-onnxruntime",
            "status": "ready"
        }
    except Exception as e:
        return {
            "available": False,
            "engine": "none",
            "error": str(e)
        }


WATERMARK_TEXT_RE = re.compile(
    r"(?:bilibili|抖音|快手|小红书|西瓜视频|小饼漫播|偷了.*的视频|^@[A-Za-z0-9_.-]+$|纯虚构故事|本故事纯属虚构|请勿迷信模仿|未成年人慎看|仅供娱乐|如有雷同|精美动画|后续为有声小说|有声小说|后续.*(?:小说|漫剧|动画)|下集更精彩|未完待续|敬请期待|一键三连|点赞.*收藏|关注.*不迷路|感谢观看|记得.*关注|下集预告|Suno\s*AI|豆包\s*AI|(?:^|[\s|/:：·•])豆包(?:AI|生成|视频|制作|出品|配音)?(?=$|[\s|/:：·•])|(?:^|[\s|/·•])(?:总)?(?:导演|编剧|剪辑|后期|后期制作|分镜|提示词|脚本|出品|出品方|制作|制作方|监制|主题曲|片尾曲|作词|作曲|词|曲)\s*[:：]|(?:剧场|影视|动漫|短剧|解说)(?:号|社|君|台|TV|出品|制作|官方)?$)",
    re.IGNORECASE,
)
STANDALONE_CREDIT_WATERMARK_RE = re.compile(
    r"^(?:(?:总)?(?:导演|编剧|剪辑|后期|后期制作|分镜|提示词|脚本|出品|出品方|制作|制作方|监制|主题曲|片尾曲)(?:[\s·•/|-][^\u3400-\u4dbf\u4e00-\u9fa5。？！?!]*|[\s·•/|-][^\s。？！?!]{1,12})?|[^我你他她它吗呢吧呀啊哦嗯。？！?!]{0,12}(?:剧场|短剧|影视)(?:号|社|君|台|TV|出品|制作|官方)?)$",
    re.IGNORECASE,
)
NON_SUBTITLE_CARD_RE = re.compile(
    r"^(?:全剧终|大结局|本集完|未完待续|下回分解|下集预告|几个月前|数月前|几年前|数年前|一年前|两年前|三年前|半年前|几天前|数日前|三日前|三天前|三天后|几日后|数日后|片刻后|半晌后|半个时辰后|一炷香后|次日|翌日|多年后|数年后|几月后|半年后|数月后|与此同时|另一边)$"
)
CORNER_ID_WATERMARK_RE = re.compile(r"^[\u4e00-\u9fa5A-Za-z_-]{1,8}\d{3,}$")
# Chinese vehicle license plates (e.g. 闽A·52360, 京A88888, 粤B-D12345, or OCR-dropped province A-52360)
LICENSE_PLATE_RE = re.compile(
    r"^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领军海空]?[A-Za-z][·•.\-\s]?[A-Za-z0-9]{4,7}$"
)
PURE_LATIN_ALNUM_PROP_RE = re.compile(r"^[A-Za-z0-9·•.\-_/:+#@!?,;'\u2019\"\s]+$")
JAPANESE_KANA_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff]")


def is_corner_watermark_item(it: dict) -> bool:
    """Reject platform watermarks, end/time cards, license plates, Japanese kana lines, pure-numeric/Latin props, and extreme-corner artifacts."""
    txt = it.get("text", "")
    if not txt:
        return True
    if JAPANESE_KANA_RE.search(txt):
        return True
    if WATERMARK_TEXT_RE.search(txt) or STANDALONE_CREDIT_WATERMARK_RE.match(txt.strip()) or NON_SUBTITLE_CARD_RE.match(txt.strip()):
        return True
    # Reject Chinese car license plates anywhere in the frame (e.g. 闽A·52360, A-52360)
    if LICENSE_PLATE_RE.match(txt.strip()):
        return True
    # Pure numbers/decimal HUD counters (e.g. "587.46") or zero-Hanzi Latin/code props (e.g. "A-52360", "EXIT")
    if re.match(r"^[\d.,:%+\-/\s|]+$", txt):
        return True
    has_hanzi = bool(re.search(r"[\u3400-\u4dbf\u4e00-\u9fa5]", txt))
    if not has_hanzi and PURE_LATIN_ALNUM_PROP_RE.match(txt.strip()):
        return True
    # Reject low-confidence 1-char noise or off-center 1-char non-Hanzi artifacts,
    # while preserving confident single-character Chinese dialogue replies (e.g. 一, 嗯, 谁).
    if len(txt) == 1 and (it.get("conf", 0.0) < 0.80 or (not has_hanzi and not it.get("is_centered"))):
        return True
    in_extreme_x_corner = it["x_min"] >= 0.78 or it["x_max"] <= 0.22
    in_extreme_y_corner = it["y_min"] >= 0.68 or it["y_max"] <= 0.22
    if in_extreme_x_corner and in_extreme_y_corner:
        if CORNER_ID_WATERMARK_RE.match(txt) or re.search(r"[A-Za-z0-9@]", txt):
            return True
    # Mark isolated far-left / far-right non-centered text (shop signs, car plates, side cards)
    # for removal unless a centered horizontal dialogue neighbor shares the same subtitle row.
    if (it["x_max"] <= 0.24 or it["x_min"] >= 0.76) and not it.get("is_centered"):
        it["is_side_fragment_candidate"] = True
    return False


def reconstruct_vertical_columns(items: list) -> str:
    """Reconstruct vertical Chinese card text top-to-bottom per column, columns right-to-left."""
    if not items:
        return ""
    columns = []
    for it in items:
        it_w = max(0.005, it["x_max"] - it["x_min"])
        target_col = None
        for col in columns:
            tol = max(col["avg_w"], it_w) * 0.95
            if abs(it["x_center"] - col["avg_x"]) <= tol:
                target_col = col
                break
        if target_col is None:
            columns.append({"items": [it], "avg_x": it["x_center"], "avg_w": it_w})
        else:
            target_col["items"].append(it)
            n = len(target_col["items"])
            target_col["avg_x"] = sum(x["x_center"] for x in target_col["items"]) / n
            target_col["avg_w"] = sum(max(0.005, x["x_max"] - x["x_min"]) for x in target_col["items"]) / n
    # Traditional vertical Chinese reading order: columns right-to-left, glyphs top-to-bottom
    columns.sort(key=lambda c: -c["avg_x"])
    col_strings = []
    for col in columns:
        col["items"].sort(key=lambda it: it["y_center"])
        col_strings.append("".join(it["text"] for it in col["items"]))
    return " ".join(s for s in col_strings if s).strip()


def _filter_dialogue_ocr_results_with_meta(ocr_res, roi_w: int, roi_h: int):
    """
    Internal bottom-ROI subtitle filter returning (kept_items, only_rejected_noise).
    Drops corner watermarks, time/end cards, vertical fragments, tiny upper-edge props,
    and isolated edge overhangs while preserving valid center & lower-band dialogue.
    """
    if not ocr_res:
        return [], False

    safe_w = max(1.0, float(roi_w or 1))
    safe_h = max(1.0, float(roi_h or 1))

    items = []
    rejected_explicit_noise = False
    has_blurry_hanzi = False

    for box, raw_text, conf in ocr_res:
        cleaned = clean_chinese_text(raw_text)
        if not cleaned:
            continue
        conf_val = float(conf)
        has_hanzi = bool(re.search(r"[\u3400-\u4dbf\u4e00-\u9fa5]", cleaned))
        if conf_val < 0.40:
            if has_hanzi:
                has_blurry_hanzi = True
            continue
        xs = [pt[0] for pt in box] if box else [0.0]
        ys = [pt[1] for pt in box] if box else [0.0]
        x_min = min(xs) / safe_w
        x_max = max(xs) / safe_w
        y_min = min(ys) / safe_h
        y_max = max(ys) / safe_h
        x_center = (x_min + x_max) / 2.0
        y_center = (y_min + y_max) / 2.0
        box_w_px = max(1.0, max(xs) - min(xs))
        box_h_px = max(1.0, max(ys) - min(ys))
        box_h = y_max - y_min
        is_vertical = (box_h_px > box_w_px * 1.45) and (len(cleaned) >= 2)
        spans_center = (x_min <= 0.42 and x_max >= 0.58)
        is_off_center_side = (x_center < 0.22 or x_center > 0.78) and not spans_center
        is_centered = (0.24 <= x_center <= 0.76) or (x_min <= 0.46 and x_max >= 0.54)
        it = {
            "box": box,
            "text": cleaned,
            "conf": conf_val,
            "x_min": x_min,
            "x_max": x_max,
            "y_min": y_min,
            "y_max": y_max,
            "x_center": x_center,
            "y_center": y_center,
            "box_h": box_h,
            "is_vertical": is_vertical,
            "spans_center": spans_center,
            "is_off_center_side": is_off_center_side,
            "is_centered": is_centered,
        }
        if is_corner_watermark_item(it):
            rejected_explicit_noise = True
            continue
        # Bottom-only dialogue OCR: reject vertical text fragments protruding into the bottom ROI
        if it["is_vertical"]:
            rejected_explicit_noise = True
            continue
        # Reject tiny upper-sliver UI/prop fragments even when only 1 item appears in the bottom ROI
        if y_max <= 0.22 and box_h < 0.08 and not re.search(r"[，。！？、…]", cleaned):
            rejected_explicit_noise = True
            continue
        items.append(it)

    # Drop lone side watermarks & edge overhangs even when len(items) == 1:
    # Any item with x_center < 0.22 or x_center > 0.78 that does not span center (0.42..0.58)
    # is rejected unless a centered horizontal neighbor shares the same subtitle row.
    non_fragment_items = []
    for it in items:
        if it.get("is_off_center_side") or it.get("is_side_fragment_candidate"):
            has_same_row_center_neighbor = (
                len(items) >= 2
                and any(
                    other is not it
                    and not other.get("is_off_center_side")
                    and not other.get("is_side_fragment_candidate")
                    and (other.get("is_centered") or (0.22 <= other["x_center"] <= 0.78))
                    and abs(other["y_center"] - it["y_center"]) <= max(0.08, it["box_h"] * 0.65)
                    for other in items
                )
            )
            if not has_same_row_center_neighbor:
                rejected_explicit_noise = True
                continue
        non_fragment_items.append(it)
    items = non_fragment_items

    if len(items) >= 2:
        centered_horiz = [it for it in items if it["is_centered"] and not it["is_vertical"]]
        if centered_horiz:
            max_centered_h = max(it["box_h"] for it in centered_horiz)
            anchor = max(
                centered_horiz,
                key=lambda it: (it["box_h"] >= max_centered_h * 0.75, it["y_center"], it["box_h"]),
            )
            anchor_h = max(1e-6, anchor["box_h"])
            kept = []
            for it in items:
                if it["is_vertical"]:
                    continue
                # Drop smaller overlaid HUD/stat rows sitting behind or around the main dialogue anchor
                height_ratio = it["box_h"] / anchor_h
                if height_ratio < 0.65:
                    continue
                # Preserve off-center horizontal dialogue at same subtitle band, drop side corner stamps
                in_side_corner = (it["x_min"] >= 0.76 or it["x_max"] <= 0.24) and abs(it["y_center"] - anchor["y_center"]) > 0.12
                if in_side_corner:
                    continue
                # Drop upper HUD/badge lines separated vertically above the main subtitle anchor
                # while keeping stacked 2-line centered dialogue subtitles of matching font height
                y_gap = anchor["y_min"] - it["y_max"]
                is_stacked_dialogue = (
                    it["is_centered"]
                    and abs(it["x_center"] - anchor["x_center"]) <= 0.12
                    and y_gap <= 0.10
                    and 0.68 <= height_ratio <= 1.45
                )
                if y_gap > 0.08 and not is_stacked_dialogue:
                    continue
                # Drop pure non-Hanzi prop words (e.g. LISTENING) when main Hanzi dialogue anchor exists
                if re.search(r"[\u4e00-\u9fa5]", anchor["text"]) and not re.search(r"[\u4e00-\u9fa50-9]", it["text"]):
                    continue
                # Drop non-centered wall/side labels not on the same horizontal text row as the centered anchor
                same_horizontal_row = abs(it["y_center"] - anchor["y_center"]) <= anchor_h * 0.45
                if not it["is_centered"] and not same_horizontal_row and abs(it["x_center"] - anchor["x_center"]) > 0.24:
                    continue
                kept.append(it)
            if kept:
                items = kept

    # Sort lines top-to-bottom, then left-to-right
    items.sort(key=lambda it: (round(it["y_min"], 2), it["x_min"]))
    only_rejected_noise = (len(items) == 0) and rejected_explicit_noise and (not has_blurry_hanzi)
    return items, only_rejected_noise


def filter_dialogue_ocr_results(ocr_res, roi_w: int, roi_h: int):
    """
    Filter out corner watermarks, off-center side/corner time-cards (e.g. '几个月前'),
    vertical nameplates, tiny upper HUD overlays, and non-dialogue noise.
    Preserves legitimate off-center dialogue subtitles and stacked 2-line centered subtitles.
    """
    items, _ = _filter_dialogue_ocr_results_with_meta(ocr_res, roi_w, roi_h)
    return items


def read_ocr_result(roi, ocr_res):
    import cv2
    if not ocr_res:
        # Check edge activity to determine empty confidence
        # Clean uniform background = 0.75, high stroke/edge activity = 0.40 (uncertain)
        try:
            gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY) if len(roi.shape) == 3 else roi
            edges = cv2.Canny(gray, 50, 150)
            edge_ratio = float(edges.mean()) / 255.0
            empty_conf = 0.40 if edge_ratio > 0.035 else 0.75
        except Exception:
            empty_conf = 0.50

        return {
            "hasText": False,
            "textZh": "",
            "chineseText": "",
            "confidence": round(empty_conf, 2),
            "isSharp": True,
            "position": "bottom_subtitle",
            "ocrStatus": "empty",
            "bboxes": []
        }

    roi_h, roi_w = roi.shape[:2] if roi is not None and hasattr(roi, "shape") else (1, 1)
    filtered_items, only_rejected_noise = _filter_dialogue_ocr_results_with_meta(ocr_res, roi_w, roi_h)

    valid_lines = [it["text"] for it in filtered_items]
    confidences = [it["conf"] for it in filtered_items]
    bboxes = [it["box"] for it in filtered_items]

    if valid_lines:
        combined_text = "\n".join(valid_lines) if len(valid_lines) > 1 else valid_lines[0]
        avg_conf = sum(confidences) / len(confidences)
        return {
            "hasText": True,
            "textZh": combined_text,
            "chineseText": combined_text,
            "confidence": round(avg_conf, 4),
            "isSharp": avg_conf >= 0.70,
            "position": "bottom_subtitle",
            "ocrStatus": "verified_text",
            "bboxes": bboxes
        }
    else:
        # When all detections were explicitly rejected as watermarks, plates, numbers, or non-subtitle props
        # (and no blurry <0.40 Hanzi was present), mark empty confidently so Vision API isn't wasted.
        empty_conf = 0.76 if only_rejected_noise else 0.50
        return {
            "hasText": False,
            "textZh": "",
            "chineseText": "",
            "confidence": empty_conf,
            "isSharp": True,
            "position": "bottom_subtitle",
            "ocrStatus": "empty",
            "bboxes": []
        }


def is_same_subtitle_roi(roi, prev_roi) -> bool:
    """
    Compare decoded subtitle ROI pixels with codec-jitter tolerance while strictly
    blocking dedup whenever any high-contrast stroke change (>45/255) appears.
    """
    import cv2
    import numpy as np

    if prev_roi is None or roi is None or roi.shape != prev_roi.shape:
        return False
    if np.array_equal(roi, prev_roi):
        return True
    diff = cv2.absdiff(roi, prev_roi)
    if int(np.count_nonzero(diff > 45)) > 0:
        return False
    mean_diff = float(diff.mean())
    changed_ratio = float(np.count_nonzero(diff > 18)) / float(diff.size)
    return mean_diff <= 2.2 and changed_ratio <= 0.004


def process_frames_batch(frames, engine, args, roi_ymin, roi_ymax, roi_xmin, roi_xmax, batch_id=""):
    """
    Processes a slice of candidate frames using the already-initialized engine.
    Applies verified subtitle-region deduplication before calling RapidOCR.
    """
    import cv2
    import numpy as np

    decode_sec = 0.0
    inference_sec = 0.0
    results = []
    actual_ocr_count = 0
    deduped_count = 0
    total_frames = len(frames)

    prev_roi = None
    prev_res = None
    prev_cue_idx = None
    prev_ts = None

    for idx, item in enumerate(frames):
        file_path = item.get("filePath", "")
        timestamp_sec = float(item.get("timestampSec", 0.0))
        item_id = item.get("id", str(idx + 1))
        cue_idx = item.get("cueIndex")
        is_short = bool(item.get("isShortCue", False))
        is_scene_cut = bool(item.get("sceneCut", False))

        if is_short or is_scene_cut or cue_idx != prev_cue_idx:
            prev_roi = None

        if not file_path or not os.path.exists(file_path):
            prev_roi = None
            results.append({
                "id": item_id,
                "timestampSec": timestamp_sec,
                "hasText": False,
                "textZh": "",
                "chineseText": "",
                "confidence": 0.0,
                "isSharp": False,
                "position": "bottom_subtitle",
                "ocrStatus": "failed",
                "error": f"Frame file not found: {file_path}",
                "bboxes": []
            })
            continue

        try:
            decode_start = time.perf_counter()
            img = cv2.imread(file_path)
            decode_sec += time.perf_counter() - decode_start
            if img is None:
                prev_roi = None
                results.append({
                    "id": item_id,
                    "timestampSec": timestamp_sec,
                    "hasText": False,
                    "textZh": "",
                    "chineseText": "",
                    "confidence": 0.0,
                    "isSharp": False,
                    "position": "bottom_subtitle",
                    "ocrStatus": "failed",
                    "error": f"Failed to decode image: {file_path}",
                    "bboxes": []
                })
                continue

            h, w = img.shape[:2]
            y_min = int(h * max(0.0, min(1.0, roi_ymin)))
            y_max = int(h * max(0.0, min(1.0, roi_ymax)))
            x_min = int(w * max(0.0, min(1.0, roi_xmin)))
            x_max = int(w * max(0.0, min(1.0, roi_xmax)))

            if y_max <= y_min or x_max <= x_min:
                roi = img
            else:
                roi = img[y_min:y_max, x_min:x_max]

            # An edit outside the previous text box can add a second line.
            # Compare decoded ROI pixels with strict stroke-change guard.
            is_deduped = (
                type(cue_idx) is int and cue_idx > 0 and cue_idx == prev_cue_idx
                and prev_roi is not None and prev_res["hasText"]
                and is_same_subtitle_roi(roi, prev_roi)
            )

            if is_deduped:
                deduped_count += 1
                results.append({
                    "id": item_id,
                    "timestampSec": timestamp_sec,
                    "hasText": prev_res["hasText"],
                    "textZh": prev_res["textZh"],
                    "chineseText": prev_res["chineseText"],
                    "confidence": prev_res["confidence"],
                    "isSharp": prev_res["isSharp"],
                    "position": "bottom_subtitle",
                    "ocrStatus": prev_res["ocrStatus"],
                    "bboxes": prev_res.get("bboxes", []),
                    "isDeduped": True,
                    "sourceTimestampSec": prev_ts,
                })
            else:
                actual_ocr_count += 1
                infer_start = time.perf_counter()
                try:
                    ocr_res, _ = engine(roi, use_det=True, use_cls=False, use_rec=True)
                finally:
                    inference_sec += time.perf_counter() - infer_start
                ocr_out = read_ocr_result(roi, ocr_res)
                # Bottom-only dialogue OCR: never fall back to top-center or full-frame vertical/side cards
                # when the bottom subtitle ROI is empty.
                ocr_out_clean = {
                    "id": item_id,
                    "timestampSec": timestamp_sec,
                    "hasText": ocr_out["hasText"],
                    "textZh": ocr_out["textZh"],
                    "chineseText": ocr_out["chineseText"],
                    "confidence": ocr_out["confidence"],
                    "isSharp": ocr_out["isSharp"],
                    "position": ocr_out.get("position", "bottom_subtitle"),
                    "orientation": ocr_out.get("orientation", "horizontal"),
                    "textRegion": ocr_out.get("textRegion", "center_bottom"),
                    "ocrStatus": ocr_out["ocrStatus"],
                    "bboxes": ocr_out.get("bboxes", []),
                    "isDeduped": False,
                }
                results.append(ocr_out_clean)
                prev_roi = None if is_short or is_scene_cut else roi
                prev_res = ocr_out_clean
                prev_cue_idx = cue_idx
                prev_ts = timestamp_sec

        except Exception as err:
            prev_roi = None
            results.append({
                "id": item_id,
                "timestampSec": timestamp_sec,
                "hasText": False,
                "textZh": "",
                "chineseText": "",
                "confidence": 0.0,
                "isSharp": False,
                "position": "bottom_subtitle",
                "ocrStatus": "failed",
                "error": str(err),
                "bboxes": []
            })

        # Emit progress update to stdout as JSON line
        if (idx + 1) % 10 == 0 or (idx + 1) == total_frames:
            progress_msg = {
                "type": "progress",
                "batchId": batch_id,
                "completed": idx + 1,
                "total": total_frames,
                "percent": round(((idx + 1) / max(1, total_frames)) * 100, 1),
            }
            sys.stdout.write(json.dumps(progress_msg) + "\n")
            sys.stdout.flush()

    return results, {
        "actualOcrFrames": actual_ocr_count,
        "dedupedFrames": deduped_count,
        "inferenceMs": round(inference_sec * 1000, 3),
        "imageDecodeMs": round(decode_sec * 1000, 3),
        "workerPeakRssMb": peak_rss_mb(),
    }


def run_persistent_worker(args):
    """
    Persistent JSON-lines streaming mode.
    Initializes RapidOCR engine once during startup and processes requests via stdin.
    """
    from rapidocr_onnxruntime import RapidOCR

    t_init_start = time.perf_counter()
    engine = create_engine(RapidOCR, args.det_limit_side_len, threads=getattr(args, 'intra_op_num_threads', 2))
    init_ms = round((time.perf_counter() - t_init_start) * 1000)

    # Emit ready handshake
    ready_msg = {
        "type": "ready",
        "engine": "rapidocr-onnxruntime",
        "initMs": init_ms,
        "workerCpuMs": round(time.process_time() * 1000, 2),
        "pid": os.getpid()
    }
    sys.stdout.write(json.dumps(ready_msg) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip().lstrip('\ufeff')
        if not line:
            continue

        try:
            req = json.loads(line)
        except Exception as e:
            sys.stderr.write(f"Failed to parse stdin JSON: {e}\n")
            continue

        cmd = req.get("cmd")
        if cmd == "ping":
            sys.stdout.write(json.dumps({"type": "pong"}) + "\n")
            sys.stdout.flush()

        elif cmd == "process_batch":
            batch_id = req.get("batchId", "")
            frames = req.get("frames", [])
            roi_ymin = float(req.get("roiYMin", args.roi_ymin))
            roi_ymax = float(req.get("roiYMax", args.roi_ymax))
            roi_xmin = float(req.get("roiXMin", args.roi_xmin))
            roi_xmax = float(req.get("roiXMax", args.roi_xmax))

            t_batch_start = time.perf_counter()
            cpu_start = time.process_time()
            batch_results, metrics = process_frames_batch(
                frames, engine, args, roi_ymin, roi_ymax, roi_xmin, roi_xmax, batch_id=batch_id
            )
            wall_ms = round((time.perf_counter() - t_batch_start) * 1000)

            res_msg = {
                "type": "batch_result",
                "batchId": batch_id,
                "success": True,
                "results": batch_results,
                "totalFrames": len(frames),
                **metrics,
                "workerCpuMs": round((time.process_time() - cpu_start) * 1000, 2),
                "wallTimeMs": wall_ms
            }
            sys.stdout.write(json.dumps(res_msg) + "\n")
            sys.stdout.flush()

        elif cmd in ("stop", "exit"):
            sys.stdout.write(json.dumps({"type": "stopped"}) + "\n")
            sys.stdout.flush()
            break


def run_legacy_ocr(args):
    """Legacy one-shot batch CLI mode for backward compatibility."""
    if not args.input_json or not os.path.exists(args.input_json):
        sys.stderr.write(f"Input JSON file not found: {args.input_json}\n")
        sys.exit(1)

    with open(args.input_json, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    frames = manifest.get("frames", [])
    if not isinstance(frames, list):
        sys.stderr.write("Invalid input JSON: frames must be an array\n")
        sys.exit(1)

    from rapidocr_onnxruntime import RapidOCR

    t_init_start = time.perf_counter()
    engine = create_engine(RapidOCR, args.det_limit_side_len, threads=getattr(args, 'intra_op_num_threads', 2))
    init_ms = round((time.perf_counter() - t_init_start) * 1000)

    start_time = time.time()
    results, metrics = process_frames_batch(
        frames, engine, args, args.roi_ymin, args.roi_ymax, args.roi_xmin, args.roi_xmax
    )
    total_wall_ms = round((time.time() - start_time) * 1000)

    output_data = {
        "success": True,
        "engine": "rapidocr-onnxruntime",
        "initMs": init_ms,
        "totalFrames": len(frames),
        **metrics,
        "workerCpuMs": round(time.process_time() * 1000, 2),
        "totalWallMs": total_wall_ms,
        "results": results
    }

    if args.output_json:
        out_dir = os.path.dirname(os.path.abspath(args.output_json))
        if not os.path.exists(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(args.output_json, "w", encoding="utf-8") as f:
            json.dump(output_data, f, ensure_ascii=False, indent=2)

    # Also emit completion JSON to stdout
    sys.stdout.write(json.dumps({
        "type": "complete",
        "totalFrames": len(frames),
        "actualOcrFrames": metrics["actualOcrFrames"],
        "dedupedFrames": metrics["dedupedFrames"],
        "wallTimeMs": total_wall_ms
    }) + "\n")
    sys.stdout.flush()


def main():
    args = parse_args()
    if args.check:
        res = check_engine()
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()
        sys.exit(0 if res.get("available") else 1)

    if args.persistent:
        run_persistent_worker(args)
    else:
        run_legacy_ocr(args)


if __name__ == "__main__":
    main()
