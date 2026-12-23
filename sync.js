(() => {
  "use strict";

  const TOKEN_KEY = "studyboardAccessToken";
  const QUEUE_KEY = "studyboard-sync-queue-v2";
  const API_BASE = "https://davidumbproxmax-studyboard-backend.hf.space";
  let token = sessionStorage.getItem(TOKEN_KEY) || "";
  let lastRevision = null;
  let lastSyncedState = null;
  let connected = false;
  let syncing = false;
  let dirtyDuringSync = false;
  let localPending = false;
  let pendingSnapshot = null;
  let preconnectSnapshot = null;
  let conflictState = null;
  let pollTimer = null;
  let pushTimer = null;
  let pushRetryTimer = null;
  let prompted = false;

  const status = document.getElementById("syncStatus");
  const pairButton = document.getElementById("pairChatgptBtn");
  const pairPanel = document.getElementById("pairCodePanel");
  const pairCodeText = document.getElementById("pairCodeText");
  const pairExpiry = document.getElementById("pairCodeExpiry");
  const copyPairButton = document.getElementById("copyPairCodeBtn");
  const conflictDialog = document.getElementById("syncConflictDialog");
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
    const pages = Array.isArray(snapshot?.pages) && snapshot.pages.length
      ? snapshot.pages.map(page => ({
          id: page.id,
          name: String(page.name || "Página").slice(0, 50),
          elements: Array.isArray(page.elements) ? page.elements : [],
          strokes: Array.isArray(page.strokes) ? page.strokes : []
        }))
      : [{
          id: "page_default",
          name: "Meu quadro",
          elements: Array.isArray(snapshot?.elements) ? snapshot.elements : [],
          strokes: Array.isArray(snapshot?.strokes) ? snapshot.strokes : []
        }];
    const activePageId = pages.some(page => page.id === snapshot?.activePageId)
      ? snapshot.activePageId : pages[0].id;
    const activePage = pages.find(page => page.id === activePageId) || pages[0];
    return {
      elements: activePage.elements,
      strokes: activePage.strokes,
      pages,
      activePageId
    };
  }

  function emptySnapshot() {
    return contentSnapshot({
      elements: [], strokes: [],
      pages: [{ id: "page_default", name: "Meu quadro", elements: [], strokes: [] }],
      activePageId: "page_default"
    });
  }

  function readQueue() {
    try {
      const value = JSON.parse(localStorage.getItem(QUEUE_KEY) || "null");
      if (!value || !value.snapshot) return null;
      return value;
    } catch (_) {
      return null;
    }
  }

  function writeQueue(snapshot) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify({
        baseRevision: lastRevision ?? 0,
        baseSnapshot: lastSyncedState || emptySnapshot(),
        snapshot: contentSnapshot(snapshot),
        queuedAt: new Date().toISOString()
      }));
    } catch (error) {
      statusText("Não foi possível guardar a fila offline");
    }
  }

  function clearQueue() {
    try { localStorage.removeItem(QUEUE_KEY); } catch (_) {}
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

  function sameValue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function diffCollection(operations, oldItems, newItems, pageId, noun) {
    const oldMap = new Map((oldItems || []).map(item => [item.id, item]));
    const newMap = new Map((newItems || []).map(item => [item.id, item]));
    const prefix = noun === "element" ? "element" : "stroke";
    for (const id of oldMap.keys()) {
      if (!newMap.has(id)) operations.push({ op: prefix + "_delete", pageId, id });
    }
    for (const [id, item] of newMap) {
      if (!oldMap.has(id) || !sameValue(oldMap.get(id), item)) {
        operations.push({ op: prefix + "_upsert", pageId, item });
      }
    }
  }

  function diffOperations(baseValue, nextValue) {
    const base = contentSnapshot(baseValue || emptySnapshot());
    const next = contentSnapshot(nextValue);
    const operations = [];
    const oldPages = new Map(base.pages.map(page => [page.id, page]));
    const newPages = new Map(next.pages.map(page => [page.id, page]));

    for (const pageId of oldPages.keys()) {
      if (!newPages.has(pageId)) operations.push({ op: "page_delete", pageId });
    }
    for (const [pageId, page] of newPages) {
      const previous = oldPages.get(pageId);
      if (!previous || previous.name !== page.name) {
        operations.push({ op: "page_upsert", pageId, name: page.name });
      }
      diffCollection(operations, previous?.elements || [], page.elements, pageId, "element");
      diffCollection(operations, previous?.strokes || [], page.strokes, pageId, "stroke");
    }
    if (base.activePageId !== next.activePageId) {
      operations.push({ op: "active_page", pageId: next.activePageId });
    }
    return operations;
  }

  function showConflict(local, remote) {
    conflictState = { local: contentSnapshot(local), remote };
    localPending = true;
    pendingSnapshot = conflictState.local;
    writeQueue(conflictState.local);
    statusText("Conflito: escolha uma versão");
    if (conflictDialog && !conflictDialog.open) conflictDialog.showModal();
  }

  function useRemoteVersion() {
    if (!conflictState) return;
    const remote = conflictState.remote;
    window.StudyBoard.replaceState(remote);
    lastRevision = Number(remote.revision || 0);
    lastSyncedState = contentSnapshot(remote);
    conflictState = null;
    pendingSnapshot = null;
    localPending = false;
    clearQueue();
    if (conflictDialog?.open) conflictDialog.close();
    statusText("Versão do servidor aplicada");
  }

  async function keepLocalVersion() {
    if (!conflictState) return;
    const local = conflictState.local;
    const remote = conflictState.remote;
    lastRevision = Number(remote.revision || 0);
    lastSyncedState = contentSnapshot(remote);
    conflictState = null;
    if (conflictDialog?.open) conflictDialog.close();
    pendingSnapshot = local;
    localPending = true;
    writeQueue(local);
    await pushLocal(local);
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
      const local = contentSnapshot(window.StudyBoard.getState());
      if (preconnectSnapshot) {
        writeQueue(preconnectSnapshot);
        preconnectSnapshot = null;
      }
      const queue = readQueue();
      lastRevision = Number(remote.revision || 0);
      lastSyncedState = contentSnapshot(remote);

      if (queue?.snapshot) {
        const queuedLocal = contentSnapshot(queue.snapshot);
        const queueBaseRevision = Number(queue.baseRevision || 0);
        if (queueBaseRevision === lastRevision) {
          lastRevision = queueBaseRevision;
          lastSyncedState = contentSnapshot(queue.baseSnapshot || remote);
          pendingSnapshot = queuedLocal;
          localPending = true;
          await pushLocal(queuedLocal);
        } else if (!sameValue(queuedLocal, lastSyncedState)) {
          showConflict(queuedLocal, remote);
        } else {
          clearQueue();
        }
      } else if (lastRevision > 0) {
        const localHasContent = local.pages.some(page => page.elements.length || page.strokes.length);
        if (localHasContent && !sameValue(local, lastSyncedState)) {
          showConflict(local, remote);
        } else {
          window.StudyBoard.replaceState(remote);
        }
      } else {
        const hasLocalContent = local.pages.some(page => page.elements.length || page.strokes.length);
        if (hasLocalContent) {
          pendingSnapshot = local;
          localPending = true;
          await pushLocal(local);
        }
      }
      connected = true;
      if (preconnectSnapshot) {
        const latestLocal = preconnectSnapshot;
        preconnectSnapshot = null;
        if (conflictState) {
          conflictState.local = latestLocal;
          pendingSnapshot = latestLocal;
          writeQueue(latestLocal);
        } else if (!sameValue(latestLocal, lastSyncedState)) {
          pendingSnapshot = latestLocal;
          localPending = true;
          writeQueue(latestLocal);
          await pushLocal(latestLocal);
        } else {
          clearQueue();
        }
      }
      if (!conflictState) statusText("Sincronização conectada");
      clearInterval(pollTimer);
      pollTimer = setInterval(pollRemote, 2500);
    } catch (_) {
      statusText("Offline — alterações serão enfileiradas");
    }
  }

  async function pushLocal(snapshot) {
    if (!token || !connected && lastRevision === null || syncing) {
      localPending = true;
      pendingSnapshot = contentSnapshot(snapshot);
      writeQueue(pendingSnapshot);
      return;
    }
    syncing = true;
    localPending = false;
    const target = contentSnapshot(snapshot);
    try {
      const operations = diffOperations(lastSyncedState || emptySnapshot(), target);
      if (!operations.length) {
        lastSyncedState = target;
        pendingSnapshot = null;
        clearQueue();
        return;
      }
      statusText("Sincronizando alterações…");
      const response = await request("/api/board/operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseRevision: Number(lastRevision || 0), operations })
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 409) {
        showConflict(target, data.state || {});
        return;
      }
      if (response.status === 401) {
        connected = false;
        sessionStorage.removeItem(TOKEN_KEY);
        token = "";
        statusText("Token expirado ou inválido");
        writeQueue(target);
        return;
      }
      if (!response.ok) throw new Error(data.detail || "Não foi possível sincronizar.");
      lastRevision = Number(data.revision || 0);
      lastSyncedState = contentSnapshot(data);
      connected = true;
      if (dirtyDuringSync && pendingSnapshot) {
        localPending = true;
        writeQueue(pendingSnapshot);
      } else {
        pendingSnapshot = null;
        localPending = false;
        clearQueue();
      }
      statusText("Sincronização conectada");
      clearTimeout(pushRetryTimer);
    } catch (_) {
      localPending = true;
      if (!dirtyDuringSync || !pendingSnapshot) pendingSnapshot = target;
      writeQueue(pendingSnapshot);
      statusText("Offline — alterações guardadas neste dispositivo");
      clearTimeout(pushRetryTimer);
      pushRetryTimer = setTimeout(() => {
        if (localPending && pendingSnapshot && !conflictState) pushLocal(pendingSnapshot);
      }, 5000);
    } finally {
      syncing = false;
      const retrySnapshot = dirtyDuringSync && connected && !conflictState ? pendingSnapshot : null;
      dirtyDuringSync = false;
      if (retrySnapshot) {
        writeQueue(retrySnapshot);
        clearTimeout(pushTimer);
        pushTimer = setTimeout(() => pushLocal(retrySnapshot), 250);
      }
    }
  }

  function schedulePush(snapshot) {
    const content = contentSnapshot(snapshot || window.StudyBoard.getState());
    if (syncing) dirtyDuringSync = true;
    localPending = true;
    pendingSnapshot = content;
    writeQueue(content);
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => pushLocal(content), 350);
  }

  async function pollRemote() {
    if (!connected || syncing || localPending || conflictState || window.StudyBoard.isInteracting?.()) return;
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
        lastSyncedState = contentSnapshot(remote);
        statusText("Quadro atualizado por outro dispositivo ou ChatGPT");
      }
    } catch (_) {
      statusText("Tentando reconectar…");
    }
  }

  window.addEventListener("studyboard:local-change", (event) => {
    if (conflictState) return;
    const snapshot = contentSnapshot(event.detail || window.StudyBoard.getState());
    if (!connected) {
      preconnectSnapshot = snapshot;
      writeQueue(snapshot);
      return;
    }
    schedulePush(snapshot);
  });

  window.addEventListener("online", () => {
    if (!connected) {
      initialConnect();
      return;
    }
    const queue = readQueue();
    if (queue?.snapshot && !conflictState) {
      lastRevision = Number(queue.baseRevision || 0);
      lastSyncedState = contentSnapshot(queue.baseSnapshot || emptySnapshot());
      pendingSnapshot = contentSnapshot(queue.snapshot);
      localPending = true;
      pushLocal(pendingSnapshot);
    }
  });

  document.getElementById("syncUseRemoteBtn")?.addEventListener("click", useRemoteVersion);
  document.getElementById("syncKeepLocalBtn")?.addEventListener("click", keepLocalVersion);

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
    },
    async checkStep(previous, next) {
      if (!token && !await ensureToken()) throw new Error("Conecte o StudyBoard ao servidor para verificar as etapas.");
      const response = await request("/api/exercise/check-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previous, next })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || "O servidor não conseguiu verificar as etapas.");
      return data;
    }
  });

  initialConnect();
})();