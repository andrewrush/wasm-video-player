const $ = (sel) => document.querySelector(sel);
const APP_VERSION = "v20.0";
// Настройка «плашка LIVE скрыта» (запоминается в localStorage)
const LIVE_BADGE_PREF_KEY = "wvp_live_badge_hidden";
// Превью кадра на шкале: сколько кадров на чанк и задержка запроса при движении мыши
const PREVIEW_MAX_FRAMES = 8;
const PREVIEW_DEBOUNCE_MS = 90;
const PREVIEW_FRAME_W = 160;
const PREVIEW_FRAME_H = 90;

// LIVE-стриминг: первый чанк короткий — воспроизведение стартует почти сразу,
// следующие чанки крупнее (меньше накладных расходов на запуск FFmpeg).
const FIRST_SEG_DURATION = 1;
const SEG_DURATION = 4;
// Окно буфера MSE: данные позади позиции воспроизведения старше этого порога удаляются
const BUFFER_KEEP_BEHIND = 20;

const OUTPUT_EXT = {
  "mp4-h264": ".mp4", "mp4-remux": ".mp4", "webm-vp9": ".webm", "webm-vp8": ".webm",
  "mp3": ".mp3", "aac": ".aac", "wav": ".wav", "gif": ".gif",
};
const OUTPUT_MIME = {
  "mp4-h264": "video/mp4", "mp4-remux": "video/mp4", "webm-vp9": "video/webm", "webm-vp8": "video/webm",
  "mp3": "audio/mpeg", "aac": "audio/aac", "wav": "audio/wav", "gif": "image/gif",
};

const state = {
  ffmpeg: null, ffmpegReady: false, ffmpegOpts: null,
  currentFile: null, currentFileName: "",
  fsInputName: null,
  isTranscoded: false, transcodedBlobUrl: null, nativeBlobUrl: null, resultObjectUrl: null,
  webglFilter: null, useWebgl: false,
  processing: false, fileId: 0, opController: null, abortController: null,
  // LIVE-стриминг (воспроизведение во время транскодирования)
  streaming: false, streamCancelled: false, liveStarted: false, liveMuted: false,
  liveTotalSegs: 0, liveChunksDone: 0, livePlayAttempts: 0, liveStartWall: 0,
  livePlaybackWall: 0, streamingEndWall: 0, liveTimeAtEnd: 0, liveBadgeShown: false,
  liveBadgeHidden: false,
  // Перемотка по чанкам (v20.0)
  livePlan: null, liveChunkStates: null, liveActiveChunk: -1, liveCurrentItem: null,
  liveExecActive: false, liveSeekTarget: null, liveSeekJump: null, livePendingPlaybackSeek: null,
  liveProgrammaticSeek: null, liveRestartPromise: null, liveSb: null,
  liveSeekCount: 0, liveSkippedSec: 0, liveRestartCount: 0, liveLastSeekTime: 0,
  liveRateBaseTime: 0, liveRateBaseWall: 0,
  currentNeedsTranscode: false,
  // Превью кадра при наведении на шкалу (отдельный воркер / скрытый video)
  preview: null,
  // Гибридная конвертация (идеи hybrid-video-converter)
  exporting: false, exportCancelled: false, exportMode: null, progressMode: null,
  exportStartTime: 0, exportDuration: 0,
  engines: { webcodecs: false, mediaRecorder: false, ffmpeg: false, supportedCodecs: [], mp4Recording: false },
  videoDuration: 0, targetSizeMB: 0, coverFile: null,
};

const els = {
  status: $("#status-bar"), diagPanel: $("#diag-panel"), diagContent: $("#diag-content"),
  dropZone: $("#drop-zone"), fileInput: $("#file-input"), video: $("#video-player"),
  canvas: $("#webgl-canvas"), playerWrapper: $("#player-wrapper"), placeholder: $("#placeholder"),
  liveBadge: $("#live-badge"), liveText: $("#live-text"),
  livePrefRow: $("#live-pref-row"), btnLiveToggle: $("#btn-live-toggle"),
  statsPanel: $("#stats-panel"), statsGrid: $("#stats-grid"), ffmpegPanel: $("#ffmpeg-panel"),
  webglPanel: $("#webgl-panel"), btnTranscode: $("#btn-transcode"), btnThumbs: $("#btn-thumbs"),
  btnGif: $("#btn-gif"), btnInfo: $("#btn-info"), btnStop: $("#btn-stop"),
  btnCopyLogs: $("#btn-copy-logs"), copyFeedback: $("#copy-feedback"),
  progress: $("#progress"), progressFill: $("#progress-fill"), progressText: $("#progress-text"),
  progressDetail: $("#progress-detail"), progressSpeed: $("#progress-speed"),
  logOutput: $("#log-output"), resultPanel: $("#result-panel"), resultContent: $("#result-content"),
  thumbsPanel: $("#thumbs-panel"), thumbsGrid: $("#thumbs-grid"), decoderOverlay: $("#decoder-overlay"),
  btnDecoder: $("#btn-decoder-ffmpeg"),
  // Гибридный конвертер
  engineInfo: $("#engine-info"), converterBox: $("#converter-box"),
  formatSelect: $("#format-select"), resolutionSelect: $("#resolution-select"), fpsSelect: $("#fps-select"),
  videoBitrateSelect: $("#video-bitrate-select"), audioBitrateSelect: $("#audio-bitrate-select"),
  trimStart: $("#trim-start"), trimEnd: $("#trim-end"),
  useTargetSize: $("#use-target-size"), targetSize: $("#target-size"), targetSizeUnit: $("#target-size-unit"),
  targetSizeInfo: $("#target-size-info"),
  stripAudio: $("#strip-audio"), faststart: $("#faststart"), forceWasm: $("#force-wasm"),
  coverInput: $("#cover-input"), btnCover: $("#btn-cover"), coverName: $("#cover-name"), coverGroup: $("#cover-group"),
  btnConvert: $("#btn-convert"), convertHint: $("#convert-hint"),
  exportVideo: $("#export-video"), exportCanvas: $("#export-canvas"),
  // Таймлайн и превью кадра
  liveTimeline: $("#live-timeline"), timelineTrack: $("#timeline-track"),
  timelineChunks: $("#timeline-chunks"), timelinePlayhead: $("#timeline-playhead"),
  timelineHoverLine: $("#timeline-hover-line"), timelineHint: $("#timeline-hint"),
  timelinePreview: $("#timeline-preview"), previewCanvas: $("#timeline-preview-canvas"),
  previewPlaceholder: $("#timeline-preview-placeholder"),
  previewTime: $("#timeline-preview-time"), previewMeta: $("#timeline-preview-meta"),
  previewVideo: $("#preview-video"),
};

const NEEDS_TRANSCODE_EXTS = new Set([
  ".mkv", ".avi", ".mov", ".flv", ".wmv", ".m2ts", ".ts",
  ".mpeg", ".mpg", ".3gp", ".ogv", ".webm",
]);

function setStatus(cls, text) {
  els.status.className = "status " + cls;
  els.status.textContent = text;
  console.log("[Status]", text);
}

function diag(msg) {
  const p = document.createElement("p");
  p.textContent = msg;
  els.diagContent.appendChild(p);
  console.log("[Diag]", msg);
}

function appendLog(msg) {
  els.logOutput.textContent += msg + "\n";
  els.logOutput.scrollTop = els.logOutput.scrollHeight;
}

function updateProgress(pct, detail, speed) {
  pct = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  els.progress.style.display = "flex";
  els.progressFill.style.width = pct + "%";
  els.progressText.textContent = pct + "%";
  if (detail !== undefined && els.progressDetail) els.progressDetail.textContent = detail;
  if (speed !== undefined && els.progressSpeed) els.progressSpeed.textContent = speed;
}

function resetProgress() {
  els.progress.style.display = "none";
  els.progressFill.style.width = "0%";
  els.progressText.textContent = "0%";
  if (els.progressDetail) els.progressDetail.textContent = "";
  if (els.progressSpeed) els.progressSpeed.textContent = "";
}

function enableButtons(enabled) {
  const free = enabled && !state.processing && !!state.currentFile;
  [els.btnTranscode, els.btnThumbs, els.btnGif, els.btnInfo].forEach((btn) => {
    if (btn) btn.disabled = !free;
  });
  if (els.btnStop) els.btnStop.disabled = !(enabled && state.processing);
  if (els.btnDecoder) els.btnDecoder.disabled = state.processing;
  if (els.btnConvert) els.btnConvert.disabled = !free;
}

function setProcessing(on) {
  state.processing = !!on;
  enableButtons(state.ffmpegReady);
}

async function copyLogs() {
  const text = els.logOutput.textContent;
  if (!text.trim()) { showCopyFeedback("Нечего копировать"); return; }
  try {
    await navigator.clipboard.writeText(text);
    showCopyFeedback("✅ Скопировано!");
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); showCopyFeedback("✅ Скопировано!"); }
    catch (_) { showCopyFeedback("❌ Не удалось скопировать"); }
    document.body.removeChild(ta);
  }
}

function showCopyFeedback(msg) {
  if (!els.copyFeedback) return;
  els.copyFeedback.textContent = msg;
  els.copyFeedback.classList.add("show");
  setTimeout(() => els.copyFeedback.classList.remove("show"), 2000);
}

async function checkFile(url, name) {
  try {
    diag("Проверка " + name + "...");
    const r = await fetch(url, { method: "HEAD" });
    if (!r.ok) { diag("❌ " + name + ": HTTP " + r.status); return false; }
    const ct = r.headers.get("content-type") || "unknown";
    const len = r.headers.get("content-length") || "?";
    diag("✅ " + name + " — " + ct + " (" + len + " bytes)"); return true;
  } catch (e) { diag("❌ " + name + ": " + e.message); return false; }
}

function formatBytes(b) {
  if (!b) return "0 B";
  const k = 1024, sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(b) / Math.log(k));
  return parseFloat((b / Math.pow(k, i)).toFixed(2)) + " " + sizes[Math.min(i, sizes.length - 1)];
}
function formatBitrate(bps) {
  if (!bps || bps <= 0) return "0 kbps";
  if (bps >= 1000000) return (bps / 1000000).toFixed(2) + " Mbps";
  return Math.round(bps / 1000) + " kbps";
}
function ext(name) { const i = name.lastIndexOf("."); return i >= 0 ? name.slice(i).toLowerCase() : ".mp4"; }
function baseName(name) { const i = name.lastIndexOf("."); return i > 0 ? name.slice(0, i) : name; }
function outputFileName(name, outExt, format) {
  return baseName(name) + (format === "gif" ? "_anim" : "_converted") + outExt;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function formatTime(sec) {
  sec = Number(sec) || 0;
  if (sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return (h > 0 ? h + ":" : "") + m.toString().padStart(2, "0") + ":" + s.toString().padStart(2, "0");
}

/* ===== Движки: WebCodecs / MediaRecorder / FFmpeg WASM ===== */
function detectEngines() {
  state.engines.webcodecs = typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined";
  diag(state.engines.webcodecs ? "✅ WebCodecs API доступен" : "❌ WebCodecs API недоступен");
  state.engines.supportedCodecs = [];
  state.engines.mediaRecorder = false;
  state.engines.mp4Recording = false;
  if (typeof MediaRecorder !== "undefined") {
    const testMimeTypes = [
      { mime: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", name: "MP4 H.264+AAC" },
      { mime: "video/mp4;codecs=avc1.42E01E", name: "MP4 H.264" },
      { mime: "video/webm;codecs=vp9,opus", name: "WebM VP9+Opus" },
      { mime: "video/webm;codecs=vp9", name: "WebM VP9" },
      { mime: "video/webm;codecs=vp8,opus", name: "WebM VP8+Opus" },
      { mime: "video/webm;codecs=vp8", name: "WebM VP8" },
      { mime: "video/webm;codecs=h264", name: "WebM H.264" },
      { mime: "video/webm", name: "WebM (default)" },
    ];
    for (const { mime, name } of testMimeTypes) {
      if (MediaRecorder.isTypeSupported(mime)) {
        state.engines.supportedCodecs.push(name);
        if (mime.indexOf("video/mp4") === 0) state.engines.mp4Recording = true;
      }
    }
    state.engines.mediaRecorder = state.engines.supportedCodecs.length > 0;
  }
  diag(state.engines.mediaRecorder
    ? "✅ MediaRecorder: " + state.engines.supportedCodecs.join(", ")
    : "❌ MediaRecorder не поддерживает видео-кодеки");
  state.engines.ffmpeg = typeof FFmpegWASM !== "undefined";
  diag(state.engines.ffmpeg ? "✅ FFmpeg WASM загружен" : "❌ FFmpeg WASM не загружен");
  showEngineInfo();
}

function showEngineInfo() {
  if (!els.engineInfo) return;
  const forceWasm = !!(els.forceWasm && els.forceWasm.checked);
  const items = [
    ["GPU-путь", state.engines.mediaRecorder ? "⚡ MediaRecorder" : "недоступен"],
    ["Кодеки записи", state.engines.mediaRecorder ? state.engines.supportedCodecs.slice(0, 3).join(", ") + (state.engines.supportedCodecs.length > 3 ? "…" : "") : "—"],
    ["WebCodecs", state.engines.webcodecs ? "✅ есть" : "—"],
    ["FFmpeg WASM", state.ffmpegReady ? "✅ готов" : (state.engines.ffmpeg ? "⏳ загрузка" : "❌ нет")],
    ["Режим", forceWasm ? "🐢 только WASM" : (state.engines.mediaRecorder ? "⚡ авто (GPU/WASM)" : "🐢 WASM")],
  ];
  els.engineInfo.innerHTML = "";
  for (const [k, v] of items) {
    const chip = document.createElement("span");
    chip.className = "engine-chip";
    const kk = document.createElement("span"); kk.textContent = k + ":";
    const vv = document.createElement("b"); vv.textContent = v;
    chip.appendChild(kk); chip.appendChild(vv);
    els.engineInfo.appendChild(chip);
  }
}

/* ===== Целевой размер: авто-битрейт ===== */
function calculateTargetBitrate(durationSec, targetSizeMB) {
  if (!durationSec || durationSec <= 0) return { error: "Неизвестна длительность видео" };
  const targetBits = targetSizeMB * 8 * 1024 * 1024;
  const usableBits = targetBits * (1 - 0.05);
  const totalBitrate = usableBits / durationSec;
  const audioStr = els.audioBitrateSelect ? els.audioBitrateSelect.value : "192k";
  const audioBitrateNum = (parseInt(audioStr, 10) || 192) * 1000;
  let videoBitrate = totalBitrate - audioBitrateNum;
  const minVideo = 50000, maxVideo = 50000000;
  if (videoBitrate < minVideo) {
    return { error: "Целевой размер слишком мал для выбранного аудио-битрейта", videoBitrate: minVideo, audioBitrate: audioBitrateNum };
  }
  if (videoBitrate > maxVideo) videoBitrate = maxVideo;
  let recommendedResolution = "original";
  if (videoBitrate < 400000) recommendedResolution = "640:360";
  else if (videoBitrate < 800000) recommendedResolution = "854:480";
  else if (videoBitrate < 1500000) recommendedResolution = "1280:720";
  else if (videoBitrate < 2500000) recommendedResolution = "1920:1080";
  return { videoBitrate: Math.floor(videoBitrate), audioBitrate: audioBitrateNum, recommendedResolution };
}

function updateTargetSizeInfo() {
  if (!els.targetSizeInfo) return;
  const on = !!(els.useTargetSize && els.useTargetSize.checked);
  if (!on) { els.targetSizeInfo.textContent = ""; els.targetSizeInfo.classList.remove("warn"); return; }
  const size = parseFloat(els.targetSize && els.targetSize.value) || 0;
  if (size <= 0) { els.targetSizeInfo.textContent = ""; els.targetSizeInfo.classList.remove("warn"); return; }
  if (!state.videoDuration || state.videoDuration <= 0) {
    els.targetSizeInfo.textContent = "Длительность будет определена при старте конвертации";
    els.targetSizeInfo.classList.remove("warn"); return;
  }
  const unit = els.targetSizeUnit ? els.targetSizeUnit.value : "mb";
  const sizeMB = unit === "gb" ? size * 1024 : size;
  const r = calculateTargetBitrate(state.videoDuration, sizeMB);
  if (r.error) {
    els.targetSizeInfo.textContent = "⚠️ " + r.error;
    els.targetSizeInfo.classList.add("warn");
  } else {
    els.targetSizeInfo.textContent = "≈ Видео: " + formatBitrate(r.videoBitrate) + " · Аудио: " + formatBitrate(r.audioBitrate) +
      (r.recommendedResolution !== "original" ? " · советуем " + r.recommendedResolution.replace(":", "×") : "");
    els.targetSizeInfo.classList.remove("warn");
  }
}

function toggleCoverPanel() {
  if (!els.coverGroup) return;
  const isMp3 = !!(els.formatSelect && els.formatSelect.value === "mp3");
  els.coverGroup.style.display = isMp3 ? "" : "none";
  if (!isMp3) { state.coverFile = null; if (els.coverName) els.coverName.textContent = ""; }
}

function handleCover(file) {
  if (!file) return;
  state.coverFile = file;
  if (els.coverName) els.coverName.textContent = file.name;
  appendLog("🖼 Обложка: " + file.name);
}

function applyPreset(name) {
  const presets = {
    youtube:   { format: "mp4-h264", resolution: "1920:1080", fps: "30", videoBitrate: "5000000", audioBitrate: "192k" },
    instagram: { format: "mp4-h264", resolution: "1080:1920", fps: "30", videoBitrate: "3500000", audioBitrate: "128k" },
    compact:   { format: "mp4-h264", resolution: "854:480", fps: "24", videoBitrate: "1000000", audioBitrate: "128k" },
    audio:     { format: "mp3", resolution: "original", fps: "original", videoBitrate: "1000000", audioBitrate: "192k" },
    gif:       { format: "gif", resolution: "original", fps: "10", videoBitrate: "1000000", audioBitrate: "128k" },
  };
  const p = presets[name];
  if (!p) return;
  els.formatSelect.value = p.format;
  els.resolutionSelect.value = p.resolution;
  els.fpsSelect.value = p.fps;
  els.videoBitrateSelect.value = p.videoBitrate;
  if (els.audioBitrateSelect) els.audioBitrateSelect.value = p.audioBitrate;
  toggleCoverPanel();
  updateTargetSizeInfo();
  appendLog("⚡ Применён пресет: " + name);
  if (els.convertHint) els.convertHint.textContent = "Пресет: " + name;
}

/* ===== События ===== */
function setupEvents() {
  els.dropZone.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", (e) => handleFile(e.target.files[0]));
  els.dropZone.addEventListener("dragover", (e) => { e.preventDefault(); els.dropZone.classList.add("dragover"); });
  els.dropZone.addEventListener("dragleave", () => els.dropZone.classList.remove("dragover"));
  els.dropZone.addEventListener("drop", (e) => {
    e.preventDefault(); els.dropZone.classList.remove("dragover");
    const file = e.dataTransfer.files[0];
    if (file && (file.type.startsWith("video/") || /\.(mkv|avi|mov|webm|mp4|flv|wmv|ts|m2ts|mpg|mpeg|ogv|3gp|m4v)$/i.test(file.name))) handleFile(file);
  });
  els.btnTranscode.addEventListener("click", transcodeToMp4);
  els.btnThumbs.addEventListener("click", extractThumbnails);
  els.btnGif.addEventListener("click", makeGif);
  els.btnInfo.addEventListener("click", getFfmpegInfo);
  if (els.btnStop) els.btnStop.addEventListener("click", stopProcessing);
  if (els.btnCopyLogs) els.btnCopyLogs.addEventListener("click", copyLogs);
  if (els.btnConvert) els.btnConvert.addEventListener("click", startConversion);
  const webglToggle = $("#webgl-toggle");
  if (webglToggle) {
    webglToggle.addEventListener("change", (e) => { state.useWebgl = e.target.checked; updatePlayerMode(); });
  }
  document.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!state.webglFilter) return;
      document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active"); state.webglFilter.setFilter(btn.dataset.filter);
    });
  });
  if (els.btnDecoder) {
    els.btnDecoder.addEventListener("click", () => {
      if (state.processing) return;
      hideDecoderOverlay();
      if (state.currentFile && state.ffmpegReady) tryFfmpegFallback(state.currentFile);
    });
  }
  // Гибридный конвертер
  document.querySelectorAll(".preset-btn[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });
  if (els.formatSelect) els.formatSelect.addEventListener("change", toggleCoverPanel);
  if (els.btnCover) els.btnCover.addEventListener("click", () => els.coverInput && els.coverInput.click());
  if (els.coverInput) els.coverInput.addEventListener("change", (e) => handleCover(e.target.files[0]));
  if (els.useTargetSize) {
    els.useTargetSize.addEventListener("change", updateTargetSizeInfo);
    if (els.targetSize) els.targetSize.addEventListener("input", updateTargetSizeInfo);
    if (els.targetSizeUnit) els.targetSizeUnit.addEventListener("change", updateTargetSizeInfo);
  }
  if (els.audioBitrateSelect) els.audioBitrateSelect.addEventListener("change", updateTargetSizeInfo);
  if (els.forceWasm) els.forceWasm.addEventListener("change", showEngineInfo);
  if (els.liveBadge) {
    els.liveBadge.addEventListener("click", () => {
      if (!state.liveMuted) return;
      els.video.muted = false; els.video.volume = 1;
      state.liveMuted = false;
      updateLiveBadge();
      appendLog("[SP] 🔔 Звук включён");
    });
  }
  // Скрыть/показать плашку LIVE (настройка запоминается)
  try { state.liveBadgeHidden = localStorage.getItem(LIVE_BADGE_PREF_KEY) === "1"; } catch (_) {}
  updateLiveToggle();
  if (els.btnLiveToggle) {
    els.btnLiveToggle.addEventListener("click", () => {
      state.liveBadgeHidden = !state.liveBadgeHidden;
      try { localStorage.setItem(LIVE_BADGE_PREF_KEY, state.liveBadgeHidden ? "1" : "0"); } catch (_) {}
      updateLiveToggle();
      if (state.streaming) {
        if (state.liveBadgeHidden) hideLiveBadge();
        else updateLiveBadge();
      }
      appendLog("[UI] Плашка LIVE " + (state.liveBadgeHidden ? "скрыта" : "показана"));
      console.log("[UI] live badge hidden=" + state.liveBadgeHidden);
    });
  }
  // ===== Таймлайн: перемотка по чанкам, подсказки, превью кадра =====
  els.video.addEventListener("seeking", () => {
    if (!state.streaming) { updateTimelinePlayhead(); return; }
    const t = els.video.currentTime || 0;
    if (state.liveProgrammaticSeek !== null && Math.abs(t - state.liveProgrammaticSeek) < 0.12) {
      state.liveProgrammaticSeek = null;
      return;
    }
    handleLiveSeekRequest(t);
  });
  ["timeupdate", "seeked", "durationchange", "loadedmetadata"].forEach((ev) => {
    els.video.addEventListener(ev, () => {
      updateTimelinePlayhead();
      if (!state.streaming && !state.livePlan && getTimelineDuration() > 0.05) renderTimelineChunks();
    });
  });
  if (els.timelineTrack) {
    els.timelineTrack.addEventListener("mousemove", (e) => onTimelineHover(e));
    els.timelineTrack.addEventListener("mouseleave", () => hideTimelinePreview());
    els.timelineTrack.addEventListener("click", (e) => {
      const dur = getTimelineDuration();
      if (!(dur > 0.05)) return;
      seekFromTimeline(timelineTimeFromClientX(e.clientX));
    });
    els.timelineTrack.addEventListener("keydown", (e) => {
      const dur = getTimelineDuration();
      if (!(dur > 0.05)) return;
      const cur = els.video.currentTime || 0;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const delta = (e.shiftKey ? 5 : 1) * (e.key === "ArrowRight" ? 1 : -1);
        seekFromTimeline(Math.max(0, Math.min(dur - 0.05, cur + delta)));
      } else if (e.key === "Home") {
        e.preventDefault(); seekFromTimeline(0);
      } else if (e.key === "End") {
        e.preventDefault(); seekFromTimeline(Math.max(0, dur - 0.05));
      }
    });
  }
  els.video.addEventListener("error", (e) => {
    // Ошибки во время смены src / стриминга / транскодирования не показываем:
    // ими управляет pipeline, иначе поверх уже готового видео остаётся overlay.
    if (state.processing) {
      console.log("[Video] error ignored while processing");
      return;
    }
    const err = els.video.error;
    if (!err || err.code === MediaError.MEDIA_ERR_ABORTED) return;
    let msg = "Ошибка воспроизведения";
    switch (err.code) {
      case MediaError.MEDIA_ERR_NETWORK: msg = "Ошибка сети"; break;
      case MediaError.MEDIA_ERR_DECODE: msg = "Ошибка декодирования"; break;
      case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED: msg = "Формат не поддерживается"; break;
    }
    diag("❌ HTML5 Video: " + msg); setStatus("error", "❌ " + msg); showDecoderOverlay(msg);
  });
  // Если видео реально загрузилось и играет — overlay с ошибкой больше не нужен
  ["loadeddata", "canplay", "playing"].forEach((ev) => {
    els.video.addEventListener(ev, () => {
      if (!els.video.error) hideDecoderOverlay();
      if (ev === "playing" && state.streaming) updateLiveBadge(false);
    });
  });
  els.video.addEventListener("loadedmetadata", () => {
    if (!state.streaming && isFinite(els.video.duration)) {
      state.videoDuration = els.video.duration;
      updateTargetSizeInfo();
    }
    renderTimelineChunks();
    updateTimelinePlayhead();
  });
  els.video.addEventListener("waiting", () => {
    if (state.streaming) updateLiveBadge(true);
  });
}

function showDecoderOverlay(msg) {
  if (!els.decoderOverlay) return;
  const title = els.decoderOverlay.querySelector("h3");
  const desc = els.decoderOverlay.querySelector("p");
  if (title) title.textContent = "❌ " + (msg || "Ошибка декодирования");
  if (desc) desc.textContent = "Попробуйте транскодировать через FFmpeg WASM";
  els.decoderOverlay.style.display = "flex";
}
function hideDecoderOverlay() { if (els.decoderOverlay) els.decoderOverlay.style.display = "none"; }

function updatePlayerMode() {
  if (!els.playerWrapper) return;
  if (state.useWebgl && state.webglFilter) {
    els.playerWrapper.setAttribute("data-mode", "webgl"); state.webglFilter.start();
  } else {
    els.playerWrapper.setAttribute("data-mode", "video");
    if (state.webglFilter) state.webglFilter.stop();
  }
}

/* ===== Инициализация FFmpeg ===== */
async function initFfmpeg() {
  setStatus("loading", "Диагностика файлов...");
  els.diagPanel.style.display = "block"; els.diagContent.innerHTML = "";
  diag("Версия приложения: " + APP_VERSION); appendLog("[App] " + APP_VERSION);
  detectEngines();
  // Каталог страницы (а не весь URL): работает и для /wasm-video-player/,
  // и для /wasm-video-player/index.html
  const base = new URL(".", location.href).href.replace(/\/$/, "");
  const coreURL = base + "/js/ffmpeg/ffmpeg-core.js";
  const wasmURL = base + "/js/ffmpeg/ffmpeg-core.wasm";
  state.ffmpegOpts = { coreURL, wasmURL };
  diag("Base URL: " + base);
  const ok1 = await checkFile(coreURL.replace("ffmpeg-core.js", "ffmpeg.js"), "ffmpeg.js");
  const ok2 = await checkFile(coreURL, "ffmpeg-core.js");
  const ok3 = await checkFile(wasmURL, "ffmpeg-core.wasm");
  if (!ok1 || !ok2 || !ok3) {
    setStatus("error", "❌ Не все файлы доступны. Подождите 2 мин (кеш GitHub Pages) и обновите."); return;
  }
  const wasmSupported = typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function";
  if (!wasmSupported) { diag("❌ WebAssembly не поддерживается"); setStatus("fallback", "⚡ HTML5 режим"); return; }
  diag("✅ WebAssembly поддерживается");
  if (typeof FFmpegWASM === "undefined") { diag("❌ FFmpegWASM не определён"); setStatus("error", "❌ ffmpeg.js не загрузился"); return; }
  diag("✅ FFmpegWASM определён");
  setStatus("loading", "Загрузка FFmpeg WASM (~30MB, 1–3 мин)...");
  try {
    const { FFmpeg } = FFmpegWASM;
    state.ffmpeg = new FFmpeg();
    state.ffmpeg.on("log", ({ message }) => { appendLog(message); console.log("[FFmpeg]", message); });
    state.ffmpeg.on("progress", ({ progress, time }) => {
      if (state.progressMode !== "export" && state.progressMode !== "legacy") return;
      const pct = Math.min(99, Math.max(0, Math.round((progress || 0) * 100)));
      const done = (time || 0) / 1000000;
      const dur = state.exportDuration || 0;
      const detail = "Обработано: " + formatTime(done) + (dur > 0 ? " / " + formatTime(dur) : "");
      let speedStr = "";
      if (done > 0.05 && state.exportStartTime) {
        const rate = done / Math.max(0.001, (Date.now() - state.exportStartTime) / 1000);
        speedStr = "Speed: " + rate.toFixed(2) + "x realtime";
      }
      updateProgress(pct, detail, speedStr);
    });
    diag("Вызов ffmpeg.load({ coreURL, wasmURL })...");
    const startTime = Date.now();
    await state.ffmpeg.load({ coreURL: coreURL, wasmURL: wasmURL });
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    state.ffmpegReady = true;
    state.engines.ffmpeg = true;
    setStatus("ready", "✅ FFmpeg WASM готов (" + elapsed + "с)");
    els.ffmpegPanel.style.display = "block"; enableButtons(true); showEngineInfo();
    diag("✅ Инициализация завершена за " + elapsed + "с");
  } catch (err) {
    console.error(err); diag("❌ Ошибка инициализации: " + err.message);
    setStatus("error", "❌ " + (err.message || "FFmpeg WASM недоступен"));
    appendLog("ERROR: " + err.message); if (err.stack) appendLog("STACK: " + err.stack);
  }
}

// Перезапуск FFmpeg после аварийного прерывания (Стоп во время exec):
// рабочий поток убивается, чтобы не ждать завершения прерванного чанка.
async function resetFfmpegAfterAbort() {
  if (!state.ffmpeg || !state.ffmpegOpts) return;
  diag("♻️ Перезапуск FFmpeg после остановки...");
  try { state.ffmpeg.terminate(); } catch (_) {}
  state.ffmpegReady = false; state.fsInputName = null; enableButtons(false);
  try {
    await state.ffmpeg.load(state.ffmpegOpts);
    state.ffmpegReady = true;
    diag("✅ FFmpeg перезапущен");
  } catch (e) {
    appendLog("❌ Перезапуск FFmpeg: " + e.message); diag("❌ Перезапуск FFmpeg: " + e.message);
  }
  showEngineInfo(); enableButtons(state.ffmpegReady);
}

/* ===== Файл и FFmpeg FS ===== */
function needsTranscode(file) {
  const e = ext(file.name), type = file.type.toLowerCase();
  if (NEEDS_TRANSCODE_EXTS.has(e)) return true;
  const canPlay = els.video.canPlayType(type);
  if (canPlay === "" || canPlay === "no") return true;
  return false;
}

// Вход пишется в FS из файла заново (буфер передаётся в воркер и становится detached,
// поэтому заранее прочитанный Uint8Array переиспользовать нельзя).
async function ensureInputInFs(file) {
  const inputName = "input" + ext(file.name);
  if (state.fsInputName === inputName && state.ffmpegReady) return inputName;
  await state.ffmpeg.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
  state.fsInputName = inputName;
  appendLog("Файл загружен в FFmpeg FS: " + inputName);
  return inputName;
}

async function handleFile(file) {
  if (!file) return;
  state.fileId = (state.fileId || 0) + 1;
  state.currentFile = file; state.currentFileName = file.name; state.isTranscoded = false;
  state.fsInputName = null; state.videoDuration = 0;
  state.streamCancelled = false; state.exportCancelled = false;
  state.streaming = false; state.liveStarted = false; state.liveMuted = false; state.livePlayAttempts = 0;
  state.liveSeekTarget = null; state.liveSeekJump = null; state.livePendingPlaybackSeek = null;
  state.liveProgrammaticSeek = null; state.liveRestartPromise = null; state.liveSb = null;
  state.liveCurrentItem = null; state.liveExecActive = false; state.liveActiveChunk = -1;
  state.liveSeekCount = 0; state.liveSkippedSec = 0; state.liveRestartCount = 0; state.liveLastSeekTime = 0;
  hideLiveBadge();
  if (state.transcodedBlobUrl) { URL.revokeObjectURL(state.transcodedBlobUrl); state.transcodedBlobUrl = null; }
  if (state.nativeBlobUrl) { URL.revokeObjectURL(state.nativeBlobUrl); state.nativeBlobUrl = null; }
  hideDecoderOverlay();
  els.resultPanel.style.display = "none";
  if (els.thumbsPanel) els.thumbsPanel.style.display = "none";
  resetProgress();
  const needsTc = needsTranscode(file), canPlay = els.video.canPlayType(file.type);
  state.currentNeedsTranscode = needsTc;
  disposePreview();
  state.preview = newPreviewState();
  resetTimelineForFile();
  if (els.liveTimeline) els.liveTimeline.style.display = "block";
  showStats({
    "Имя файла": file.name, Размер: formatBytes(file.size), "MIME-type": file.type || "unknown",
    Расширение: ext(file.name), "HTML5 поддержка": canPlay || "нет",
    "Требуется транскод": needsTc ? "Да (FFmpeg WASM)" : "Нет",
  });
  els.placeholder.style.display = "none"; els.video.style.display = "block"; updatePlayerMode();
  if (els.livePrefRow) els.livePrefRow.style.display = "flex";
  if (els.liveTimeline) els.liveTimeline.style.display = "block";
  if (!needsTc) {
    state.nativeBlobUrl = URL.createObjectURL(file);
    els.video.src = state.nativeBlobUrl;
    setStatus("ready", "✅ Нативное воспроизведение (HTML5)"); setupWebgl();
  } else if (state.ffmpegReady) {
    setStatus("transcoding", "🔄 Автотранскодирование в MP4...");
    try { await tryFfmpegFallback(file); }
    catch (e) { console.error(e); diag("❌ tryFfmpegFallback error: " + e.message); setStatus("error", "❌ " + e.message); }
  } else {
    setStatus("error", "❌ Формат не поддерживается HTML5, а FFmpeg WASM недоступен");
    els.video.style.display = "none"; els.placeholder.style.display = "block";
    els.placeholder.innerHTML = `<div style="color:var(--danger)">❌ Формат не поддерживается</div><div class="hint">${escapeHtml(file.name)} — требуется FFmpeg WASM</div>`;
  }
  enableButtons(state.ffmpegReady);
}

function setupWebgl() {
  if (!els.canvas || !window.WebGLVideoFilter) return;
  try {
    if (!state.webglFilter) state.webglFilter = new WebGLVideoFilter(els.canvas);
    state.webglFilter.setVideo(els.video);
    if (state.useWebgl) updatePlayerMode();
  } catch (e) { console.warn("WebGL init failed:", e); }
}

// Разбор метаданных входа через `ffmpeg -i`: длительность, наличие видео/аудио.
// Нужен до создания MSE SourceBuffer, чтобы не объявлять аудиокодек для
// видео без звуковой дорожки (из-за этого appendBuffer падал и запускался
// повторный полный транскод).
async function probeMedia(inputName) {
  const before = els.logOutput.textContent.length;
  try { await state.ffmpeg.exec(["-i", inputName]); } catch (_) {}
  const text = els.logOutput.textContent.slice(before);
  const d = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? parseInt(d[1], 10) * 3600 + parseInt(d[2], 10) * 60 + parseFloat(d[3]) : 0;
  const hasVideo = /Stream #\d+:\d+.*?: Video:/.test(text);
  const hasAudio = /Stream #\d+:\d+.*?: Audio:/.test(text);
  return { duration, hasVideo, hasAudio, log: text };
}

/* ===== Плашка LIVE и запуск воспроизведения во время транскодирования ===== */
function updateLiveToggle() {
  if (!els.btnLiveToggle) return;
  const hidden = !!state.liveBadgeHidden;
  els.btnLiveToggle.textContent = hidden ? "👁 Показать плашку LIVE" : "👁 Скрыть плашку LIVE";
  els.btnLiveToggle.title = hidden ? "Показать плашку LIVE на видео" : "Скрыть плашку LIVE на видео";
  els.btnLiveToggle.setAttribute("aria-pressed", hidden ? "false" : "true");
}
function showLiveBadge(text, muted) {
  if (!els.liveBadge) return;
  state.liveBadgeShown = true;
  if (els.liveText && text !== undefined) els.liveText.textContent = text;
  els.liveBadge.classList.toggle("muted", !!muted);
  els.liveBadge.style.display = state.liveBadgeHidden ? "none" : "inline-flex";
}
function hideLiveBadge() { if (els.liveBadge) els.liveBadge.style.display = "none"; }
function updateLiveBadge(buffering) {
  if (!state.streaming) { hideLiveBadge(); return; }
  const n = Math.max(1, state.liveTotalSegs), i = Math.min(state.liveChunksDone, n);
  const seekInfo = state.liveSeekTarget || state.liveSeekJump ||
    (state.livePendingPlaybackSeek !== null && state.livePendingPlaybackSeek !== undefined ? { time: state.livePendingPlaybackSeek } : null);
  let text;
  if (seekInfo) text = (state.liveSeekTarget || state.liveSeekJump ? "⏩ Перемотка · " : "⏳ Перемотка · ") + formatTime(seekInfo.time);
  else if (state.liveMuted) text = "🔇 Включить звук · " + i + "/" + n;
  else if (buffering) text = "⏳ Буферизация… · " + i + "/" + n;
  else if (state.liveStarted) text = "▶ LIVE · чанк " + i + "/" + n;
  else text = "⏳ Подготовка · " + i + "/" + n;
  showLiveBadge(text, state.liveMuted);
}

/* ===== Таймлайн: чанки, перемотка и превью кадра (v20.0) ===== */
let previewGenCounter = 0;

function getTimelineDuration() {
  if (state.videoDuration > 0.05) return state.videoDuration;
  const d = els.video ? els.video.duration : 0;
  return isFinite(d) && d > 0.05 ? d : 0;
}

function chunkIndexAtTime(t, plan) {
  if (!plan || !plan.length) return 0;
  for (let i = 0; i < plan.length; i++) {
    const c = plan[i];
    if (t < c.start + c.duration - 0.001) return i;
  }
  return plan.length - 1;
}

function chunkStateLabel(s) {
  return s === "done" ? "готов" : s === "active" ? "в процессе" : s === "skipped" ? "пропущен" : "не обработан";
}

function renderTimelineChunks() {
  if (!els.timelineChunks) return;
  const dur = getTimelineDuration();
  els.timelineChunks.innerHTML = "";
  const plan = state.livePlan;
  if (plan && plan.length && dur > 0.05) {
    for (let i = 0; i < plan.length; i++) {
      const c = plan[i];
      const cell = document.createElement("div");
      const st = (state.liveChunkStates && state.liveChunkStates[i]) || "pending";
      cell.className = "timeline-chunk " + st;
      cell.dataset.chunk = String(i);
      cell.dataset.state = st;
      cell.style.left = ((c.start / dur) * 100).toFixed(3) + "%";
      cell.style.width = (Math.max(0.01, c.duration / dur) * 100).toFixed(3) + "%";
      const range = formatTime(c.start) + "–" + formatTime(c.start + c.duration);
      cell.title = "Чанк " + (i + 1) + "/" + plan.length + " · " + range + " · " + chunkStateLabel(st) +
        " — клик: перейти (транскодирование начнётся с выбранного места)";
      if ((c.duration / dur) >= 0.035) cell.textContent = String(i + 1);
      els.timelineChunks.appendChild(cell);
    }
  } else if (dur > 0.05 && !state.currentNeedsTranscode) {
    const cell = document.createElement("div");
    cell.className = "timeline-chunk done";
    cell.style.left = "0%";
    cell.style.width = "100%";
    cell.title = "Нативное воспроизведение — клик: перемотка";
    els.timelineChunks.appendChild(cell);
  }
  if (els.timelineTrack && dur > 0.05) {
    els.timelineTrack.setAttribute("aria-valuemax", String(Math.round(dur * 10) / 10));
  }
}

function updateTimelinePlayhead() {
  if (!els.timelinePlayhead) return;
  const dur = getTimelineDuration();
  const cur = els.video ? (els.video.currentTime || 0) : 0;
  const pct = dur > 0.05 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
  els.timelinePlayhead.style.left = pct.toFixed(2) + "%";
  if (els.timelineTrack && dur > 0.05) els.timelineTrack.setAttribute("aria-valuenow", String(Math.round(cur * 10) / 10));
}

function resetTimelineForFile() {
  state.livePlan = null; state.liveChunkStates = null; state.liveActiveChunk = -1;
  hideTimelinePreview();
  renderTimelineChunks();
  updateTimelinePlayhead();
}

function timelineTimeFromClientX(clientX) {
  const track = els.timelineTrack;
  if (!track) return 0;
  const rect = track.getBoundingClientRect();
  const dur = getTimelineDuration();
  if (!(rect.width > 0) || !(dur > 0.05)) return 0;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return ratio * dur;
}

function seekFromTimeline(t) {
  const dur = getTimelineDuration();
  if (!(dur > 0.05)) return;
  t = Math.max(0, Math.min(dur - 0.05, Number(t) || 0));
  if (els.previewTime) els.previewTime.textContent = formatTime(t);
  try { els.video.currentTime = t; } catch (_) {}
  updateTimelinePlayhead();
}

/* ===== Превью кадра на шкале (нативный скрытый video или отдельный FFmpeg-воркер) ===== */
function newPreviewState() {
  return {
    gen: ++previewGenCounter,
    kind: null, // 'native' | 'wasm'
    nativeReady: false, nativeLoading: null, nativeSeeking: false, nativePending: null, nativeUrl: null,
    wasmLoading: null, ffmpeg: null, srcPath: null, cache: new Map(), inflight: null, queued: null,
    execCount: 0, timer: 0, hoverT: 0, hoverChunk: -1, lastError: "",
  };
}

function disposePreview() {
  const p = state.preview;
  if (!p) return;
  p.gen++;
  if (p.timer) { clearTimeout(p.timer); p.timer = 0; }
  try {
    const v = els.previewVideo;
    if (v) { v.onloadeddata = null; v.onerror = null; v.pause(); v.removeAttribute("src"); v.load(); }
  } catch (_) {}
  if (p.nativeUrl) { try { URL.revokeObjectURL(p.nativeUrl); } catch (_) {} }
  if (p.ffmpeg) { try { p.ffmpeg.terminate(); } catch (_) {} }
  try {
    for (const entry of p.cache.values()) {
      for (const f of entry.images) { try { URL.revokeObjectURL(f.url); } catch (_) {} }
    }
  } catch (_) {}
  try { p.cache.clear(); } catch (_) {}
  state.preview = null;
  if (els.previewCanvas) {
    const ctx = els.previewCanvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, PREVIEW_FRAME_W, PREVIEW_FRAME_H);
  }
  if (els.previewPlaceholder) els.previewPlaceholder.style.display = "flex";
}

function hideTimelinePreview() {
  if (els.timelinePreview) { els.timelinePreview.style.display = "none"; els.timelinePreview.setAttribute("aria-hidden", "true"); }
  if (els.timelineHoverLine) els.timelineHoverLine.style.display = "none";
  const p = state.preview;
  if (p) { p.hoverChunk = -1; if (p.timer) { clearTimeout(p.timer); p.timer = 0; } }
}

function drawPreviewCanvas(source) {
  const c = els.previewCanvas;
  if (!c) return;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, PREVIEW_FRAME_W, PREVIEW_FRAME_H);
  if (!source) return;
  const sw = source.videoWidth || source.naturalWidth || source.width || 0;
  const sh = source.videoHeight || source.naturalHeight || source.height || 0;
  if (!(sw > 0) || !(sh > 0)) return;
  const scale = Math.min(PREVIEW_FRAME_W / sw, PREVIEW_FRAME_H / sh);
  const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
  const dx = Math.round((PREVIEW_FRAME_W - dw) / 2), dy = Math.round((PREVIEW_FRAME_H - dh) / 2);
  try { ctx.drawImage(source, dx, dy, dw, dh); } catch (_) {}
}

function setPreviewPlaceholder(text) {
  drawPreviewCanvas(null);
  if (els.previewPlaceholder) {
    els.previewPlaceholder.style.display = "flex";
    els.previewPlaceholder.textContent = text;
  }
}

function showPreviewFrameForTime(chunkIdx, t) {
  const p = state.preview;
  if (!p) return;
  const entry = p.cache.get(chunkIdx);
  if (!entry || !entry.images.length) return;
  const n = entry.images.length;
  const chunk = entry.chunk;
  let idx = Math.floor(((t - chunk.start) / Math.max(0.01, chunk.duration)) * n);
  idx = Math.max(0, Math.min(n - 1, idx));
  drawPreviewCanvas(entry.images[idx].el);
  if (els.previewPlaceholder) els.previewPlaceholder.style.display = "none";
}

function updateTimelineHoverVisual(t, px, width) {
  if (els.timelineHoverLine) {
    els.timelineHoverLine.style.display = "block";
    els.timelineHoverLine.style.left = Math.max(0, Math.min(width, px)).toFixed(1) + "px";
  }
  if (!els.timelinePreview) return;
  els.timelinePreview.style.display = "block";
  const pw = 168;
  const left = Math.max(pw / 2, Math.min(width - pw / 2, px));
  els.timelinePreview.style.left = left.toFixed(1) + "px";
  els.timelinePreview.style.transform = "translateX(-50%)";
  if (els.previewTime) els.previewTime.textContent = formatTime(t);
  if (els.previewMeta) {
    const plan = state.livePlan;
    if (plan && plan.length) {
      const idx = chunkIndexAtTime(t, plan);
      const st = (state.liveChunkStates && state.liveChunkStates[idx]) || "pending";
      els.previewMeta.textContent = "Чанк " + (idx + 1) + "/" + plan.length + " · " + chunkStateLabel(st);
    } else {
      els.previewMeta.textContent = state.currentNeedsTranscode ? "Подготовка транскода…" : "Нативное видео";
    }
  }
  els.timelinePreview.setAttribute("aria-hidden", "false");
}

function onTimelineHover(e) {
  const dur = getTimelineDuration();
  if (!(dur > 0.05) || !els.timelineTrack) return;
  const rect = els.timelineTrack.getBoundingClientRect();
  if (!(rect.width > 0)) return;
  const px = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const t = Math.max(0, Math.min(dur - 0.001, (px / rect.width) * dur));
  updateTimelineHoverVisual(t, px, rect.width);
  const p = state.preview;
  if (!p) return;
  p.hoverT = t;
  const plan = state.livePlan;
  const chunkIdx = plan && plan.length ? chunkIndexAtTime(t, plan) : 0;
  p.hoverChunk = chunkIdx;
  const entry = p.cache.get(chunkIdx);
  if (entry && entry.images && entry.images.length) {
    if (p.timer) { clearTimeout(p.timer); p.timer = 0; }
    showPreviewFrameForTime(chunkIdx, t);
    return;
  }
  setPreviewPlaceholder("⏳ Загрузка кадра…");
  if (p.timer) clearTimeout(p.timer);
  const gen = p.gen;
  p.timer = setTimeout(() => {
    p.timer = 0;
    const cur = state.preview;
    if (!cur || cur.gen !== gen) return;
    if (cur.hoverChunk !== chunkIdx) return;
    requestPreviewForChunk(chunkIdx, cur.hoverT, gen);
  }, PREVIEW_DEBOUNCE_MS);
}

function loadPreviewImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode preview"));
    img.src = url;
  });
}

async function ensureNativePreview(p) {
  if (p.nativeReady) return;
  if (!p.nativeLoading) {
    p.nativeLoading = (async () => {
      const v = els.previewVideo;
      if (!v) throw new Error("нет элемента preview-video");
      const url = URL.createObjectURL(state.currentFile);
      p.nativeUrl = url;
      v.muted = true; v.playsInline = true; v.preload = "auto";
      await new Promise((resolve, reject) => {
        let done = false;
        const cleanup = () => { clearTimeout(to); v.removeEventListener("loadeddata", ok); v.removeEventListener("error", bad); };
        const ok = () => { if (done) return; done = true; cleanup(); resolve(); };
        const bad = () => { if (done) return; done = true; cleanup(); reject(new Error("видео не открывается в браузере")); };
        const to = setTimeout(() => { if (done) return; done = true; cleanup(); reject(new Error("таймаут загрузки")); }, 6000);
        v.addEventListener("loadeddata", ok);
        v.addEventListener("error", bad);
        v.src = url;
        v.load();
        if (v.readyState >= 2) ok();
      });
      if (state.preview !== p) throw new Error("файл заменён");
      p.nativeReady = true;
    })().catch((e) => { if (state.preview === p) p.nativeLoading = null; throw e; });
  }
  await p.nativeLoading;
}

function requestNativePreviewFrame(t, p) {
  if (!p || state.preview !== p || !p.nativeReady) return;
  const v = els.previewVideo;
  if (!v) return;
  const dur = isFinite(v.duration) && v.duration > 0.05 ? v.duration : getTimelineDuration();
  const target = Math.max(0, Math.min(t, Math.max(0, dur - 0.05)));
  if (p.nativeSeeking) { p.nativePending = target; return; }
  const showNow = () => {
    if (v.readyState >= 2) {
      drawPreviewCanvas(v);
      if (els.previewPlaceholder) els.previewPlaceholder.style.display = "none";
    }
  };
  if (Math.abs((v.currentTime || 0) - target) < 0.001 && v.readyState >= 2) {
    showNow();
    return;
  }
  p.nativeSeeking = true;
  let finished = false;
  let safety = 0;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(safety);
    v.removeEventListener("seeked", finish);
    v.removeEventListener("error", finish);
    p.nativeSeeking = false;
    if (state.preview !== p) return;
    showNow();
    const next = p.nativePending; p.nativePending = null;
    if (next !== null && next !== undefined) requestNativePreviewFrame(next, p);
  };
  v.addEventListener("seeked", finish);
  v.addEventListener("error", finish);
  safety = setTimeout(finish, 900);
  try { v.currentTime = target; } catch (_) { finish(); }
}

async function ensureWasmPreviewEngine(p) {
  if (p.ffmpeg) return;
  if (!p.wasmLoading) {
    p.wasmLoading = (async () => {
      if (typeof FFmpegWASM === "undefined") throw new Error("FFmpegWASM недоступен");
      const ff = new FFmpegWASM.FFmpeg();
      await ff.load(state.ffmpegOpts);
      if (state.preview !== p) { try { ff.terminate(); } catch (_) {} throw new Error("файл заменён"); }
      try { await ff.createDir("/src"); } catch (_) {}
      const mountName = "input" + ext(state.currentFileName || ".mp4");
      try {
        await ff.mount("WORKERFS", { blobs: [{ name: mountName, data: state.currentFile }] }, "/src");
      } catch (e) {
        try { ff.terminate(); } catch (_) {}
        throw new Error("WORKERFS mount: " + (e && e.message || e));
      }
      p.ffmpeg = ff;
      p.srcPath = "/src/" + mountName;
      appendLog("[Preview] отдельный FFmpeg-воркер для превью готов (WORKERFS: файл не копируется в память)");
    })().catch((e) => { if (state.preview === p) p.wasmLoading = null; throw e; });
  }
  await p.wasmLoading;
}

async function requestPreviewForChunk(chunkIdx, t, gen) {
  const p = state.preview;
  if (!p || p.gen !== gen) return;
  if (p.cache.has(chunkIdx)) { showPreviewFrameForTime(chunkIdx, t); return; }
  if (p.inflight !== null) { p.queued = { chunkIdx, t, gen }; return; }
  if (!p.kind) {
    if (!state.currentNeedsTranscode) {
      p.kind = "native";
      try { await ensureNativePreview(p); }
      catch (e) {
        if (state.preview !== p) return;
        appendLog("[Preview] нативное превью недоступно (" + (e && e.message || e) + ") → FFmpeg WASM");
        p.kind = "wasm";
      }
    } else {
      p.kind = "wasm";
    }
    if (state.preview !== p || p.gen !== gen) return;
  }
  if (p.kind === "native") { requestNativePreviewFrame(t, p); return; }
  p.inflight = chunkIdx;
  try {
    const plan = state.livePlan;
    if (!plan || !plan[chunkIdx]) throw new Error("план чанков ещё не готов");
    const chunk = plan[chunkIdx];
    const n = Math.max(1, Math.min(PREVIEW_MAX_FRAMES, Math.ceil(chunk.duration * 2)));
    const fps = n / Math.max(0.05, chunk.duration);
    const wall0 = performance.now();
    await ensureWasmPreviewEngine(p);
    if (state.preview !== p || p.gen !== gen) return;
    const args = [
      "-ss", chunk.start.toFixed(3),
      "-t", Math.max(0.08, chunk.duration).toFixed(3),
      "-i", p.srcPath,
      "-vf", "fps=" + fps.toFixed(4) + ",scale=" + PREVIEW_FRAME_W + ":-2",
      "-frames:v", String(n), "-q:v", "7", "-y", "pv_%02d.jpg",
    ];
    p.execCount++;
    await p.ffmpeg.exec(args);
    if (state.preview !== p || p.gen !== gen) return;
    let names = [];
    try {
      const entries = await p.ffmpeg.listDir("/");
      names = entries.filter((e) => !e.isDir && /^pv_\d+\.jpg$/.test(e.name)).map((e) => e.name).sort();
    } catch (_) {}
    const images = [];
    for (const name of names) {
      try {
        const data = await p.ffmpeg.readFile(name);
        const blob = new Blob([data], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        const img = await loadPreviewImage(url);
        images.push({ el: img, url });
      } catch (_) {}
      try { await p.ffmpeg.deleteFile(name); } catch (_) {}
    }
    if (!images.length) throw new Error("FFmpeg не вернул кадры превью");
    p.cache.set(chunkIdx, { chunk, images });
    const ms = Math.round(performance.now() - wall0);
    appendLog("[Preview] чанк " + (chunkIdx + 1) + "/" + plan.length + " (" + formatTime(chunk.start) + "–" +
      formatTime(chunk.start + chunk.duration) + "): " + images.length + " кадр(ов) за " + ms + "мс · отдельный FFmpeg-воркер (WORKERFS)");
    if (p.hoverChunk === chunkIdx) showPreviewFrameForTime(chunkIdx, p.hoverT);
  } catch (e) {
    if (state.preview === p && p.gen === gen) {
      p.lastError = String(e && e.message || e);
      appendLog("[Preview] ❌ " + p.lastError);
      if (p.hoverChunk === chunkIdx) setPreviewPlaceholder("Превью недоступно");
    }
  } finally {
    if (state.preview === p && p.gen === gen) {
      p.inflight = null;
      const q = p.queued; p.queued = null;
      if (q && q.gen === gen && p.hoverChunk === q.chunkIdx) {
        requestPreviewForChunk(q.chunkIdx, q.t, gen);
      }
    }
  }
}

/* ===== LIVE-перемотка по чанкам ===== */
function sbBufferedRanges(sb) {
  const out = [];
  try {
    if (!sb) return out;
    const b = sb.buffered;
    for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
  } catch (_) {}
  return out;
}

function isTimeBuffered(t, sb) {
  const ranges = sbBufferedRanges(sb || state.liveSb);
  for (const [a, z] of ranges) {
    if (t >= a - 0.05 && t <= z - 0.12) return true;
  }
  return false;
}

function isChunkBuffered(chunk, sb) {
  const ranges = sbBufferedRanges(sb || state.liveSb);
  const a = chunk.start, z = chunk.start + chunk.duration;
  for (const [ra, rz] of ranges) {
    if (ra <= a + 0.12 && rz >= z - 0.12) return true;
  }
  return false;
}

function makeLiveItem(chunkIndex, start, duration, isFinal, part, fullName, noDuration) {
  const name = fullName ? ("seg_" + chunkIndex + ".mp4") : ("seg_" + chunkIndex + "_p" + (part || 1) + ".mp4");
  return { chunkIndex, start, duration, isFinal, segName: name, noDuration: !!noDuration };
}

function buildLiveQueue(plan, fromIdx, fromTime, hasDur, sb) {
  const items = [];
  if (!hasDur) { items.push(makeLiveItem(0, 0, 0, true, 1, true, true)); return items; }
  const chunk = plan[fromIdx];
  const chunkEnd = chunk.start + chunk.duration;
  if (fromTime > chunk.start + 0.05) {
    let cur = fromTime;
    let part = 1;
    const remain = chunkEnd - cur;
    if (remain > 0.01) {
      const firstDur = Math.min(FIRST_SEG_DURATION, remain);
      // остаток меньше 50 мс не гоним отдельным запуском FFmpeg — доклеиваем к первому сегменту
      if (remain - firstDur <= 0.05) {
        items.push(makeLiveItem(fromIdx, cur, remain, true, part++, false, false));
      } else {
        items.push(makeLiveItem(fromIdx, cur, firstDur, false, part++, false, false));
        cur += firstDur;
        items.push(makeLiveItem(fromIdx, cur, chunkEnd - cur, true, part++, false, false));
      }
    }
  } else {
    items.push(makeLiveItem(fromIdx, chunk.start, chunk.duration, true, 1, true, false));
  }
  for (let i = fromIdx + 1; i < plan.length; i++) {
    if (sb && isChunkBuffered(plan[i], sb)) {
      if (state.liveChunkStates) state.liveChunkStates[i] = "done";
      continue;
    }
    items.push(makeLiveItem(i, plan[i].start, plan[i].duration, true, 1, true, false));
  }
  return items;
}

function liveProgrammaticSeek(t) {
  state.liveProgrammaticSeek = t;
  try { els.video.currentTime = t; } catch (_) {}
  setTimeout(() => { if (state.liveProgrammaticSeek === t) state.liveProgrammaticSeek = null; }, 900);
}

function restartMainFfmpegForSeek() {
  if (state.liveRestartPromise) return state.liveRestartPromise;
  const run = (async () => {
    state.liveRestartCount = (state.liveRestartCount || 0) + 1;
    appendLog("[Seek] ⏹ Прерываем текущий чанк — перезапуск FFmpeg для перемотки...");
    try { state.ffmpeg.terminate(); } catch (_) {}
    state.ffmpegReady = false; state.fsInputName = null;
    enableButtons(false);
    await state.ffmpeg.load(state.ffmpegOpts);
    state.ffmpegReady = true; state.fsInputName = null;
    showEngineInfo();
    if (state.processing) enableButtons(true);
    appendLog("[Seek] ♻️ FFmpeg перезапущен (вход будет записан в FS заново)");
  })();
  state.liveRestartPromise = run.catch((e) => {
    appendLog("[Seek] ❌ Не удалось перезапустить FFmpeg: " + (e && e.message || e));
    throw e;
  }).finally(() => { state.liveRestartPromise = null; });
  return state.liveRestartPromise;
}

function handleLiveSeekRequest(t) {
  if (!state.streaming) return;
  const dur = getTimelineDuration();
  if (!(dur > 0.05)) return;
  t = Math.max(0, Math.min(dur - 0.05, t));
  const plan = state.livePlan;
  if (!plan || !plan.length) return;
  if (isTimeBuffered(t, state.liveSb)) {
    appendLog("[Seek] ▶ Цель " + t.toFixed(2) + "с уже в буфере — обычная перемотка (транскод не прерывается)");
    return;
  }
  const idx = chunkIndexAtTime(t, plan);
  const cur = state.liveCurrentItem;
  if (cur && t >= cur.start - 0.02 && t < cur.start + cur.duration - 0.05) {
    state.livePendingPlaybackSeek = t;
    appendLog("[Seek] ⏳ Цель " + t.toFixed(2) + "с внутри текущего чанка #" + (cur.chunkIndex + 1) + " — дожидаемся его завершения без перезапуска");
    updateLiveBadge();
    return;
  }
  const same = state.liveSeekTarget && Math.abs(state.liveSeekTarget.time - t) < 0.02 && state.liveSeekTarget.chunkIndex === idx;
  if (same) return;
  const prev = state.liveSeekTarget;
  state.liveSeekTarget = { time: t, chunkIndex: idx, wall: Date.now() };
  if (prev) {
    appendLog("[Seek] ⏩ Цель перемотки обновлена: " + prev.time.toFixed(2) + "с → " + t.toFixed(2) + "с");
  } else {
    appendLog("[Seek] ⏩ Перемотка на " + t.toFixed(2) + "с (чанк " + (idx + 1) + "/" + plan.length + ") — пропускаем предыдущие чанки");
  }
  updateLiveBadge();
  setStatus("transcoding", "⏩ Перемотка на " + formatTime(t) + " · чанк " + (idx + 1) + "/" + plan.length);
  if (els.progressDetail) els.progressDetail.textContent = "⏩ Перемотка на " + formatTime(t) + " — транскодирование начнётся с этого места";
  if (state.liveExecActive && !state.liveRestartPromise) {
    restartMainFfmpegForSeek().catch(() => {});
  }
}

function applyLiveSeekJump(target, plan, duration, hasDur, sb) {
  const t = Math.max(0, Math.min(Math.max(0.05, duration - 0.05), target.time));
  const idx = chunkIndexAtTime(t, plan);
  const states = state.liveChunkStates || (state.liveChunkStates = plan.map(() => "pending"));
  let skippedChunks = 0, skippedSec = 0;
  for (let i = 0; i < idx; i++) {
    if (states[i] === "done" || states[i] === "skipped") continue;
    states[i] = "skipped"; skippedChunks++; skippedSec += plan[i].duration;
  }
  for (let i = idx; i < plan.length; i++) {
    if (states[i] === "done" && isChunkBuffered(plan[i], sb)) continue;
    states[i] = "pending";
  }
  state.liveActiveChunk = -1;
  state.liveCurrentItem = null;
  state.liveSeekJump = { time: t, chunkIndex: idx };
  state.livePendingPlaybackSeek = t;
  state.liveSeekCount = (state.liveSeekCount || 0) + 1;
  state.liveLastSeekTime = t;
  state.liveSkippedSec = (state.liveSkippedSec || 0) + skippedSec;
  state.liveRateBaseTime = t;
  state.liveRateBaseWall = Date.now();
  const queue = buildLiveQueue(plan, idx, t, hasDur, sb);
  appendLog("[Seek] ✅ Старт транскодирования с " + t.toFixed(2) + "с (чанк " + (idx + 1) + "/" + plan.length + ")" +
    (skippedChunks ? "; пропущено чанков: " + skippedChunks + " (≈" + skippedSec.toFixed(1) + "с), экономим время" : "") +
    "; сегментов в очереди: " + queue.length);
  renderTimelineChunks();
  updateLiveBadge();
  return queue;
}

async function startLivePlayback() {
  if (state.liveStarted || !state.streaming) return;
  if (state.livePlayAttempts >= 3) return;
  state.livePlayAttempts++;
  updateLiveBadge();
  try {
    els.video.muted = false;
    await els.video.play();
    state.liveStarted = true; state.liveMuted = false;
    state.livePlaybackWall = Date.now();
    console.log("[SP] ▶ LIVE playback started (unmuted)");
    appendLog("[SP] ▶ Воспроизведение началось со звуком (ещё до конца транскодирования)");
  } catch (e) {
    try {
      els.video.muted = true;
      await els.video.play();
      state.liveStarted = true; state.liveMuted = true;
      state.livePlaybackWall = Date.now();
      console.log("[SP] ▶ LIVE playback started (muted fallback)");
      appendLog("[SP] 🔇 Автозапуск со звуком заблокирован — играем без звука (клик по плашке LIVE включит звук" + (state.liveBadgeHidden ? "; плашка сейчас скрыта — её можно показать кнопкой под плеером" : "") + ")");
    } catch (e2) {
      console.warn("[SP] play() blocked:", e2);
      appendLog("[SP] ⚠️ play() отклонён: " + (e2 && e2.message));
    }
  }
  if (state.liveStarted && state.streaming && state.processing) {
    setStatus("transcoding", "▶ Воспроизведение · транскодирование " +
      Math.max(1, Math.min(state.liveChunksDone, state.liveTotalSegs)) + "/" + state.liveTotalSegs);
  }
  updateLiveBadge();
}

/* ===== MSE: ожидание, удаление старого буфера, append с защитой от квоты ===== */
function sbWaitUpdate(sb) {
  if (!sb || !sb.updating) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { sb.removeEventListener("updateend", done); resolve(); };
    sb.addEventListener("updateend", done);
  });
}

function sbRemoveRange(sb, start, end) {
  return new Promise((resolve) => {
    if (!sb || sb.updating || !(end > start)) { resolve(false); return; }
    const done = () => { sb.removeEventListener("updateend", done); resolve(true); };
    sb.addEventListener("updateend", done);
    try { sb.remove(Math.max(0, start), end); }
    catch (_) { sb.removeEventListener("updateend", done); resolve(false); }
  });
}

async function evictOldBuffer(sb, keepBehind) {
  if (!sb) return false;
  try {
    await sbWaitUpdate(sb);
    const ct = els.video.currentTime || 0;
    const cutoff = ct - (keepBehind === undefined ? BUFFER_KEEP_BEHIND : keepBehind);
    let removedAny = false;
    const ranges = sbBufferedRanges(sb);
    for (const [a, z] of ranges) {
      let end = 0;
      if (z <= cutoff - 0.5) end = z;
      else if (cutoff - a > 2) end = Math.min(cutoff, z);
      if (end - a > 1) {
        const ok = await sbRemoveRange(sb, a, end);
        if (ok) {
          removedAny = true;
          console.log("[SP] evicted " + a.toFixed(1) + "–" + end.toFixed(1) + "s");
          appendLog("[SP] буфер очищен: " + a.toFixed(1) + "–" + end.toFixed(1) + "s");
        }
      }
    }
    return removedAny;
  } catch (e) { console.warn("[SP] evict warn:", e); }
  return false;
}

async function appendChunkToMse(sb, segBuf, start, fileId, endTime) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (state.streamCancelled) throw new Error("Остановлено");
    if (fileId !== undefined && fileId !== state.fileId) throw new Error("Файл заменён");
    await sbWaitUpdate(sb);
    // После перемотки возможны пересечения с уже буферизованными диапазонами
    // (например, часть чанка уже была добавлена ранее) — удаляем пересечение.
    if (endTime !== undefined && endTime > start) {
      const ranges = sbBufferedRanges(sb);
      for (const [a, z] of ranges) {
        if (z > start + 0.03 && a < endTime - 0.03) {
          const rs = Math.max(start, a), re = Math.min(endTime, z);
          if (re - rs > 0.03) {
            appendLog("[SP] убираем пересечение буфера " + rs.toFixed(2) + "–" + re.toFixed(2) + "с перед append");
            // правую границу не раздуваем: новый сегмент заканчивается ровно на re,
            // иначе между новым и старым диапазонами останется щель
            await sbRemoveRange(sb, rs > start + 0.001 ? rs - 0.005 : rs, re);
            await sbWaitUpdate(sb);
          }
        }
      }
    }
    try { sb.timestampOffset = start; }
    catch (toErr) { console.warn("[SP] timestampOffset warn:", toErr); }
    try {
      await new Promise((resolve, reject) => {
        const onDone = () => {
          sb.removeEventListener("updateend", onDone); sb.removeEventListener("error", onErr);
          console.log("[SP] appendBuffer OK"); resolve();
        };
        const onErr = () => {
          sb.removeEventListener("updateend", onDone); sb.removeEventListener("error", onErr);
          reject(new Error("SourceBuffer error"));
        };
        sb.addEventListener("updateend", onDone); sb.addEventListener("error", onErr);
        try { sb.appendBuffer(segBuf); }
        catch (appendErr) {
          sb.removeEventListener("updateend", onDone); sb.removeEventListener("error", onErr);
          reject(appendErr);
        }
      });
      appendLog("[SP] appendBuffer OK (" + formatBytes(segBuf.byteLength) + ")");
      return;
    } catch (e) {
      const isQuota = e && (e.name === "QuotaExceededError" || e.code === 22 || /quota/i.test(e.message || ""));
      if (!isQuota || attempt >= 2) throw e;
      appendLog("[SP] ⚠️ QuotaExceededError — освобождаем буфер и пробуем снова");
      console.warn("[SP] QuotaExceededError, evicting...", e);
      const ct = els.video.currentTime || 0;
      let removed = false;
      if (ct > 1) removed = await evictOldBuffer(sb, 2);
      if (!removed) {
        try {
          const b = sb.buffered;
          if (b.length) {
            const a = b.start(0), z = b.end(b.length - 1);
            if (z - a > 1) removed = await sbRemoveRange(sb, a, (a + z) / 2);
          }
        } catch (_) {}
      }
      await sbWaitUpdate(sb);
    }
  }
}

// План чанков: первый — 1 с (быстрый старт LIVE), дальше по 4 с.
function buildChunkPlan(duration) {
  const plan = [];
  let t = 0, i = 0;
  while (t < duration - 0.05 || i === 0) {
    const len = i === 0 ? FIRST_SEG_DURATION : SEG_DURATION;
    const dur = Math.min(len, Math.max(0.05, duration - t));
    plan.push({ index: i, start: t, duration: dur });
    t += len; i++;
    if (i > 5000) break;
  }
  return plan;
}

/* ===== Streaming Pipeline v20: LIVE + перемотка по чанкам (воспроизведение во время транскодирования) ===== */
async function tryFfmpegFallback(file) {
  console.log("=== tryFfmpegFallback START ==="); appendLog("=== tryFfmpegFallback START ===");
  if (state.processing) { diag("⚠️ Обработка уже выполняется"); console.log("⚠️ Обработка уже выполняется"); return; }
  if (!state.ffmpegReady) { diag("❌ FFmpeg не готов"); console.log("❌ FFmpeg не готов"); return; }
  const fileId = state.fileId;
  state.streamCancelled = false;
  state.opController = new AbortController();
  setProcessing(true);
  hideDecoderOverlay();
  try {
    diag("✅ FFmpeg готов"); console.log("✅ FFmpeg готов");
    const inputName = await ensureInputInFs(file);
    if (fileId !== state.fileId) return;
    diag("Режим=streaming LIVE (MSE), размер=" + formatBytes(file.size));
    console.log("Режим=streaming LIVE (MSE), размер=" + formatBytes(file.size));
    const ok = await streamingPipeline(inputName, fileId);
    if (fileId !== state.fileId) return;
    if (ok) {
      hideDecoderOverlay();
      console.log("=== tryFfmpegFallback END (streaming OK) ==="); appendLog("=== tryFfmpegFallback END (streaming OK) ===");
      return;
    }
    if (state.streamCancelled) {
      diag("⏹ Стриминг остановлен пользователем");
      setStatus("ready", "⏹ Остановлено");
      console.log("=== tryFfmpegFallback END (cancelled) ==="); appendLog("=== tryFfmpegFallback END (cancelled) ===");
      return;
    }
    diag("⚠️ Стриминг не удался, fallback на legacy..."); console.log("⚠️ Стриминг не удался, fallback на legacy...");
    const legacyOk = await legacyFullTranscode(file);
    if (fileId !== state.fileId) return;
    if (legacyOk) hideDecoderOverlay();
    else if (!state.streamCancelled) showDecoderOverlay("Не удалось транскодировать видео");
    console.log("=== tryFfmpegFallback END (legacy fallback) ==="); appendLog("=== tryFfmpegFallback END (legacy fallback) ===");
  } catch (e) {
    const cancelled = state.streamCancelled || (e && (e.name === "AbortError" || e.message === "Остановлено"));
    console.error("❌ tryFfmpegFallback EXCEPTION:", e); appendLog("❌ tryFfmpegFallback EXCEPTION: " + (e && e.message));
    if (e && e.stack && !cancelled) appendLog("STACK: " + e.stack);
    if (fileId === state.fileId) {
      if (cancelled) setStatus("ready", "⏹ Остановлено");
      else { setStatus("error", "❌ Ошибка fallback: " + e.message); showDecoderOverlay("Ошибка транскодирования"); }
    }
  } finally {
    const aborted = !!(state.opController && state.opController.signal.aborted);
    state.opController = null;
    if (aborted || state.streamCancelled) { resetProgress(); await resetFfmpegAfterAbort(); }
    setProcessing(false);
    enableButtons(state.ffmpegReady);
  }
}

async function streamingPipeline(inputName, fileId) {
  console.log("=== streamingPipeline START (LIVE) ==="); appendLog("=== streamingPipeline START (LIVE) ===");
  let ms = null, sb = null, sourceUrl = null;
  state.streaming = true; state.streamCancelled = false;
  state.liveStarted = false; state.liveMuted = false;
  state.liveChunksDone = 0; state.livePlayAttempts = 0;
  state.livePlaybackWall = 0; state.streamingEndWall = 0; state.liveTimeAtEnd = 0; state.liveBadgeShown = false;
  state.liveSeekTarget = null; state.liveSeekJump = null; state.livePendingPlaybackSeek = null;
  state.liveProgrammaticSeek = null; state.liveCurrentItem = null; state.liveExecActive = false;
  state.liveSeekCount = 0; state.liveSkippedSec = 0; state.liveRestartCount = 0; state.liveLastSeekTime = 0;
  state.liveActiveChunk = -1; state.liveSb = null;

  try {
    console.log("[SP] checking MediaSource..."); appendLog("[SP] checking MediaSource...");
    if (!window.MediaSource) throw new Error("MediaSource API not available");

    // Сначала узнаём, есть ли в файле аудио и какая длительность
    const meta = await probeMedia(inputName);
    if (fileId !== undefined && fileId !== state.fileId) throw new Error("Файл заменён");
    if (!meta.hasVideo) throw new Error("В файле нет видеодорожки");
    if (meta.duration > 0.05) { state.videoDuration = meta.duration; updateTargetSizeInfo(); }
    const mimeCodec = meta.hasAudio
      ? 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'
      : 'video/mp4; codecs="avc1.42E01E"';
    diag("Вход: " + (meta.hasAudio ? "видео+аудио" : "только видео (без звука)"));
    console.log("[SP] hasVideo=" + meta.hasVideo + " hasAudio=" + meta.hasAudio + " mime=" + mimeCodec);
    appendLog("[SP] hasAudio=" + meta.hasAudio + ", mime=" + mimeCodec);
    if (!MediaSource.isTypeSupported(mimeCodec)) throw new Error("MIME not supported: " + mimeCodec);
    console.log("[SP] MIME supported: " + mimeCodec); appendLog("[SP] MIME supported: " + mimeCodec);

    ms = new MediaSource();
    sourceUrl = URL.createObjectURL(ms);
    els.video.src = sourceUrl;

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        console.log("[SP] sourceopen OK"); appendLog("[SP] sourceopen OK");
        ms.removeEventListener("sourceopen", onOpen); ms.removeEventListener("error", onErr); resolve();
      };
      const onErr = () => {
        console.error("[SP] MediaSource error"); appendLog("[SP] ❌ MediaSource error");
        ms.removeEventListener("sourceopen", onOpen); ms.removeEventListener("error", onErr);
        reject(new Error("MediaSource error"));
      };
      ms.addEventListener("sourceopen", onOpen); ms.addEventListener("error", onErr);
    });

    console.log("[SP] addSourceBuffer: " + mimeCodec); appendLog("[SP] addSourceBuffer: " + mimeCodec);
    sb = ms.addSourceBuffer(mimeCodec);
    sb.mode = "segments";
    state.liveSb = sb;
    console.log("[SP] addSourceBuffer OK, mode=segments"); appendLog("[SP] addSourceBuffer OK, mode=segments");

    const duration = meta.duration > 0 ? meta.duration : 0;
    const hasDur = duration > 0.05;
    const plan = hasDur ? buildChunkPlan(duration) : [{ index: 0, start: 0, duration: 0, full: true }];
    state.livePlan = plan;
    state.liveChunkStates = plan.map(() => "pending");
    state.liveTotalSegs = plan.length;
    state.liveStartWall = Date.now();
    state.liveRateBaseTime = 0; state.liveRateBaseWall = state.liveStartWall;
    if (hasDur) { try { ms.duration = duration; } catch (_) {} }
    renderTimelineChunks();
    updateTimelinePlayhead();
    showLiveBadge("⏳ Подготовка · 0/" + plan.length, false);
    console.log("[SP] IN=" + inputName + ", duration=" + duration.toFixed(2) + "s, chunks=" + plan.length + " (first=" + FIRST_SEG_DURATION + "s, then=" + SEG_DURATION + "s)");
    appendLog("[SP] duration=" + duration.toFixed(1) + "s, чанков=" + plan.length + " (первый " + FIRST_SEG_DURATION + "с, далее по " + SEG_DURATION + "с)");

    const signal = state.opController ? state.opController.signal : undefined;
    let queue = buildLiveQueue(plan, 0, 0, hasDur, sb);
    while (true) {
      if (state.streamCancelled) throw new Error("Остановлено");
      if (fileId !== undefined && fileId !== state.fileId) throw new Error("Файл заменён");

      // 1) Отложенная перемотка: дожидаемся перезапуска FFmpeg (если был) и применяем последнюю цель
      if (state.liveSeekTarget) {
        if (state.liveRestartPromise) { try { await state.liveRestartPromise; } catch (e) { throw e; } }
        if (state.streamCancelled) throw new Error("Остановлено");
        if (fileId !== undefined && fileId !== state.fileId) throw new Error("Файл заменён");
        const tgt = state.liveSeekTarget;
        state.liveSeekTarget = null;
        queue = applyLiveSeekJump(tgt, plan, duration, hasDur, sb);
      }
      if (!queue.length) break;

      const item = queue.shift();
      const chunkIndex = item.chunkIndex;
      const segName = item.segName;
      state.liveCurrentItem = item;
      state.liveActiveChunk = chunkIndex;
      if (state.liveChunkStates) state.liveChunkStates[chunkIndex] = "active";

      // Вход мог исчезнуть из FS после перезапуска FFmpeg (перемотка) — записываем заново
      inputName = await ensureInputInFs(state.currentFile);
      if (state.streamCancelled) throw new Error("Остановлено");
      if (fileId !== undefined && fileId !== state.fileId) throw new Error("Файл заменён");
      if (state.liveSeekTarget) {
        // Пока писали вход, пришла новая цель перемотки
        state.liveCurrentItem = null; state.liveActiveChunk = -1;
        if (state.liveChunkStates) state.liveChunkStates[chunkIndex] = "pending";
        continue;
      }
      renderTimelineChunks();

      const wall0 = Date.now();
      const elapsed0 = Math.max(0.05, (wall0 - (state.liveRateBaseWall || state.liveStartWall)) / 1000);
      const fromBase = item.start - (state.liveRateBaseTime || 0);
      const rate0 = fromBase > 0.3 ? fromBase / elapsed0 : 0;
      const pct0 = hasDur ? Math.min(99, Math.round((item.start / duration) * 100)) : 0;
      const isJumping = !!state.liveSeekJump;
      const chunkRange = formatTime(item.start) + "–" + formatTime(item.start + Math.max(0.05, item.duration));
      const itemLabel = (item.isFinal ? "Чанк " : "Чанк (часть) ") + (chunkIndex + 1) + "/" + plan.length;
      updateProgress(pct0,
        itemLabel + " · " + chunkRange +
          (state.liveStarted ? " · ▶ воспроизведение идёт" : "") +
          (isJumping ? " · ⏩ перемотка" : ""),
        rate0 > 0 ? "Скорость транскода: " + rate0.toFixed(2) + "x realtime" : "");
      setStatus("transcoding", state.liveStarted
        ? "▶ Воспроизведение · транскодирование " + (chunkIndex + 1) + "/" + plan.length + (isJumping ? " · ⏩ перемотка" : "")
        : "🔄 Стриминг чанк " + (chunkIndex + 1) + "/" + plan.length + "...");
      updateLiveBadge();
      console.log("[SP] === Чанк " + (chunkIndex + 1) + "/" + plan.length + " T=" + item.start + " D=" + item.duration + " seg=" + segName + " ===");
      appendLog("[SP] === Чанк " + (chunkIndex + 1) + "/" + plan.length + " T=" + item.start + "s" + (isJumping ? " (перемотка)" : "") + " ===");

      const chunkArgs = [
        "-y", "-ss", String(item.start), "-i", inputName,
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23",
        ...(meta.hasAudio ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
        "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        ...(item.noDuration ? [] : ["-t", String(Math.max(0.05, item.duration).toFixed(3))]),
        "-f", "mp4", segName,
      ];
      let execErr = null;
      state.liveExecActive = true;
      try {
        await state.ffmpeg.exec(chunkArgs, -1, signal ? { signal } : undefined);
      } catch (execErrCaught) {
        execErr = execErrCaught;
      }
      state.liveExecActive = false;

      if (state.liveSeekTarget) {
        // Текущий чанк прерван или отброшен ради перемотки
        if (state.liveRestartPromise) { try { await state.liveRestartPromise; } catch (e) { throw e; } }
        if (execErr) appendLog("[Seek] ⏹ Текущий чанк не дописан (перемотка)");
        state.liveCurrentItem = null; state.liveActiveChunk = -1;
        continue;
      }
      if (execErr) {
        const abortedErr = state.streamCancelled || (execErr && (execErr.name === "AbortError" || /aborted|terminate/i.test(execErr.message || "")));
        console.error("[SP] exec FAILED:", execErr); appendLog("[SP] ❌ exec FAILED: " + (execErr && execErr.message));
        if (state.liveChunkStates) state.liveChunkStates[chunkIndex] = "pending";
        state.liveCurrentItem = null; state.liveActiveChunk = -1;
        if (abortedErr) throw new Error("Остановлено");
        if (chunkIndex === 0 && !state.liveStarted) throw new Error("First chunk failed: " + (execErr && execErr.message));
        console.log("[SP] skipping failed chunk"); appendLog("[SP] skipping failed chunk");
        renderTimelineChunks();
        continue;
      }

      let segData;
      try { segData = await state.ffmpeg.readFile(segName, "binary", signal ? { signal } : undefined); }
      catch (readErr) {
        if (state.streamCancelled) throw new Error("Остановлено");
        if (state.liveSeekTarget) {
          state.liveCurrentItem = null; state.liveActiveChunk = -1;
          if (state.liveRestartPromise) { try { await state.liveRestartPromise; } catch (e) { throw e; } }
          continue;
        }
        console.error("[SP] readFile FAILED:", readErr); appendLog("[SP] ❌ readFile FAILED");
        throw readErr;
      }
      if (state.liveSeekTarget) {
        // Пока читали файл, пришла новая цель — результат отбрасываем
        try { await state.ffmpeg.deleteFile(segName); } catch (_) {}
        if (state.liveRestartPromise) { try { await state.liveRestartPromise; } catch (e) { throw e; } }
        state.liveCurrentItem = null; state.liveActiveChunk = -1;
        appendLog("[Seek] результат чанка отброшен — применяем перемотку");
        continue;
      }
      const segBuf = segData.buffer ? segData.buffer.slice(segData.byteOffset, segData.byteOffset + segData.byteLength) : segData;
      try { await state.ffmpeg.deleteFile(segName, signal ? { signal } : undefined); } catch (_) {}

      appendLog("[SP] appending " + (item.isFinal ? "FULL chunk" : "part") + " (" + formatBytes(segBuf.byteLength) + "), offset=" + item.start + "s");
      await appendChunkToMse(sb, segBuf, item.start, fileId, item.start + Math.max(0.05, item.duration));
      if (state.liveChunkStates && (item.isFinal || item.noDuration)) state.liveChunkStates[chunkIndex] = "done";
      state.liveCurrentItem = null;
      if (item.isFinal || item.noDuration) state.liveActiveChunk = -1;

      // Цель перемотки, попавшая в только что добавленный сегмент: выполняем программный seek
      const pendingSeek = state.livePendingPlaybackSeek;
      if (pendingSeek !== null && pendingSeek !== undefined &&
          item.start - 0.03 <= pendingSeek && pendingSeek <= item.start + item.duration + 0.05) {
        state.livePendingPlaybackSeek = null;
        state.liveSeekJump = null;
        liveProgrammaticSeek(pendingSeek);
      } else if (state.liveSeekJump &&
          item.start - 0.03 <= state.liveSeekJump.time && state.liveSeekJump.time <= item.start + item.duration + 0.05) {
        state.liveSeekJump = null;
      }

      state.liveChunksDone = chunkIndex + 1;
      await evictOldBuffer(sb, BUFFER_KEEP_BEHIND);
      if (!state.liveStarted) startLivePlayback();
      updateLiveBadge();
      renderTimelineChunks();
      updateTimelinePlayhead();

      if (hasDur) {
        const doneMedia = item.start + item.duration;
        const nextPct = Math.min(99, Math.round((doneMedia / duration) * 100));
        const wall = Math.max(0.05, (Date.now() - (state.liveRateBaseWall || state.liveStartWall)) / 1000);
        const processed = Math.max(0, doneMedia - (state.liveRateBaseTime || 0));
        const rate = processed > 0 ? processed / wall : 0;
        updateProgress(nextPct,
          "Готово чанков: " + (chunkIndex + 1) + "/" + plan.length +
            (state.liveStarted ? " · ▶ воспроизведение" : "") +
            (state.liveSeekCount ? " · с " + formatTime(state.liveLastSeekTime) : ""),
          rate > 0 ? "Скорость транскода: " + rate.toFixed(2) + "x realtime" : "");
      }
    }

    console.log("[SP] endOfStream()"); appendLog("[SP] endOfStream()");
    if (ms.readyState === "open") {
      try { ms.endOfStream(); console.log("[SP] endOfStream OK"); appendLog("[SP] endOfStream OK"); }
      catch (e) { console.warn("[SP] endOfStream warn:", e); appendLog("[SP] endOfStream warn: " + e.message); }
    }
    state.streamingEndWall = Date.now();
    state.liveTimeAtEnd = els.video.currentTime || 0;
    if (state.livePlaybackWall) {
      const liveDelay = ((state.livePlaybackWall - state.liveStartWall) / 1000).toFixed(2);
      appendLog("[SP] LIVE-режим: воспроизведение стартовало через " + liveDelay + "с после начала транскодирования; к концу транскода currentTime=" + state.liveTimeAtEnd.toFixed(2) + "с (чанков: " + plan.length + ")");
      console.log("[SP] LIVE playback started at +" + liveDelay + "s, currentTime at end=" + state.liveTimeAtEnd.toFixed(2));
    } else {
      appendLog("[SP] LIVE-режим: воспроизведение не запустилось (autoplay заблокирован) (чанков: " + plan.length + ")");
    }
    if (state.liveSeekCount) {
      appendLog("[Seek] Итого перемоток: " + state.liveSeekCount + ", пропущено ≈" + state.liveSkippedSec.toFixed(1) + "с, перезапусков FFmpeg: " + state.liveRestartCount);
    }
    hideLiveBadge();
    state.streaming = false; state.liveStarted = false;
    state.liveActiveChunk = -1; state.liveCurrentItem = null; state.liveExecActive = false;
    state.liveSeekTarget = null; state.liveSeekJump = null; state.livePendingPlaybackSeek = null;
    renderTimelineChunks(); updateTimelinePlayhead();
    setStatus("ready", "✅ Стриминг завершён"); setupWebgl(); resetProgress();
    console.log("=== streamingPipeline SUCCESS ==="); appendLog("=== streamingPipeline SUCCESS ===");
    return true;
  } catch (e) {
    const cancelled = state.streamCancelled || (e && (e.message === "Остановлено" || e.name === "AbortError"));
    console.error("❌ streamingPipeline EXCEPTION:", e); appendLog("❌ streamingPipeline EXCEPTION: " + (e && e.message));
    if (e && e.stack && !cancelled) appendLog("STACK: " + e.stack);
    if (state.liveRestartPromise) { try { await state.liveRestartPromise; } catch (_) {} }
    if (ms && ms.readyState === "open") { try { ms.endOfStream(); } catch (_) {} }
    // sourceUrl не отзываем, если воспроизведение уже началось: буферизованная часть остаётся доступной
    if (sourceUrl && !state.liveStarted) { try { URL.revokeObjectURL(sourceUrl); } catch (_) {} }
    state.streaming = false; state.liveStarted = false;
    state.liveActiveChunk = -1; state.liveCurrentItem = null; state.liveExecActive = false;
    state.liveSeekTarget = null; state.liveSeekJump = null; state.livePendingPlaybackSeek = null;
    if (state.liveChunkStates) {
      state.liveChunkStates = state.liveChunkStates.map((s) => (s === "active" || (cancelled && s === "skipped")) ? "pending" : s);
    }
    hideLiveBadge();
    renderTimelineChunks();
    if (cancelled) setStatus("ready", "⏹ Остановлено");
    else setStatus("error", "❌ Ошибка стриминга: " + e.message);
    return false;
  }
}

/* ===== Legacy Full Transcode ===== */
async function legacyFullTranscode(file) {
  // Возвращает true при успехе. Не трогает setProcessing — это делает вызывающий.
  const output = "output_legacy.mp4";
  console.log("=== legacyFullTranscode START ==="); appendLog("=== legacyFullTranscode START ===");
  state.progressMode = "legacy";
  state.exportStartTime = Date.now();
  state.exportDuration = state.videoDuration || 0;
  updateProgress(0, "Полное транскодирование…", "");
  setStatus("transcoding", "🔄 Полное транскодирование...");
  try {
    const input = await ensureInputInFs(file);
    console.log("input=" + input + ", output=" + output); appendLog("input=" + input + ", output=" + output);
    const signal = state.opController ? state.opController.signal : undefined;
    console.log("Запуск ffmpeg.exec..."); appendLog("Запуск ffmpeg.exec...");
    await state.ffmpeg.exec([
      "-i", input, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-y", output,
    ], -1, signal ? { signal } : undefined);
    if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); return false; }
    console.log("exec завершён, читаем output..."); appendLog("exec завершён, читаем output...");
    const data = await state.ffmpeg.readFile(output);
    const blob = new Blob([data], { type: "video/mp4" });
    if (state.transcodedBlobUrl) { try { URL.revokeObjectURL(state.transcodedBlobUrl); } catch (_) {} }
    state.transcodedBlobUrl = URL.createObjectURL(blob);
    els.video.src = state.transcodedBlobUrl; state.isTranscoded = true;
    try { await state.ffmpeg.deleteFile(output); } catch (_) {}
    console.log("readFile OK, размер=" + formatBytes(blob.size)); appendLog("readFile OK, размер=" + formatBytes(blob.size));
    showStats({ "Имя файла": file.name, "Размер оригинала": formatBytes(file.size), "Размер после транскода": formatBytes(blob.size), Режим: "FFmpeg WASM legacy → H.264/AAC" });
    hideDecoderOverlay();
    setStatus("ready", "✅ Транскодировано и воспроизводится"); setupWebgl();
    console.log("=== legacyFullTranscode SUCCESS ==="); appendLog("=== legacyFullTranscode SUCCESS ===");
    return true;
  } catch (e) {
    if (state.streamCancelled || (e && (e.name === "AbortError" || /aborted/i.test(e.message || "")))) {
      appendLog("⏹ legacy-транскод остановлен пользователем");
      setStatus("ready", "⏹ Остановлено");
      return false;
    }
    console.error("❌ legacyFullTranscode ERROR:", e); appendLog("❌ legacyFullTranscode ERROR: " + e.message);
    setStatus("error", "❌ Ошибка транскодирования");
    return false;
  } finally { state.progressMode = null; resetProgress(); }
}

// Обёртка для ручных операций: одна операция за раз, кнопки блокируются,
// повторный клик во время обработки игнорируется.
async function runExclusive(task) {
  if (state.processing || !state.ffmpegReady || !state.currentFile) return;
  const fileId = state.fileId;
  state.streamCancelled = false; state.exportCancelled = false;
  state.opController = new AbortController();
  setProcessing(true);
  try {
    try { await ensureInputInFs(state.currentFile); }
    catch (e) { appendLog("⚠️ Вход не записан в FFmpeg FS: " + e.message); }
    await task(fileId);
  } catch (e) {
    if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); }
    else { console.error(e); appendLog("Ошибка: " + (e && e.message)); }
  } finally {
    const aborted = !!(state.opController && state.opController.signal.aborted);
    state.opController = null;
    if (aborted) { resetProgress(); await resetFfmpegAfterAbort(); }
    setProcessing(false);
    enableButtons(state.ffmpegReady);
  }
}

async function transcodeToMp4() {
  return runExclusive(async (fileId) => {
    hideDecoderOverlay();
    const ok = await legacyFullTranscode(state.currentFile);
    if (fileId === state.fileId) {
      if (ok) hideDecoderOverlay();
      else if (!state.streamCancelled) showDecoderOverlay("Ошибка транскодирования");
    }
  });
}

async function extractThumbnails() {
  return runExclusive(async () => {
    const input = "input" + ext(state.currentFileName);
    setStatus("transcoding", "🖼 Извлечение скриншотов..."); updateProgress(0);
    els.thumbsPanel.style.display = "none"; els.thumbsGrid.innerHTML = "";
    const signal = state.opController ? state.opController.signal : undefined;
    try {
      const meta = await probeMedia(input);
      if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); return; }
      const duration = meta.duration > 0 ? meta.duration : 60;
      const count = 8, step = duration / (count + 1);
      for (let i = 1; i <= count; i++) {
        if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); return; }
        const time = (step * i).toFixed(2), outName = "thumb_" + i + ".jpg";
        await state.ffmpeg.exec(["-ss", String(time), "-i", input, "-vframes", "1", "-q:v", "2", "-y", outName], -1, signal ? { signal } : undefined);
        const data = await state.ffmpeg.readFile(outName);
        try { await state.ffmpeg.deleteFile(outName); } catch (_) {}
        const blob = new Blob([data], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        const div = document.createElement("div"); div.className = "thumb-item";
        const img = document.createElement("img"); img.src = url; img.alt = "thumb";
        const lab = document.createElement("div"); lab.className = "thumb-label"; lab.textContent = formatTime(time);
        div.appendChild(img); div.appendChild(lab);
        els.thumbsGrid.appendChild(div); updateProgress(Math.round((i / count) * 100));
      }
      els.thumbsPanel.style.display = "block"; setStatus("ready", "✅ Скриншоты готовы");
    } catch (e) {
      if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); }
      else { appendLog("Ошибка: " + e.message); setStatus("error", "❌ Ошибка скриншотов"); }
    }
    finally { resetProgress(); }
  });
}

async function makeGif() {
  return runExclusive(async () => {
    const input = "input" + ext(state.currentFileName), output = "output.gif";
    const signal = state.opController ? state.opController.signal : undefined;
    setStatus("transcoding", "🎞 Создание GIF..."); updateProgress(0, "GIF (3 с, 10 fps)…", ""); els.resultPanel.style.display = "none";
    try {
      await state.ffmpeg.exec([
        "-i", input, "-t", "3",
        "-vf", "fps=10,scale=320:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=64[p];[s1][p]paletteuse=dither=bayer",
        "-loop", "0", "-y", output,
      ], -1, signal ? { signal } : undefined);
      if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); return; }
      const data = await state.ffmpeg.readFile(output);
      try { await state.ffmpeg.deleteFile(output); } catch (_) {}
      showResult(data, "image/gif", "preview.gif");
      setStatus("ready", "✅ GIF создан");
    } catch (e) {
      if (state.streamCancelled) { setStatus("ready", "⏹ Остановлено"); }
      else { appendLog("Ошибка: " + e.message); setStatus("error", "❌ Ошибка GIF"); }
    }
    finally { resetProgress(); }
  });
}

async function getFfmpegInfo() {
  return runExclusive(async () => {
    const input = "input" + ext(state.currentFileName);
    setStatus("loading", "📋 Анализ файла..."); els.logOutput.textContent = "";
    const meta = await probeMedia(input);
    const log = meta.log, stats = {};
    const durMatch = log.match(/Duration: ([^,]+)/); if (durMatch) stats["Длительность"] = durMatch[1].trim();
    const bitrateMatch = log.match(/bitrate: ([^\s]+)/); if (bitrateMatch) stats["Битрейт"] = bitrateMatch[1];
    const codecMatch = log.match(/Video: ([^\(]+)/); if (codecMatch) stats["Видео кодек"] = codecMatch[1].trim();
    const audioMatch = log.match(/Audio: ([^\(]+)/); if (audioMatch) stats["Аудио кодек"] = audioMatch[1].trim();
    const resMatch = log.match(/(\d{2,5}x\d{2,5})/); if (resMatch) stats["Разрешение"] = resMatch[1];
    const fpsMatch = log.match(/(\d+(?:\.\d+)?) fps/); if (fpsMatch) stats["FPS"] = fpsMatch[1];
    if (Object.keys(stats).length > 0) showStats({ "Имя файла": state.currentFileName, ...stats, Режим: state.isTranscoded ? "Транскодировано" : "Оригинал" });
    setStatus("ready", "✅ Информация получена");
  });
}

function showStats(stats) {
  els.statsGrid.innerHTML = "";
  for (const [key, val] of Object.entries(stats)) {
    const div = document.createElement("div"); div.className = "stat-item";
    const lab = document.createElement("div"); lab.className = "stat-label"; lab.textContent = key;
    const v = document.createElement("div"); v.className = "stat-value"; v.textContent = val;
    div.appendChild(lab); div.appendChild(v);
    els.statsGrid.appendChild(div);
  }
  els.statsPanel.style.display = "block";
}

function showResult(data, mime, filename, format, info) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  if (state.resultObjectUrl) { try { URL.revokeObjectURL(state.resultObjectUrl); } catch (_) {} }
  const url = URL.createObjectURL(blob);
  state.resultObjectUrl = url;
  els.resultContent.innerHTML = "";
  const infoLine = document.createElement("div");
  infoLine.className = "result-info";
  let html = "<strong>Файл:</strong> " + escapeHtml(filename) + " · <strong>Размер:</strong> " + formatBytes(blob.size);
  if (info && info.targetMB) {
    const pct = ((blob.size / (info.targetMB * 1024 * 1024)) * 100).toFixed(1);
    html += ' · <span class="target-hit">цель ' + escapeHtml(String(info.targetMB)) + ' МБ — ' + pct + '%</span>';
  }
  if (info && info.engine) html += " · <strong>Движок:</strong> " + escapeHtml(info.engine);
  if (info && info.note) html += '<br><span>' + escapeHtml(info.note) + "</span>";
  infoLine.innerHTML = html;
  els.resultContent.appendChild(infoLine);
  if (mime.startsWith("image/")) {
    const img = document.createElement("img"); img.src = url; img.alt = filename; els.resultContent.appendChild(img);
  } else if (mime.startsWith("audio/")) {
    const audio = document.createElement("audio"); audio.src = url; audio.controls = true; els.resultContent.appendChild(audio);
  } else if (mime.startsWith("video/")) {
    const vid = document.createElement("video"); vid.src = url; vid.controls = true; vid.playsInline = true; vid.style.maxWidth = "100%"; els.resultContent.appendChild(vid);
  }
  const link = document.createElement("a"); link.href = url; link.download = filename; link.className = "download-link"; link.textContent = "⬇ Скачать " + filename;
  els.resultContent.appendChild(link); els.resultPanel.style.display = "block";
}

/* ===== Остановка активной операции ===== */
function stopProcessing() {
  if (!state.processing) { diag("⏹ Нет активной операции для остановки"); return; }
  diag("⏹ Обработка остановлена пользователем");
  appendLog("[Stop] ⏹ Остановка по команде пользователя");
  state.streamCancelled = true;
  state.exportCancelled = true;
  if (state.opController) { try { state.opController.abort(); } catch (_) {} }
  if (state.abortController) { try { state.abortController.abort(); } catch (_) {} }
  setStatus("ready", "⏹ Остановлено");
  if (state.streaming) {
    // Плашка LIVE останется до завершения текущего шага пайплайна
    if (els.liveText) els.liveText.textContent = "⏹ Остановка…";
  }
  if (els.btnStop) els.btnStop.disabled = true;
}

/* ===== Гибридная конвертация (идеи hybrid-video-converter) ===== */
function pickRecorderMime(format, withAudio) {
  if (typeof MediaRecorder === "undefined") return null;
  const map = {
    "mp4-h264": withAudio
      ? ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4;codecs=avc1.42001E,mp4a.40.2", "video/mp4", "video/webm;codecs=h264,opus", "video/webm;codecs=h264"]
      : ["video/mp4;codecs=avc1.42E01E", "video/mp4", "video/webm;codecs=h264"],
    "webm-vp9": withAudio ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp9", "video/webm"] : ["video/webm;codecs=vp9", "video/webm"],
    "webm-vp8": withAudio ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp8", "video/webm"] : ["video/webm;codecs=vp8", "video/webm"],
  };
  const cands = map[format] || [];
  for (const m of cands) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (_) {}
  }
  return null;
}

async function startConversion() {
  if (state.processing || state.exporting) return;
  if (!state.currentFile) return;
  if (!state.ffmpegReady && !state.engines.mediaRecorder) { setStatus("error", "❌ FFmpeg WASM ещё не готов"); return; }
  const format = els.formatSelect.value;
  let resolution = els.resolutionSelect.value;
  const fps = els.fpsSelect.value;
  const stripAudio = !!(els.stripAudio && els.stripAudio.checked);
  const trimStart = els.trimStart ? els.trimStart.value.trim() : "";
  const trimEnd = els.trimEnd ? els.trimEnd.value.trim() : "";
  if (trimStart && trimEnd && parseFloat(trimEnd) <= parseFloat(trimStart)) {
    appendLog("❌ Конец обрезки должен быть больше начала"); setStatus("error", "❌ Некорректная обрезка"); return;
  }
  const useTargetSize = !!(els.useTargetSize && els.useTargetSize.checked);
  state.targetSizeMB = 0;
  let calculatedBitrate = null;
  if (useTargetSize) {
    const size = parseFloat(els.targetSize.value) || 0;
    if (size <= 0) { appendLog("❌ Укажите целевой размер"); setStatus("error", "❌ Укажите целевой размер"); return; }
    const unit = els.targetSizeUnit ? els.targetSizeUnit.value : "mb";
    const sizeMB = unit === "gb" ? size * 1024 : size;
    state.targetSizeMB = sizeMB;
    let dur = state.videoDuration || 0;
    if ((!dur || dur <= 0) && state.ffmpegReady) {
      try {
        const input = await ensureInputInFs(state.currentFile);
        const meta = await probeMedia(input);
        dur = meta.duration; state.videoDuration = dur;
      } catch (e) { appendLog("⚠️ probe для целевого размера: " + e.message); }
    }
    if (dur > 0 && (trimStart || trimEnd)) {
      const ts = parseFloat(trimStart) || 0;
      const te = trimEnd ? parseFloat(trimEnd) : dur;
      if (te > ts) dur = te - ts;
    }
    const result = calculateTargetBitrate(dur, sizeMB);
    if (result.error) { appendLog("❌ " + result.error); setStatus("error", "❌ " + result.error); return; }
    calculatedBitrate = result.videoBitrate;
    appendLog("🎯 Целевой размер: " + size + unit.toUpperCase() + " → видео-битрейт " + formatBitrate(calculatedBitrate));
    if (result.recommendedResolution && result.recommendedResolution !== resolution && resolution !== "original") {
      appendLog("⚠️ Битрейт мал для " + resolution + " — авто-уменьшение до " + result.recommendedResolution);
      resolution = result.recommendedResolution;
      els.resolutionSelect.value = resolution;
    }
  }

  const forceWASM = !!(els.forceWasm && els.forceWasm.checked);
  const extLower = ext(state.currentFileName);
  const browserInput = [".mp4", ".webm", ".ogv", ".mov", ".3gp", ".m4v"].indexOf(extLower) >= 0;
  const formatAllowsFast = format === "webm-vp9" || format === "webm-vp8" || format === "mp4-h264";
  const trimmed = !!(trimStart || trimEnd);
  const canUseFast = !forceWASM && state.engines.mediaRecorder && formatAllowsFast && browserInput && !useTargetSize && !trimmed;

  if (!canUseFast) {
    if (useTargetSize) appendLog("🐢 Slow Path: целевой размер требует точного битрейта (FFmpeg WASM)");
    else if (trimmed) appendLog("🐢 Slow Path: обрезка точнее в FFmpeg WASM");
    else if (forceWASM) appendLog("🐢 Slow Path: выбрано «Только FFmpeg WASM»");
    else if (!state.engines.mediaRecorder) appendLog("🐢 Slow Path: MediaRecorder недоступен");
    else if (!browserInput) appendLog("🐢 Slow Path: формат " + extLower + " не открывается напрямую");
    else if (!formatAllowsFast) appendLog("🐢 Slow Path: формат выхода " + format);
  } else {
    appendLog("⚡ Fast Path доступен: " + format + " (" + resolution + ", " + fps + " fps)");
  }

  state.streamCancelled = false; state.exportCancelled = false;
  state.opController = new AbortController();
  state.abortController = new AbortController();
  setProcessing(true);
  els.resultPanel.style.display = "none";
  resetProgress();
  try {
    if (canUseFast) await fastPathConvert(format, resolution, fps, stripAudio, calculatedBitrate);
    else await slowPathConvert(format, resolution, fps, stripAudio, calculatedBitrate);
  } catch (e) {
    if (state.exportCancelled || state.streamCancelled) setStatus("ready", "⏹ Остановлено");
    else {
      console.error(e); appendLog("❌ Конвертация: " + (e && e.message || e));
      setStatus("error", "❌ Ошибка конвертации: " + (e && e.message || e));
    }
  } finally {
    const aborted = !!(state.opController && state.opController.signal.aborted);
    const stopped = aborted || state.exportCancelled;
    state.opController = null; state.abortController = null;
    state.exporting = false; state.exportMode = null; state.progressMode = null;
    if (stopped) resetProgress();
    if (aborted) await resetFfmpegAfterAbort();
    setProcessing(false);
    enableButtons(state.ffmpegReady);
  }
}

/* ===== FAST PATH: MediaRecorder + Canvas (GPU, реалтайм) ===== */
async function fastPathConvert(format, resolution, fps, stripAudio, calculatedBitrate) {
  state.exporting = true; state.exportMode = "fast"; state.exportCancelled = false;
  setStatus("transcoding", "⚡ GPU-конвертация (MediaRecorder + Canvas)...");
  appendLog("=== FAST PATH (MediaRecorder + Canvas) ===");
  const video = els.exportVideo, canvas = els.exportCanvas;
  if (!video || !canvas) throw new Error("GPU-путь недоступен: нет export-video/export-canvas");
  const url = URL.createObjectURL(state.currentFile);
  let rec = null, rafId = 0, frames = 0, recError = null;
  const cleanup = () => {
    try { cancelAnimationFrame(rafId); } catch (_) {}
    try { if (video.src === url) { video.pause(); video.removeAttribute("src"); video.load(); } } catch (_) {}
    try { URL.revokeObjectURL(url); } catch (_) {}
  };
  try {
    video.muted = true; video.playsInline = true; video.loop = false;
    video.src = url;
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error("Таймаут загрузки видео (12 с)")), 12000);
      const ok = () => { if (video.readyState < 2) return; clearTimeout(to); video.onloadeddata = null; video.onerror = null; resolve(); };
      const bad = () => { clearTimeout(to); video.onloadeddata = null; video.onerror = null; reject(new Error("Видео не открывается в браузере")); };
      if (video.readyState >= 2) { clearTimeout(to); resolve(); return; }
      video.onloadeddata = ok; video.onerror = bad;
      video.load();
    });
    const srcDur = isFinite(video.duration) ? video.duration : 0;
    if (srcDur > 0) state.videoDuration = srcDur;
    appendLog("[fast] Вход: " + video.videoWidth + "x" + video.videoHeight + ", " + formatTime(srcDur));

    let targetW = video.videoWidth || 640, targetH = video.videoHeight || 360;
    if (resolution !== "original") {
      const parts = resolution.split(":").map(Number);
      const ratio = Math.min(parts[0] / targetW, parts[1] / targetH);
      targetW = Math.max(2, Math.floor((targetW * ratio) / 2) * 2);
      targetH = Math.max(2, Math.floor((targetH * ratio) / 2) * 2);
    }
    canvas.width = targetW; canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    const targetFps = fps === "original" ? 30 : (parseInt(fps, 10) || 30);
    const bitrate = calculatedBitrate || parseInt(els.videoBitrateSelect.value, 10) || 5000000;
    const audioBps = (parseInt(els.audioBitrateSelect ? els.audioBitrateSelect.value : "192k", 10) || 192) * 1000;

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    await video.play();

    const stream = canvas.captureStream(targetFps);
    let audioTrack = null;
    try {
      const srcStream = video.captureStream ? video.captureStream() : (video.mozCaptureStream ? video.mozCaptureStream() : null);
      if (srcStream) audioTrack = srcStream.getAudioTracks()[0] || null;
    } catch (e) { console.warn("[fast] captureStream:", e); }
    const withAudio = !!(audioTrack && !stripAudio);
    if (withAudio) { stream.addTrack(audioTrack); appendLog("[fast] 🎵 Аудиодорожка добавлена"); }
    else if (!audioTrack) appendLog("[fast] 🔇 В исходнике нет аудио (браузер не отдал дорожку)");
    else appendLog("[fast] 🔇 Аудио отключено (Без аудио)");

    const mimeType = pickRecorderMime(format, withAudio);
    if (!mimeType) throw new Error("MediaRecorder: нет подходящего кодека для " + format);

    const recOpts = { mimeType, videoBitsPerSecond: bitrate };
    if (withAudio) recOpts.audioBitsPerSecond = audioBps;
    rec = new MediaRecorder(stream, recOpts);
    const chunks = [];
    let finishRec;
    const recDone = new Promise((resolve) => { finishRec = resolve; });
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    rec.onstop = () => { console.log("[fast] MediaRecorder stopped"); finishRec(); };
    rec.onerror = (ev) => {
      recError = (ev && ev.error) ? (ev.error.name + ": " + ev.error.message) : "ошибка MediaRecorder";
      appendLog("[fast] ❌ MediaRecorder: " + recError);
      try { if (rec.state !== "inactive") rec.stop(); } catch (_) {}
      finishRec();
    };

    state.exportStartTime = Date.now();
    state.exportDuration = srcDur;
    state.progressMode = "fast";
    appendLog("[fast] " + targetW + "x" + targetH + " @ " + targetFps + " fps, " + formatBitrate(bitrate) + ", " + mimeType);

    rec.start(200);
    const draw = () => {
      if (state.exportCancelled || !state.exporting) {
        try { if (rec && rec.state !== "inactive") rec.stop(); } catch (_) {}
        return;
      }
      try { ctx.drawImage(video, 0, 0, canvas.width, canvas.height); frames++; }
      catch (e) { recError = "drawImage: " + e.message; try { if (rec.state !== "inactive") rec.stop(); } catch (_) {} return; }
      const cur = video.currentTime || 0;
      const pct = srcDur > 0 ? Math.min(99, Math.round((cur / srcDur) * 100)) : 0;
      const wall = Math.max(0.001, (Date.now() - state.exportStartTime) / 1000);
      const speed = cur > 0.05 ? cur / wall : 0;
      updateProgress(pct,
        "GPU-запись: " + formatTime(cur) + (srcDur > 0 ? " / " + formatTime(srcDur) : "") + " · кадров " + frames,
        speed > 0 ? "Speed: " + speed.toFixed(2) + "x realtime" : "");
      if (video.ended) { try { if (rec.state !== "inactive") rec.stop(); } catch (_) {} return; }
      rafId = requestAnimationFrame(draw);
    };
    rafId = requestAnimationFrame(draw);
    await recDone;
    state.progressMode = null;
    try { cancelAnimationFrame(rafId); } catch (_) {}

    if (state.exportCancelled) {
      appendLog("[fast] ⏹ Запись остановлена пользователем");
      setStatus("ready", "⏹ Остановлено");
      return;
    }
    if (recError) throw new Error(recError);
    const blob = new Blob(chunks, { type: mimeType.split(";")[0] });
    const elapsed = ((Date.now() - state.exportStartTime) / 1000).toFixed(1);
    appendLog("[fast] ✅ Записано " + formatBytes(blob.size) + " за " + elapsed + "с (кадров " + frames + ")");
    if (!blob.size) throw new Error("MediaRecorder вернул пустой файл");
    updateProgress(100, "Готово (" + formatBytes(blob.size) + ")", "");

    if (format === "mp4-h264" && mimeType.indexOf("video/mp4") !== 0) {
      await remuxToMP4(blob);
      setStatus("ready", "✅ Конвертация завершена (Fast path → MP4)");
    } else {
      const isMp4 = format === "mp4-h264";
      const outName = outputFileName(state.currentFileName, isMp4 ? ".mp4" : ".webm", format);
      showResult(blob, isMp4 ? "video/mp4" : "video/webm", outName, format,
        { engine: "⚡ GPU (MediaRecorder + Canvas)", targetMB: state.targetSizeMB });
      setStatus("ready", "✅ Конвертация завершена (Fast path)");
    }
  } catch (e) {
    if (state.exportCancelled) {
      appendLog("[fast] ⏹ Остановлено пользователем");
      setStatus("ready", "⏹ Остановлено");
      return;
    }
    appendLog("[fast] ⚠️ " + (e && e.message || e) + " → fallback на FFmpeg WASM");
    try { if (rec && rec.state !== "inactive") rec.stop(); } catch (_) {}
    state.progressMode = null;
    state.exporting = false; state.exportMode = null; state.exportCancelled = false;
    if (!state.ffmpegReady) { setStatus("error", "❌ " + (e && e.message || e)); throw e; }
    await slowPathConvert(format, resolution, fps, stripAudio, calculatedBitrate);
  } finally {
    cleanup();
  }
}

/* ===== Remux WebM/H.264 → MP4 через FFmpeg WASM (без перекодирования) ===== */
async function remuxToMP4(webmBlob) {
  appendLog("=== Remux → MP4 (FFmpeg -c copy) ===");
  setStatus("transcoding", "🔄 Упаковка в MP4 (remux)...");
  updateProgress(90, "Remux в контейнер MP4…", "");
  const input = "rec_input.webm", output = "rec_output.mp4";
  const signal = state.opController ? state.opController.signal : undefined;
  const sopts = signal ? { signal } : undefined;
  try {
    await state.ffmpeg.writeFile(input, new Uint8Array(await webmBlob.arrayBuffer()), sopts);
    await state.ffmpeg.exec(["-i", input, "-c", "copy", "-movflags", "+faststart", "-y", output], -1, sopts);
    if (state.exportCancelled) { setStatus("ready", "⏹ Остановлено"); return; }
    const data = await state.ffmpeg.readFile(output, "binary", sopts);
    showResult(data, "video/mp4", outputFileName(state.currentFileName, ".mp4"), "mp4-h264",
      { engine: "⚡ GPU (MediaRecorder) + remux FFmpeg", targetMB: state.targetSizeMB });
  } finally {
    try { await state.ffmpeg.deleteFile(input); } catch (_) {}
    try { await state.ffmpeg.deleteFile(output); } catch (_) {}
  }
}

/* ===== SLOW PATH: FFmpeg WASM (точное перекодирование) ===== */
async function slowPathConvert(format, resolution, fps, stripAudio, calculatedBitrate) {
  state.exporting = true; state.exportMode = "slow"; state.exportCancelled = false;
  setStatus("transcoding", "🐢 Конвертация (FFmpeg WASM)...");
  appendLog("=== SLOW PATH (FFmpeg WASM) ===");
  const inputName = await ensureInputInFs(state.currentFile);
  const outputExt = OUTPUT_EXT[format] || ".mp4";
  const outputName = "conv_output" + outputExt;
  let coverName = null;
  try {
    if (format === "mp3" && state.coverFile) {
      coverName = "cover" + ext(state.coverFile.name);
      await state.ffmpeg.writeFile(coverName, new Uint8Array(await state.coverFile.arrayBuffer()));
      appendLog("🖼 Обложка загружена в FFmpeg: " + state.coverFile.name);
    }
    const settings = {
      resolution, fps, stripAudio,
      videoBitrate: String(calculatedBitrate || els.videoBitrateSelect.value),
      audioBitrate: (els.audioBitrateSelect && els.audioBitrateSelect.value) || "192k",
      faststart: !!(els.faststart && els.faststart.checked),
      coverName,
      trimStart: els.trimStart ? els.trimStart.value.trim() : "",
      trimEnd: els.trimEnd ? els.trimEnd.value.trim() : "",
    };
    const args = buildFfmpegArgs(inputName, outputName, format, settings);
    appendLog("Команда: ffmpeg " + args.join(" "));

    let dur = state.videoDuration || 0;
    if (dur > 0) {
      const ts = parseFloat(settings.trimStart) || 0;
      const te = settings.trimEnd ? parseFloat(settings.trimEnd) : dur;
      if (te > ts) dur = Math.max(0, te - ts);
      else if (ts > 0) dur = Math.max(0, dur - ts);
    }
    state.exportStartTime = Date.now();
    state.exportDuration = dur;
    state.progressMode = "export";
    updateProgress(0, "Обработка…", "");
    const signal = state.opController ? state.opController.signal : undefined;
    const sopts = signal ? { signal } : undefined;
    let execErr = null;
    try { await state.ffmpeg.exec(args, -1, sopts); }
    catch (e) { execErr = e; }

    if (state.exportCancelled || (signal && signal.aborted)) {
      appendLog("[slow] ⏹ Остановлено пользователем"); setStatus("ready", "⏹ Остановлено"); return;
    }
    if (execErr) appendLog("⚠️ FFmpeg exec: " + (execErr.message || execErr));

    // Файл мог создаться, даже если exec выбросил исключение
    let data = null;
    try { data = await state.ffmpeg.readFile(outputName); }
    catch (e) {
      appendLog("❌ Файл результата не создан: " + e.message);
      if (execErr) appendLog("❌ Ошибка FFmpeg: " + (execErr.message || execErr));
      setStatus("error", "❌ Конвертация не удалась");
      return;
    }
    try { await state.ffmpeg.deleteFile(outputName); } catch (_) {}
    const mime = OUTPUT_MIME[format] || "video/mp4";
    const filename = outputFileName(state.currentFileName, outputExt, format);
    updateProgress(100, "Готово (" + formatBytes(Array.isArray(data) ? data.length : (data.byteLength || data.length || 0)) + ")", "");
    showResult(data, mime, filename, format, { engine: "🐢 FFmpeg WASM", targetMB: state.targetSizeMB });
    setStatus("ready", "✅ Конвертация завершена (WASM)");
  } finally {
    state.progressMode = null;
    state.exporting = false; state.exportMode = null;
    if (coverName) { try { await state.ffmpeg.deleteFile(coverName); } catch (_) {} }
  }
}

function buildFfmpegArgs(inputName, outputName, format, s) {
  const args = [];
  if (s.trimStart) args.push("-ss", s.trimStart);
  if (s.trimEnd) args.push("-to", s.trimEnd);
  const vfParts = [];
  if (s.resolution && s.resolution !== "original") {
    vfParts.push("scale=" + s.resolution + ":force_original_aspect_ratio=decrease:force_divisible_by=2");
  }
  switch (format) {
    case "mp4-h264": {
      args.push("-i", inputName);
      if (vfParts.length) args.push("-vf", vfParts.join(","));
      args.push("-c:v", "libx264", "-preset", "ultrafast", "-b:v", s.videoBitrate);
      if (s.stripAudio) args.push("-an");
      else args.push("-c:a", "aac", "-b:a", s.audioBitrate);
      if (s.fps !== "original") args.push("-r", s.fps);
      if (s.faststart) args.push("-movflags", "+faststart");
      args.push("-y", outputName);
      break;
    }
    case "mp4-remux": {
      args.push("-i", inputName, "-c", "copy", "-movflags", "+faststart", "-y", outputName);
      break;
    }
    case "webm-vp9": {
      args.push("-i", inputName);
      if (vfParts.length) args.push("-vf", vfParts.join(","));
      args.push("-c:v", "libvpx-vp9", "-b:v", s.videoBitrate, "-deadline", "realtime", "-cpu-used", "5");
      if (s.stripAudio) args.push("-an");
      else args.push("-c:a", "libopus", "-b:a", s.audioBitrate);
      if (s.fps !== "original") args.push("-r", s.fps);
      args.push("-y", outputName);
      break;
    }
    case "webm-vp8": {
      args.push("-i", inputName);
      if (vfParts.length) args.push("-vf", vfParts.join(","));
      args.push("-c:v", "libvpx", "-b:v", s.videoBitrate, "-deadline", "realtime", "-cpu-used", "5");
      if (s.stripAudio) args.push("-an");
      else args.push("-c:a", "libvorbis", "-q:a", "4");
      if (s.fps !== "original") args.push("-r", s.fps);
      args.push("-y", outputName);
      break;
    }
    case "mp3": {
      if (s.coverName) {
        args.push("-i", inputName, "-i", s.coverName, "-map", "0:a", "-map", "1:v",
          "-c:a", "libmp3lame", "-b:a", s.audioBitrate, "-c:v", "copy", "-id3v2_version", "3",
          "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)", "-y", outputName);
      } else {
        args.push("-i", inputName, "-vn", "-c:a", "libmp3lame", "-b:a", s.audioBitrate, "-y", outputName);
      }
      break;
    }
    case "aac": {
      args.push("-i", inputName, "-vn", "-c:a", "aac", "-b:a", s.audioBitrate, "-y", outputName);
      break;
    }
    case "wav": {
      args.push("-i", inputName, "-vn", "-c:a", "pcm_s16le", "-ar", "44100", "-y", outputName);
      break;
    }
    case "gif": {
      args.push("-i", inputName, "-t", "5");
      const gifVf = vfParts.length
        ? vfParts.join(",") + ",fps=10,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse"
        : "fps=10,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse";
      args.push("-vf", gifVf, "-loop", "0", "-y", outputName);
      break;
    }
    default:
      args.push("-i", inputName, "-y", outputName);
  }
  return args;
}

/* ===== Start ===== */
setupEvents();
initFfmpeg();
