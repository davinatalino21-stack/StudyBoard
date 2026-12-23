from __future__ import annotations

import asyncio
import ast
import copy
import hmac
import hashlib
import math
import secrets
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
import gradio as gr
from gradio import Server
from oauth import install_oauth, install_oauth_middleware, verify_bearer
from screen2tex import recognize_formula

TOKEN = os.getenv("STUDYBOARD_ACCESS_TOKEN", "").strip()
MAX_ELEMENTS = 1000
MAX_STROKES = 3000
lock = threading.RLock()
state = {
    "app": "StudyBoard", "version": 1, "revision": 0,
    "updated_at": datetime.now(timezone.utc).isoformat(),
    "elements": [], "strokes": [], "view": {"x": 0, "y": 0, "scale": 1},
    "pages": [{"id": "page_default", "name": "Meu quadro", "elements": [], "strokes": []}],
    "activePageId": "page_default",
}

def auth(token: str | None) -> None:
    if not TOKEN:
        raise ValueError("Configure STUDYBOARD_ACCESS_TOKEN nos Secrets do Space.")
    # compare_digest(str, str) accepts ASCII only; compare UTF-8 bytes instead
    # so tokens containing valid Unicode characters do not crash authentication.
    if not token or not hmac.compare_digest(token.strip().encode("utf-8"), TOKEN.encode("utf-8")):
        raise ValueError("Token de acesso ausente ou inválido.")

def auth_header(value: str | None, required_scope: str | None = None) -> None:
    if not TOKEN:
        raise HTTPException(503, "Configure STUDYBOARD_ACCESS_TOKEN nos Secrets do Space.")
    try:
        verify_bearer(value, required_scope)
    except ValueError as exc:
        scope = required_scope or "board:read board:write"
        challenge = (
            'Bearer resource_metadata="https://davidumbproxmax-studyboard-backend.hf.space/.well-known/oauth-protected-resource", '
            f'scope="{scope}"'
        )
        raise HTTPException(
            401,
            str(exc),
            headers={"WWW-Authenticate": challenge},
        ) from exc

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
    with lock:
        return copy.deepcopy(state)

def sync_active_page():
    pages = state.setdefault("pages", [])
    active_id = state.get("activePageId", "page_default")
    page = next((item for item in pages if item.get("id") == active_id), None)
    if page is None:
        page = {"id": active_id, "name": "Meu quadro", "elements": [], "strokes": []}
        pages.append(page)
    page["elements"] = copy.deepcopy(state["elements"])
    page["strokes"] = copy.deepcopy(state["strokes"])

def changed():
    sync_active_page()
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

# OAuth 2.1 authorization server and MCP tool-level security metadata.
install_oauth(app)
install_oauth_middleware(app)

@app.get("/", response_class=HTMLResponse)
async def home():
    return "<h1>StudyBoard Backend</h1><p>Servidor ativo.</p><p><a href='/health'>Health</a> · <a href='/gradio_api/info'>API info</a> · <a href='/gradio_api/mcp/schema'>MCP schema</a></p>"

@app.get("/health")
async def health():
    return {"status": "ok", "service": "StudyBoard", "authentication_configured": bool(TOKEN), "revision": snapshot()["revision"]}

@app.post("/api/recognize")
async def recognize_formula_endpoint(
    request: Request,
    authorization: str | None = Header(default=None),
):
    """Reconhece uma única expressão matemática desenhada no StudyBoard."""
    auth_header(authorization, "board:write")
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type not in {"image/png", "image/jpeg", "application/octet-stream"}:
        raise HTTPException(415, "Envie a imagem da expressão em PNG ou JPEG.")
    content = await request.body()
    if not content:
        raise HTTPException(400, "A imagem enviada está vazia.")
    if len(content) > 8 * 1024 * 1024:
        raise HTTPException(413, "A imagem excede o limite de 8 MB.")
    try:
        return await asyncio.to_thread(recognize_formula, content)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        print(f"[Screen2Tex] reconhecimento indisponível: {type(exc).__name__}: {exc}", flush=True)
        raise HTTPException(
            503,
            "A IA não conseguiu processar a expressão. Tente novamente em alguns instantes.",
        ) from exc


@app.get("/api/board")
async def get_board(authorization: str | None = Header(default=None)):
    auth_header(authorization, "board:read")
    return snapshot()

@app.put("/api/board")
async def put_board(request: Request, authorization: str | None = Header(default=None)):
    auth_header(authorization, "board:write")
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("O corpo precisa ser um objeto JSON.")
        elements, strokes = payload.get("elements", []), payload.get("strokes", [])
        has_view = "view" in payload
        view = payload.get("view")
        pages = payload.get("pages")
        active_page_id = payload.get("activePageId", state.get("activePageId", "page_default"))
        if pages is not None:
            if not isinstance(pages, list) or not 1 <= len(pages) <= 100:
                raise ValueError("O quadro pode ter de 1 a 100 páginas.")
            ids = set()
            normalized_pages = []
            for page in pages:
                if not isinstance(page, dict):
                    raise ValueError("Uma página possui formato inválido.")
                page_id = page.get("id")
                name = page.get("name", "Página")
                page_elements = page.get("elements", [])
                page_strokes = page.get("strokes", [])
                if not isinstance(page_id, str) or not page_id or page_id in ids:
                    raise ValueError("Identificador de página inválido ou repetido.")
                if not isinstance(name, str) or len(name) > 50:
                    raise ValueError("Nome de página inválido.")
                if not isinstance(page_elements, list) or len(page_elements) > MAX_ELEMENTS:
                    raise ValueError(f"Cada página pode ter até {MAX_ELEMENTS} cartões.")
                if not isinstance(page_strokes, list) or len(page_strokes) > MAX_STROKES:
                    raise ValueError(f"Cada página pode ter até {MAX_STROKES} traços.")
                ids.add(page_id)
                normalized_pages.append({
                    "id": page_id, "name": name,
                    "elements": page_elements, "strokes": page_strokes
                })
            if active_page_id not in ids:
                raise ValueError("A página ativa não existe no conjunto enviado.")
        else:
            if not isinstance(elements, list) or len(elements) > MAX_ELEMENTS:
                raise ValueError(f"Máximo de {MAX_ELEMENTS} cartões.")
            if not isinstance(strokes, list) or len(strokes) > MAX_STROKES:
                raise ValueError(f"Máximo de {MAX_STROKES} traços.")
        if has_view and not isinstance(view, dict):
            raise ValueError("Visualização inválida.")
        scale = coord(view.get("scale", 1), "scale") if has_view else None
        with lock:
            if pages is not None:
                state["pages"] = normalized_pages
                state["activePageId"] = active_page_id
                current = next(page for page in normalized_pages if page["id"] == active_page_id)
                state["elements"] = copy.deepcopy(current["elements"])
                state["strokes"] = copy.deepcopy(current["strokes"])
            else:
                state["elements"] = elements
                state["strokes"] = strokes
            # Viewport navigation is local to each browser/device.
            if has_view:
                state["view"] = {"x": coord(view.get("x", 0), "x"), "y": coord(view.get("y", 0), "y"), "scale": max(.25, min(2.5, scale))}
            return changed()
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, str(exc)) from exc


def parse_safe_math_relation(source: str):
    """Parseia expressões aritméticas/equações sem eval ou chamadas de função."""
    import sympy as sp

    if not isinstance(source, str) or not source.strip() or len(source) > 240:
        raise ValueError("Digite uma expressão com até 240 caracteres.")
    raw = source.strip().replace("^", "**")
    if raw.count("=") > 1:
        raise ValueError("Use apenas um sinal de igualdade por etapa.")
    is_equation = "=" in raw
    if is_equation:
        left_text, right_text = raw.split("=", 1)
    else:
        left_text, right_text = raw, None

    def parse_part(text):
        normalized = re.sub(r"(?<=\d)\s*(?=[A-Za-z])", "*", text)
        normalized = re.sub(r"(?<=[A-Za-z0-9)])\s*\(", "*(", normalized)
        tree = ast.parse(normalized, mode="eval")
        if sum(1 for _ in ast.walk(tree)) > 100:
            raise ValueError("A expressão ficou complexa demais para verificar.")
        symbols = {}

        def build(node, depth=0):
            if depth > 20:
                raise ValueError("A expressão é profunda demais.")
            if isinstance(node, ast.Expression):
                return build(node.body, depth + 1)
            if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
                if abs(node.value) > 1000000:
                    raise ValueError("Use números menores que um milhão.")
                return sp.Integer(node.value) if isinstance(node.value, int) else sp.Float(node.value)
            if isinstance(node, ast.Name) and re.fullmatch(r"[a-zA-Z]", node.id):
                return symbols.setdefault(node.id, sp.Symbol(node.id))
            if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
                value = build(node.operand, depth + 1)
                return value if isinstance(node.op, ast.UAdd) else -value
            if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Pow)):
                left = build(node.left, depth + 1)
                right = build(node.right, depth + 1)
                if isinstance(node.op, ast.Pow):
                    if right.free_symbols or right.is_number is not True or abs(float(right)) > 12:
                        raise ValueError("Use expoentes numéricos entre -12 e 12.")
                    return left ** right
                if isinstance(node.op, ast.Add): return left + right
                if isinstance(node.op, ast.Sub): return left - right
                if isinstance(node.op, ast.Mult): return left * right
                if isinstance(node.op, ast.Div):
                    if right == 0: raise ValueError("Divisão por zero.")
                    return left / right
            raise ValueError("Use números, variáveis simples e operações +, -, ×, ÷ ou potência.")
        return build(tree)

    left = parse_part(left_text)
    if is_equation:
        right = parse_part(right_text)
        return sp.simplify(left - right), True
    return sp.simplify(left), False


@app.post("/api/exercise/check-step")
async def check_exercise_step(request: Request, authorization: str | None = Header(default=None)):
    """Verifica se uma etapa algébrica preserva a expressão ou a equação anterior."""
    auth_header(authorization, "board:write")
    try:
        payload = await request.json()
        previous, current = payload.get("previous"), payload.get("next")
        old_expr, old_equation = parse_safe_math_relation(previous)
        new_expr, new_equation = parse_safe_math_relation(current)
        if old_equation != new_equation:
            return {"correct": False, "message": "Mantenha o mesmo formato: não misture uma equação com uma expressão isolada."}
        import sympy as sp
        difference = sp.simplify(old_expr - new_expr)
        equivalent = difference == 0
        if not equivalent and old_equation and old_expr != 0 and new_expr != 0:
            ratio = sp.cancel(old_expr / new_expr)
            equivalent = not ratio.free_symbols and ratio.is_finite is not False and ratio != 0
        return {
            "correct": bool(equivalent),
            "message": (
                "Etapa equivalente: a igualdade foi preservada."
                if equivalent else
                "Esta transformação não parece preservar a igualdade. Revise a operação aplicada aos dois lados."
            )
        }
    except (ValueError, SyntaxError, TypeError, ZeroDivisionError) as exc:
        raise HTTPException(422, str(exc) or "Não consegui interpretar uma das etapas.") from exc
    except Exception as exc:
        print(f"[ExerciseCheck] {type(exc).__name__}: {exc}", flush=True)
        raise HTTPException(422, "Não foi possível comparar essas etapas matemáticas.") from exc


@app.post("/api/board/operations")
async def apply_board_operations(request: Request, authorization: str | None = Header(default=None)):
    """Aplica alterações incrementais com controle otimista de revisão."""
    auth_header(authorization, "board:write")
    payload = await request.json()
    if not isinstance(payload, dict):
        raise HTTPException(400, "O corpo precisa ser um objeto JSON.")
    base_revision = payload.get("baseRevision")
    operations = payload.get("operations")
    if not isinstance(base_revision, int) or not isinstance(operations, list) or len(operations) > 10000:
        raise HTTPException(400, "Lote de alterações inválido.")
    with lock:
        if base_revision != int(state.get("revision", 0)):
            return JSONResponse(
                status_code=409,
                content={"detail": "O quadro mudou no servidor desde a última sincronização.", "state": snapshot()}
            )
        pages = copy.deepcopy(state.setdefault("pages", []))
        active_page_id = state.get("activePageId", "page_default")
        if not pages:
            pages.append({"id": "page_default", "name": "Meu quadro", "elements": [], "strokes": []})
            active_page_id = "page_default"

        def page_for(page_id):
            return next((item for item in pages if item.get("id") == page_id), None)

        def upsert(collection, item, maximum, label):
            if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                raise ValueError(f"{label} inválido.")
            existing = next((index for index, current in enumerate(collection) if current.get("id") == item["id"]), None)
            if existing is None:
                if len(collection) >= maximum:
                    raise ValueError(f"Limite de {label.lower()} atingido.")
                collection.append(item)
            else:
                collection[existing] = item

        try:
            for operation in operations:
                if not isinstance(operation, dict):
                    raise ValueError("Operação inválida.")
                kind = operation.get("op")
                if kind == "page_upsert":
                    page_id = operation.get("pageId")
                    name = operation.get("name", "Página")
                    if not isinstance(page_id, str) or not page_id or not isinstance(name, str) or len(name) > 50:
                        raise ValueError("Dados de página inválidos.")
                    page = page_for(page_id)
                    if page is None:
                        if len(pages) >= 100:
                            raise ValueError("Limite de 100 páginas atingido.")
                        pages.append({"id": page_id, "name": name, "elements": [], "strokes": []})
                    else:
                        page["name"] = name
                elif kind == "page_delete":
                    page_id = operation.get("pageId")
                    if len(pages) <= 1:
                        raise ValueError("O quadro precisa ter pelo menos uma página.")
                    pages[:] = [page for page in pages if page.get("id") != page_id]
                    if active_page_id == page_id:
                        active_page_id = pages[0]["id"]
                elif kind == "active_page":
                    page_id = operation.get("pageId")
                    if page_for(page_id) is None:
                        raise ValueError("A página ativa não existe.")
                    active_page_id = page_id
                elif kind in {"element_upsert", "stroke_upsert"}:
                    page = page_for(operation.get("pageId"))
                    if page is None:
                        raise ValueError("Página da alteração não encontrada.")
                    is_element = kind == "element_upsert"
                    key = "elements" if is_element else "strokes"
                    upsert(page.setdefault(key, []), operation.get("item"), MAX_ELEMENTS if is_element else MAX_STROKES, "Cartões" if is_element else "Traços")
                elif kind in {"element_delete", "stroke_delete"}:
                    page = page_for(operation.get("pageId"))
                    if page is None:
                        raise ValueError("Página da alteração não encontrada.")
                    key = "elements" if kind == "element_delete" else "strokes"
                    item_id = operation.get("id")
                    page[key] = [item for item in page.get(key, []) if item.get("id") != item_id]
                elif kind == "clear_page":
                    page = page_for(operation.get("pageId"))
                    if page is None:
                        raise ValueError("Página não encontrada.")
                    page["elements"] = []
                    page["strokes"] = []
                else:
                    raise ValueError("Tipo de operação desconhecido.")
            active = page_for(active_page_id)
            if active is None:
                active = pages[0]
                active_page_id = active["id"]
            state["pages"] = pages
            state["activePageId"] = active_page_id
            state["elements"] = copy.deepcopy(active.get("elements", []))
            state["strokes"] = copy.deepcopy(active.get("strokes", []))
            return changed()
        except (ValueError, TypeError) as exc:
            raise HTTPException(400, str(exc)) from exc


@app.mcp.tool(name="board_gpu_status")
@app.api(name="board_gpu_status")
def board_gpu_status(authorization: gr.Header) -> dict:
    """Verifica a disponibilidade da GPU dinâmica do Hugging Face ZeroGPU."""
    auth_header(authorization, "board:read")
    return _zero_gpu_probe()

@app.mcp.tool(name="board_get_state")
@app.api(name="board_get_state")
def board_get_state(authorization: gr.Header) -> dict:
    """Lê os cartões, desenhos, zoom e revisão atuais do quadro StudyBoard."""
    auth_header(authorization, "board:read")
    return snapshot()

@app.mcp.tool(name="board_add_text")
@app.api(name="board_add_text")
def board_add_text(text: str, authorization: gr.Header, x: float | None = None, y: float | None = None) -> dict:
    """Adiciona uma anotação de texto ao quadro."""
    auth_header(authorization, "board:write")
    return add("text", text_value(text, "Texto"), x=x, y=y)

@app.mcp.tool(name="board_add_formula")
@app.api(name="board_add_formula")
def board_add_formula(latex: str, authorization: gr.Header, label: str = "Expressão matemática", x: float | None = None, y: float | None = None) -> dict:
    """Adiciona uma fórmula LaTeX ao quadro."""
    auth_header(authorization, "board:write")
    return add("formula", text_value(latex, "Fórmula", 5000), label=text_value(label, "Rótulo", 120), x=x, y=y)

@app.mcp.tool(name="board_add_question")
@app.api(name="board_add_question")
def board_add_question(question: str, authorization: gr.Header, answer: str = "", title: str = "Questão para praticar", x: float | None = None, y: float | None = None) -> dict:
    """Cria um cartão de exercício com resposta opcional."""
    auth_header(authorization, "board:write")
    if len(answer) > 12000: raise ValueError("Resposta muito longa.")
    return add("question", text_value(question, "Enunciado"), title=text_value(title, "Título", 120), answer=answer.strip(), x=x, y=y)

@app.mcp.tool(name="board_add_youtube_video")
@app.api(name="board_add_youtube_video")
def board_add_youtube_video(url: str, authorization: gr.Header, title: str = "Vídeo de estudo", x: float | None = None, y: float | None = None) -> dict:
    """Adiciona um vídeo do YouTube ao quadro."""
    auth_header(authorization, "board:write")
    url = text_value(url, "Link", 1000)
    video_id(url)
    return add("video", "", title=text_value(title, "Título", 120), url=url, x=x, y=y)

@app.mcp.tool(name="board_move_element")
@app.api(name="board_move_element")
def board_move_element(element_id: str, x: float, y: float, authorization: gr.Header) -> dict:
    """Move um cartão existente para uma nova posição."""
    auth_header(authorization, "board:write")
    with lock:
        for item in state["elements"]:
            if item.get("id") == element_id:
                item["x"], item["y"] = coord(x, "x"), coord(y, "y")
                changed()
                return item.copy()
    raise ValueError("Cartão não encontrado.")

@app.mcp.tool(name="board_resize_element")
@app.api(name="board_resize_element")
def board_resize_element(
    element_id: str,
    authorization: gr.Header,
    width: float | None = None,
    height: float | None = None,
) -> dict:
    """Redimensiona um cartão; vídeos mantêm a proporção 16:9 automaticamente."""
    auth_header(authorization, "board:write")
    if width is None and height is None:
        raise ValueError("Informe width e/ou height.")
    with lock:
        for item in state["elements"]:
            if item.get("id") == element_id:
                if width is not None:
                    item["width"] = max(180, min(900, coord(width, "width")))
                if height is not None and item.get("type") != "video":
                    item["height"] = max(90, min(900, coord(height, "height")))
                if item.get("type") == "video":
                    item.pop("height", None)
                changed()
                return item.copy()
    raise ValueError("Cartão não encontrado.")

@app.mcp.tool(name="board_delete_element")
@app.api(name="board_delete_element")
def board_delete_element(element_id: str, authorization: gr.Header) -> str:
    """Remove um cartão específico do quadro."""
    auth_header(authorization, "board:write")
    with lock:
        before = len(state["elements"])
        state["elements"] = [item for item in state["elements"] if item.get("id") != element_id]
        if len(state["elements"]) == before: raise ValueError("Cartão não encontrado.")
        changed()
    return f"Cartão {element_id} removido."

# Temporary, narrowly scoped bridge for ChatGPT/TinyFish commands.
BRIDGE_CODE_TTL = 180
BRIDGE_TOKEN_TTL = 1800
BRIDGE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
bridge_codes: dict[str, float] = {}
bridge_tokens: dict[str, float] = {}
bridge_attempts: dict[str, list[float]] = {}

def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()

def _cleanup_bridge(now: float) -> None:
    for key, expiry in list(bridge_codes.items()):
        if expiry <= now:
            bridge_codes.pop(key, None)
    for key, expiry in list(bridge_tokens.items()):
        if expiry <= now:
            bridge_tokens.pop(key, None)
    for key, attempts in list(bridge_attempts.items()):
        recent = [stamp for stamp in attempts if now - stamp < 60]
        if recent:
            bridge_attempts[key] = recent
        else:
            bridge_attempts.pop(key, None)

def bridge_auth_header(value: str | None) -> None:
    if not value or not value.lower().startswith("bearer "):
        raise HTTPException(401, "Sessão temporária ausente.")
    token = value[7:].strip()
    if not token:
        raise HTTPException(401, "Sessão temporária ausente.")
    digest = _sha256(token)
    now = datetime.now(timezone.utc).timestamp()
    with lock:
        _cleanup_bridge(now)
        expiry = bridge_tokens.get(digest)
    if expiry is None or expiry <= now:
        raise HTTPException(401, "Sessão temporária expirada. Gere um novo código no StudyBoard.")

BRIDGE_HTML = r"""<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StudyBoard — Ponte temporária</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:28px 16px;background:#f4f6fb;color:#202538;font:15px system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:680px;margin:30px auto;background:#fff;border:1px solid #e3e7f0;border-radius:16px;padding:24px;box-shadow:0 12px 36px #24304d12}
h1{font-size:22px;margin:0 0 8px}p{color:#69738b;line-height:1.55}label{display:block;font-size:13px;font-weight:650;margin:16px 0 6px}
input,textarea{width:100%;border:1px solid #dce1ec;border-radius:9px;padding:11px;font:14px ui-monospace,monospace;color:#293149}
textarea{min-height:145px;resize:vertical}button{border:0;border-radius:9px;background:#4263eb;color:white;padding:11px 16px;font-weight:700;cursor:pointer;margin-top:12px}
button.secondary{background:#edf1ff;color:#4058bd;margin-left:7px}.muted{font-size:12px;color:#929bad}.panel{padding:15px;background:#f8f9fd;border:1px solid #e9edf5;border-radius:11px;margin-top:18px}
#result{white-space:pre-wrap;overflow-wrap:anywhere;background:#171d2c;color:#e7ecff;padding:13px;border-radius:9px;min-height:48px;font:12px ui-monospace,monospace}
.hidden{display:none}.warning{border-left:3px solid #e5aa38;padding:9px 12px;background:#fff9eb;color:#755a25;font-size:12px}
</style></head>
<body><main>
<h1>StudyBoard — conexão temporária</h1>
<p>Esta página aceita um código de pareamento de uso único. Ele cria uma sessão limitada por 30 minutos, sem revelar o token principal do StudyBoard.</p>
<div id="connect" class="panel">
<label for="code">Código gerado no StudyBoard</label>
<input id="code" maxlength="12" autocomplete="off" placeholder="Ex.: ABCDE234FGHJ">
<button id="connectBtn">Conectar temporariamente</button>
<p class="muted">O código expira em 3 minutos e só pode ser usado uma vez.</p>
</div>
<div id="commands" class="panel hidden">
<strong>Conexão temporária ativa</strong>
<p class="muted">Permissões: ler o quadro, adicionar cartões, mover e excluir um cartão individual. Limpar o quadro não está disponível.</p>
<div class="warning">Não compartilhe esta sessão. Ela expira automaticamente em 30 minutos.</div>
<label for="payload">Comando JSON</label>
<textarea id="payload">{"action":"add_formula","latex":"x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}","label":"Fórmula de Bhaskara"}</textarea>
<button id="executeBtn">Executar comando</button><button class="secondary" id="readBtn">Ler quadro</button>
</div>
<h2 style="font-size:15px;margin:20px 0 8px">Resultado</h2><div id="result">Aguardando conexão.</div>
</main>
<script>
(() => {
 const KEY="studyboardBridgeSession";
 const $=id=>document.getElementById(id);
 let bridgeToken=sessionStorage.getItem(KEY)||"";
 const showConnected=()=>{$("connect").classList.add("hidden");$("commands").classList.remove("hidden");};
 if(bridgeToken) showConnected();
 const output=(value)=>{$("result").textContent=typeof value==="string"?value:JSON.stringify(value,null,2);};
 $("connectBtn").addEventListener("click",async()=>{
   const code=$("code").value.trim().toUpperCase();
   if(!code){output("Informe o código de pareamento.");return;}
   $("connectBtn").disabled=true;
   try{
     const response=await fetch("/api/bridge/redeem",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code})});
     const data=await response.json();
     if(!response.ok) throw new Error(data.detail||"Não foi possível parear.");
     bridgeToken=data.access_token;sessionStorage.setItem(KEY,bridgeToken);showConnected();
     output({status:"conectado",expires_in_minutes:Math.round(data.expires_in/60),permissions:data.permissions});
   }catch(error){output(error.message);}finally{$("connectBtn").disabled=false;}
 });
 async function api(path,options={}){
   const response=await fetch(path,{...options,headers:{...(options.headers||{}),Authorization:"Bearer "+bridgeToken}});
   const data=await response.json().catch(()=>({detail:"Resposta inválida do servidor."}));
   if(!response.ok) throw new Error(data.detail||"Falha na solicitação.");
   return data;
 }
 $("executeBtn").addEventListener("click",async()=>{
   $("executeBtn").disabled=true;
   try{const payload=JSON.parse($("payload").value);output(await api("/api/bridge/command",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)}));}
   catch(error){output(error.message);}finally{$("executeBtn").disabled=false;}
 });
 $("readBtn").addEventListener("click",async()=>{
   try{const board=await api("/api/bridge/state");output({revision:board.revision,elements:board.elements,strokes_count:board.strokes.length});}
   catch(error){output(error.message);}
 });
})();
</script></body></html>"""

@app.get("/bridge", response_class=HTMLResponse)
async def bridge_page():
    return BRIDGE_HTML

@app.post("/api/bridge/code")
async def create_bridge_code(authorization: str | None = Header(default=None)):
    auth_header(authorization, "board:write")
    now = datetime.now(timezone.utc).timestamp()
    with lock:
        _cleanup_bridge(now)
        code = "".join(secrets.choice(BRIDGE_ALPHABET) for _ in range(12))
        bridge_codes[_sha256(code)] = now + BRIDGE_CODE_TTL
    return {"code": code, "expires_in": BRIDGE_CODE_TTL, "uses": 1}

@app.post("/api/bridge/redeem")
async def redeem_bridge_code(request: Request):
    try:
        payload = await request.json()
        code = str(payload.get("code", "")).strip().upper() if isinstance(payload, dict) else ""
    except Exception:
        code = ""
    if not re.fullmatch(r"[A-HJ-NP-Z2-9]{12}", code):
        raise HTTPException(400, "Código de pareamento inválido.")
    now = datetime.now(timezone.utc).timestamp()
    ip = request.client.host if request.client else "unknown"
    with lock:
        _cleanup_bridge(now)
        recent = bridge_attempts.setdefault(ip, [])
        recent.append(now)
        if len(recent) > 8:
            raise HTTPException(429, "Muitas tentativas. Aguarde um minuto.")
        expiry = bridge_codes.pop(_sha256(code), None)
        if expiry is None or expiry <= now:
            raise HTTPException(401, "Código inválido, expirado ou já utilizado.")
        access_token = secrets.token_urlsafe(32)
        bridge_tokens[_sha256(access_token)] = now + BRIDGE_TOKEN_TTL
    return {
        "access_token": access_token,
        "expires_in": BRIDGE_TOKEN_TTL,
        "permissions": ["read_board", "add_text", "add_formula", "add_question", "add_youtube_video", "move_element", "delete_element"],
    }

@app.get("/api/bridge/state")
async def bridge_get_state(authorization: str | None = Header(default=None)):
    bridge_auth_header(authorization)
    return snapshot()

@app.post("/api/bridge/command")
async def bridge_command(request: Request, authorization: str | None = Header(default=None)):
    bridge_auth_header(authorization)
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("O comando precisa ser um objeto JSON.")
        action = payload.get("action")
        if action == "add_text":
            item = add("text", text_value(payload.get("text"), "Texto"),
                       x=payload.get("x"), y=payload.get("y"))
        elif action == "add_formula":
            item = add("formula", text_value(payload.get("latex"), "Fórmula", 5000),
                       label=text_value(payload.get("label", "Expressão matemática"), "Rótulo", 120),
                       x=payload.get("x"), y=payload.get("y"))
        elif action == "add_question":
            answer = payload.get("answer", "")
            if not isinstance(answer, str) or len(answer) > 12000:
                raise ValueError("Resposta inválida ou muito longa.")
            item = add("question", text_value(payload.get("question"), "Enunciado"),
                       title=text_value(payload.get("title", "Questão para praticar"), "Título", 120),
                       answer=answer, x=payload.get("x"), y=payload.get("y"))
        elif action == "add_youtube_video":
            url = text_value(payload.get("url"), "Link", 1000)
            video_id(url)
            item = add("video", "", title=text_value(payload.get("title", "Vídeo de estudo"), "Título", 120),
                       url=url, x=payload.get("x"), y=payload.get("y"))
        elif action == "move_element":
            element_id = text_value(payload.get("element_id"), "ID", 100)
            with lock:
                item = next((entry for entry in state["elements"] if entry.get("id") == element_id), None)
                if item is None:
                    raise ValueError("Cartão não encontrado.")
                item["x"], item["y"] = coord(payload.get("x"), "x"), coord(payload.get("y"), "y")
                item = item.copy()
                changed()
        elif action == "delete_element":
            element_id = text_value(payload.get("element_id"), "ID", 100)
            with lock:
                before = len(state["elements"])
                state["elements"] = [entry for entry in state["elements"] if entry.get("id") != element_id]
                if len(state["elements"]) == before:
                    raise ValueError("Cartão não encontrado.")
                changed()
            item = {"deleted_id": element_id}
        else:
            raise ValueError("Ação não permitida nesta ponte.")
        return {"ok": True, "result": item, "revision": snapshot()["revision"]}
    except HTTPException:
        raise
    except (ValueError, TypeError, KeyError) as exc:
        raise HTTPException(400, str(exc)) from exc


if __name__ == "__main__":
    # Disable Gradio 6 SSR/Node proxy in Spaces. The Python server must bind directly to port 7860.
    demo.launch(
        server_name="0.0.0.0",
        server_port=7860,
        mcp_server=True,
        ssr_mode=False,
        show_error=True,
    )
