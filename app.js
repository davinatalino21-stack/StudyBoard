(() => {
  "use strict";

  const STORAGE_KEY = "studyboard-workspace-v1";
  const DEFAULT_VIEW = { x: 0, y: 0, scale: 1 };
  const state = {
    elements: [],
    strokes: [],
    view: { ...DEFAULT_VIEW },
    selectedId: null,
    selectedIds: [],
    pages: [],
    activePageId: "page_default"
  };
  const history = { undo: [], redo: [] };
  const MAX_HISTORY = 40;
  let activePointer = null;
  const mobileDrawMedia = window.matchMedia("(max-width: 960px) and (pointer: coarse)");
  let mobileDrawMode = mobileDrawMedia.matches;
  const touchPointers = new Map();
  let mobileGesture = null;
  const selectedStrokeIds = new Set();
  let currentTool = mobileDrawMode ? "pen" : "select";
  let spacePressed = false;
  let saveTimer = null;
  let toastTimer = null;
  let lastPointerWorld = null;
  let applyingRemote = false;

  const $ = (selector) => document.querySelector(selector);
  const viewport = $("#boardViewport");
  const world = $("#worldLayer");
  const svg = $("#strokeLayer");
  const grid = $("#boardGrid");

  const escapeText = (value) => String(value ?? "");
  const normalizeLatexEscapes = (value) => String(value ?? "").replace(/\\\\/g, "\\");
  const makeId = () => "sb_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  let clipboardElements = [];
  let pendingAIReplacement = null;

  function ensurePages() {
    if (!Array.isArray(state.pages) || !state.pages.length) {
      state.pages = [{ id: "page_default", name: "Meu quadro", elements: clone(state.elements), strokes: clone(state.strokes) }];
      state.activePageId = "page_default";
    }
    if (!state.pages.some(page => page.id === state.activePageId)) state.activePageId = state.pages[0].id;
  }

  function syncActivePageRecord() {
    ensurePages();
    const page = state.pages.find(item => item.id === state.activePageId);
    if (page) {
      page.elements = clone(state.elements);
      page.strokes = clone(state.strokes);
    }
  }

  function loadActivePage() {
    ensurePages();
    const page = state.pages.find(item => item.id === state.activePageId) || state.pages[0];
    state.activePageId = page.id;
    state.elements = clone(Array.isArray(page.elements) ? page.elements : []);
    state.strokes = clone(Array.isArray(page.strokes) ? page.strokes : []);
  }

  function currentPage() {
    ensurePages();
    return state.pages.find(item => item.id === state.activePageId) || state.pages[0];
  }

  function snapshot() {
    syncActivePageRecord();
    const active = currentPage();
    return JSON.stringify({
      view: state.view,
      selectedId: state.selectedId,
      selectedIds: state.selectedIds,
      activePageId: state.activePageId,
      pagesMeta: state.pages.map(page => ({ id: page.id, name: page.name })),
      activePage: { elements: active.elements, strokes: active.strokes }
    });
  }

  function pushHistory() {
    history.undo.push(snapshot());
    if (history.undo.length > MAX_HISTORY) history.undo.shift();
    history.redo = [];
    updateHistoryButtons();
  }

  function restoreSnapshot(serialized) {
    try {
      const data = JSON.parse(serialized);
      if (Array.isArray(data.pagesMeta) && data.activePage) {
        const currentPages = new Map((state.pages || []).map(page => [page.id, page]));
        state.activePageId = data.activePageId || data.pagesMeta[0]?.id || "page_default";
        state.pages = data.pagesMeta.map(meta => {
          const existing = currentPages.get(meta.id);
          if (meta.id === state.activePageId) {
            return {
              id: meta.id, name: meta.name || "Página",
              elements: clone(Array.isArray(data.activePage.elements) ? data.activePage.elements : []),
              strokes: clone(Array.isArray(data.activePage.strokes) ? data.activePage.strokes : [])
            };
          }
          return existing
            ? { ...existing, name: meta.name || existing.name }
            : { id: meta.id, name: meta.name || "Página", elements: [], strokes: [] };
        });
        loadActivePage();
      } else {
        state.pages = Array.isArray(data.pages) ? data.pages : [];
        state.activePageId = data.activePageId || "page_default";
        if (state.pages.length) loadActivePage();
        else {
          state.elements = Array.isArray(data.elements) ? data.elements : [];
          state.strokes = Array.isArray(data.strokes) ? data.strokes : [];
          state.pages = [{ id: "page_default", name: "Meu quadro", elements: clone(state.elements), strokes: clone(state.strokes) }];
          state.activePageId = "page_default";
        }
      }
      state.view = data.view && Number.isFinite(data.view.scale) ? data.view : { ...DEFAULT_VIEW };
      state.selectedId = data.selectedId || null;
      state.selectedIds = Array.isArray(data.selectedIds) ? data.selectedIds : (state.selectedId ? [state.selectedId] : []);
      renderAll();
      saveWorkspace();
    } catch (error) {
      showToast("Não foi possível restaurar esse estado.");
    }
  }

  function undo() {
    if (!history.undo.length) return;
    history.redo.push(snapshot());
    restoreSnapshot(history.undo.pop());
    updateHistoryButtons();
  }

  function redo() {
    if (!history.redo.length) return;
    history.undo.push(snapshot());
    restoreSnapshot(history.redo.pop());
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    $("#undoBtn").disabled = history.undo.length === 0;
    $("#redoBtn").disabled = history.redo.length === 0;
    $("#undoBtn").style.opacity = history.undo.length ? "1" : ".45";
    $("#redoBtn").style.opacity = history.redo.length ? "1" : ".45";
    const mobileUndo = $("#mobileUndoBtn");
    const mobileRedo = $("#mobileRedoBtn");
    if (mobileUndo) mobileUndo.disabled = history.undo.length === 0;
    if (mobileRedo) mobileRedo.disabled = history.redo.length === 0;
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2300);
  }

  function saveWorkspace(options = {}) {
    syncActivePageRecord();
    clearTimeout(saveTimer);
    const broadcast = options.broadcast !== false && !applyingRemote;
    $("#saveStatus").textContent = "Salvando…";
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      try {
        const payload = {
          app: "StudyBoard",
          version: 1,
          savedAt: new Date().toISOString(),
          elements: state.elements,
          strokes: state.strokes,
          view: state.view,
          pages: state.pages,
          activePageId: state.activePageId
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        $("#saveStatus").textContent = "Quadro salvo neste dispositivo";
        if (broadcast) {
          window.dispatchEvent(new CustomEvent("studyboard:local-change", {
            detail: clone({ elements: state.elements, strokes: state.strokes, pages: state.pages, activePageId: state.activePageId })
          }));
        }
      } catch (error) {
        $("#saveStatus").textContent = "Não foi possível salvar";
        showToast("O armazenamento do navegador está cheio ou indisponível.");
      }
    }, 180);
  }

  function loadWorkspace() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.app !== "StudyBoard") return;
      state.pages = Array.isArray(data.pages) ? data.pages : [];
      state.activePageId = data.activePageId || "page_default";
      if (state.pages.length) loadActivePage();
      else {
        state.elements = Array.isArray(data.elements) ? data.elements : [];
        state.strokes = Array.isArray(data.strokes) ? data.strokes : [];
        state.pages = [{ id: "page_default", name: "Meu quadro", elements: clone(state.elements), strokes: clone(state.strokes) }];
        state.activePageId = "page_default";
      }
      state.view = data.view && Number.isFinite(data.view.scale) ? data.view : { ...DEFAULT_VIEW };
    } catch (error) {
      showToast("O salvamento anterior não pôde ser carregado.");
    }
  }

  function viewportCenter() {
    const rect = viewport.getBoundingClientRect();
    return {
      x: (rect.width / 2 - state.view.x) / state.view.scale,
      y: (rect.height / 2 - state.view.y) / state.view.scale
    };
  }

  function screenToWorld(clientX, clientY) {
    const rect = viewport.getBoundingClientRect();
    return {
      x: (clientX - rect.left - state.view.x) / state.view.scale,
      y: (clientY - rect.top - state.view.y) / state.view.scale
    };
  }

  function renderView() {
    const { x, y, scale } = state.view;
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    const rect = viewport.getBoundingClientRect();
    svg.setAttribute("viewBox", `${-x / scale} ${-y / scale} ${rect.width / scale} ${rect.height / scale}`);
    const gridSize = 24 * scale;
    grid.style.backgroundSize = `${gridSize}px ${gridSize}px`;
    grid.style.backgroundPosition = `${x % gridSize}px ${y % gridSize}px`;
    $("#zoomLabel").textContent = Math.round(scale * 100) + "%";
  }

  function renderStrokes() {
    svg.replaceChildren();
    for (const stroke of state.strokes) {
      if (stroke.type === "math" && stroke.svgMarkup) {
        try {
          const parsed = new DOMParser().parseFromString(stroke.svgMarkup, "image/svg+xml");
          const source = parsed.documentElement;
          if (source?.localName !== "svg") continue;
          const vector = document.importNode(source, true);
          vector.setAttribute("x", String(stroke.x || 0));
          vector.setAttribute("y", String(stroke.y || 0));
          vector.setAttribute("width", String(stroke.width || 1));
          vector.setAttribute("height", String(stroke.height || 1));
          vector.setAttribute("preserveAspectRatio", "xMinYMid meet");
          vector.setAttribute("color", stroke.color || "#202538");
          vector.dataset.strokeId = stroke.id;
          if (selectedStrokeIds.has(stroke.id)) vector.classList.add("ai-selected");
          svg.appendChild(vector);
        } catch (error) {
          console.warn("[StudyBoard] Falha ao renderizar fórmula vetorial.", error);
        }
        continue;
      }
      if (!Array.isArray(stroke.points) || !stroke.points.length) continue;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pointsToPath(stroke.points));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", stroke.color || "#315eea");
      path.setAttribute("stroke-width", String(stroke.width || 3));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      path.dataset.strokeId = stroke.id;
      if (selectedStrokeIds.has(stroke.id)) path.classList.add("ai-selected");
      svg.appendChild(path);
    }
  }

  function pointsToPath(points) {
    return points.map((point, index) => `${index ? "L" : "M"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
  }

  const THEME_MODE_KEY = "studyboard-theme-mode-v1";
  let darkModeEnabled = false;
  try { darkModeEnabled = localStorage.getItem(THEME_MODE_KEY) === "dark"; } catch (_) {}
  function updateThemeMode() {
    document.body.classList.toggle("dark-mode", darkModeEnabled);
    const button = $("#themeToggleBtn");
    if (button) {
      button.textContent = darkModeEnabled ? "☀ Tema claro" : "☾ Tema escuro";
      button.title = darkModeEnabled ? "Ativar modo claro" : "Ativar modo escuro";
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-pressed", String(darkModeEnabled));
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", darkModeEnabled ? "#171b27" : "#f7f8fc");
  }
  function toggleThemeMode() {
    darkModeEnabled = !darkModeEnabled;
    try { localStorage.setItem(THEME_MODE_KEY, darkModeEnabled ? "dark" : "light"); } catch (_) {}
    updateThemeMode();
  }
  updateThemeMode();
  const FOCUS_MODE_KEY = "studyboard-focus-mode-v1";
  let focusModeEnabled = false;
  try {
    focusModeEnabled = localStorage.getItem(FOCUS_MODE_KEY) === "true";
  } catch (_) {}

  function updateFocusModeButtons() {
    const topButton = $("#focusModeBtn");
    const floatButton = $("#focusModeFloatBtn");
    if (topButton) {
      topButton.textContent = focusModeEnabled ? "Sair do foco" : "Modo foco";
      topButton.title = focusModeEnabled ? "Voltar ao layout completo" : "Expandir área de escrita";
      topButton.setAttribute("aria-pressed", String(focusModeEnabled));
    }
    if (floatButton) {
      floatButton.textContent = focusModeEnabled ? "⛶" : "⛶";
      floatButton.title = focusModeEnabled ? "Sair do modo foco" : "Entrar no modo foco";
      floatButton.setAttribute("aria-label", floatButton.title);
    }
  }

  function setFocusMode(enabled, notify = true) {
    focusModeEnabled = Boolean(enabled);
    document.body.classList.toggle("focus-mode", focusModeEnabled);
    try {
      localStorage.setItem(FOCUS_MODE_KEY, String(focusModeEnabled));
    } catch (_) {}
    updateFocusModeButtons();
    window.requestAnimationFrame(() => renderView());
    if (notify) showToast(focusModeEnabled
      ? "Modo foco ativado — área de escrita ampliada."
      : "Layout completo restaurado.");
  }

  function toggleFocusMode() {
    setFocusMode(!focusModeEnabled);
  }

  // Screen2Tex AI: convert the latest handwritten expression into inline SVG.
  const AUTO_CORRECTION_KEY = "studyboard-auto-correction-v1";
  let autoCorrectionEnabled = true;
  try { autoCorrectionEnabled = localStorage.getItem(AUTO_CORRECTION_KEY) !== "false"; } catch (_) {}
  let pendingCorrectionIds = [];
  let autoCorrectionTimer = null;
  let aiRecognitionInProgress = false;

  function updateAutoCorrectionButton() {
    const button = $("#autoCorrectBtn");
    if (!button) return;
    button.classList.toggle("active", autoCorrectionEnabled);
    button.setAttribute("aria-pressed", String(autoCorrectionEnabled));
    button.setAttribute("aria-label", autoCorrectionEnabled ? "IA de fórmulas ligada" : "IA de fórmulas desligada");
    button.title = autoCorrectionEnabled ? "Reconhecimento de fórmulas por IA ligado — clique para desativar" : "Reconhecimento de fórmulas por IA desligado — clique para ativar";
    const icon = button.querySelector("span");
    if (icon) icon.textContent = autoCorrectionEnabled ? "✦" : "↗";
    const mobileButton = $("#mobileAutoCorrectBtn");
    if (mobileButton) {
      mobileButton.classList.toggle("active", autoCorrectionEnabled);
      mobileButton.setAttribute("aria-pressed", String(autoCorrectionEnabled));
      mobileButton.setAttribute("aria-label", autoCorrectionEnabled ? "Correção automática ligada" : "Correção automática desligada");
      mobileButton.title = mobileButton.getAttribute("aria-label");
      mobileButton.textContent = autoCorrectionEnabled ? "✦" : "↗";
    }
  }

  function updateMobileSelectionControls() {
    const button = $("#mobileAiCorrectBtn");
    if (!button) return;
    const count = selectedStrokeIds.size;
    button.disabled = count === 0 || aiRecognitionInProgress;
    button.textContent = count ? `Corrigir (${count})` : "Corrigir seleção";
    const desktopButton = $("#correctSelectionBtn");
    if (desktopButton) desktopButton.disabled = count === 0 || aiRecognitionInProgress;
  }

  function clearMobileSelection() {
    selectedStrokeIds.clear();
    const marquee = $("#selectionMarquee");
    if (marquee) marquee.hidden = true;
    renderStrokes();
    updateMobileSelectionControls();
  }

  async function correctSelectedStrokes() {
    const ids = [...selectedStrokeIds];
    if (!ids.length || aiRecognitionInProgress) return;
    await applyAutoCorrection(ids, { manual: true, recordHistory: true });
  }

  async function renderAIPreview() {
    const latex = $("#aiPreviewLatex").value.trim();
    const preview = $("#aiPreviewRender");
    if (!latex) { preview.textContent = "Digite uma fórmula para visualizar."; return; }
    if (window.MathJax?.typesetClear) window.MathJax.typesetClear([preview]);
    preview.textContent = `\\[ ${latex} \\]`;
    try { if (window.MathJax?.typesetPromise) await window.MathJax.typesetPromise([preview]); } catch (_) {}
  }

  function rejectAIReplacement() {
    pendingAIReplacement = null;
    if ($("#aiPreviewDialog").open) $("#aiPreviewDialog").close();
    showToast("A escrita original foi mantida.");
  }

  async function acceptAIReplacement() {
    const pending = pendingAIReplacement;
    const latex = $("#aiPreviewLatex").value.trim();
    if (!pending || !latex) { showToast("A fórmula não pode ficar vazia."); return; }
    const ids = new Set(pending.ids);
    if (!pending.original.every(stroke => state.strokes.some(item => item.id === stroke.id))) {
      rejectAIReplacement();
      showToast("A escrita mudou durante a prévia. Faça o reconhecimento novamente.");
      return;
    }
    try {
      const vector = await createMathVector(latex, expressionBounds(pending.original), pending.original[0]?.color);
      pushHistory();
      const firstIndex = Math.min(...state.strokes.map((stroke, index) => ids.has(stroke.id) ? index : Infinity));
      state.strokes = state.strokes.filter(stroke => !ids.has(stroke.id));
      state.strokes.splice(Math.min(firstIndex, state.strokes.length), 0, vector);
      ids.forEach(id => selectedStrokeIds.delete(id));
      pendingAIReplacement = null;
      if ($("#aiPreviewDialog").open) $("#aiPreviewDialog").close();
      renderStrokes();
      updateMobileSelectionControls();
      updateEmptyHint();
      saveWorkspace();
      clearMobileSelection();
      setTool(mobileDrawMode ? "pen" : "select");
      showToast("Fórmula aplicada. Ctrl+Z restaura a escrita original.");
    } catch (error) {
      showToast(error?.message || "Não foi possível aplicar essa fórmula.");
    }
  }

  function toggleAutoCorrection() {
    autoCorrectionEnabled = !autoCorrectionEnabled;
    if (!autoCorrectionEnabled) {
      clearTimeout(autoCorrectionTimer);
      autoCorrectionTimer = null;
      pendingCorrectionIds = [];
    }
    try { localStorage.setItem(AUTO_CORRECTION_KEY, String(autoCorrectionEnabled)); } catch (_) {}
    updateAutoCorrectionButton();
    showToast(autoCorrectionEnabled ? "Reconhecimento por IA ativado." : "Reconhecimento por IA desativado.");
  }

  function expressionBounds(strokes) {
    const points = strokes.flatMap(stroke => Array.isArray(stroke.points) ? stroke.points : []);
    if (!points.length) return null;
    const xs = points.map(point => Number(point.x)).filter(Number.isFinite);
    const ys = points.map(point => Number(point.y)).filter(Number.isFinite);
    if (!xs.length || !ys.length) return null;
    return {
      minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys),
      width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
      height: Math.max(1, Math.max(...ys) - Math.min(...ys))
    };
  }

  function rasterizeExpression(strokes, bounds) {
    const padding = Math.max(10, ...strokes.map(stroke => (Number(stroke.width) || 3) * 2));
    const sourceWidth = Math.max(2, bounds.width + padding * 2);
    const sourceHeight = Math.max(2, bounds.height + padding * 2);
    const scale = Math.max(.65, Math.min(3, Math.sqrt(220000 / (sourceWidth * sourceHeight)), 1800 / sourceWidth, 1200 / sourceHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(2, Math.ceil(sourceWidth * scale));
    canvas.height = Math.max(2, Math.ceil(sourceHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Não foi possível preparar a imagem da expressão.");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#111";
    ctx.fillStyle = "#111";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const stroke of strokes) {
      const points = stroke.points || [];
      if (!points.length) continue;
      ctx.lineWidth = Math.max(1.2, Number(stroke.width) || 3) * scale;
      ctx.beginPath();
      points.forEach((point, index) => {
        const x = (point.x - bounds.minX + padding) * scale;
        const y = (point.y - bounds.minY + padding) * scale;
        if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      if (points.length === 1) {
        const point = points[0];
        ctx.arc((point.x - bounds.minX + padding) * scale, (point.y - bounds.minY + padding) * scale, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else ctx.stroke();
    }
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Falha ao gerar a imagem para a IA.")), "image/png"));
  }

  async function createMathVector(latex, bounds, color) {
    if (!window.MathJax?.tex2svgPromise) throw new Error("O renderizador matemático ainda está carregando. Tente novamente.");
    if (window.MathJax.startup?.promise) await window.MathJax.startup.promise;
    const rendered = await window.MathJax.tex2svgPromise(latex, { display: true });
    const sourceSvg = rendered.querySelector("svg");
    if (!sourceSvg) throw new Error("A IA reconheceu a expressão, mas não consegui desenhá-la.");
    const viewBox = (sourceSvg.getAttribute("viewBox") || "").trim().split(/[ ,]+/).map(Number);
    if (viewBox.length !== 4 || !viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0) throw new Error("Dimensões inválidas na fórmula retornada.");
    const aspect = viewBox[2] / viewBox[3];
    let height = Math.max(28, Math.min(150, bounds.height * 1.18));
    let width = height * aspect;
    const maxWidth = Math.max(bounds.width * 1.9, height * 1.5);
    if (width > maxWidth) { width = maxWidth; height = width / aspect; }
    const x = bounds.minX;
    const y = (bounds.minY + bounds.maxY) / 2 - height / 2;
    return {
      id: makeId(), type: "math", latex,
      svgMarkup: new XMLSerializer().serializeToString(sourceSvg),
      x, y, width, height, color: color || "#202538",
      bounds: { minX: x, minY: y, maxX: x + width, maxY: y + height }
    };
  }

  async function applyAutoCorrection(strokeIds, options = {}) {
    const manual = Boolean(options.manual);
    if ((!autoCorrectionEnabled && !manual) || !strokeIds.length) return false;
    if (aiRecognitionInProgress) { showToast("A IA ainda está analisando a expressão anterior."); return false; }
    const ids = new Set(strokeIds);
    const original = state.strokes.filter(stroke => ids.has(stroke.id));
    if (original.length !== ids.size || original.some(stroke => !Array.isArray(stroke.points))) return false;
    const bounds = expressionBounds(original);
    if (!bounds || (bounds.width < 7 && bounds.height < 7)) return false;
    aiRecognitionInProgress = true;
    updateMobileSelectionControls();
    try {
      showToast("Preparando a expressão para a IA…");
      const image = await rasterizeExpression(original, bounds);
      if (!window.StudyBoardAI?.recognize) throw new Error("Conexão com o servidor de IA indisponível. Recarregue o StudyBoard.");
      showToast("A IA está reconhecendo a expressão…");
      const result = await window.StudyBoardAI.recognize(image);
      if (!result || typeof result.latex !== "string" || !result.latex.trim() || result.stop_reason !== "eos") throw new Error("Não consegui reconhecer a expressão completa. A escrita original foi preservada.");
      if (!original.every(stroke => state.strokes.some(item => item.id === stroke.id)) || (!autoCorrectionEnabled && !manual)) return false;
      const vector = await createMathVector(result.latex, bounds, original[0]?.color);
      pendingAIReplacement = { ids: [...ids], original: clone(original), vector };
      $("#aiPreviewLatex").value = result.latex;
      await renderAIPreview();
      $("#aiPreviewDialog").showModal();
      showToast("Revise a fórmula antes de substituir a escrita.");
      return "preview";
    } catch (error) {
      console.warn("[StudyBoard AI]", error);
      showToast(error?.message || "Falha no reconhecimento. A escrita original foi preservada.");
      return false;
    } finally {
      aiRecognitionInProgress = false;
      updateMobileSelectionControls();
    }
  }

  function scheduleAutoCorrectionRetry() {
    clearTimeout(autoCorrectionTimer);
    autoCorrectionTimer = setTimeout(() => {
      if (activePointer?.kind === "draw") { scheduleAutoCorrectionRetry(); return; }
      const batch = [...new Set(pendingCorrectionIds)];
      pendingCorrectionIds = [];
      autoCorrectionTimer = null;
      applyAutoCorrection(batch);
    }, 450);
  }

  function scheduleAutoCorrection(strokeId) {
    if (!autoCorrectionEnabled) return;
    pendingCorrectionIds.push(strokeId);
    clearTimeout(autoCorrectionTimer);
    autoCorrectionTimer = setTimeout(() => {
      if (activePointer?.kind === "draw") { scheduleAutoCorrectionRetry(); return; }
      const batch = [...new Set(pendingCorrectionIds)];
      pendingCorrectionIds = [];
      autoCorrectionTimer = null;
      applyAutoCorrection(batch);
    }, 2600);
  }

  function createCardElement(element) {
    const card = document.createElement("article");
    card.className = `board-card ${element.type}-card${state.selectedId === element.id || state.selectedIds.includes(element.id) ? " selected" : ""}`;
    card.dataset.id = element.id;
    card.dataset.renderSignature = cardRenderSignature(element);
    card.style.left = element.x + "px";
    card.style.top = element.y + "px";
    if (Number.isFinite(Number(element.width)) && Number(element.width) > 0) card.style.width = element.width + "px";
    if (element.type !== "video" && Number.isFinite(Number(element.height)) && Number(element.height) > 0) card.style.height = element.height + "px";

    const header = document.createElement("div");
    header.className = "card-header";
    const kind = document.createElement("span");
    kind.className = "card-kind";
    kind.textContent = ({ text: "Anotação", formula: "Fórmula", question: "Questão", video: "Vídeo", document: "Documento" })[element.type] || "Bloco";
    header.appendChild(kind);

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const addAction = (label, title, handler) => {
      const button = document.createElement("button");
      button.className = "card-action";
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.setAttribute("aria-label", title);
      button.addEventListener("pointerdown", event => event.stopPropagation());
      button.addEventListener("click", event => {
        event.stopPropagation();
        handler();
      });
      actions.appendChild(button);
    };
    addAction("✎", "Editar bloco", () => editElement(element.id));
    if (element.type === "formula") {
      addAction("↓", "Baixar fórmula .tex", () => downloadText("formula.tex", element.content || "", "application/x-tex"));
    }
    addAction("×", "Excluir bloco", () => deleteElement(element.id));
    header.appendChild(actions);
    card.appendChild(header);

    if (element.type === "text") {
      const content = document.createElement("div");
      content.className = "card-content";
      content.textContent = element.content || "Anotação vazia";
      card.appendChild(content);
    } else if (element.type === "formula") {
      const content = document.createElement("div");
      content.className = "card-content";
      const label = document.createElement("div");
      label.className = "formula-label";
      label.textContent = element.label || "Expressão matemática";
      const math = document.createElement("div");
      math.className = "math-content";
      math.textContent = `\\[${element.content || ""}\\]`;
      content.append(label, math);
      card.appendChild(content);
    } else if (element.type === "question") {
      const body = document.createElement("div");
      body.className = "question-body";
      const title = document.createElement("div");
      title.className = "question-title";
      title.textContent = element.title || "Pratique";
      const prompt = document.createElement("div");
      prompt.className = "question-prompt";
      prompt.textContent = normalizeLatexEscapes(element.content || "");
      const answer = document.createElement("div");
      answer.className = "answer-area";
      answer.textContent = normalizeLatexEscapes(element.answer || "Nenhuma resposta foi adicionada.");
      const reveal = document.createElement("button");
      reveal.className = "reveal-answer";
      reveal.type = "button";
      reveal.textContent = "Mostrar resposta";
      reveal.addEventListener("pointerdown", event => event.stopPropagation());
      reveal.addEventListener("click", event => {
        event.stopPropagation();
        answer.classList.toggle("visible");
        reveal.textContent = answer.classList.contains("visible") ? "Ocultar resposta" : "Mostrar resposta";
      });
      body.append(title, prompt, answer, reveal);
      card.appendChild(body);
    } else if (element.type === "document") {
      const preview = document.createElement("div");
      preview.className = "document-preview";
      if (element.fileType === "image") {
        const image = document.createElement("img");
        image.src = element.dataUrl || "";
        image.alt = element.fileName || "Imagem importada";
        preview.appendChild(image);
      } else {
        const frame = document.createElement("iframe");
        frame.src = element.dataUrl || "";
        frame.title = element.fileName || "Documento PDF";
        frame.loading = "lazy";
        preview.appendChild(frame);
      }
      const annotationLayer = document.createElement("div");
      annotationLayer.className = "document-annotation-layer";
      annotationLayer.setAttribute("aria-hidden", "true");
      preview.appendChild(annotationLayer);
      const caption = document.createElement("div");
      caption.className = "document-caption";
      caption.textContent = element.fileName || "Documento";
      card.append(preview, caption);
    } else if (element.type === "video") {
      const frame = document.createElement("div");
      frame.className = "video-frame";
      const videoId = youtubeId(element.url || "");
      if (videoId) {
        const iframe = document.createElement("iframe");
        const startSeconds = youtubeStartSeconds(element.url || '');
        iframe.src = 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(videoId) + (startSeconds ? '?start=' + startSeconds : '');
        iframe.title = element.title || "Vídeo do YouTube";
        iframe.loading = "lazy";
        iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
        iframe.allowFullscreen = true;
        frame.appendChild(iframe);
      } else {
        const fallback = document.createElement("div");
        fallback.className = "video-fallback";
        fallback.textContent = "Este link não parece ser um vídeo válido do YouTube.";
        frame.appendChild(fallback);
      }
      const jumpButton = document.createElement("button");
      jumpButton.className = "video-jump-button";
      jumpButton.type = "button";
      jumpButton.textContent = "Ir para o trecho";
      jumpButton.hidden = !videoId || youtubeStartSeconds(element.url || "") <= 0;
      jumpButton.title = "Reiniciar o vídeo no trecho indicado pelo link";
      jumpButton.addEventListener("pointerdown", event => event.stopPropagation());
      jumpButton.addEventListener("click", event => {
        event.stopPropagation();
        const currentFrame = frame.querySelector("iframe");
        const start = youtubeStartSeconds(element.url || "");
        if (!currentFrame || !start) return;
        currentFrame.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(videoId) + "?start=" + start + "&autoplay=1";
      });
      const link = document.createElement("a");
      link.className = "video-link";
      link.href = youtubeId(element.url || "") ? element.url : "#";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = element.url || "Link não informado";
      card.append(frame, jumpButton, link);
    }

    const resizeHandle = document.createElement("button");
    resizeHandle.className = "resize-handle";
    resizeHandle.type = "button";
    resizeHandle.title = element.type === "video" ? "Redimensionar mantendo 16:9" : "Redimensionar cartão";
    resizeHandle.setAttribute("aria-label", "Redimensionar cartão");
    resizeHandle.addEventListener("click", event => event.stopPropagation());
    card.appendChild(resizeHandle);

    card.addEventListener("dblclick", event => {
      if (event.target.closest("button, a, iframe, .resize-handle")) return;
      editElement(element.id);
    });
    return card;
  }

  function cardRenderSignature(element) {
    if (element.type === "video") {
      // Keep the iframe alive when unrelated board state changes.
      return JSON.stringify({ type: "video", url: element.url || "" });
    }
    return JSON.stringify({
      type: element.type,
      content: element.content || "",
      label: element.label || "",
      title: element.title || "",
      answer: element.answer || "",
      fileName: element.fileName || "",
      fileType: element.fileType || "",
      dataUrlPrefix: element.type === "document" ? (element.dataUrl || "").slice(0, 90) : ""
    });
  }

  function updateCardPresentation(card, element, index) {
    card.className = `board-card ${element.type}-card${state.selectedId === element.id || state.selectedIds.includes(element.id) ? " selected" : ""}`;
    card.style.left = element.x + "px";
    card.style.top = element.y + "px";
    card.style.transform = element.rotation ? `rotate(${Number(element.rotation)}deg)` : "";
    card.style.transformOrigin = "center center";
    card.style.zIndex = String(index + 1);
    card.style.width = Number.isFinite(Number(element.width)) && Number(element.width) > 0
      ? element.width + "px" : "";
    card.style.height = element.type !== "video" && Number.isFinite(Number(element.height)) && Number(element.height) > 0
      ? element.height + "px" : "";

    if (element.type === "video") {
      const iframe = card.querySelector("iframe");
      if (iframe) iframe.title = element.title || "Vídeo do YouTube";
      const link = card.querySelector(".video-link");
      if (link) {
        link.href = youtubeId(element.url || "") ? element.url : "#";
        link.textContent = element.url || "Link não informado";
      }
    }
    card.dataset.renderSignature = cardRenderSignature(element);
  }

  function renderElements() {
    const existing = new Map(
      [...world.querySelectorAll(".board-card")].map(card => [card.dataset.id, card])
    );
    const retained = new Set();

    state.elements.forEach((element, index) => {
      const signature = cardRenderSignature(element);
      let card = existing.get(element.id);

      if (!card || card.dataset.renderSignature !== signature) {
        const replacement = createCardElement(element);
        replacement.dataset.renderSignature = signature;
        if (card) {
          card.replaceWith(replacement);
        } else {
          world.appendChild(replacement);
        }
        card = replacement;
        if ((element.type === "formula" || element.type === "question") && window.MathJax?.typesetPromise) {
          window.MathJax.typesetPromise([card]).catch(() => {});
        }
      }
      updateCardPresentation(card, element, index);
      retained.add(element.id);
    });

    // Only cards actually removed from the board are detached. Existing video
    // iframes are never replaced by a redraw of unrelated content.
    for (const [id, card] of existing) {
      if (!retained.has(id)) card.remove();
    }
  }

  function renderAll() {
    renderView();
    renderStrokes();
    renderElements();
    $("#emptyHint").classList.toggle("hidden", state.elements.length > 0 || state.strokes.length > 0);
    $("#elementCount").textContent = `${state.elements.length} elemento${state.elements.length === 1 ? "" : "s"}`;
    updateHistoryButtons();
    updateSelectionToolbar();
    renderPageControls();
  }

  function addElement(type, content, extra = {}) {
    const center = viewportCenter();
    const element = {
      id: makeId(),
      type,
      x: Math.round(center.x + (state.elements.length % 5) * 22 - 125),
      y: Math.round(center.y + (state.elements.length % 5) * 18 - 65),
      content: content || "",
      ...extra
    };
    pushHistory();
    state.elements.push(element);
    state.selectedId = element.id;
    state.selectedIds = [element.id];
    renderAll();
    saveWorkspace();
    showToast(({ text: "Anotação adicionada", formula: "Fórmula adicionada", question: "Questão adicionada", video: "Vídeo adicionado" })[type] || "Bloco adicionado");
    return element.id;
  }

  function addText(content) {
    const value = content ?? window.prompt("O que você deseja escrever no quadro?");
    if (value === null || !String(value).trim()) return null;
    return addElement("text", String(value));
  }

  function addFormula(content, label) {
    const value = content ?? window.prompt("Digite a fórmula em LaTeX:", "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}");
    if (value === null || !String(value).trim()) return null;
    return addElement("formula", String(value), { label: label || "Expressão matemática" });
  }

  function addQuestion(content, answer, title) {
    const question = content ?? window.prompt("Digite o enunciado da questão:");
    if (question === null || !String(question).trim()) return null;
    let solution = answer;
    if (solution === undefined) solution = window.prompt("Digite a resposta ou resolução (opcional):", "");
    return addElement("question", String(question), { answer: solution || "", title: title || "Questão para praticar" });
  }

  function youtubeStartSeconds(url) {
    try {
      const parsed = new URL(url);
      const raw = parsed.searchParams.get('t') || parsed.searchParams.get('start') || '';
      if (/^\d+$/.test(raw)) return Number(raw);
      const match = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
      if (!match) return 0;
      return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
    } catch (_) { return 0; }
  }

  function youtubeId(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.replace(/^www\./, "");
      if (host === "youtu.be") return parsed.pathname.split("/").filter(Boolean)[0] || null;
      if (host.endsWith("youtube.com")) {
        if (parsed.searchParams.get("v")) return parsed.searchParams.get("v");
        const match = parsed.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/);
        return match ? match[1] : null;
      }
    } catch (_) {}
    return null;
  }

  function addVideo(url, title) {
    const value = url ?? window.prompt("Cole o link do YouTube:");
    if (value === null || !String(value).trim()) return null;
    let safeUrl;
    try {
      const parsed = new URL(String(value).trim());
      if (!["https:", "http:"].includes(parsed.protocol)) throw new Error("invalid");
      safeUrl = parsed.href;
    } catch (_) {
      showToast("Insira um link válido.");
      return null;
    }
    if (!youtubeId(safeUrl)) {
      showToast("Não reconheci esse link como um vídeo do YouTube.");
      return null;
    }
    return addElement("video", "", { url: safeUrl, title: title || "Vídeo de estudo" });
  }

  function addByType(type) {
    if (type === "text") addText();
    if (type === "formula") addFormula();
    if (type === "question") addQuestion();
    if (type === "video") addVideo();
  }

  async function importDocument(file) {
    if (!file) return;
    const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf && !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      showToast("Escolha um PDF, PNG, JPG ou WebP.");
      return;
    }
    if (isPdf && file.size > 1500000) {
      showToast("Este PDF é grande demais para sincronizar. O limite atual é 1,5 MB.");
      return;
    }
    try {
      let blob = file;
      if (!isPdf) {
        const bitmap = await createImageBitmap(file);
        const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Não foi possível preparar a imagem.");
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("Falha ao compactar a imagem.")), "image/jpeg", .78));
        bitmap.close?.();
        if (blob.size > 1500000) throw new Error("A imagem ainda está grande demais. Reduza a resolução e tente novamente.");
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
        reader.readAsDataURL(blob);
      });
      const center = viewportCenter();
      const width = isPdf ? 620 : 520;
      const height = isPdf ? 760 : 440;
      pushHistory();
      const element = {
        id: makeId(), type: "document", fileType: isPdf ? "pdf" : "image",
        fileName: file.name, dataUrl,
        x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2),
        width, height
      };
      state.elements.push(element);
      state.selectedId = element.id;
      state.selectedIds = [element.id];
      renderAll();
      saveWorkspace();
      showToast(isPdf ? "PDF importado. Desenhe por cima para anotar." : "Imagem importada. Desenhe por cima para anotar.");
    } catch (error) {
      showToast(error?.message || "Não foi possível importar esse arquivo.");
    }
  }

  function editElement(id) {
    const element = state.elements.find(item => item.id === id);
    if (!element) return;
    let content = element.content || "";
    let extra = {};
    if (element.type === "text") {
      content = window.prompt("Editar anotação:", content);
    } else if (element.type === "formula") {
      content = window.prompt("Editar fórmula em LaTeX:", content);
      if (content !== null) extra.label = window.prompt("Nome da fórmula:", element.label || "Expressão matemática") || element.label;
    } else if (element.type === "question") {
      content = window.prompt("Editar enunciado:", content);
      if (content !== null) {
        extra.title = window.prompt("Título da questão:", element.title || "Questão para praticar") || element.title;
        extra.answer = window.prompt("Editar resposta:", element.answer || "") ?? element.answer;
      }
    } else if (element.type === "video") {
      const url = window.prompt("Editar link do YouTube:", element.url || "");
      if (url === null) return;
      if (!youtubeId(url)) { showToast("Esse link não parece ser um vídeo do YouTube."); return; }
      content = element.content;
      extra.url = url;
      extra.title = window.prompt("Título do vídeo:", element.title || "Vídeo de estudo") || element.title;
    }
    if (content === null) return;
    pushHistory();
    element.content = String(content);
    Object.assign(element, extra);
    renderAll();
    saveWorkspace();
  }

  function deleteElement(id) {
    if (!state.elements.some(item => item.id === id)) return;
    pushHistory();
    state.elements = state.elements.filter(item => item.id !== id);
    state.selectedIds = state.selectedIds.filter(itemId => itemId !== id);
    if (state.selectedId === id) state.selectedId = null;
    renderAll();
    saveWorkspace();
  }

  function selectedElementIds() {
    const ids = state.selectedIds.length ? state.selectedIds : (state.selectedId ? [state.selectedId] : []);
    return [...new Set(ids)].filter(id => state.elements.some(item => item.id === id));
  }

  function updateSelectionToolbar() {
    const toolbar = $("#selectionToolbar");
    if (!toolbar) return;
    const ids = selectedElementIds();
    toolbar.hidden = ids.length === 0;
    $("#selectionCount").textContent = `${ids.length} selecionado${ids.length === 1 ? "" : "s"}`;
    const members = state.elements.filter(item => ids.includes(item.id));
    const grouped = members.length > 1 && members[0].groupId && members.every(item => item.groupId === members[0].groupId);
    $("#groupSelectionBtn").textContent = grouped ? "Desagrupar" : "Agrupar";
    $("#groupSelectionBtn").disabled = ids.length < 2;
  }

  function duplicateSelection() {
    const ids = selectedElementIds();
    if (!ids.length) return;
    pushHistory();
    const originals = state.elements.filter(item => ids.includes(item.id));
    const groupMap = new Map();
    const copies = originals.map(item => {
      const copy = { ...clone(item), id: makeId(), x: item.x + 26, y: item.y + 26 };
      if (item.groupId) {
        if (!groupMap.has(item.groupId)) groupMap.set(item.groupId, makeId());
        copy.groupId = groupMap.get(item.groupId);
      }
      return copy;
    });
    state.elements.push(...copies);
    state.selectedIds = copies.map(item => item.id);
    state.selectedId = copies[0].id;
    renderAll();
    saveWorkspace();
  }

  function toggleSelectionGroup() {
    const ids = selectedElementIds();
    if (ids.length < 2) return;
    pushHistory();
    const members = state.elements.filter(item => ids.includes(item.id));
    const grouped = members[0].groupId && members.every(item => item.groupId === members[0].groupId);
    if (grouped) members.forEach(item => delete item.groupId);
    else {
      const groupId = makeId();
      members.forEach(item => item.groupId = groupId);
    }
    renderAll();
    saveWorkspace();
    showToast(grouped ? "Grupo desfeito." : "Cartões agrupados.");
  }

  function rotateSelection() {
    const ids = selectedElementIds();
    if (!ids.length) return;
    pushHistory();
    state.elements.filter(item => ids.includes(item.id)).forEach(item => item.rotation = ((Number(item.rotation) || 0) + 90) % 360);
    renderElements();
    saveWorkspace();
  }

  function copySelection() {
    const ids = selectedElementIds();
    clipboardElements = clone(state.elements.filter(item => ids.includes(item.id)));
    if (clipboardElements.length) showToast(`${clipboardElements.length} cartão(s) copiado(s).`);
  }

  function pasteSelection() {
    if (!clipboardElements.length) return;
    pushHistory();
    const groupMap = new Map();
    const copies = clipboardElements.map(item => {
      const copy = { ...clone(item), id: makeId(), x: item.x + 28, y: item.y + 28 };
      if (item.groupId) {
        if (!groupMap.has(item.groupId)) groupMap.set(item.groupId, makeId());
        copy.groupId = groupMap.get(item.groupId);
      }
      return copy;
    });
    state.elements.push(...copies);
    state.selectedIds = copies.map(item => item.id);
    state.selectedId = copies[0].id;
    renderAll();
    saveWorkspace();
  }

  function finishCardSelection(pointer) {
    const a = screenToWorld(pointer.startClientX, pointer.startClientY);
    const b = screenToWorld(pointer.clientX, pointer.clientY);
    const box = { left: Math.min(a.x,b.x), top: Math.min(a.y,b.y), right: Math.max(a.x,b.x), bottom: Math.max(a.y,b.y) };
    const hits = state.elements.filter(item => {
      const card = world.querySelector(`[data-id="${item.id}"]`);
      const width = Number(item.width) || card?.offsetWidth || 240;
      const height = Number(item.height) || card?.offsetHeight || 140;
      return item.x <= box.right && item.x + width >= box.left && item.y <= box.bottom && item.y + height >= box.top;
    }).map(item => item.id);
    state.selectedIds = pointer.additive ? [...new Set([...state.selectedIds, ...hits])] : hits;
    state.selectedId = state.selectedIds[0] || null;
    $("#selectionMarquee").hidden = true;
    renderElements();
    updateSelectionToolbar();
  }

  function deleteStrokeAt(point) {
    const threshold = 16 / state.view.scale;
    let nearest = -1;
    let nearestDistance = threshold;
    state.strokes.forEach((stroke, index) => {
      if (stroke.type === "math" && stroke.bounds) {
        const b = stroke.bounds;
        const dx = Math.max(b.minX - point.x, 0, point.x - b.maxX);
        const dy = Math.max(b.minY - point.y, 0, point.y - b.maxY);
        const distance = Math.hypot(dx, dy);
        if (distance < nearestDistance) { nearestDistance = distance; nearest = index; }
        return;
      }
      const points = stroke.points || [];
      for (let i = 0; i < points.length; i++) {
        const distance = Math.hypot(points[i].x - point.x, points[i].y - point.y);
        if (distance < nearestDistance) { nearestDistance = distance; nearest = index; }
        if (i > 0) {
          const distanceToLine = pointSegmentDistance(point, points[i - 1], points[i]);
          if (distanceToLine < nearestDistance) { nearestDistance = distanceToLine; nearest = index; }
        }
      }
    });
    if (nearest >= 0) {
      if (!activePointer?.erasedSomething) {
        pushHistory();
        if (activePointer) activePointer.erasedSomething = true;
      }
      state.strokes.splice(nearest, 1);
      renderStrokes();
      saveWorkspace();
      updateEmptyHint();
    }
  }

  function pointSegmentDistance(point, start, end) {
    const dx = end.x - start.x, dy = end.y - start.y;
    if (dx === 0 && dy === 0) return Math.hypot(point.x - start.x, point.y - start.y);
    const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
  }

  function updateEmptyHint() {
    $("#emptyHint").classList.toggle("hidden", state.elements.length > 0 || state.strokes.length > 0);
  }

  function setTool(tool) {
    currentTool = tool;
    document.body.classList.toggle("document-annotation-mode", ["pen", "eraser", "aiSelect"].includes(tool));
    document.querySelectorAll("[data-tool]").forEach(button => button.classList.toggle("active", button.dataset.tool === tool));
    document.querySelectorAll("[data-mobile-tool]").forEach(button => button.classList.toggle("active", button.dataset.mobileTool === tool));
    viewport.style.cursor = tool === "pen" ? "crosshair" : tool === "eraser" ? "cell" : tool === "hand" ? "grab" : "default";
    if (tool === "text" || tool === "formula" || tool === "question" || tool === "video") {
      addByType(tool);
      setTool(mobileDrawMode ? "pen" : "select");
    }
  }

  function mobileStrokeBounds(stroke) {
    if (stroke.bounds) return stroke.bounds;
    const points = stroke.points || [];
    if (!points.length) return null;
    const xs = points.map(point => point.x);
    const ys = points.map(point => point.y);
    const pad = Math.max(2, Number(stroke.width) || 3);
    return {
      minX: Math.min(...xs) - pad,
      minY: Math.min(...ys) - pad,
      maxX: Math.max(...xs) + pad,
      maxY: Math.max(...ys) + pad
    };
  }

  function updateSelectionMarquee(pointer) {
    const marquee = $("#selectionMarquee");
    const rect = viewport.getBoundingClientRect();
    const left = Math.min(pointer.startClientX, pointer.clientX) - rect.left;
    const top = Math.min(pointer.startClientY, pointer.clientY) - rect.top;
    const width = Math.abs(pointer.clientX - pointer.startClientX);
    const height = Math.abs(pointer.clientY - pointer.startClientY);
    marquee.hidden = false;
    marquee.style.left = left + "px";
    marquee.style.top = top + "px";
    marquee.style.width = width + "px";
    marquee.style.height = height + "px";
  }

  function finishStrokeSelection(pointer) {
    const a = screenToWorld(pointer.startClientX, pointer.startClientY);
    const b = screenToWorld(pointer.clientX, pointer.clientY);
    const bounds = {
      minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y),
      maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y)
    };
    selectedStrokeIds.clear();
    if (Math.abs(bounds.maxX - bounds.minX) >= 8 && Math.abs(bounds.maxY - bounds.minY) >= 8) {
      for (const stroke of state.strokes) {
        if (!Array.isArray(stroke.points)) continue;
        const item = mobileStrokeBounds(stroke);
        if (!item) continue;
        const intersects = item.maxX >= bounds.minX && item.minX <= bounds.maxX &&
          item.maxY >= bounds.minY && item.minY <= bounds.maxY;
        if (intersects) selectedStrokeIds.add(stroke.id);
      }
    }
    $("#selectionMarquee").hidden = true;
    renderStrokes();
    updateMobileSelectionControls();
    showToast(selectedStrokeIds.size
      ? `${selectedStrokeIds.size} traço(s) selecionado(s). Toque em Corrigir.`
      : "Nenhum traço dentro da seleção.");
  }

  function zoomAt(clientX, clientY, factor) {
    const rect = viewport.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const before = state.view.scale;
    const after = Math.max(.25, Math.min(2.5, before * factor));
    const worldX = (px - state.view.x) / before;
    const worldY = (py - state.view.y) / before;
    state.view.scale = after;
    state.view.x = px - worldX * after;
    state.view.y = py - worldY * after;
    renderView();
    saveWorkspace({ broadcast: false });
  }

  function touchMetrics() {
    const points = [...touchPointers.values()].slice(0, 2);
    if (points.length < 2) return null;
    const dx = points[1].x - points[0].x;
    const dy = points[1].y - points[0].y;
    return {
      x: (points[0].x + points[1].x) / 2,
      y: (points[0].y + points[1].y) / 2,
      distance: Math.max(1, Math.hypot(dx, dy))
    };
  }

  function resetMobileGestureBaseline() {
    const metrics = touchMetrics();
    if (!metrics) {
      mobileGesture = null;
      return;
    }
    const rect = viewport.getBoundingClientRect();
    mobileGesture = {
      distance: metrics.distance,
      scale: state.view.scale,
      worldX: (metrics.x - rect.left - state.view.x) / state.view.scale,
      worldY: (metrics.y - rect.top - state.view.y) / state.view.scale
    };
  }

  function updateMobileGesture() {
    const metrics = touchMetrics();
    if (!metrics || !mobileGesture) return;
    const rect = viewport.getBoundingClientRect();
    const scale = Math.max(.25, Math.min(2.5, mobileGesture.scale * metrics.distance / mobileGesture.distance));
    state.view.scale = scale;
    state.view.x = metrics.x - rect.left - mobileGesture.worldX * scale;
    state.view.y = metrics.y - rect.top - mobileGesture.worldY * scale;
    renderView();
  }

  function beginMobileTouchDraw(event) {
    if (!autoCorrectionEnabled || !pendingCorrectionIds.length) pushHistory();
    const point = screenToWorld(event.clientX, event.clientY);
    const stroke = {
      id: makeId(),
      color: $("#mobilePenColor").value || $("#penColor").value,
      width: Math.max(2, Number($("#mobilePenSize").value) || 4),
      points: [point]
    };
    state.strokes.push(stroke);
    activePointer = { kind: "draw", strokeId: stroke.id, pointerId: event.pointerId };
    document.body.classList.add("is-drawing");
    renderStrokes();
  }

  function beginMobileStrokeSelection(event) {
    activePointer = {
      kind: "strokeSelect",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY
    };
    updateSelectionMarquee(activePointer);
  }

  function startMobileTouch(event) {
    if (event.target.closest("button, a, iframe, input, select, textarea, .mobile-draw-toolbar, .resize-handle")) return;
    event.preventDefault();
    touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try { viewport.setPointerCapture(event.pointerId); } catch (_) {}

    if (touchPointers.size >= 2) {
      if (activePointer?.kind === "strokeSelect") {
        $("#selectionMarquee").hidden = true;
        activePointer = null;
      } else if (activePointer?.kind === "draw") {
        const inProgress = state.strokes.find(stroke => stroke.id === activePointer.strokeId);
        if (inProgress && inProgress.points.length <= 1) {
          state.strokes = state.strokes.filter(stroke => stroke.id !== inProgress.id);
          renderStrokes();
          activePointer = null;
        } else {
          finalizeActivePointer({ scheduleAI: false });
        }
      } else if (activePointer) {
        finalizeActivePointer({ scheduleAI: false });
      }
      activePointer = { kind: "touchGesture" };
      resetMobileGestureBaseline();
      return;
    }

    if (currentTool === "pen") {
      beginMobileTouchDraw(event);
    } else if (currentTool === "eraser") {
      activePointer = { kind: "erase", pointerId: event.pointerId, erasedSomething: false };
      deleteStrokeAt(screenToWorld(event.clientX, event.clientY));
    } else if (currentTool === "aiSelect") {
      beginMobileStrokeSelection(event);
    } else if (currentTool === "hand") {
      activePointer = {
        kind: "pan", pointerId: event.pointerId,
        clientX: event.clientX, clientY: event.clientY,
        originX: state.view.x, originY: state.view.y
      };
    } else {
      beginMobileTouchDraw(event);
    }
  }

  function moveMobileTouch(event) {
    if (!touchPointers.has(event.pointerId)) return;
    touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (touchPointers.size >= 2 || activePointer?.kind === "touchGesture") {
      updateMobileGesture();
      event.preventDefault();
      return;
    }

    if (activePointer?.pointerId === event.pointerId) {
      const point = screenToWorld(event.clientX, event.clientY);
      if (activePointer.kind === "draw") {
        const stroke = state.strokes.find(item => item.id === activePointer.strokeId);
        if (stroke) {
          stroke.points.push(point);
          renderStrokes();
        }
      } else if (activePointer.kind === "erase") {
        deleteStrokeAt(point);
      } else if (activePointer.kind === "strokeSelect") {
        activePointer.clientX = event.clientX;
        activePointer.clientY = event.clientY;
        updateSelectionMarquee(activePointer);
      } else if (activePointer.kind === "pan") {
        state.view.x = activePointer.originX + event.clientX - activePointer.clientX;
        state.view.y = activePointer.originY + event.clientY - activePointer.clientY;
        renderView();
      }
    }
    event.preventDefault();
  }

  function finalizeActivePointer(options = {}) {
    if (!activePointer) return;
    const finished = activePointer;
    const finishedStrokeId = finished.kind === "draw" ? finished.strokeId : null;
    const changed = ["draw", "erase", "pan", "moveCard", "moveGroup", "resizeCard"].includes(finished.kind);
    if (finished.kind === "strokeSelect") {
      finishStrokeSelection(finished);
      activePointer = null;
      return;
    }
    if (finished.kind === "cardSelect") {
      activePointer = null;
      finishCardSelection(finished);
      return;
    }
    activePointer = null;
    document.body.classList.remove("is-drawing", "is-panning");
    if (changed) {
      // This deliberately avoids rebuilding cards: rebuilding a YouTube iframe
      // resets playback even when the actual video was not edited.
      if (finished.kind === "pan") renderView();
      if (finished.kind === "draw" || finished.kind === "erase") renderStrokes();
      updateEmptyHint();
      saveWorkspace({ broadcast: finished.kind !== "pan" });
      if (finishedStrokeId && options.scheduleAI !== false) scheduleAutoCorrection(finishedStrokeId);
    }
  }

  function startPointer(event) {
    if (mobileDrawMode && event.pointerType === "touch") {
      startMobileTouch(event);
      return;
    }
    if (event.button !== undefined && event.button !== 0 && event.button !== 1) return;
    const card = event.target.closest(".board-card");
    const resizeHandle = event.target.closest(".resize-handle");
    const action = event.target.closest("button, a, iframe, .resize-handle");
    const worldPoint = screenToWorld(event.clientX, event.clientY);

    if (resizeHandle && card && currentTool === "select") {
      const id = card.dataset.id;
      state.selectedId = id;
      state.selectedIds = [id];
      const item = state.elements.find(element => element.id === id);
      if (!item) return;
      pushHistory();
      state.selectedId = id;
      activePointer = {
        kind: "resizeCard",
        pointerId: event.pointerId,
        id,
        clientX: event.clientX,
        clientY: event.clientY,
        originWidth: item.width || card.offsetWidth,
        originHeight: item.height || card.offsetHeight
      };
      renderElements();
      updateSelectionToolbar();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }
    lastPointerWorld = worldPoint;

    if (currentTool === "aiSelect" && !action) {
      activePointer = {
        kind: "strokeSelect",
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        clientX: event.clientX,
        clientY: event.clientY
      };
      updateSelectionMarquee(activePointer);
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (currentTool === "pen" && !action) {
      if (!autoCorrectionEnabled || !pendingCorrectionIds.length) pushHistory();
      const stroke = { id: makeId(), color: $("#penColor").value, width: Number($("#penSize").value), points: [worldPoint] };
      state.strokes.push(stroke);
      activePointer = { kind: "draw", pointerId: event.pointerId, strokeId: stroke.id };
      document.body.classList.add("is-drawing");
      renderStrokes();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (currentTool === "eraser" && !action) {
      activePointer = { kind: "erase", pointerId: event.pointerId, erasedSomething: false };
      deleteStrokeAt(worldPoint);
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (spacePressed || currentTool === "hand" || event.button === 1) {
      activePointer = { kind: "pan", pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, originX: state.view.x, originY: state.view.y };
      document.body.classList.add("is-panning");
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (card && !action && currentTool === "select") {
      const id = card.dataset.id;
      if (event.shiftKey || event.ctrlKey || event.metaKey) {
        state.selectedIds = state.selectedIds.includes(id)
          ? state.selectedIds.filter(itemId => itemId !== id)
          : [...state.selectedIds, id];
        state.selectedId = state.selectedIds[0] || null;
        renderElements();
        updateSelectionToolbar();
        return;
      }
      const item = state.elements.find(element => element.id === id);
      let ids = state.selectedIds.includes(id) ? [...state.selectedIds] : [id];
      if (item?.groupId) ids = [...new Set([...ids, ...state.elements.filter(other => other.groupId === item.groupId).map(other => other.id)])];
      state.selectedIds = ids;
      state.selectedId = id;
      pushHistory();
      const selectedItems = state.elements.filter(element => ids.includes(element.id));
      if (selectedItems.length > 1) {
        activePointer = {
          kind: "moveGroup", pointerId: event.pointerId,
          clientX: event.clientX, clientY: event.clientY,
          items: selectedItems.map(element => ({ id: element.id, x: element.x, y: element.y }))
        };
      } else {
        activePointer = { kind: "moveCard", pointerId: event.pointerId, id, clientX: event.clientX, clientY: event.clientY, originX: item.x, originY: item.y };
      }
      renderElements();
      updateSelectionToolbar();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (!card && currentTool === "select") {
      activePointer = {
        kind: "cardSelect", pointerId: event.pointerId,
        startClientX: event.clientX, startClientY: event.clientY,
        clientX: event.clientX, clientY: event.clientY,
        additive: event.shiftKey || event.ctrlKey || event.metaKey
      };
      updateSelectionMarquee(activePointer);
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    }
  }

  function movePointer(event) {
    if (mobileDrawMode && (event.pointerType === "touch" || touchPointers.has(event.pointerId))) {
      moveMobileTouch(event);
      return;
    }
    if (!activePointer || (activePointer.pointerId != null && event.pointerId !== activePointer.pointerId)) {
      if (!activePointer) {
        const point = screenToWorld(event.clientX, event.clientY);
        $("#coordinateLabel").textContent = `x: ${Math.round(point.x)} · y: ${Math.round(point.y)}`;
      }
      return;
    }
    const point = screenToWorld(event.clientX, event.clientY);
    if (activePointer.kind === "draw") {
      const stroke = state.strokes.find(item => item.id === activePointer.strokeId);
      if (stroke) {
        stroke.points.push(point);
        renderStrokes();
      }
    } else if (activePointer.kind === "erase") {
      deleteStrokeAt(point);
    } else if (activePointer.kind === "strokeSelect" || activePointer.kind === "cardSelect") {
      activePointer.clientX = event.clientX;
      activePointer.clientY = event.clientY;
      updateSelectionMarquee(activePointer);
    } else if (activePointer.kind === "pan") {
      state.view.x = activePointer.originX + event.clientX - activePointer.clientX;
      state.view.y = activePointer.originY + event.clientY - activePointer.clientY;
      renderView();
    } else if (activePointer.kind === "moveCard") {
      const element = state.elements.find(item => item.id === activePointer.id);
      if (element) {
        element.x = activePointer.originX + (event.clientX - activePointer.clientX) / state.view.scale;
        element.y = activePointer.originY + (event.clientY - activePointer.clientY) / state.view.scale;
        const card = world.querySelector(`[data-id="${activePointer.id}"]`);
        if (card) { card.style.left = element.x + "px"; card.style.top = element.y + "px"; }
      }
    } else if (activePointer.kind === "moveGroup") {
      const dx = (event.clientX - activePointer.clientX) / state.view.scale;
      const dy = (event.clientY - activePointer.clientY) / state.view.scale;
      for (const origin of activePointer.items) {
        const element = state.elements.find(item => item.id === origin.id);
        if (!element) continue;
        element.x = origin.x + dx;
        element.y = origin.y + dy;
        const card = world.querySelector(`[data-id="${origin.id}"]`);
        if (card) { card.style.left = element.x + "px"; card.style.top = element.y + "px"; }
      }
    } else if (activePointer.kind === "resizeCard") {
      const element = state.elements.find(item => item.id === activePointer.id);
      if (element) {
        const dx = (event.clientX - activePointer.clientX) / state.view.scale;
        const dy = (event.clientY - activePointer.clientY) / state.view.scale;
        const minWidth = element.type === "formula" ? 230 : element.type === "video" ? 240 : 180;
        element.width = Math.max(minWidth, Math.min(900, activePointer.originWidth + dx));
        if (element.type === "video") {
          delete element.height;
        } else {
          element.height = Math.max(90, Math.min(900, activePointer.originHeight + dy));
        }
        const card = world.querySelector(`[data-id="${activePointer.id}"]`);
        if (card) {
          card.style.width = element.width + "px";
          if (element.type !== "video") card.style.height = element.height + "px";
        }
      }
    }
    event.preventDefault();
  }

  function endPointer(event) {
    if (mobileDrawMode && (event?.pointerType === "touch" || touchPointers.has(event?.pointerId))) {
      const wasGesture = activePointer?.kind === "touchGesture";
      const wasDraw = activePointer?.kind === "draw" && activePointer.pointerId === event.pointerId;
      const wasErase = activePointer?.kind === "erase" && activePointer.pointerId === event.pointerId;
      const wasSelection = activePointer?.kind === "strokeSelect" && activePointer.pointerId === event.pointerId;
      const wasCardSelection = activePointer?.kind === "cardSelect" && activePointer.pointerId === event.pointerId;
      touchPointers.delete(event.pointerId);

      if (wasGesture) {
        if (touchPointers.size >= 2) {
          resetMobileGestureBaseline();
        } else if (touchPointers.size === 0) {
          activePointer = null;
          mobileGesture = null;
          document.body.classList.remove("is-drawing", "is-panning");
          saveWorkspace({ broadcast: false });
        } else {
          // Do not turn the remaining finger into an accidental new stroke.
          mobileGesture = null;
        }
        return;
      }
      if (wasDraw || wasErase || wasSelection || wasCardSelection) finalizeActivePointer({ scheduleAI: true });
      return;
    }

    if (!activePointer) return;
    if (activePointer.pointerId != null && event?.pointerId != null && event.pointerId !== activePointer.pointerId) return;
    finalizeActivePointer();
  }

  function renderPageControls() {
    const button = $("#pagesBtn");
    if (!button) return;
    const page = currentPage();
    button.textContent = page.name.length > 18 ? page.name.slice(0, 16) + "…" : page.name;
    button.title = `Páginas — atual: ${page.name}`;
    const list = $("#pagesList");
    if (!list) return;
    list.replaceChildren();
    for (const item of state.pages) {
      const row = document.createElement("div");
      row.className = "page-list-item" + (item.id === state.activePageId ? " active" : "");
      const choose = document.createElement("button");
      choose.type = "button";
      choose.className = "page-switch-button";
      choose.textContent = item.name;
      choose.addEventListener("click", () => {
        switchPage(item.id);
        if ($("#pagesDialog").open) $("#pagesDialog").close();
      });
      const count = document.createElement("small");
      count.textContent = `${(item.elements || []).length} cartões · ${(item.strokes || []).length} traços`;
      row.append(choose, count);
      list.appendChild(row);
    }
  }

  function openPagesDialog() {
    renderPageControls();
    $("#pagesDialog").showModal();
  }

  function switchPage(id) {
    syncActivePageRecord();
    const page = state.pages.find(item => item.id === id);
    if (!page || id === state.activePageId) return;
    pushHistory();
    state.activePageId = id;
    loadActivePage();
    state.selectedId = null;
    state.selectedIds = [];
    selectedStrokeIds.clear();
    renderAll();
    saveWorkspace();
    showToast(`Página aberta: ${page.name}`);
  }

  function createPage() {
    const name = (window.prompt("Nome da nova página:", `Página ${state.pages.length + 1}`) || "").trim();
    if (!name) return;
    syncActivePageRecord();
    pushHistory();
    const page = { id: makeId(), name: name.slice(0, 50), elements: [], strokes: [] };
    state.pages.push(page);
    state.activePageId = page.id;
    loadActivePage();
    state.selectedId = null;
    state.selectedIds = [];
    renderAll();
    saveWorkspace();
    showToast("Nova página criada.");
  }

  function duplicateCurrentPage() {
    syncActivePageRecord();
    const source = currentPage();
    const name = (window.prompt("Nome da cópia:", `${source.name} — cópia`) || "").trim();
    if (!name) return;
    pushHistory();
    const copy = clone(source);
    copy.id = makeId();
    copy.name = name.slice(0, 50);
    copy.elements = copy.elements.map(item => ({ ...item, id: makeId() }));
    copy.strokes = copy.strokes.map(item => ({ ...item, id: makeId() }));
    state.pages.push(copy);
    state.activePageId = copy.id;
    loadActivePage();
    state.selectedId = null;
    state.selectedIds = [];
    renderAll();
    saveWorkspace();
    showToast("Página duplicada. O conteúdo original foi preservado.");
  }

  function renameCurrentPage() {
    const page = currentPage();
    const name = (window.prompt("Novo nome da página:", page.name) || "").trim();
    if (!name) return;
    pushHistory();
    page.name = name.slice(0, 50);
    renderPageControls();
    saveWorkspace();
  }

  function deleteCurrentPage() {
    if (state.pages.length <= 1) { showToast("O quadro precisa ter pelo menos uma página."); return; }
    const page = currentPage();
    if (!window.confirm(`Excluir a página "${page.name}" e todo o conteúdo dela?`)) return;
    pushHistory();
    state.pages = state.pages.filter(item => item.id !== page.id);
    state.activePageId = state.pages[0].id;
    loadActivePage();
    state.selectedId = null;
    state.selectedIds = [];
    renderAll();
    saveWorkspace();
    showToast("Página excluída.");
  }

  function createTemplatePage(kind) {
    const isMath = kind === "math";
    const page = {
      id: makeId(), name: isMath ? "Matemática — modelo" : "Resumo — modelo",
      elements: isMath ? [
        { id: makeId(), type: "text", x: 70, y: 50, width: 420, content: "ASSUNTO / OBJETIVO" },
        { id: makeId(), type: "text", x: 70, y: 130, width: 420, content: "Conceito e explicação" },
        { id: makeId(), type: "formula", x: 540, y: 130, width: 360, content: "x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}", label: "Fórmula principal" },
        { id: makeId(), type: "text", x: 70, y: 300, width: 420, content: "Exemplo resolvido / observações" },
        { id: makeId(), type: "text", x: 540, y: 350, width: 360, content: "Exercícios para praticar" }
      ] : [
        { id: makeId(), type: "text", x: 70, y: 50, width: 520, content: "TÍTULO DO TEMA" },
        { id: makeId(), type: "text", x: 70, y: 130, width: 520, content: "Ideia central\n\nEscreva aqui a explicação principal." },
        { id: makeId(), type: "text", x: 650, y: 130, width: 360, content: "Palavras-chave\n\n- Conceito 1\n- Conceito 2\n- Conceito 3" },
        { id: makeId(), type: "text", x: 70, y: 340, width: 520, content: "Exemplos e aplicações" },
        { id: makeId(), type: "text", x: 650, y: 340, width: 360, content: "Dúvidas / revisão" }
      ],
      strokes: []
    };
    syncActivePageRecord();
    pushHistory();
    state.pages.push(page);
    state.activePageId = page.id;
    loadActivePage();
    state.selectedId = null;
    state.selectedIds = [];
    renderAll();
    saveWorkspace();
    showToast("Modelo criado como uma página independente.");
  }

  let verifiedExerciseSteps = [];

  function openExerciseMode() {
    verifiedExerciseSteps = [];
    $("#exerciseResult").className = "exercise-result";
    $("#exerciseResult").textContent = "O resultado da verificação aparecerá aqui.";
    $("#exerciseSteps").replaceChildren();
    $("#exercisePrevious").value = "";
    $("#exerciseNext").value = "";
    $("#exerciseDialog").showModal();
  }

  async function checkExerciseStep() {
    const previous = $("#exercisePrevious").value.trim();
    const next = $("#exerciseNext").value.trim();
    if (!previous || !next) {
      $("#exerciseResult").textContent = "Preencha as duas etapas.";
      return;
    }
    const button = $("#checkExerciseStepBtn");
    button.disabled = true;
    button.textContent = "Verificando…";
    try {
      if (!window.StudyBoardAI?.checkStep) throw new Error("O verificador matemático não está disponível. Atualize a página e conecte o servidor.");
      const result = await window.StudyBoardAI.checkStep(previous, next);
      const output = $("#exerciseResult");
      output.className = "exercise-result " + (result.correct ? "correct" : "incorrect");
      output.textContent = result.message || (result.correct ? "Etapa equivalente." : "A transformação não preservou a relação.");
      if (result.correct) {
        verifiedExerciseSteps.push(next);
        const entry = document.createElement("div");
        entry.textContent = `✓ ${next}`;
        $("#exerciseSteps").appendChild(entry);
        $("#exercisePrevious").value = next;
        $("#exerciseNext").value = "";
      }
    } catch (error) {
      $("#exerciseResult").className = "exercise-result incorrect";
      $("#exerciseResult").textContent = error.message || "Não foi possível verificar esta etapa.";
    } finally {
      button.disabled = false;
      button.textContent = "Verificar etapa";
    }
  }

  function addExerciseStepsToBoard() {
    if (!verifiedExerciseSteps.length) { showToast("Verifique ao menos uma etapa primeiro."); return; }
    const content = ["Etapas verificadas", ...verifiedExerciseSteps.map((step, index) => `${index + 1}. ${step}`)].join("\n");
    addElement("text", content);
    $("#exerciseDialog").close();
    verifiedExerciseSteps = [];
  }

  function downloadText(filename, content, mime = "text/plain;charset=utf-8") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportWorkspace() {
    const payload = {
      app: "StudyBoard",
      version: 1,
      exportedAt: new Date().toISOString(),
      elements: state.elements,
      strokes: state.strokes,
      pages: (syncActivePageRecord(), state.pages),
      activePageId: state.activePageId,
      view: state.view
    };
    downloadText("meu-quadro.studyboard", JSON.stringify(payload, null, 2), "application/json");
    showToast("Backup do quadro exportado.");
  }

  async function importWorkspace(file) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== "StudyBoard" || !Array.isArray(data.elements) || !Array.isArray(data.strokes)) {
        throw new Error("invalid file");
      }
      pushHistory();
      if (Array.isArray(data.pages) && data.pages.length) {
        state.pages = clone(data.pages);
        state.activePageId = data.activePageId || state.pages[0].id;
        loadActivePage();
      } else {
        state.elements = data.elements;
        state.strokes = data.strokes;
        state.pages = [{ id: "page_default", name: "Meu quadro", elements: clone(state.elements), strokes: clone(state.strokes) }];
        state.activePageId = "page_default";
      }
      state.view = data.view && Number.isFinite(data.view.scale) ? data.view : { ...DEFAULT_VIEW };
      state.selectedId = null;
      state.selectedIds = [];
      renderAll();
      saveWorkspace();
      showToast("Quadro importado com sucesso.");
    } catch (error) {
      showToast("Esse arquivo não é um backup válido do StudyBoard.");
    }
  }

  function clearBoard() {
    if (!state.elements.length && !state.strokes.length) return;
    if (!window.confirm("Apagar todos os elementos e desenhos deste quadro?")) return;
    pushHistory();
    state.elements = [];
    state.strokes = [];
    state.selectedId = null;
    state.selectedIds = [];
    updateSelectionToolbar();
    renderAll();
    saveWorkspace();
    showToast("Quadro limpo.");
  }

  document.querySelectorAll("[data-tool]").forEach(button => button.addEventListener("click", () => setTool(button.dataset.tool)));
  document.querySelectorAll("[data-add]").forEach(button => button.addEventListener("click", () => addByType(button.dataset.add)));
  $("#focusModeBtn").addEventListener("click", toggleFocusMode);
  $("#themeToggleBtn").addEventListener("click", toggleThemeMode);
  // Delegação em captura: o botão fixo fica fora do canvas e não depende
  // dos eventos de pointer usados para desenhar e arrastar no quadro.
  document.addEventListener("click", event => {
    const exitButton = event.target.closest("#focusModeFloatBtn");
    if (!exitButton) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    setFocusMode(false);
  }, true);
  updateFocusModeButtons();
  $("#autoCorrectBtn").addEventListener("click", toggleAutoCorrection);
  updateAutoCorrectionButton();
  $("#mobileDrawToolbar").addEventListener("pointerdown", event => event.stopPropagation());
  document.querySelectorAll("[data-mobile-tool]").forEach(button => {
    button.addEventListener("pointerdown", event => event.stopPropagation());
    button.addEventListener("click", () => {
      const tool = button.dataset.mobileTool;
      setTool(currentTool === tool && tool !== "pen" ? "pen" : tool);
    });
  });
  $("#mobilePenColor").addEventListener("input", event => { $("#penColor").value = event.target.value; });
  $("#mobilePenSize").addEventListener("input", event => { $("#penSize").value = event.target.value; });
  $("#mobileUndoBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobileRedoBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobileAutoCorrectBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobileAiCorrectBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobileUndoBtn").addEventListener("click", undo);
  $("#mobileRedoBtn").addEventListener("click", redo);
  $("#mobileAutoCorrectBtn").addEventListener("click", toggleAutoCorrection);
  $("#mobileAiCorrectBtn").addEventListener("click", correctSelectedStrokes);
  $("#correctSelectionBtn").addEventListener("click", correctSelectedStrokes);
  updateMobileSelectionControls();
  $("#undoBtn").addEventListener("click", undo);
  $("#redoBtn").addEventListener("click", redo);
  $("#zoomInBtn").addEventListener("click", () => {
    const rect = viewport.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.15);
  });
  $("#zoomOutBtn").addEventListener("click", () => {
    const rect = viewport.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / 1.15);
  });
  $("#printBtn").addEventListener("click", () => window.print());
  $("#pagesBtn").addEventListener("click", openPagesDialog);
  $("#mobilePagesBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobilePagesBtn").addEventListener("click", openPagesDialog);
  $("#mobileImportDocumentBtn").addEventListener("pointerdown", event => event.stopPropagation());
  $("#mobileImportDocumentBtn").addEventListener("click", () => $("#importDocumentInput").click());
  $("#closePagesDialog").addEventListener("click", () => $("#pagesDialog").close());
  $("#newPageBtn").addEventListener("click", createPage);
  $("#duplicatePageBtn").addEventListener("click", duplicateCurrentPage);
  $("#renamePageBtn").addEventListener("click", renameCurrentPage);
  $("#deletePageBtn").addEventListener("click", deleteCurrentPage);
  $("#mathTemplateBtn").addEventListener("click", () => createTemplatePage("math"));
  $("#summaryTemplateBtn").addEventListener("click", () => createTemplatePage("summary"));
  $("#duplicateSelectionBtn").addEventListener("click", duplicateSelection);
  $("#groupSelectionBtn").addEventListener("click", toggleSelectionGroup);
  $("#rotateSelectionBtn").addEventListener("click", rotateSelection);
  $("#importDocumentBtn").addEventListener("click", () => $("#importDocumentInput").click());
  $("#importDocumentInput").addEventListener("change", event => {
    importDocument(event.target.files?.[0]);
    event.target.value = "";
  });
  $("#openExerciseBtn").addEventListener("click", openExerciseMode);
  $("#closeExerciseBtn").addEventListener("click", () => $("#exerciseDialog").close());
  $("#checkExerciseStepBtn").addEventListener("click", checkExerciseStep);
  $("#addExerciseStepBtn").addEventListener("click", addExerciseStepsToBoard);
  $("#aiPreviewDialog").addEventListener("cancel", () => {
    pendingAIReplacement = null;
    showToast("A escrita original foi mantida.");
  });
  $("#syncConflictDialog").addEventListener("cancel", event => event.preventDefault());
  $("#closeAiPreviewBtn").addEventListener("click", rejectAIReplacement);
  $("#rejectAiPreviewBtn").addEventListener("click", rejectAIReplacement);
  $("#acceptAiPreviewBtn").addEventListener("click", acceptAIReplacement);
  $("#aiPreviewLatex").addEventListener("input", renderAIPreview);
  $("#selectionToolbar").addEventListener("pointerdown", event => event.stopPropagation());
  $("#selectionToolbar").addEventListener("click", event => event.stopPropagation());
  $("#exportBtn").addEventListener("click", exportWorkspace);
  $("#importInput").addEventListener("change", event => {
    importWorkspace(event.target.files?.[0]);
    event.target.value = "";
  });
  $("#importBtn").addEventListener("click", () => $("#importInput").click());
  $("#clearBtn").addEventListener("click", clearBoard);
  $("#helpBtn").addEventListener("click", () => $("#helpDialog").showModal());
  $("#firstFormulaBtn").addEventListener("click", () => addFormula());
  viewport.addEventListener("pointerdown", startPointer);
  viewport.addEventListener("pointermove", movePointer);
  viewport.addEventListener("pointerup", endPointer);
  viewport.addEventListener("pointercancel", endPointer);
  viewport.addEventListener("lostpointercapture", endPointer);
  viewport.addEventListener("wheel", event => {
    event.preventDefault();
    zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? 1.08 : 1 / 1.08);
  }, { passive: false });

  document.addEventListener("keydown", event => {
    const target = event.target;
    const typing = target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    if (event.code === "Space" && !typing) { spacePressed = true; event.preventDefault(); }
    if (typing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") { event.preventDefault(); event.shiftKey ? redo() : undo(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") { event.preventDefault(); redo(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") { event.preventDefault(); copySelection(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") { event.preventDefault(); pasteSelection(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "g") { event.preventDefault(); toggleSelectionGroup(); return; }
    if (event.key === "Delete" || event.key === "Backspace") {
      const ids = selectedElementIds();
      if (ids.length) {
        pushHistory();
        state.elements = state.elements.filter(item => !ids.includes(item.id));
        state.selectedIds = [];
        state.selectedId = null;
        renderAll(); saveWorkspace();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    const shortcuts = { v: "select", h: "hand", p: "pen", e: "eraser", t: "text", f: "formula" };
    if (shortcuts[key]) { event.preventDefault(); setTool(shortcuts[key]); }
    if (key === "escape" && focusModeEnabled) { setFocusMode(false); return; }
    if (key === "escape") setTool("select");
  });
  document.addEventListener("keyup", event => {
    if (event.code === "Space") { spacePressed = false; if (activePointer?.kind === "pan") endPointer(); }
  });
  window.addEventListener("resize", renderView);
  document.body.classList.toggle("mobile-draw-mode", mobileDrawMode);
  setTool(mobileDrawMode ? "pen" : "select");
  mobileDrawMedia.addEventListener("change", () => {
    mobileDrawMode = mobileDrawMedia.matches;
    document.body.classList.toggle("mobile-draw-mode", mobileDrawMode);
    touchPointers.clear();
    mobileGesture = null;
    activePointer = null;
    setTool(mobileDrawMode ? "pen" : "select");
    window.requestAnimationFrame(renderView);
  });

  // Public page API: the future MCP bridge can call these methods after
  // the page is served through an authenticated StudyBoard integration.
  window.StudyBoard = Object.freeze({
    addText,
    addFormula,
    addQuestion: (question, answer = "", title) => addQuestion(question, answer, title),
    addVideo,
    clear: clearBoard,
    getState: () => { syncActivePageRecord(); return clone({ elements: state.elements, strokes: state.strokes, view: state.view, pages: state.pages, activePageId: state.activePageId }); },
    replaceState: (remoteState) => {
      if (!remoteState || !Array.isArray(remoteState.elements) || !Array.isArray(remoteState.strokes)) {
        throw new Error("Estado remoto inválido.");
      }
      applyingRemote = true;
      try {
        if (Array.isArray(remoteState.pages) && remoteState.pages.length) {
          state.pages = clone(remoteState.pages);
          state.activePageId = remoteState.activePageId || state.pages[0].id;
          loadActivePage();
        } else {
          state.elements = clone(remoteState.elements);
          state.strokes = clone(remoteState.strokes);
          syncActivePageRecord();
        }
        // The viewport is device-local: remote sync must never move this device's camera.
        state.selectedId = null;
        state.selectedIds = [];
        selectedStrokeIds.clear();
        history.undo = [];
        history.redo = [];
        updateHistoryButtons();
        renderAll();
        saveWorkspace();
      } finally {
        applyingRemote = false;
      }
    },
    setTool,
    isInteracting: () => Boolean(activePointer || pendingAIReplacement || aiRecognitionInProgress || saveTimer),
    version: "0.2.0"
  });

  loadWorkspace();
  setFocusMode(focusModeEnabled, false);
  renderAll();
  updateHistoryButtons();
})();