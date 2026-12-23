"""StudyBoard MCP + web server.

Runs the StudyBoard web UI, a small authenticated board-sync API, and an MCP
server on the same origin. The browser polls the API so MCP actions appear on
the open board without exposing an unauthenticated write endpoint.
"""
from __future__ import annotations

import hmac
import json
import math
import os
import re
import tempfile
import threading
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from mcp.server import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from dotenv import load_dotenv
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env", override=False)
DATA_DIR = Path(os.getenv("STUDYBOARD_DATA_DIR", ROOT / "data"))
STATE_FILE = DATA_DIR / "board.json"
ACCESS_TOKEN = os.getenv("STUDYBOARD_ACCESS_TOKEN", "").strip()
ALLOWED_HOSTS = [
    item.strip()
    for item in os.getenv(
        "STUDYBOARD_ALLOWED_HOSTS",
        "localhost,localhost:*,127.0.0.1,127.0.0.1:*",
    ).split(",")
    if item.strip()
]
MAX_ELEMENTS = 1000
MAX_STROKES = 3000
MAX_TEXT_LENGTH = 12000
MAX_LATEX_LENGTH = 5000


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def clean_text(value: str, *, field: str, limit: int = MAX_TEXT_LENGTH) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} precisa ser texto.")
    value = value.strip()
    if not value:
        raise ValueError(f"{field} não pode ficar vazio.")
    if len(value) > limit:
        raise ValueError(f"{field} excede o limite de {limit} caracteres.")
    return value


def valid_coordinate(value: float, field: str) -> float:
    try:
        coordinate = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Coordenada {field} inválida.") from exc
    if not math.isfinite(coordinate) or abs(coordinate) > 100_000:
        raise ValueError(f"Coordenada {field} fora do intervalo permitido.")
    return coordinate


def youtube_video_id(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in {"https", "http"}:
        raise ValueError("O link precisa usar HTTP ou HTTPS.")
    video_id = ""
    if host in {"youtu.be", "www.youtu.be"}:
        video_id = parsed.path.strip("/").split("/")[0]
    elif host in {"youtube.com", "www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"}:
        if parsed.path == "/watch":
            from urllib.parse import parse_qs
            video_id = parse_qs(parsed.query).get("v", [""])[0]
        else:
            match = re.match(r"^/(?:embed|shorts|live)/([^/?]+)", parsed.path)
            video_id = match.group(1) if match else ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,20}", video_id):
        raise ValueError("Não reconheci esse endereço como um vídeo do YouTube.")
    return video_id


class BoardStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.lock = threading.RLock()
        self.data: dict[str, Any] = {
            "app": "StudyBoard",
            "version": 1,
            "revision": 0,
            "updated_at": utc_now(),
            "elements": [],
            "strokes": [],
            "view": {"x": 0, "y": 0, "scale": 1},
        }
        self._load()

    def _load(self) -> None:
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
            if payload.get("app") == "StudyBoard":
                self.data.update(payload)
        except FileNotFoundError:
            return
        except (OSError, json.JSONDecodeError, AttributeError):
            # Preserve a usable empty board; the damaged file is not overwritten
            # until the next successful user action.
            return

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(self.data, ensure_ascii=False, indent=2)
        fd, temporary = tempfile.mkstemp(prefix="board-", suffix=".tmp", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                file.write(payload)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def _changed(self) -> dict[str, Any]:
        self.data["revision"] = int(self.data.get("revision", 0)) + 1
        self.data["updated_at"] = utc_now()
        self._save()
        return self.get_state()

    def get_state(self) -> dict[str, Any]:
        with self.lock:
            return json.loads(json.dumps(self.data, ensure_ascii=False))

    def replace_state(self, payload: dict[str, Any]) -> dict[str, Any]:
        elements = payload.get("elements", [])
        strokes = payload.get("strokes", [])
        has_view = "view" in payload
        view = payload.get("view")
        if not isinstance(elements, list) or len(elements) > MAX_ELEMENTS:
            raise ValueError(f"O quadro pode ter até {MAX_ELEMENTS} cartões.")
        if not isinstance(strokes, list) or len(strokes) > MAX_STROKES:
            raise ValueError(f"O quadro pode ter até {MAX_STROKES} traços.")
        if has_view and not isinstance(view, dict):
            raise ValueError("A configuração de visualização é inválida.")
        with self.lock:
            self.data["elements"] = elements
            self.data["strokes"] = strokes
            if has_view:
                self.data["view"] = {
                    "x": valid_coordinate(view.get("x", 0), "x"),
                    "y": valid_coordinate(view.get("y", 0), "y"),
                    "scale": max(0.25, min(2.5, float(view.get("scale", 1)))),
                }
            return self._changed()

    def add_element(
        self,
        kind: str,
        content: str,
        *,
        title: str = "",
        answer: str = "",
        url: str = "",
        label: str = "",
        x: float | None = None,
        y: float | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            if len(self.data["elements"]) >= MAX_ELEMENTS:
                raise ValueError("O quadro atingiu o limite de cartões.")
            index = len(self.data["elements"])
            element: dict[str, Any] = {
                "id": f"mcp_{int(datetime.now().timestamp() * 1000)}_{index}",
                "type": kind,
                "x": valid_coordinate(x if x is not None else 90 + (index % 4) * 270, "x"),
                "y": valid_coordinate(y if y is not None else 90 + (index // 4) * 210, "y"),
                "content": content,
            }
            if title:
                element["title"] = title
            if answer:
                element["answer"] = answer
            if url:
                element["url"] = url
            if label:
                element["label"] = label
            self.data["elements"].append(element)
            self._changed()
            return element.copy()

    def move_element(self, element_id: str, x: float, y: float) -> dict[str, Any]:
        with self.lock:
            for element in self.data["elements"]:
                if element.get("id") == element_id:
                    element["x"] = valid_coordinate(x, "x")
                    element["y"] = valid_coordinate(y, "y")
                    self._changed()
                    return element.copy()
        raise ValueError("Não encontrei esse cartão no quadro.")

    def delete_element(self, element_id: str) -> str:
        with self.lock:
            original = len(self.data["elements"])
            self.data["elements"] = [
                element for element in self.data["elements"]
                if element.get("id") != element_id
            ]
            if len(self.data["elements"]) == original:
                raise ValueError("Não encontrei esse cartão no quadro.")
            self._changed()
        return f"Cartão {element_id} removido."

    def clear(self) -> str:
        with self.lock:
            self.data["elements"] = []
            self.data["strokes"] = []
            self._changed()
        return "O quadro foi limpo."


store = BoardStore(STATE_FILE)
mcp = MCPServer("StudyBoard")


@mcp.tool()
def board_get_state() -> dict[str, Any]:
    """Lê o conteúdo atual do quadro: cartões, desenhos, zoom e revisão."""
    return store.get_state()


@mcp.tool()
def board_add_text(text: str, x: float | None = None, y: float | None = None) -> dict[str, Any]:
    """Adiciona uma anotação de texto ao quadro."""
    text = clean_text(text, field="Texto")
    return store.add_element("text", text, x=x, y=y)


@mcp.tool()
def board_add_formula(
    latex: str,
    label: str = "Expressão matemática",
    x: float | None = None,
    y: float | None = None,
) -> dict[str, Any]:
    """Adiciona uma fórmula matemática em LaTeX ao quadro."""
    latex = clean_text(latex, field="Fórmula", limit=MAX_LATEX_LENGTH)
    return store.add_element("formula", latex, label=clean_text(label, field="Rótulo", limit=120), x=x, y=y)


@mcp.tool()
def board_add_question(
    question: str,
    answer: str = "",
    title: str = "Questão para praticar",
    x: float | None = None,
    y: float | None = None,
) -> dict[str, Any]:
    """Cria um cartão de exercício; a resposta pode ficar oculta no quadro."""
    question = clean_text(question, field="Enunciado")
    answer = answer.strip()
    if len(answer) > MAX_TEXT_LENGTH:
        raise ValueError("A resposta é muito longa.")
    title = clean_text(title, field="Título", limit=120)
    return store.add_element("question", question, title=title, answer=answer, x=x, y=y)


@mcp.tool()
def board_add_youtube_video(
    url: str,
    title: str = "Vídeo de estudo",
    x: float | None = None,
    y: float | None = None,
) -> dict[str, Any]:
    """Adiciona um vídeo do YouTube ao quadro, se a incorporação estiver liberada."""
    url = clean_text(url, field="Link", limit=1000)
    youtube_video_id(url)
    title = clean_text(title, field="Título", limit=120)
    return store.add_element("video", "", url=url, title=title, x=x, y=y)


@mcp.tool()
def board_move_element(element_id: str, x: float, y: float) -> dict[str, Any]:
    """Move um cartão existente para uma posição do quadro."""
    element_id = clean_text(element_id, field="ID", limit=100)
    return store.move_element(element_id, x, y)


@mcp.tool()
def board_delete_element(element_id: str) -> str:
    """Remove um cartão específico do quadro."""
    element_id = clean_text(element_id, field="ID", limit=100)
    return store.delete_element(element_id)


@mcp.tool()
def board_clear(confirm: bool = False) -> str:
    """Apaga todos os cartões e desenhos. Exige confirm=true."""
    if confirm is not True:
        raise ValueError("Confirme a limpeza enviando confirm=true.")
    return store.clear()


async def health(_: Request) -> Response:
    return JSONResponse({
        "status": "ok",
        "service": "StudyBoard",
        "mcp": "/mcp/",
        "authentication_configured": bool(ACCESS_TOKEN),
    })


async def get_board(_: Request) -> Response:
    return JSONResponse(store.get_state())


async def put_board(request: Request) -> Response:
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("O corpo da solicitação precisa ser um objeto JSON.")
        result = store.replace_state(payload)
        return JSONResponse(result)
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


async def homepage(_: Request) -> Response:
    return FileResponse(ROOT / "index.html")


async def asset(request: Request) -> Response:
    name = request.url.path.lstrip("/")
    allowed = {"styles.css", "app.js", "sync.js"}
    if name not in allowed:
        return Response("Not found", status_code=404)
    path = ROOT / name
    if not path.is_file():
        return Response("Not found", status_code=404)
    media = "text/javascript; charset=utf-8" if name.endswith(".js") else "text/css; charset=utf-8"
    return FileResponse(path, media_type=media)


class BearerAuthMiddleware:
    """Protect both MCP actions and board-sync routes with one shared secret."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        protected = path == "/mcp" or path.startswith("/mcp/") or path.startswith("/api/")
        if not protected:
            await self.app(scope, receive, send)
            return

        headers = dict(scope.get("headers", []))
        if not ACCESS_TOKEN:
            response = JSONResponse(
                {"error": "Configure STUDYBOARD_ACCESS_TOKEN antes de usar as ferramentas."},
                status_code=503,
            )
            await response(scope, receive, send)
            return

        supplied = headers.get(b"authorization", b"").decode("latin-1")
        expected = f"Bearer {ACCESS_TOKEN}"
        if not hmac.compare_digest(supplied, expected):
            response = JSONResponse({"error": "Token ausente ou inválido."}, status_code=401)
            await response(scope, receive, send)
            return

        await self.app(scope, receive, send)


transport_security = TransportSecuritySettings(
    allowed_hosts=ALLOWED_HOSTS,
)
mcp_asgi = mcp.streamable_http_app(transport_security=transport_security)


@asynccontextmanager
async def lifespan(_: Starlette):
    async with mcp.session_manager.run():
        yield


routes = [
    Route("/health", health, methods=["GET"]),
    Route("/api/board", get_board, methods=["GET"]),
    Route("/api/board", put_board, methods=["PUT"]),
    Route("/", homepage, methods=["GET"]),
    Route("/styles.css", asset, methods=["GET"]),
    Route("/app.js", asset, methods=["GET"]),
    Route("/sync.js", asset, methods=["GET"]),
    Mount("/", app=mcp_asgi, name="mcp"),
]

app = BearerAuthMiddleware(Starlette(routes=routes, lifespan=lifespan))
