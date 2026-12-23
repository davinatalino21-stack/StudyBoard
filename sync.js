(() => {
  "use strict";

  const TOKEN_KEY = "studyboardAccessToken";
  const API_BASE = "https://davidumbproxmax-studyboard-backend.hf.space";
  let token = sessionStorage.getItem(TOKEN_KEY) || "";
  let lastRevision = null;
  let connected = false;
  let syncing = false;
  let localPending = false;
  let pollTimer = null;
  let pushTimer = null;
  let prompted = false;

  const status = document.getElementById("syncStatus");
  const pairButton = document.getElementById("pairChatgptBtn");
  const pairPanel = document.getElementById("pairCodePanel");
  const pairCodeText = document.getElementById("pairCodeText");
  const pairExpiry = document.getElementById("pairCodeExpiry");
  const copyPairButton = document.getElementById("copyPairCodeBtn");
  const statusText = (message) => { if (status) status.textContent = message; };

  if (window.location.protocol === "file:") {
    statusText("Abra pelo servidor para sincronizar");
    return;
  }

  function headers(extra = {}) {
    return {
      ...extra,
      ...(token ? { Authorization: "Bearer " + token } : {})
    };
  }

  async function request(path, options = {}) {
    const url = new URL(path, API_BASE);
    return fetch(url.toString(), { ...options, headers: headers(options.headers || {}) });
  }

  function contentSnapshot(snapshot) {
    return {
      elements: Array.isArray(snapshot?.elements) ? snapshot.elements : [],
      strokes: Array.isArray(snapshot?.strokes) ? snapshot.strokes : []
    };
  }

  async function ensureToken() {
    if (token || prompted) return Boolean(token);
    prompted = true;
    const entered = window.prompt("Digite o token de acesso configurado no servidor StudyBoard:");
    if (!entered || !entered.trim()) {
      statusText("Aguardando token de acesso");
      return false;
    }
    token = entered.trim();
    sessionStorage.setItem(TOKEN_KEY, token);
    return true;
  }

  async function initialConnect() {
    try {
      let response = await request("/api/board");
      if (response.status === 401) {
        token = "";
        sessionStorage.removeItem(TOKEN_KEY);
        prompted = false;
        if (!await ensureToken()) return;
        response = await request("/api/board");
      }
      if (response.status === 503) {
        statusText("Configure o token do servidor");
        return;
      }
      if (!response.ok) {
        if (response.status === 401) {
          token = "";
          sessionStorage.removeItem(TOKEN_KEY);
          statusText("Token inválido");
        } else {
          statusText("Servidor indisponível");
        }
        return;
      }

      const remote = await response.json();
      const local = window.StudyBoard.getState();
      const localHasContent = local.elements.length > 0 || local.strokes.length > 0;

      if (Number(remote.revision || 0) > 0) {
        window.StudyBoard.replaceState(remote);
        lastRevision = Number(remote.revision || 0);
      } else if (localHasContent) {
        await pushLocal(local);
      } else {
        lastRevision = 0;
      }
      connected = true;
      statusText("Sincronização conectada");
      clearInterval(pollTimer);
      pollTimer = setInterval(pollRemote, 2500);
    } catch (_) {
      statusText("Servidor não conectado");
    }
  }

  async function pushLocal(snapshot) {
    if (!token || syncing) {
      localPending = true;
      return;
    }
    syncing = true;
    localPending = false;
    try {
      const response = await request("/api/board", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(contentSnapshot(snapshot))
      });
      if (response.status === 401) {
        connected = false;
        sessionStorage.removeItem(TOKEN_KEY);
        token = "";
        statusText("Token expirado ou inválido");
        return;
      }
      if (!response.ok) throw new Error("sync failed");
      const remote = await response.json();
      lastRevision = Number(remote.revision || 0);
      connected = true;
      statusText("Sincronização conectada");
    } catch (_) {
      statusText("Falha ao sincronizar");
    } finally {
      syncing = false;
      if (localPending) schedulePush(window.StudyBoard.getState());
    }
  }

  function schedulePush(snapshot) {
    localPending = true;
    const content = contentSnapshot(snapshot || window.StudyBoard.getState());
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => pushLocal(content), 350);
  }

  async function pollRemote() {
    if (!connected || syncing || localPending) return;
    try {
      const response = await request("/api/board");
      if (response.status === 401) {
        connected = false;
        clearInterval(pollTimer);
        statusText("Reconecte com seu token");
        return;
      }
      if (!response.ok) return;
      const remote = await response.json();
      const revision = Number(remote.revision || 0);
      if (lastRevision !== null && revision !== lastRevision) {
        window.StudyBoard.replaceState(remote);
        lastRevision = revision;
        statusText("Quadro atualizado pelo ChatGPT");
      }
    } catch (_) {
      statusText("Tentando reconectar…");
    }
  }

  window.addEventListener("studyboard:local-change", (event) => {
    if (!connected) return;
    schedulePush(event.detail || window.StudyBoard.getState());
  });

  if (pairButton) {
    pairButton.addEventListener("click", async () => {
      if (!token && !await ensureToken()) return;
      pairButton.disabled = true;
      pairButton.textContent = "Gerando código…";
      try {
        const response = await request("/api/bridge/code", { method: "POST" });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.detail || "Não foi possível gerar o código.");
        pairCodeText.textContent = data.code;
        pairExpiry.textContent = "Válido por 3 minutos · uso único";
        pairPanel.hidden = false;
        pairButton.textContent = "Gerar outro código";
      } catch (error) {
        pairExpiry.textContent = error.message || "Falha ao gerar o código.";
        pairPanel.hidden = false;
        pairButton.textContent = "Tentar novamente";
      } finally {
        pairButton.disabled = false;
      }
    });
  }
  if (copyPairButton) {
    copyPairButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pairCodeText.textContent);
        copyPairButton.textContent = "Copiado!";
      } catch (_) {
        pairExpiry.textContent = "Selecione e copie o código manualmente.";
      }
    });
  }

  // Authenticated request for handwritten formula recognition.
  window.StudyBoardAI = Object.freeze({
    async recognize(imageBlob) {
      if (!imageBlob) throw new Error("Imagem da expressão não informada.");
      if (!token && !await ensureToken()) throw new Error("Conecte o StudyBoard ao servidor para usar a IA.");
      const response = await request("/api/recognize", {
        method: "POST",
        headers: { "Content-Type": imageBlob.type || "image/png" },
        body: imageBlob
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || "O servidor de IA não respondeu corretamente.");
      return data;
    }
  });

  initialConnect();
})();