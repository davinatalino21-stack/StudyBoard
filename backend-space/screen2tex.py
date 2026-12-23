from __future__ import annotations

import hashlib
import io
import json
import math
import re
import threading
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

MODEL_ID = "wei2hu0/screen2tex-student-104m"
MODEL_REVISION = "3319cbf24023f005d076999c6cc39e9e6ab71a3a"
MODEL_FILES = {
    "encoder.int8.onnx": "171d2c05206d54c70c47294932f1c15b8adfaa053d176f4f2701a43e1805dfe2",
    "decoder_mtp.int8.onnx": "fc5e230ece387f1dda77318e16976d162addfdedb7c985b67a4dbe07b23e501b",
    "student_onnx.json": "138d67e557027c51d80541426202a3dae586f767a05ccbbff09186286c8c78dc",
    "vocab.json": "73dc7da16695f2f4d959ef5cb7e684946af61af6f3c65613e191144775d77cbe",
}

_model_lock = threading.Lock()
_inference_lock = threading.Lock()
_model = None


def _border_median(array: np.ndarray) -> int:
    border = np.concatenate((array[0, :], array[-1, :], array[:, 0], array[:, -1]))
    return int(np.median(border))


def _ink_box(gray: Image.Image) -> tuple[int, int, int, int]:
    width, height = gray.size
    factor = max(1, math.ceil(math.sqrt((width * height) / 1_000_000)))
    searched = gray.reduce(factor) if factor > 1 else gray
    data = np.asarray(searched, dtype=np.uint8)
    sw, sh = searched.size
    background = _border_median(data)
    min_col, max_col = math.inf, -1
    min_row, max_row = math.inf, -1

    for row, top in enumerate(range(0, sh, 4)):
        for col, left in enumerate(range(0, sw, 4)):
            block = data[top:min(top + 4, sh), left:min(left + 4, sw)].astype(np.int16)
            diff = np.abs(block - background)
            # Blocks cut by the image edge are conceptually padded with background.
            if int(diff.sum()) <= 16 * 16 and int(diff.max(initial=0)) <= 48:
                continue
            min_col = min(min_col, col)
            max_col = max(max_col, col)
            min_row = min(min_row, row)
            max_row = max(max_row, row)

    if max_row < 0:
        return (0, 0, width, height)

    factor_px = 4 * factor
    left = int(min_col * factor_px)
    right = int((max_col + 1) * factor_px)
    top = int(min_row * factor_px)
    bottom = int((max_row + 1) * factor_px)
    pad = round(0.1 * min(right - left, bottom - top)) + 2
    return (
        max(0, left - pad),
        max(0, top - pad),
        min(width, right + pad),
        min(height, bottom + pad),
    )


def _prepare_image(image_bytes: bytes) -> np.ndarray:
    try:
        with Image.open(io.BytesIO(image_bytes)) as source:
            image = ImageOps.exif_transpose(source).convert("L")
            image.load()
    except Exception as exc:
        raise ValueError("Não foi possível ler a imagem. Envie um PNG ou JPEG válido.") from exc

    if image.width * image.height > 40_000_000:
        raise ValueError("A imagem é grande demais. Reduza a área da expressão.")

    left, top, right, bottom = _ink_box(image)
    image = image.crop((left, top, right, bottom))
    width, height = image.size

    scale = min(math.sqrt(80_000 / (width * height)), 3.0)
    if height * scale < 32:
        scale = 32 / height
    if width * scale > 1600:
        scale = 1600 / width

    target_width = max(1, round(width * scale))
    target_height = max(1, round(height * scale))
    image = image.resize((target_width, target_height), Image.Resampling.BILINEAR)

    background = _border_median(np.asarray(image, dtype=np.uint8))
    padded_width = math.ceil(target_width / 16) * 16
    padded_height = math.ceil(target_height / 16) * 16
    canvas = Image.new("L", (padded_width, padded_height), color=background)
    canvas.paste(image, (0, 0))

    pixels = np.asarray(canvas, dtype=np.float32)
    pixels = pixels / np.float32(127.5) - np.float32(1.0)
    return np.ascontiguousarray(pixels.reshape(1, 1, padded_height, padded_width))


def _load_model():
    global _model
    if _model is not None:
        return _model

    with _model_lock:
        if _model is not None:
            return _model

        from huggingface_hub import hf_hub_download
        import onnxruntime as ort

        local_files: dict[str, str] = {}
        for filename, expected_hash in MODEL_FILES.items():
            path = hf_hub_download(
                repo_id=MODEL_ID,
                filename=filename,
                revision=MODEL_REVISION,
            )
            digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()
            if digest != expected_hash:
                raise RuntimeError(f"Verificação SHA-256 falhou para {filename}.")
            local_files[filename] = path

        with open(local_files["student_onnx.json"], "r", encoding="utf-8") as handle:
            config = json.load(handle)
        with open(local_files["vocab.json"], "r", encoding="utf-8") as handle:
            vocab_data = json.load(handle)

        tokens = vocab_data.get("tokens")
        if not isinstance(tokens, list) or len(tokens) != 1003:
            raise RuntimeError("O vocabulário do modelo não é compatível.")
        if config.get("layers") != 8 or config.get("heads") != 10 or config.get("d_head") != 64:
            raise RuntimeError("A configuração ONNX do modelo não é compatível.")

        options = ort.SessionOptions()
        options.intra_op_num_threads = 4
        options.inter_op_num_threads = 1
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        encoder = ort.InferenceSession(
            local_files["encoder.int8.onnx"],
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )
        decoder = ort.InferenceSession(
            local_files["decoder_mtp.int8.onnx"],
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )

        _model = {
            "encoder": encoder,
            "decoder": decoder,
            "tokens": tokens,
            "layers": int(config["layers"]),
            "heads": int(config["heads"]),
            "head_size": int(config["d_head"]),
            "max_len": int(config["max_len"]),
            "proposal_count": int(config["mtp"]),
        }
        print("[Screen2Tex] modelo carregado e verificado.", flush=True)
        return _model


def _decode_tokens(ids: list[int], vocabulary: list[str]) -> str:
    output: list[str] = []
    pending_bytes = bytearray()
    after_control_word = False

    def flush_bytes():
        nonlocal after_control_word
        if pending_bytes:
            output.append(bytes(pending_bytes).decode("utf-8", errors="replace"))
            pending_bytes.clear()
            after_control_word = False

    for token_id in ids:
        if token_id == 2:  # <eos>
            break
        if token_id < 0 or token_id >= len(vocabulary):
            continue
        token = vocabulary[token_id]
        match = re.fullmatch(r"<0x([0-9A-F]{2})>", token)
        if match:
            pending_bytes.append(int(match.group(1), 16))
            continue

        flush_bytes()
        if token_id in (0, 1):  # <pad>, <bos>
            continue
        if token_id == 4:  # <sp>
            output.append(" ")
            after_control_word = False
            continue

        if after_control_word and token and token[0].isalpha():
            output.append(" ")
        output.append(token)
        after_control_word = bool(re.fullmatch(r"\\[A-Za-z]+", token))

    flush_bytes()
    return "".join(output).strip()


def _repeated_suffix(ids: list[int]) -> tuple[int, int] | None:
    tail = ids[-512:]
    length = len(tail)
    for unit in range(1, min(32, length // 4) + 1):
        copies = 1
        while copies * unit < length and copies < 16:
            previous = tail[length - (copies + 1) * unit:length - copies * unit]
            latest = tail[length - copies * unit:length - (copies - 1) * unit] if copies > 1 else tail[length - unit:]
            if previous != latest:
                break
            copies += 1
        if copies >= 4 and copies * unit >= 256:
            return unit, copies
    return None


def _recognize(image_bytes: bytes, model) -> dict:
    started = time.perf_counter()
    image_tensor = _prepare_image(image_bytes)
    encoder = model["encoder"]
    decoder = model["decoder"]
    layers = model["layers"]
    heads = model["heads"]
    head_size = model["head_size"]
    vocabulary_size = len(model["tokens"])
    max_len = model["max_len"]
    proposal_count = model["proposal_count"]

    encoded_values = encoder.run(None, {"img": image_tensor})
    cross_names = [name for layer in range(layers) for name in (f"cross_k{layer}", f"cross_v{layer}")]
    cross_output_names = [item.name for item in encoder.get_outputs()]
    cross = dict(zip(cross_output_names, encoded_values))
    if any(name not in cross for name in cross_names):
        raise RuntimeError("Saídas do encoder ONNX incompletas.")

    past: dict[str, np.ndarray] = {}
    for layer in range(layers):
        past[f"past_k{layer}"] = np.empty((1, heads, 0, head_size), dtype=np.float32)
        past[f"past_v{layer}"] = np.empty((1, heads, 0, head_size), dtype=np.float32)

    tokens: list[int] = []
    block = [1]  # <bos>
    cached = 0
    stop_reason = "length"
    finished = False
    limit = min(1023, max_len - 1)
    decoder_output_names = [item.name for item in decoder.get_outputs()]

    for _ in range(limit + 4):
        ids_tensor = np.asarray([block], dtype=np.int64)
        feeds = {"ids": ids_tensor, **cross, **past}
        output_values = decoder.run(None, feeds)
        outputs = dict(zip(decoder_output_names, output_values))

        logits = outputs["logits"][0]
        proposals = outputs["proposals"][0]
        chosen: list[int] = []
        for position in range(len(block)):
            selected = int(np.argmax(logits[position]))
            chosen.append(selected)
            if position + 1 >= len(block) or block[position + 1] != selected:
                break

        eos_index = chosen.index(2) if 2 in chosen else -1
        if eos_index >= 0:
            tokens.extend(chosen[:eos_index])
            finished = True
            stop_reason = "eos"
            break

        tokens.extend(chosen)
        cached += len(chosen)

        present: dict[str, np.ndarray] = {}
        for layer in range(layers):
            for kind in ("k", "v"):
                key = f"present_{kind}{layer}"
                value = outputs[key]
                present[f"past_{kind}{layer}"] = np.ascontiguousarray(value[:, :, :cached, :])

        past = present
        last_position = len(chosen) - 1
        proposed = [int(value) for value in proposals[last_position]]
        remaining = max_len - cached
        if remaining <= 0:
            break
        block = [chosen[-1], *proposed][:remaining]

        if len(tokens) >= 256:
            repeated = _repeated_suffix(tokens)
            if repeated:
                unit, copies = repeated
                del tokens[-(copies - 1) * unit:]
                stop_reason = "loop"
                break

        if finished or len(tokens) >= limit:
            break

    latex = _decode_tokens(tokens[:limit], model["tokens"])
    if not latex:
        raise ValueError("Não consegui identificar uma expressão. Tente desenhar uma fórmula maior e mais nítida.")
    return {
        "latex": latex,
        "stop_reason": stop_reason,
        "token_count": len(tokens),
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
    }


def recognize_formula(image_bytes: bytes) -> dict:
    if not isinstance(image_bytes, (bytes, bytearray)) or not image_bytes:
        raise ValueError("A imagem enviada está vazia.")
    if len(image_bytes) > 8 * 1024 * 1024:
        raise ValueError("A imagem excede o limite de 8 MB.")
    # The ONNX sessions are shared safely, while inference is serialized to cap peak RAM.
    with _inference_lock:
        model = _load_model()
        return _recognize(bytes(image_bytes), model)
