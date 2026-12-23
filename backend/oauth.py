from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import time
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.middleware.base import BaseHTTPMiddleware

ISSUER = os.getenv(
    "STUDYBOARD_OAUTH_ISSUER",
    "https://davidumbproxmax-studyboard-backend.hf.space",
).rstrip("/")
RESOURCE = ISSUER + "/gradio_api/mcp/"
PROTECTED_RESOURCE_URL = ISSUER + "/.well-known/oauth-protected-resource"
SCOPES = {
    "board:read": "Consultar os cartões e o estado do quadro StudyBoard",
    "board:write": "Adicionar, mover e excluir cartões individuais",
}
AUTH_CODE_TTL = 300
ACCESS_TOKEN_TTL = 3600
REFRESH_TOKEN_TTL = 30 * 24 * 3600
MAX_LOGIN_ATTEMPTS = 8
RATE_WINDOW = 60

oauth_codes: dict[str, dict] = {}
oauth_pending: dict[str, dict] = {}
oauth_refresh_used: set[str] = set()
oauth_login_attempts: dict[str, list[float]] = {}
oauth_register_attempts: dict[str, list[float]] = {}


def _access_secret() -> str:
    return os.getenv("STUDYBOARD_ACCESS_TOKEN", "").strip()


def _signing_key() -> bytes:
    secret = _access_secret()
    if not secret:
        raise ValueError("O StudyBoard não tem STUDYBOARD_ACCESS_TOKEN configurado.")
    return hashlib.sha256(("StudyBoard OAuth 2.1 v1:" + secret).encode("utf-8")).digest()


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _json_b64(value: dict) -> str:
    return _b64url(json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8"))


def _sign(value: str) -> str:
    return _b64url(hmac.new(_signing_key(), value.encode("ascii"), hashlib.sha256).digest())


def _make_jwt(claims: dict) -> str:
    header = _json_b64({"alg": "HS256", "typ": "JWT"})
    payload = _json_b64(claims)
    signing_input = header + "." + payload
    return signing_input + "." + _sign(signing_input)


def _read_jwt(token: str) -> dict:
    try:
        header_part, payload_part, signature = token.split(".")
        signing_input = header_part + "." + payload_part
        expected = _sign(signing_input)
        if not hmac.compare_digest(signature, expected):
            raise ValueError("Assinatura do token inválida.")
        header = json.loads(_b64decode(header_part))
        claims = json.loads(_b64decode(payload_part))
        if header != {"alg": "HS256", "typ": "JWT"} or not isinstance(claims, dict):
            raise ValueError("Token OAuth inválido.")
        now = int(time.time())
        if int(claims.get("exp", 0)) <= now or int(claims.get("nbf", 0)) > now + 30:
            raise ValueError("Token OAuth expirado ou ainda não válido.")
        if claims.get("iss") != ISSUER:
            raise ValueError("Emissor do token inválido.")
        return claims
    except (ValueError, TypeError, KeyError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError("Token OAuth inválido ou expirado.") from exc


def verify_bearer(header_value: str | None, required_scope: str | None = None) -> dict:
    if not header_value or not header_value.lower().startswith("bearer "):
        raise ValueError("Envie Authorization: Bearer <token>.")
    token = header_value[7:].strip()
    if not token:
        raise ValueError("Token ausente.")
    static_token = _access_secret()
    if static_token and hmac.compare_digest(token.encode("utf-8"), static_token.encode("utf-8")):
        return {"sub": "studyboard-owner", "scope": "board:read board:write", "token_use": "static"}
    claims = _read_jwt(token)
    expected_audiences = {RESOURCE, RESOURCE.rstrip("/")}
    if claims.get("token_use") != "access" or claims.get("aud") not in expected_audiences:
        raise ValueError("Token não foi emitido para o StudyBoard.")
    granted = set(str(claims.get("scope", "")).split())
    if required_scope and required_scope not in granted:
        raise ValueError("O token não possui o escopo necessário: " + required_scope)
    return claims


def _cleanup(now: float) -> None:
    for key, value in list(oauth_codes.items()):
        if value["expires_at"] <= now:
            oauth_codes.pop(key, None)
    for key, value in list(oauth_pending.items()):
        if value["expires_at"] <= now:
            oauth_pending.pop(key, None)
    for collection in (oauth_login_attempts, oauth_register_attempts):
        for ip, stamps in list(collection.items()):
            recent = [stamp for stamp in stamps if now - stamp < RATE_WINDOW]
            if recent:
                collection[ip] = recent
            else:
                collection.pop(ip, None)


def _rate_limit(collection: dict[str, list[float]], ip: str, now: float, maximum: int) -> bool:
    stamps = collection.setdefault(ip, [])
    stamps[:] = [stamp for stamp in stamps if now - stamp < RATE_WINDOW]
    stamps.append(now)
    return len(stamps) <= maximum


def _parse_form(raw: bytes) -> dict[str, str]:
    parsed = parse_qs(raw.decode("utf-8", errors="replace"), keep_blank_values=True)
    return {key: values[-1] for key, values in parsed.items() if values}


def _valid_redirect_uri(uri: str) -> bool:
    try:
        parts = urlsplit(uri)
        if parts.scheme != "https" or parts.hostname != "chatgpt.com":
            return False
        if parts.port not in (None, 443) or parts.username or parts.password or parts.query or parts.fragment:
            return False
        if parts.path == "/connector_platform_oauth_redirect":
            return True
        return bool(re.fullmatch(r"/connector/oauth/[A-Za-z0-9_-]{1,128}", parts.path))
    except ValueError:
        return False


def _client_id_from_registration(body: dict) -> tuple[str, dict]:
    redirect_uris = body.get("redirect_uris")
    if not isinstance(redirect_uris, list) or not 1 <= len(redirect_uris) <= 5:
        raise ValueError("Informe de 1 a 5 redirect_uris válidas.")
    if any(not isinstance(uri, str) or not _valid_redirect_uri(uri) for uri in redirect_uris):
        raise ValueError("A URI de retorno precisa ser HTTPS e pertencer ao ChatGPT.")
    if body.get("token_endpoint_auth_method", "none") != "none":
        raise ValueError("Este servidor aceita clientes públicos com PKCE (token_endpoint_auth_method=none).")
    if not set(body.get("grant_types", ["authorization_code", "refresh_token"])).issubset({"authorization_code", "refresh_token"}):
        raise ValueError("Grant type não permitido.")
    if not set(body.get("response_types", ["code"])).issubset({"code"}):
        raise ValueError("Response type não permitido.")
    client_data = {
        "name": str(body.get("client_name") or "ChatGPT")[:100],
        "redirect_uris": sorted(set(redirect_uris)),
        "iat": int(time.time()),
        "nonce": secrets.token_urlsafe(12),
    }
    encoded = _json_b64(client_data)
    client_id = "sb_" + encoded + "." + _sign("client:" + encoded)
    return client_id, client_data


def _registered_client(client_id: str) -> dict:
    try:
        prefix, encoded, signature = client_id.split("_", 1)[0], client_id[3:].rsplit(".", 1)[0], client_id.rsplit(".", 1)[1]
        if prefix != "sb":
            raise ValueError("Cliente OAuth desconhecido.")
        expected = _sign("client:" + encoded)
        if not hmac.compare_digest(signature, expected):
            raise ValueError("Identificador de cliente inválido.")
        data = json.loads(_b64decode(encoded))
        if not isinstance(data, dict) or not isinstance(data.get("redirect_uris"), list):
            raise ValueError("Registro de cliente inválido.")
        if any(not _valid_redirect_uri(uri) for uri in data["redirect_uris"]):
            raise ValueError("URI de retorno não autorizada.")
        return data
    except (ValueError, IndexError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError("Cliente OAuth não registrado ou inválido.") from exc


def _validate_authorize_params(params: dict[str, str]) -> dict:
    if params.get("response_type") != "code":
        raise ValueError("Somente response_type=code é aceito.")
    if params.get("code_challenge_method") != "S256":
        raise ValueError("PKCE com S256 é obrigatório.")
    challenge = params.get("code_challenge", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", challenge):
        raise ValueError("code_challenge inválido.")
    state = params.get("state", "")
    if not state or len(state) > 2048:
        raise ValueError("O parâmetro state é obrigatório.")
    resource = params.get("resource", "")
    if resource not in (RESOURCE, RESOURCE.rstrip("/")):
        raise ValueError("O recurso solicitado não corresponde ao servidor StudyBoard.")
    client = _registered_client(params.get("client_id", ""))
    redirect_uri = params.get("redirect_uri", "")
    if redirect_uri not in client["redirect_uris"]:
        raise ValueError("redirect_uri não registrada para este cliente.")
    requested = set(params.get("scope", "board:read board:write").split())
    if not requested or not requested.issubset(SCOPES):
        raise ValueError("Escopo solicitado não permitido.")
    return {
        "client_id": params["client_id"],
        "client_name": client.get("name", "ChatGPT"),
        "redirect_uri": redirect_uri,
        "state": state,
        "code_challenge": challenge,
        "resource": resource,
        "scopes": sorted(requested),
    }


def _login_page(nonce: str, client_name: str, scopes: list[str], error: str = "") -> str:
    permissions = "".join(
        "<li>" + html.escape(SCOPES[scope]) + "</li>" for scope in scopes if scope in SCOPES
    )
    error_html = (
        '<p class="error">' + html.escape(error) + "</p>" if error else ""
    )
    return """<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autorizar StudyBoard</title><style>
*{box-sizing:border-box}body{margin:0;padding:28px 16px;background:#f3f5fa;color:#202638;font:15px system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:480px;margin:5vh auto;background:white;border:1px solid #e3e7ef;border-radius:16px;padding:28px;box-shadow:0 12px 35px #17233a12}
h1{font-size:23px;margin:0 0 8px}p{color:#69748a;line-height:1.5}.permissions{background:#f7f8fc;border-radius:10px;padding:14px 18px;margin:18px 0}
li{margin:8px 0;color:#364159}label{display:block;font-size:13px;font-weight:650;margin:18px 0 7px}
input{width:100%;padding:12px;border:1px solid #ccd3e0;border-radius:9px;font-size:15px}
button{width:100%;border:0;border-radius:9px;padding:12px;margin-top:16px;background:#3659d9;color:#fff;font-weight:700;font-size:15px;cursor:pointer}
.error{background:#fff1f0;color:#a12b24;padding:10px;border-radius:8px}.small{font-size:12px;color:#8a93a4}
</style></head><body><main>
<h1>Autorizar StudyBoard</h1>
<p>O aplicativo <strong>""" + html.escape(client_name) + """</strong> solicita acesso ao seu quadro StudyBoard.</p>
<div class="permissions"><strong>Permissões solicitadas</strong><ul>""" + permissions + """</ul></div>
""" + error_html + """
<form method="post" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="nonce" value=""" + '"' + html.escape(nonce, quote=True) + '"' + """>
<label for="key">Chave de acesso do StudyBoard</label>
<input id="key" name="studyboard_key" type="password" autocomplete="current-password" required autofocus>
<p class="small">A chave é enviada somente a este servidor por HTTPS. Não a envie em uma conversa.</p>
<button type="submit">Autorizar conexão</button>
</form></main></body></html>"""


def _oauth_json_error(error: str, description: str, status: int = 400) -> JSONResponse:
    return JSONResponse(
        {"error": error, "error_description": description},
        status_code=status,
        headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
    )


def _issue_tokens(client_id: str, resource: str, scopes: list[str]) -> dict:
    now = int(time.time())
    scope_string = " ".join(scopes)
    common = {
        "iss": ISSUER,
        "sub": "studyboard-owner",
        "aud": resource,
        "iat": now,
        "nbf": now - 2,
        "scope": scope_string,
        "client_id": client_id,
    }
    access = _make_jwt({
        **common,
        "exp": now + ACCESS_TOKEN_TTL,
        "jti": secrets.token_urlsafe(18),
        "token_use": "access",
    })
    refresh = _make_jwt({
        **common,
        "aud": "studyboard-oauth-refresh",
        "resource": resource,
        "exp": now + REFRESH_TOKEN_TTL,
        "jti": secrets.token_urlsafe(18),
        "token_use": "refresh",
    })
    return {
        "access_token": access,
        "token_type": "Bearer",
        "expires_in": ACCESS_TOKEN_TTL,
        "refresh_token": refresh,
        "scope": scope_string,
    }


def install_oauth(app: FastAPI) -> None:
    @app.get("/.well-known/oauth-protected-resource")
    async def oauth_protected_resource():
        return {
            "resource": RESOURCE,
            "authorization_servers": [ISSUER],
            "scopes_supported": list(SCOPES),
            "bearer_methods_supported": ["header"],
            "resource_documentation": ISSUER + "/",
        }

    @app.get("/.well-known/oauth-authorization-server")
    async def oauth_authorization_server():
        return {
            "issuer": ISSUER,
            "authorization_response_iss_parameter_supported": False,
            "authorization_endpoint": ISSUER + "/oauth/authorize",
            "token_endpoint": ISSUER + "/oauth/token",
            "registration_endpoint": ISSUER + "/oauth/register",
            "client_id_metadata_document_supported": False,
            "token_endpoint_auth_methods_supported": ["none"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "response_types_supported": ["code"],
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": list(SCOPES),
        }

    @app.post("/oauth/register")
    async def oauth_register(request: Request):
        now = time.time()
        ip = request.client.host if request.client else "unknown"
        _cleanup(now)
        if not _rate_limit(oauth_register_attempts, ip, now, 20):
            return _oauth_json_error("rate_limited", "Muitas solicitações de registro.", 429)
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("Corpo JSON inválido.")
            client_id, client = _client_id_from_registration(body)
        except (ValueError, TypeError) as exc:
            return _oauth_json_error("invalid_client_metadata", str(exc))
        return JSONResponse(
            {
                "client_id": client_id,
                "client_id_issued_at": client["iat"],
                "client_name": client["name"],
                "redirect_uris": client["redirect_uris"],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
                "scope": " ".join(SCOPES),
            },
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/oauth/authorize", response_class=HTMLResponse)
    async def oauth_authorize(request: Request):
        try:
            params = _validate_authorize_params(dict(request.query_params))
            nonce = secrets.token_urlsafe(32)
            now = time.time()
            _cleanup(now)
            oauth_pending[hashlib.sha256(nonce.encode()).hexdigest()] = {
                **params,
                "expires_at": now + AUTH_CODE_TTL,
            }
            return HTMLResponse(
                _login_page(nonce, params["client_name"], params["scopes"]),
                headers={"Cache-Control": "no-store", "Pragma": "no-cache", "Referrer-Policy": "no-referrer"},
            )
        except (ValueError, TypeError) as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/oauth/authorize")
    async def oauth_authorize_submit(request: Request):
        form = _parse_form(await request.body())
        nonce = form.get("nonce", "")
        nonce_hash = hashlib.sha256(nonce.encode()).hexdigest()
        now = time.time()
        _cleanup(now)
        pending = oauth_pending.get(nonce_hash)
        if not pending or pending["expires_at"] <= now:
            raise HTTPException(400, "Solicitação de autorização expirada. Inicie a conexão novamente.")
        ip = request.client.host if request.client else "unknown"
        if not _rate_limit(oauth_login_attempts, ip, now, MAX_LOGIN_ATTEMPTS):
            return HTMLResponse(
                _login_page(nonce, pending["client_name"], pending["scopes"], "Muitas tentativas. Aguarde um minuto."),
                status_code=429,
                headers={"Cache-Control": "no-store"},
            )
        supplied = form.get("studyboard_key", "")
        secret = _access_secret()
        if not secret or not hmac.compare_digest(supplied.encode("utf-8"), secret.encode("utf-8")):
            return HTMLResponse(
                _login_page(nonce, pending["client_name"], pending["scopes"], "Chave de acesso incorreta."),
                status_code=401,
                headers={"Cache-Control": "no-store"},
            )

        code = secrets.token_urlsafe(32)
        oauth_codes[hashlib.sha256(code.encode()).hexdigest()] = {
            **pending,
            "expires_at": now + AUTH_CODE_TTL,
        }
        oauth_pending.pop(nonce_hash, None)
        redirect_parts = urlsplit(pending["redirect_uri"])
        query = parse_qs(redirect_parts.query, keep_blank_values=True)
        query.update({"code": [code], "state": [pending["state"]], "iss": [ISSUER]})
        redirect_url = urlunsplit((
            redirect_parts.scheme,
            redirect_parts.netloc,
            redirect_parts.path,
            urlencode(query, doseq=True),
            redirect_parts.fragment,
        ))
        return RedirectResponse(redirect_url, status_code=303)

    @app.post("/oauth/token")
    async def oauth_token(request: Request):
        form = _parse_form(await request.body())
        grant_type = form.get("grant_type", "")
        client_id = form.get("client_id", "")
        resource = form.get("resource", "")
        if resource not in (RESOURCE, RESOURCE.rstrip("/")):
            return _oauth_json_error("invalid_target", "O parâmetro resource não corresponde ao StudyBoard.")
        try:
            client = _registered_client(client_id)
        except ValueError:
            return _oauth_json_error("invalid_client", "Cliente OAuth inválido.", 401)

        if grant_type == "authorization_code":
            code = form.get("code", "")
            redirect_uri = form.get("redirect_uri", "")
            verifier = form.get("code_verifier", "")
            if not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", verifier):
                return _oauth_json_error("invalid_grant", "code_verifier inválido.")
            if redirect_uri not in client["redirect_uris"]:
                return _oauth_json_error("invalid_grant", "redirect_uri não autorizada.")
            digest = hashlib.sha256(code.encode()).hexdigest()
            grant = oauth_codes.pop(digest, None)
            if not grant or grant["expires_at"] <= time.time():
                return _oauth_json_error("invalid_grant", "Código expirado ou já utilizado.")
            if grant["client_id"] != client_id or grant["redirect_uri"] != redirect_uri:
                return _oauth_json_error("invalid_grant", "Código não corresponde ao cliente ou redirect_uri.")
            if grant["resource"] not in (resource, resource.rstrip("/")):
                return _oauth_json_error("invalid_target", "O recurso não corresponde à autorização.")
            actual_challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
            if not hmac.compare_digest(actual_challenge, grant["code_challenge"]):
                return _oauth_json_error("invalid_grant", "Verificação PKCE falhou.")
            tokens = _issue_tokens(client_id, grant["resource"], grant["scopes"])
            return JSONResponse(tokens, headers={"Cache-Control": "no-store", "Pragma": "no-cache"})

        if grant_type == "refresh_token":
            try:
                claims = _read_jwt(form.get("refresh_token", ""))
            except ValueError:
                return _oauth_json_error("invalid_grant", "Refresh token inválido ou expirado.")
            if claims.get("token_use") != "refresh" or claims.get("aud") != "studyboard-oauth-refresh":
                return _oauth_json_error("invalid_grant", "Refresh token inválido.")
            if claims.get("client_id") != client_id or claims.get("resource") not in (resource, resource.rstrip("/")):
                return _oauth_json_error("invalid_grant", "Refresh token não corresponde a este cliente ou recurso.")
            jti = str(claims.get("jti", ""))
            if not jti or jti in oauth_refresh_used:
                return _oauth_json_error("invalid_grant", "Refresh token já utilizado.")
            oauth_refresh_used.add(jti)
            return JSONResponse(
                _issue_tokens(client_id, claims["resource"], str(claims.get("scope", "")).split()),
                headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
            )

        return _oauth_json_error("unsupported_grant_type", "Use authorization_code ou refresh_token.")


def _tool_scope(tool_name: str) -> str:
    if tool_name in {"board_get_state", "board_gpu_status"}:
        return "board:read"
    return "board:write"


def _security_scheme(tool_name: str) -> dict:
    return {"securitySchemes": [{"type": "oauth2", "scopes": [_tool_scope(tool_name)]}]}


def _patch_tools_list(value: dict) -> dict:
    result = value.get("result") if isinstance(value, dict) else None
    tools = result.get("tools") if isinstance(result, dict) else None
    if isinstance(tools, list):
        for tool in tools:
            if isinstance(tool, dict) and isinstance(tool.get("name"), str):
                meta = tool.get("_meta")
                if not isinstance(meta, dict):
                    meta = {}
                meta.update(_security_scheme(tool["name"]))
                tool["_meta"] = meta
    return value


class MCPAuthMetadataMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        is_mcp = request.url.path.rstrip("/") == "/gradio_api/mcp"
        mcp_request = {}
        if is_mcp and request.method == "POST":
            try:
                mcp_request = json.loads(await request.body())
            except (ValueError, TypeError):
                mcp_request = {}

            if isinstance(mcp_request, dict) and mcp_request.get("method") == "tools/call":
                params = mcp_request.get("params") or {}
                tool_name = params.get("name", "") if isinstance(params, dict) else ""
                scope = _tool_scope(tool_name)
                try:
                    verify_bearer(request.headers.get("authorization"), scope)
                except ValueError:
                    challenge = (
                        'Bearer resource_metadata="' + PROTECTED_RESOURCE_URL +
                        '", scope="' + scope + '"'
                    )
                    body = {
                        "jsonrpc": "2.0",
                        "id": mcp_request.get("id"),
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": "É necessária autorização para usar o StudyBoard. Conecte sua conta e tente novamente.",
                            }],
                            "isError": True,
                            "_meta": {"mcp/www_authenticate": [challenge]},
                        },
                    }
                    return JSONResponse(
                        body,
                        headers={"WWW-Authenticate": challenge, "Cache-Control": "no-store"},
                    )

        response = await call_next(request)
        if is_mcp and mcp_request.get("method") == "tools/list":
            raw = b"".join([chunk async for chunk in response.body_iterator])
            content_type = response.headers.get("content-type", "")
            patched = raw
            try:
                if "text/event-stream" in content_type:
                    lines = raw.decode("utf-8").splitlines()
                    output = []
                    for line in lines:
                        if line.startswith("data:"):
                            data = line[5:].strip()
                            try:
                                parsed = json.loads(data)
                                line = "data: " + json.dumps(_patch_tools_list(parsed), separators=(",", ":"))
                            except (ValueError, TypeError):
                                pass
                        output.append(line)
                    patched = ("\n".join(output) + "\n").encode("utf-8")
                else:
                    parsed = json.loads(raw)
                    patched = json.dumps(_patch_tools_list(parsed), separators=(",", ":")).encode("utf-8")
            except (ValueError, TypeError, UnicodeDecodeError):
                patched = raw
            headers = dict(response.headers)
            headers.pop("content-length", None)
            return Response(
                content=patched,
                status_code=response.status_code,
                headers=headers,
                background=response.background,
            )
        return response


def install_oauth_middleware(app: FastAPI) -> None:
    app.add_middleware(MCPAuthMetadataMiddleware)
