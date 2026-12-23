from __future__ import annotations

import hmac
import math
import os
os.environ["GRADIO_SSR_MODE"] = "false"
import re
import threading
import uuid
import spaces
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse

from fastapi import Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from gradio import Server

TOKEN = os.getenv("STUDYBOARD_ACCESS_TOKEN", "").strip()
MAX_ELEMENTS = 1000
MAX_STROKES = 3000
lock = threading.RLock()
state = {
    "app": "StudyBoard", "version": 1, "revision": 0,
    "updated_at": datetime.now(timezone.utc).isoformat(),
    "elements": [], "strokes": [], "view": {"x": 0, "y": 0, "scale": 1},
}

def auth(token: str | None) -> None:
    if not TOKEN:
        raise ValueError("Configure STUDYBOARD_ACCESS_TOKEN nos Secrets do Space.")
    # compare_digest(str, str) accepts ASCII only; compare UTF-8 bytes instead
    # so tokens containing valid Unicode characters do not crash authentication.
    if not token or not hmac.compare_digest(token.strip().encode("utf-8"), TOKEN.encode("utf-8")):
        raise ValueError("Token de acesso ausente ou inválido.")

def auth_header(value: str | None) -> None:
    if not TOKEN:
        raise HTTPException(503, "Configure STUDYBOARD_ACCESS_TOKEN nos Secrets do Space.")
    if not value or not value.lower().startswith("bearer "):
        raise HTTPException(401, "Envie Authorization: Bearer <token>.")
    try:
        auth(value[7:])
    except ValueError as exc:
        raise HTTPException(503 if not TOKEN else 401, str(exc)) from exc

def text_value(value: str, name: str, limit: int = 12000) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} não pode ficar vazio.")
    value = value.strip()
    if len(value) > limit:
        raise ValueError(f"{name} excede {limit} caracteres.")
    return value

def coord(value: float, name: str) -> float:
    result = float(value)
    if not math.isfinite(result) or abs(result) > 100000:
        raise ValueError(f"Coordenada {name} inválida.")
    return result

def video_id(url: str) -> str:
    p = urlparse(url)
    host = (p.hostname or "").lower()
    if p.scheme not in {"http", "https"}:
        raise ValueError("O link precisa usar HTTP ou HTTPS.")
    if host in {"youtu.be", "www.youtu.be"}:
        result = p.path.strip("/").split("/")[0]
    elif host in {"youtube.com", "www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"}:
        result = parse_qs(p.query).get("v", [""])[0] if p.path == "/watch" else (
            (re.match(r"^/(?:embed|shorts|live)/([^/?]+)", p.path) or [None, ""])[1]
        )
    else:
        result = ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,20}", result):
        raise ValueError("Link de vídeo do YouTube inválido.")
    return result


@spaces.GPU(duration=15)
def _zero_gpu_probe():
    """Run a brief, real GPU availability check inside a ZeroGPU allocation."""
    import torch

    if not torch.cuda.is_available():
        return {"available": False, "gpu": None}
    props = torch.cuda.get_device_properties(0)
    return {
        "available": True,
        "gpu": props.name,
        "memory_gb": round(props.total_memory / (1024 ** 3), 2),
    }

def snapshot():
    import copy
    with lock:
        return copy.deepcopy(state)

def changed():
    state["revision"] += 1
    state["updated_at"] = datetime.now(timezone.utc).isoformat()
    return snapshot()

def add(kind: str, content: str, *, title="", answer="", url="", label="", x=None, y=None):
    with lock:
        if len(state["elements"]) >= MAX_ELEMENTS:
            raise ValueError("O quadro atingiu o limite de cartões.")
        i = len(state["elements"])
        item = {
            "id": "ai_" + uuid.uuid4().hex[:12], "type": kind,
            "x": coord(x if x is not None else 90 + (i % 4) * 270, "x"),
            "y": coord(y if y is not None else 90 + (i // 4) * 210, "y"),
            "content": content,
        }
        if title: item["title"] = title
        if answer: item["answer"] = answer
        if url: item["url"] = url
        if label: item["label"] = label
        state["elements"].append(item)
        changed()
        return item

app = Server()
# Hugging Face Spaces expects the Gradio entry object to be named `demo`.
demo = app
app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://davinatalino21-stack.github.io", "http://localhost:8000", "http://127.0.0.1:8000"],
    allow_methods=["GET", "POST", "PUT", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

@app.get("/", response_class=HTMLResponse)
async def home():
    return "<h1>StudyBoard Backend</h1><p>Servidor ativo.</p><p><a href='/health'>Health</a> · <a href='/gradio_api/info'>API info</a> · <a href='/gradio_api/mcp/schema'>MCP schema</a></p>"

@app.get("/health")
async def health():
    return {"status": "ok", "service": "StudyBoard", "authentication_configured": bool(TOKEN), "revision": snapshot()["revision"]}

@app.get("/api/board")
async def get_board(authorization: str | None = Header(default=None)):
    auth_header(authorization)
    return snapshot()

@app.put("/api/board")
async def put_board(request: Request, authorization: str | None = Header(default=None)):
    auth_header(authorization)
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("O corpo precisa ser um objeto JSON.")
        elements, strokes, view = payload.get("elements", []), payload.get("strokes", []), payload.get("view", {})
        if not isinstance(elements, list) or len(elements) > MAX_ELEMENTS:
            raise ValueError(f"Máximo de {MAX_ELEMENTS} cartões.")
        if not isinstance(strokes, list) or len(strokes) > MAX_STROKES:
            raise ValueError(f"Máximo de {MAX_STROKES} traços.")
        if not isinstance(view, dict):
            raise ValueError("Visualização inválida.")
        scale = coord(view.get("scale", 1), "scale")
        with lock:
            state["elements"] = elements
            state["strokes"] = strokes
            state["view"] = {"x": coord(view.get("x", 0), "x"), "y": coord(view.get("y", 0), "y"), "scale": max(.25, min(2.5, scale))}
            return changed()
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, str(exc)) from exc


@app.mcp.tool(name="board_gpu_status")
@app.api(name="board_gpu_status")
def board_gpu_status(access_token: str):
    """Verifica a disponibilidade da GPU dinâmica do Hugging Face ZeroGPU."""
    auth(access_token)
    return _zero_gpu_probe()

@app.mcp.tool(name="board_get_state")
@app.api(name="board_get_state")
def board_get_state(access_token: str):
    """Lê os cartões, desenhos, zoom e revisão atuais do quadro StudyBoard."""
    auth(access_token)
    return snapshot()

@app.mcp.tool(name="board_add_text")
@app.api(name="board_add_text")
def board_add_text(text: str, access_token: str, x: float | None = None, y: float | None = None):
    """Adiciona uma anotação de texto ao quadro."""
    auth(access_token)
    return add("text", text_value(text, "Texto"), x=x, y=y)

@app.mcp.tool(name="board_add_formula")
@app.api(name="board_add_formula")
def board_add_formula(latex: str, access_token: str, label: str = "Expressão matemática", x: float | None = None, y: float | None = None):
    """Adiciona uma fórmula LaTeX ao quadro."""
    auth(access_token)
    return add("formula", text_value(latex, "Fórmula", 5000), label=text_value(label, "Rótulo", 120), x=x, y=y)

@app.mcp.tool(name="board_add_question")
@app.api(name="board_add_question")
def board_add_question(question: str, access_token: str, answer: str = "", title: str = "Questão para praticar", x: float | None = None, y: float | None = None):
    """Cria um cartão de exercício com resposta opcional."""
    auth(access_token)
    if len(answer) > 12000: raise ValueError("Resposta muito longa.")
    return add("question", text_value(question, "Enunciado"), title=text_value(title, "Título", 120), answer=answer.strip(), x=x, y=y)

@app.mcp.tool(name="board_add_youtube_video")
@app.api(name="board_add_youtube_video")
def board_add_youtube_video(url: str, access_token: str, title: str = "Vídeo de estudo", x: float | None = None, y: float | None = None):
    """Adiciona um vídeo do YouTube ao quadro."""
    auth(access_token)
    url = text_value(url, "Link", 1000)
    video_id(url)
    return add("video", "", title=text_value(title, "Título", 120), url=url, x=x, y=y)

@app.mcp.tool(name="board_move_element")
@app.api(name="board_move_element")
def board_move_element(element_id: str, x: float, y: float, access_token: str):
    """Move um cartão existente para uma nova posição."""
    auth(access_token)
    with lock:
        for item in state["elements"]:
            if item.get("id") == element_id:
                item["x"], item["y"] = coord(x, "x"), coord(y, "y")
                changed()
                return item.copy()
    raise ValueError("Cartão não encontrado.")

@app.mcp.tool(name="board_delete_element")
@app.api(name="board_delete_element")
def board_delete_element(element_id: str, access_token: str):
    """Remove um cartão específico do quadro."""
    auth(access_token)
    with lock:
        before = len(state["elements"])
        state["elements"] = [item for item in state["elements"] if item.get("id") != element_id]
        if len(state["elements"]) == before: raise ValueError("Cartão não encontrado.")
        changed()
    return f"Cartão {element_id} removido."

@app.mcp.tool(name="board_clear")
@app.api(name="board_clear")
def board_clear(confirm: bool, access_token: str):
    """Apaga todos os cartões e desenhos; exige confirm=true."""
    auth(access_token)
    if confirm is not True: raise ValueError("Confirme enviando confirm=true.")
    with lock:
        state["elements"], state["strokes"] = [], []
        changed()
    return "Quadro limpo."

if __name__ == "__main__":
    # Disable Gradio 6 SSR/Node proxy in Spaces. The Python server must bind directly to port 7860.
    demo.launch(
        server_name="0.0.0.0",
        server_port=7860,
        mcp_server=True,
        ssr_mode=False,
        show_error=True,
    )
