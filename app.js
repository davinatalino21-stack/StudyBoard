(() => {
  "use strict";

  const STORAGE_KEY = "studyboard-workspace-v1";
  const DEFAULT_VIEW = { x: 0, y: 0, scale: 1 };
  const state = {
    elements: [],
    strokes: [],
    view: { ...DEFAULT_VIEW },
    selectedId: null
  };
  const history = { undo: [], redo: [] };
  const MAX_HISTORY = 60;
  let activePointer = null;
  let currentTool = "select";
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
  const makeId = () => "sb_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  const clone = (value) => JSON.parse(JSON.stringify(value));

  function snapshot() {
    return JSON.stringify({
      elements: state.elements,
      strokes: state.strokes,
      view: state.view,
      selectedId: state.selectedId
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
      state.elements = Array.isArray(data.elements) ? data.elements : [];
      state.strokes = Array.isArray(data.strokes) ? data.strokes : [];
      state.view = data.view && Number.isFinite(data.view.scale) ? data.view : { ...DEFAULT_VIEW };
      state.selectedId = data.selectedId || null;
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
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2300);
  }

  function saveWorkspace() {
    clearTimeout(saveTimer);
    const broadcast = !applyingRemote;
    $("#saveStatus").textContent = "Salvando…";
    saveTimer = setTimeout(() => {
      try {
        const payload = {
          app: "StudyBoard",
          version: 1,
          savedAt: new Date().toISOString(),
          elements: state.elements,
          strokes: state.strokes,
          view: state.view
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        $("#saveStatus").textContent = "Quadro salvo neste dispositivo";
        if (broadcast) {
          window.dispatchEvent(new CustomEvent("studyboard:local-change", {
            detail: clone({ elements: state.elements, strokes: state.strokes, view: state.view })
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
      state.elements = Array.isArray(data.elements) ? data.elements : [];
      state.strokes = Array.isArray(data.strokes) ? data.strokes : [];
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
      if (!stroke.points || !stroke.points.length) continue;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pointsToPath(stroke.points));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", stroke.color || "#315eea");
      path.setAttribute("stroke-width", String(stroke.width || 3));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      path.dataset.strokeId = stroke.id;
      svg.appendChild(path);
    }
  }

  function pointsToPath(points) {
    return points.map((point, index) => `${index ? "L" : "M"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
  }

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

  // AUTO-CORRECTION ENGINE
  // Recognition is local and vector-based: only confident matches are replaced.
  const AUTO_CORRECTION_KEY = "studyboard-auto-correction-v1";
  let autoCorrectionEnabled = true;
  try {
    autoCorrectionEnabled = localStorage.getItem(AUTO_CORRECTION_KEY) !== "false";
  } catch (_) {}
  let pendingCorrectionIds = [];
  let autoCorrectionTimer = null;

  function updateAutoCorrectionButton() {
    const button = $("#autoCorrectBtn");
    if (!button) return;
    button.classList.toggle("active", autoCorrectionEnabled);
    button.setAttribute("aria-pressed", String(autoCorrectionEnabled));
    button.setAttribute("aria-label", autoCorrectionEnabled
      ? "Correção automática ligada"
      : "Correção automática desligada");
    button.title = autoCorrectionEnabled
      ? "Correção automática ligada — clique para desativar"
      : "Correção automática desligada — clique para ativar";
    const icon = button.querySelector("span");
    if (icon) icon.textContent = autoCorrectionEnabled ? "✓" : "↗";
  }

  function toggleAutoCorrection() {
    autoCorrectionEnabled = !autoCorrectionEnabled;
    if (!autoCorrectionEnabled) {
      clearTimeout(autoCorrectionTimer);
      autoCorrectionTimer = null;
      pendingCorrectionIds = [];
    }
    try {
      localStorage.setItem(AUTO_CORRECTION_KEY, String(autoCorrectionEnabled));
    } catch (_) {}
    updateAutoCorrectionButton();
    showToast(autoCorrectionEnabled
      ? "Correção automática ativada."
      : "Correção automática desativada.");
  }

  function circlePoints(cx, cy, rx, ry, count = 24) {
    return Array.from({ length: count + 1 }, (_, index) => {
      const angle = (Math.PI * 2 * index) / count;
      return [cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry];
    });
  }

  const GLYPH_TEMPLATES = [
    { char: "0", maskAspect: .72, layoutAspect: .72, paths: [circlePoints(.5, .5, .34, .46)] },
    { char: "1", maskAspect: .36, layoutAspect: .38, paths: [
      [[.25,.22],[.46,.06],[.55,.04],[.55,.94]],
      [[.25,.94],[.82,.94]]
    ]},
    { char: "2", maskAspect: .70, layoutAspect: .70, paths: [
      [[.16,.22],[.23,.11],[.42,.05],[.64,.07],[.81,.19],[.84,.32],[.76,.44],[.61,.56],[.43,.69],[.25,.83],[.16,.94],[.85,.94]]
    ]},
    { char: "3", maskAspect: .70, layoutAspect: .70, paths: [
      [[.2,.13],[.4,.05],[.66,.07],[.82,.2],[.82,.32],[.69,.43],[.49,.49],[.67,.52],[.82,.65],[.82,.79],[.66,.93],[.4,.95],[.2,.86]]
    ]},
    { char: "4", maskAspect: .76, layoutAspect: .76, paths: [
      [[.68,.95],[.68,.05],[.13,.63],[.9,.63]]
    ]},
    { char: "5", maskAspect: .70, layoutAspect: .70, paths: [
      [[.82,.06],[.23,.06],[.2,.43],[.55,.43],[.75,.52],[.83,.66],[.79,.82],[.62,.94],[.38,.94],[.17,.83]]
    ]},
    { char: "6", maskAspect: .72, layoutAspect: .72, paths: [
      [[.78,.08],[.55,.08],[.35,.18],[.2,.38],[.14,.63],[.2,.82],[.36,.94],[.61,.95],[.8,.83],[.84,.66],[.77,.52],[.59,.45],[.38,.49],[.18,.66]]
    ]},
    { char: "7", maskAspect: .72, layoutAspect: .72, paths: [
      [[.12,.07],[.88,.07],[.63,.43],[.36,.94]]
    ]},
    { char: "8", maskAspect: .74, layoutAspect: .74, paths: [
      circlePoints(.5, .27, .25, .22),
      circlePoints(.5, .72, .31, .25)
    ]},
    { char: "9", maskAspect: .72, layoutAspect: .72, paths: [
      circlePoints(.48, .29, .31, .25),
      [[.78,.39],[.77,.61],[.68,.81],[.53,.94]]
    ]},
    { char: "+", maskAspect: .78, layoutAspect: .72, paths: [
      [[.5,.14],[.5,.86]],
      [[.12,.5],[.88,.5]]
    ]},
    { char: "−", maskAspect: 5.4, layoutAspect: .62, paths: [
      [[.12,.5],[.88,.5]]
    ]},
    { char: "×", maskAspect: .82, layoutAspect: .72, paths: [
      [[.18,.18],[.82,.82]],
      [[.82,.18],[.18,.82]]
    ]},
    { char: "÷", maskAspect: .78, layoutAspect: .72, paths: [
      [[.12,.5],[.88,.5]],
      circlePoints(.5,.18,.055,.055,12),
      circlePoints(.5,.82,.055,.055,12)
    ]},
    { char: "=", maskAspect: 2.0, layoutAspect: .62, paths: [
      [[.12,.36],[.88,.36]],
      [[.12,.64],[.88,.64]]
    ]},
    // Alternate everyday handwriting styles (single-line and simpler forms).
    { char: "1", maskAspect: .25, layoutAspect: .34, paths: [
      [[.5,.04],[.5,.96]]
    ]},
    { char: "1", maskAspect: .38, layoutAspect: .38, paths: [
      [[.2,.2],[.5,.05],[.5,.95]]
    ]},
    { char: "2", maskAspect: .7, layoutAspect: .7, paths: [
      [[.14,.13],[.3,.05],[.62,.06],[.82,.2],[.82,.34],[.65,.5],[.4,.68],[.18,.86],[.14,.95],[.86,.95]]
    ]},
    { char: "3", maskAspect: .72, layoutAspect: .72, paths: [
      [[.18,.12],[.42,.05],[.7,.1],[.82,.25],[.75,.4],[.52,.49],[.75,.54],[.84,.72],[.7,.9],[.42,.96],[.18,.87]]
    ]},
    { char: "4", maskAspect: .78, layoutAspect: .76, paths: [
      [[.72,.96],[.72,.05],[.12,.63],[.9,.63]]
    ]},
    { char: "5", maskAspect: .7, layoutAspect: .7, paths: [
      [[.84,.07],[.2,.07],[.18,.43],[.55,.43],[.77,.56],[.8,.75],[.66,.91],[.42,.96],[.18,.85]]
    ]},
    { char: "6", maskAspect: .74, layoutAspect: .72, paths: [
      [[.78,.08],[.52,.08],[.3,.23],[.17,.48],[.17,.74],[.34,.91],[.58,.95],[.8,.82],[.83,.64],[.72,.51],[.52,.46],[.3,.53],[.18,.69]]
    ]},
    { char: "7", maskAspect: .75, layoutAspect: .72, paths: [
      [[.12,.08],[.9,.08],[.56,.48],[.35,.95]]
    ]},
    { char: "8", maskAspect: .76, layoutAspect: .74, paths: [
      [[.5,.5],[.3,.42],[.23,.25],[.34,.08],[.53,.05],[.7,.15],[.72,.3],[.61,.43],[.5,.5],[.3,.57],[.22,.74],[.34,.92],[.54,.96],[.73,.85],[.77,.69],[.67,.55],[.5,.5]]
    ]},
    { char: "9", maskAspect: .74, layoutAspect: .72, paths: [
      [[.78,.43],[.7,.57],[.52,.62],[.31,.55],[.2,.39],[.25,.18],[.44,.06],[.65,.1],[.79,.28],[.8,.49],[.76,.72],[.6,.92]]
    ]},
    { char: "+", maskAspect: .78, layoutAspect: .72, paths: [
      [[.5,.1],[.5,.9],[.5,.5],[.1,.5],[.9,.5]]
    ]},
    { char: "×", maskAspect: .82, layoutAspect: .72, paths: [
      [[.16,.16],[.84,.84],[.16,.84],[.84,.16]]
    ]}
  ];

  function getStrokeBounds(stroke) {
    const points = Array.isArray(stroke.points) ? stroke.points : [];
    if (!points.length) return null;
    const xs = points.map(point => Number(point.x)).filter(Number.isFinite);
    const ys = points.map(point => Number(point.y)).filter(Number.isFinite);
    if (!xs.length || !ys.length) return null;
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    return {
      minX, maxX, minY, maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY)
    };
  }

  function unionBounds(boundsList) {
    return {
      minX: Math.min(...boundsList.map(box => box.minX)),
      maxX: Math.max(...boundsList.map(box => box.maxX)),
      minY: Math.min(...boundsList.map(box => box.minY)),
      maxY: Math.max(...boundsList.map(box => box.maxY)),
      width: Math.max(1, Math.max(...boundsList.map(box => box.maxX)) - Math.min(...boundsList.map(box => box.minX))),
      height: Math.max(1, Math.max(...boundsList.map(box => box.maxY)) - Math.min(...boundsList.map(box => box.minY)))
    };
  }

  function groupInkStrokes(strokes) {
    const entries = strokes.map(stroke => ({ stroke, bounds: getStrokeBounds(stroke) })).filter(item => item.bounds);
    if (!entries.length) return [];
    // Estimate one glyph's scale from the strokes themselves, not the entire
    // expression canvas. This keeps characters on separate lines apart.
    const strokeScales = entries.map(item =>
      Math.max(item.bounds.height, item.bounds.width * .35)
    ).sort((a, b) => a - b);
    const upperScale = strokeScales[Math.min(strokeScales.length - 1, Math.floor(strokeScales.length * .75))] || 18;
    const referenceHeight = Math.max(18, upperScale);
    const maxXGap = Math.max(7, referenceHeight * .17);
    const maxYGap = Math.max(8, referenceHeight * 1.15);
    const parents = entries.map((_, index) => index);
    const find = index => parents[index] === index ? index : (parents[index] = find(parents[index]));
    const join = (a, b) => {
      const rootA = find(a), rootB = find(b);
      if (rootA !== rootB) parents[rootB] = rootA;
    };
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i].bounds, b = entries[j].bounds;
        const gapX = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
        const gapY = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
        if (gapX <= maxXGap && gapY <= maxYGap) join(i, j);
      }
    }
    const groups = new Map();
    entries.forEach((entry, index) => {
      const root = find(index);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(entry);
    });
    return Array.from(groups.values()).map(group => ({
      strokes: group.map(item => item.stroke),
      bounds: unionBounds(group.map(item => item.bounds))
    })).sort((a, b) => a.bounds.minX - b.bounds.minX);
  }

  function buildMask(strokes, bounds, templateAspect) {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.clearRect(0, 0, size, size);
    context.strokeStyle = "#000";
    context.fillStyle = "#000";
    context.lineWidth = 4.4;
    context.lineCap = "round";
    context.lineJoin = "round";

    if (strokes) {
      const scale = Math.min(46 / Math.max(1, bounds.width), 46 / Math.max(1, bounds.height));
      const drawWidth = bounds.width * scale;
      const drawHeight = bounds.height * scale;
      const offsetX = (size - drawWidth) / 2 - bounds.minX * scale;
      const offsetY = (size - drawHeight) / 2 - bounds.minY * scale;
      for (const stroke of strokes) {
        const points = stroke.points || [];
        if (!points.length) continue;
        context.beginPath();
        points.forEach((point, index) => {
          const x = offsetX + point.x * scale;
          const y = offsetY + point.y * scale;
          if (index === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        });
        if (points.length === 1) {
          context.arc(offsetX + points[0].x * scale, offsetY + points[0].y * scale, 2.2, 0, Math.PI * 2);
          context.fill();
        } else {
          context.stroke();
        }
      }
    } else {
      const width = templateAspect > 1 ? 46 : 46 * templateAspect;
      const height = templateAspect > 1 ? 46 / templateAspect : 46;
      const offsetX = (size - width) / 2;
      const offsetY = (size - height) / 2;
      for (const pathPoints of bounds) {
        if (!pathPoints.length) continue;
        context.beginPath();
        pathPoints.forEach((point, index) => {
          const x = offsetX + point[0] * width;
          const y = offsetY + point[1] * height;
          if (index === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        });
        context.stroke();
      }
    }
    const pixels = context.getImageData(0, 0, size, size).data;
    const mask = new Uint8Array(size * size);
    for (let i = 0; i < mask.length; i += 1) mask[i] = pixels[i * 4 + 3] > 25 ? 1 : 0;
    return mask;
  }

  function distanceTransform(mask) {
    const size = 64;
    const inf = 1e4;
    const distances = new Float32Array(mask.length);
    for (let i = 0; i < mask.length; i += 1) distances[i] = mask[i] ? 0 : inf;
    const diagonal = Math.SQRT2;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const i = y * size + x;
        if (x > 0) distances[i] = Math.min(distances[i], distances[i - 1] + 1);
        if (y > 0) distances[i] = Math.min(distances[i], distances[i - size] + 1);
        if (x > 0 && y > 0) distances[i] = Math.min(distances[i], distances[i - size - 1] + diagonal);
        if (x < size - 1 && y > 0) distances[i] = Math.min(distances[i], distances[i - size + 1] + diagonal);
      }
    }
    for (let y = size - 1; y >= 0; y -= 1) {
      for (let x = size - 1; x >= 0; x -= 1) {
        const i = y * size + x;
        if (x < size - 1) distances[i] = Math.min(distances[i], distances[i + 1] + 1);
        if (y < size - 1) distances[i] = Math.min(distances[i], distances[i + size] + 1);
        if (x < size - 1 && y < size - 1) distances[i] = Math.min(distances[i], distances[i + size + 1] + diagonal);
        if (x > 0 && y < size - 1) distances[i] = Math.min(distances[i], distances[i + size - 1] + diagonal);
      }
    }
    return distances;
  }

  function maskDistance(a, b) {
    const countA = a.reduce((sum, value) => sum + value, 0);
    const countB = b.reduce((sum, value) => sum + value, 0);
    if (!countA || !countB) return Infinity;
    const distanceToA = distanceTransform(a);
    const distanceToB = distanceTransform(b);
    let sumAB = 0, sumBA = 0;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i]) sumAB += distanceToB[i];
      if (b[i]) sumBA += distanceToA[i];
    }
    return (sumAB / countA + sumBA / countB) / 2;
  }

  function countMaskHoles(mask) {
    const size = 64;
    const visited = new Uint8Array(mask.length);
    const queue = new Int32Array(mask.length);

    function flood(start) {
      let head = 0, tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      while (head < tail) {
        const index = queue[head++];
        const x = index % size;
        const candidates = [];
        if (x > 0) candidates.push(index - 1);
        if (x < size - 1) candidates.push(index + 1);
        if (index >= size) candidates.push(index - size);
        if (index < size * (size - 1)) candidates.push(index + size);
        for (const next of candidates) {
          if (!mask[next] && !visited[next]) {
            visited[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }

    for (let x = 0; x < size; x += 1) {
      if (!mask[x] && !visited[x]) flood(x);
      const bottom = (size - 1) * size + x;
      if (!mask[bottom] && !visited[bottom]) flood(bottom);
    }
    for (let y = 0; y < size; y += 1) {
      const left = y * size;
      const right = left + size - 1;
      if (!mask[left] && !visited[left]) flood(left);
      if (!mask[right] && !visited[right]) flood(right);
    }

    let holes = 0;
    for (let i = 0; i < mask.length; i += 1) {
      if (!mask[i] && !visited[i]) {
        holes += 1;
        flood(i);
      }
    }
    return holes;
  }

  function maskAspectRatio(mask) {
    const size = 64;
    let minX = size, maxX = -1, minY = size, maxY = -1;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!mask[y * size + x]) continue;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    if (maxX < minX || maxY < minY) return 1;
    return (maxX - minX + 1) / Math.max(1, maxY - minY + 1);
  }

  function recognizeGlyph(group) {
    const targetMask = buildMask(group.strokes, group.bounds);
    if (!targetMask) return null;
    const targetHoles = countMaskHoles(targetMask);
    const targetAspect = maskAspectRatio(targetMask);
    const bestByCharacter = new Map();

    const horizontalSymbolCandidate = targetAspect > 2.1;
    const narrowVerticalCandidate = targetAspect < .25;

    for (const template of GLYPH_TEMPLATES) {
      if (horizontalSymbolCandidate && !["−", "="].includes(template.char)) continue;
      if (narrowVerticalCandidate && template.char !== "1") continue;
      if (!template.mask) {
        template.mask = buildMask(null, template.paths, template.maskAspect);
        if (template.mask) {
          template.holes = countMaskHoles(template.mask);
          template.aspect = maskAspectRatio(template.mask);
        }
      }
      if (!template.mask) continue;

      const shapeScore = maskDistance(targetMask, template.mask);
      const topologyPenalty = Math.abs(targetHoles - template.holes) * 3.1;
      const ratioPenalty = Math.abs(Math.log(Math.max(.05, targetAspect) / Math.max(.05, template.aspect))) * 1.4;
      const score = shapeScore + topologyPenalty + ratioPenalty;
      const previous = bestByCharacter.get(template.char);
      if (!previous || score < previous.score) bestByCharacter.set(template.char, { template, score });
    }

    const ranked = Array.from(bestByCharacter.values()).sort((a, b) => a.score - b.score);
    if (ranked.length < 2) return null;
    const best = ranked[0], second = ranked[1];

    // Prefer leaving an uncertain sketch untouched over turning it into a wrong symbol.
    if (best.score > 8.4 || second.score - best.score < 1.05) return null;
    return best.template;
  }

  function median(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function createCorrectedGlyphStrokes(glyph, x, y, height) {
    const template = glyph.template;
    const width = height * template.layoutAspect;
    const sourceWidths = glyph.strokes.map(stroke => Number(stroke.width) || 3).filter(Number.isFinite);
    const penWidth = Math.max(2.2, Math.min(5.5, median(sourceWidths) || 3));
    const color = glyph.strokes[0]?.color || "#315eea";
    const result = [];
    for (const pathPoints of template.paths) {
      const points = pathPoints.map(([px, py]) => ({ x: x + px * width, y: y + py * height }));
      if (points.length === 1) points.push({ x: points[0].x + .1, y: points[0].y + .1 });
      result.push({ id: makeId(), color, width: penWidth, points });
    }
    return result;
  }

  function buildCorrectedExpression(strokes) {
    if (!strokes.length || strokes.length > 48) return null;
    const groups = groupInkStrokes(strokes);
    if (!groups.length || groups.length > 20) return null;

    const glyphs = groups.map(group => ({ ...group, template: recognizeGlyph(group) }));
    const recognized = glyphs.filter(glyph => glyph.template);
    if (!recognized.length) return null;

    const sizeSources = recognized
      .filter(glyph => !["−", "="].includes(glyph.template.char))
      .map(glyph => Math.max(glyph.bounds.height, glyph.bounds.width * .45));
    const fallbackSize = median(recognized.map(glyph =>
      Math.max(glyph.bounds.height, glyph.bounds.width / Math.max(.1, glyph.template.layoutAspect))
    )) || 30;
    const commonHeight = Math.max(28, Math.min(150, median(sizeSources) || fallbackSize));
    const baseline = median(recognized.map(glyph => glyph.bounds.maxY));
    const allRecognized = recognized.length === glyphs.length;
    const originalGaps = recognized.slice(1).map((glyph, index) =>
      Math.max(0, glyph.bounds.minX - recognized[index].bounds.maxX)
    );
    const gap = Math.max(commonHeight * .12, Math.min(commonHeight * .4, median(originalGaps) || commonHeight * .2));
    const replacement = [];
    const replaceIds = new Set();

    let cursorX = recognized[0].bounds.minX;
    for (const glyph of recognized) {
      glyph.strokes.forEach(stroke => replaceIds.add(stroke.id));
      const width = commonHeight * glyph.template.layoutAspect;
      const singleGlyph = glyphs.length === 1;
      const centerX = (glyph.bounds.minX + glyph.bounds.maxX) / 2;
      const centerY = (glyph.bounds.minY + glyph.bounds.maxY) / 2;
      const x = singleGlyph || !allRecognized ? centerX - width / 2 : cursorX;
      const isStandaloneHorizontal = singleGlyph && ["−", "="].includes(glyph.template.char);
      const y = isStandaloneHorizontal ? centerY - commonHeight / 2 : baseline - commonHeight;
      replacement.push(...createCorrectedGlyphStrokes(glyph, x, y, commonHeight));
      if (allRecognized && !singleGlyph) cursorX += width + gap;
    }

    return replacement.length ? { replaceIds, strokes: replacement } : null;
  }

  function applyAutoCorrection(strokeIds) {
    if (!autoCorrectionEnabled || !strokeIds.length) return;
    const idSet = new Set(strokeIds);
    const original = state.strokes.filter(stroke => idSet.has(stroke.id));
    if (original.length !== idSet.size) return;
    const result = buildCorrectedExpression(original);
    if (!result) return;

    const firstIndex = Math.min(...state.strokes.map((stroke, index) =>
      result.replaceIds.has(stroke.id) ? index : Infinity
    ));
    const remaining = state.strokes.filter(stroke => !result.replaceIds.has(stroke.id));
    remaining.splice(Math.min(firstIndex, remaining.length), 0, ...result.strokes);
    state.strokes = remaining;
    // Unknown marks remain untouched; only the vector layer is redrawn.
    renderStrokes();
    updateEmptyHint();
    saveWorkspace();
    showToast("Símbolos reconhecidos alinhados; desenhos incertos foram preservados.");
  }

  function scheduleAutoCorrection(strokeId) {
    if (!autoCorrectionEnabled) return;
    pendingCorrectionIds.push(strokeId);
    clearTimeout(autoCorrectionTimer);
    autoCorrectionTimer = setTimeout(() => {
      if (activePointer?.kind === "draw") {
        scheduleAutoCorrectionRetry();
        return;
      }
      const batch = [...new Set(pendingCorrectionIds)];
      pendingCorrectionIds = [];
      autoCorrectionTimer = null;
      applyAutoCorrection(batch);
    }, 2600);
  }

  function scheduleAutoCorrectionRetry() {
    clearTimeout(autoCorrectionTimer);
    autoCorrectionTimer = setTimeout(() => {
      if (activePointer?.kind === "draw") {
        scheduleAutoCorrectionRetry();
        return;
      }
      const batch = [...new Set(pendingCorrectionIds)];
      pendingCorrectionIds = [];
      autoCorrectionTimer = null;
      applyAutoCorrection(batch);
    }, 450);
  }

  function createCardElement(element) {
    const card = document.createElement("article");
    card.className = `board-card ${element.type}-card${state.selectedId === element.id ? " selected" : ""}`;
    card.dataset.id = element.id;
    card.style.left = element.x + "px";
    card.style.top = element.y + "px";
    if (Number.isFinite(Number(element.width)) && Number(element.width) > 0) card.style.width = element.width + "px";
    if (element.type !== "video" && Number.isFinite(Number(element.height)) && Number(element.height) > 0) card.style.height = element.height + "px";

    const header = document.createElement("div");
    header.className = "card-header";
    const kind = document.createElement("span");
    kind.className = "card-kind";
    kind.textContent = ({ text: "Anotação", formula: "Fórmula", question: "Questão", video: "Vídeo" })[element.type] || "Bloco";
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
      prompt.textContent = element.content || "";
      const answer = document.createElement("div");
      answer.className = "answer-area";
      answer.textContent = element.answer || "Nenhuma resposta foi adicionada.";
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
    } else if (element.type === "video") {
      const frame = document.createElement("div");
      frame.className = "video-frame";
      const videoId = youtubeId(element.url || "");
      if (videoId) {
        const iframe = document.createElement("iframe");
        iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}`;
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
      const link = document.createElement("a");
      link.className = "video-link";
      link.href = youtubeId(element.url || "") ? element.url : "#";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = element.url || "Link não informado";
      card.append(frame, link);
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

  function renderElements() {
    world.replaceChildren();
    for (const element of state.elements) {
      const card = createCardElement(element);
      world.appendChild(card);
      if (element.type === "formula" && window.MathJax?.typesetPromise) {
        window.MathJax.typesetPromise([card]).catch(() => {});
      }
    }
  }

  function renderAll() {
    renderView();
    renderStrokes();
    renderElements();
    $("#emptyHint").classList.toggle("hidden", state.elements.length > 0 || state.strokes.length > 0);
    $("#elementCount").textContent = `${state.elements.length} elemento${state.elements.length === 1 ? "" : "s"}`;
    updateHistoryButtons();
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
    if (state.selectedId === id) state.selectedId = null;
    renderAll();
    saveWorkspace();
  }

  function deleteStrokeAt(point) {
    const threshold = 16 / state.view.scale;
    let nearest = -1;
    let nearestDistance = threshold;
    state.strokes.forEach((stroke, index) => {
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
    document.querySelectorAll("[data-tool]").forEach(button => button.classList.toggle("active", button.dataset.tool === tool));
    viewport.style.cursor = tool === "pen" ? "crosshair" : tool === "eraser" ? "cell" : tool === "hand" ? "grab" : "default";
    if (tool === "text" || tool === "formula" || tool === "question" || tool === "video") {
      addByType(tool);
      setTool("select");
    }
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
    saveWorkspace();
  }

  function startPointer(event) {
    if (event.button !== undefined && event.button !== 0 && event.button !== 1) return;
    const card = event.target.closest(".board-card");
    const resizeHandle = event.target.closest(".resize-handle");
    const action = event.target.closest("button, a, iframe, .resize-handle");
    const worldPoint = screenToWorld(event.clientX, event.clientY);

    if (resizeHandle && card && currentTool === "select") {
      const id = card.dataset.id;
      const item = state.elements.find(element => element.id === id);
      if (!item) return;
      pushHistory();
      state.selectedId = id;
      activePointer = {
        kind: "resizeCard",
        id,
        clientX: event.clientX,
        clientY: event.clientY,
        originWidth: item.width || card.offsetWidth,
        originHeight: item.height || card.offsetHeight
      };
      renderElements();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }
    lastPointerWorld = worldPoint;

    if (currentTool === "pen" && !action) {
      if (!autoCorrectionEnabled || !pendingCorrectionIds.length) pushHistory();
      const stroke = { id: makeId(), color: $("#penColor").value, width: Number($("#penSize").value), points: [worldPoint] };
      state.strokes.push(stroke);
      activePointer = { kind: "draw", strokeId: stroke.id };
      document.body.classList.add("is-drawing");
      renderStrokes();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (currentTool === "eraser" && !action) {
      activePointer = { kind: "erase", erasedSomething: false };
      deleteStrokeAt(worldPoint);
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (spacePressed || currentTool === "hand" || event.button === 1) {
      activePointer = { kind: "pan", clientX: event.clientX, clientY: event.clientY, originX: state.view.x, originY: state.view.y };
      document.body.classList.add("is-panning");
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (card && !action && currentTool === "select") {
      const id = card.dataset.id;
      pushHistory();
      state.selectedId = id;
      const item = state.elements.find(element => element.id === id);
      activePointer = { kind: "moveCard", id, clientX: event.clientX, clientY: event.clientY, originX: item.x, originY: item.y };
      renderElements();
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      return;
    }

    if (!card && currentTool === "select") {
      state.selectedId = null;
      renderElements();
    }
  }

  function movePointer(event) {
    if (!activePointer) {
      const point = screenToWorld(event.clientX, event.clientY);
      $("#coordinateLabel").textContent = `x: ${Math.round(point.x)} · y: ${Math.round(point.y)}`;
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

  function endPointer() {
    if (!activePointer) return;
    const finishedKind = activePointer.kind;
    const finishedStrokeId = finishedKind === "draw" ? activePointer.strokeId : null;
    const changed = ["draw", "erase", "pan", "moveCard", "resizeCard"].includes(finishedKind);
    activePointer = null;
    document.body.classList.remove("is-drawing", "is-panning");
    if (changed) {
      // Keep existing card DOM (especially YouTube iframes) alive after drawing.
      // Each interaction already updates only the layer/card it affects.
      if (finishedKind === "pan") renderView();
      if (finishedKind === "draw" || finishedKind === "erase") renderStrokes();
      updateEmptyHint();
      saveWorkspace();
      if (finishedStrokeId) scheduleAutoCorrection(finishedStrokeId);
    }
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
      state.elements = data.elements;
      state.strokes = data.strokes;
      state.view = data.view && Number.isFinite(data.view.scale) ? data.view : { ...DEFAULT_VIEW };
      state.selectedId = null;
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
    renderAll();
    saveWorkspace();
    showToast("Quadro limpo.");
  }

  document.querySelectorAll("[data-tool]").forEach(button => button.addEventListener("click", () => setTool(button.dataset.tool)));
  document.querySelectorAll("[data-add]").forEach(button => button.addEventListener("click", () => addByType(button.dataset.add)));
  $("#focusModeBtn").addEventListener("click", toggleFocusMode);
  $("#focusModeFloatBtn").addEventListener("click", toggleFocusMode);
  updateFocusModeButtons();
  $("#autoCorrectBtn").addEventListener("click", toggleAutoCorrection);
  updateAutoCorrectionButton();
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

  // Public page API: the future MCP bridge can call these methods after
  // the page is served through an authenticated StudyBoard integration.
  window.StudyBoard = Object.freeze({
    addText,
    addFormula,
    addQuestion: (question, answer = "", title) => addQuestion(question, answer, title),
    addVideo,
    clear: clearBoard,
    getState: () => clone({ elements: state.elements, strokes: state.strokes, view: state.view }),
    replaceState: (remoteState) => {
      if (!remoteState || !Array.isArray(remoteState.elements) || !Array.isArray(remoteState.strokes)) {
        throw new Error("Estado remoto inválido.");
      }
      applyingRemote = true;
      try {
        state.elements = clone(remoteState.elements);
        state.strokes = clone(remoteState.strokes);
        state.view = remoteState.view && Number.isFinite(remoteState.view.scale)
          ? clone(remoteState.view)
          : { ...DEFAULT_VIEW };
        state.selectedId = null;
        renderAll();
        saveWorkspace();
      } finally {
        applyingRemote = false;
      }
    },
    setTool,
    version: "0.1.0"
  });

  loadWorkspace();
  setFocusMode(focusModeEnabled, false);
  renderAll();
  updateHistoryButtons();
})();