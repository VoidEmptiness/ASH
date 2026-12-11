
import { auth, logout, requireAuth } from "./auth.js";
import {
  STORES,
  dbDelete,
  dbGetAll,
  dbPut,
  setDbUser,
  settingGet,
} from "./db.js";
import { Player, restoreVolume } from "./player.js";
import {
  clearAllOffline,
  downloadProgress,
  enqueueDownload,
  initNetworkMonitor,
  isBackgroundSyncSupported,
  loadCachedTracks,
  network,
  probeServer,
  queueList,
  reconcileOfflineTracks,
  registerBackgroundSync,
  removeTrackDownload,
  retryDownloads,
  runSync,
  syncState,
} from "./sync.js";
import { opfsSupported, requestPersistence, storageInfo } from "./storage.js";
import {
  $,
  $$,
  albumCoverUrl,
  api,
  confirmAction,
  escapeHtml,
  formatBytes,
  formatTime,
  plural,
  timeAgo,
  trackCoverUrl,
} from "./utils.js";

const VALID_VIEWS = ["library", "albums", "playlists", "downloads", "settings"];
const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".opus", ".ogg", ".m4a", ".m4b", ".aac", ".wav", ".webm", ".mp4", ".mkv"]);

const state = {
  tracks: [],
  byId: new Map(),
  albums: [],
  playlists: [],
  playlistItems: new Map(),
  view: "library",
  search: "",
  viewList: [],
  activePlaylistId: null,
  albumId: null,
  queue: [],
  storage: null,
  sw: { supported: false, registration: null, caches: [] },
  installPrompt: null,
  dialogTrack: null,
  lastErrorShown: null,
};

let player = null;
let uploadItems = [];
let uploading = false;
let toastTimer = null;
let queueTimer = null;
let storageTimer = null;
let seeking = false;
let lastErrorShown = null;

function toast(message, kind = "") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}

function setText(selector, value) {
  const el = $(selector);
  if (el) el.textContent = value;
}

function setChip(selector, text, kind = "") {
  const el = $(selector);
  if (!el) return;
  el.textContent = text;
  el.className = `chip ${kind}`.trim();
}

function firstLetter(value) {
  const text = String(value || "?").trim();
  return text ? text[0].toUpperCase() : "?";
}

function setRangeFill(input, ratio) {
  const percent = Math.min(Math.max(Number(ratio) || 0, 0), 1) * 100;
  input.style.setProperty("--fill", `${percent}%`);
}

function groupAlbums(tracks) {
  const map = new Map();
  for (const track of tracks) {
    let album = map.get(track.album_id);
    if (!album) {
      album = {
        id: track.album_id,
        title: track.album,
        artist: track.albumartist || track.artist,
        year: track.year,
        genre: track.genre,
        track_count: 0,
        duration: 0,
        track_ids: [],
      };
      map.set(track.album_id, album);
    }
    album.track_count += 1;
    album.duration += Number(track.duration) || 0;
    album.track_ids.push(track.id);
    if (!album.year && track.year) album.year = track.year;
  }
  return Array.from(map.values()).sort((a, b) =>
    `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, "ru"),
  );
}

function rebuildIndexes() {
  state.byId = new Map(state.tracks.map((track) => [track.id, track]));
  state.albums = groupAlbums(state.tracks);
}

function offlineTracks() {
  return state.tracks.filter((track) => track.offline);
}

function playlistTrackIds(playlistId) {
  return (state.playlistItems.get(playlistId) || []).map((item) => item.trackId);
}

function playlistTracks(playlistId) {
  return playlistTrackIds(playlistId)
    .map((trackId) => state.byId.get(trackId))
    .filter(Boolean);
}

function coverMarkup(url, title, className = "t-cover") {
  return `<div class="${className}"><span>${escapeHtml(firstLetter(title))}</span><img data-cover src="${url}" alt="" loading="lazy"></div>`;
}

function trackRows(tracks, { playlistId = null } = {}) {
  return tracks
    .map((track, index) => {
      const progress = downloadProgress.get(track.id);
      const queued = state.queue.some(
        (item) => item.trackId === track.id && item.status !== "failed",
      );
      const playing = player?.current?.id === track.id;
      let actionIcon = "#i-download";
      let actionClass = "";
      let actionTitle = "Скачать для офлайна";
      if (track.offline) {
        actionIcon = "#i-check";
        actionClass = "offline";
        actionTitle = "Удалить офлайн-копию";
      } else if (queued || (progress && progress.status !== "failed")) {
        actionIcon = "#i-refresh";
        actionClass = "queued";
        actionTitle = "Загрузка в очереди";
      } else if (progress?.status === "failed") {
        actionClass = "pending";
        actionTitle = progress.error || "Ошибка загрузки";
      }
      const playlistAction =
        playlistId !== null
          ? `<button class="icon-btn" type="button" data-action="unplaylist" title="Убрать из плейлиста" aria-label="Убрать из плейлиста"><svg class="icon"><use href="#i-trash"/></svg></button>`
          : "";
      return `<div class="track-row${playing ? " playing" : ""}" role="button" tabindex="0" data-id="${track.id}" data-index="${index}">
        <span class="t-index">${index + 1}</span>
        <div class="t-main">
          ${coverMarkup(trackCoverUrl(track.id), track.album)}
          <div class="t-names">
            <span class="t-title">${escapeHtml(track.title)}</span>
            <span class="t-artist">${escapeHtml(track.artist)}</span>
          </div>
        </div>
        <span class="t-album">${escapeHtml(track.album)}</span>
        <span class="t-duration">${formatTime(track.duration)}</span>
        <div class="t-actions">
          ${playlistAction}
          <button class="icon-btn ${actionClass}" type="button" data-action="offline" title="${escapeHtml(actionTitle)}" aria-label="${escapeHtml(actionTitle)}">
            <svg class="icon"><use href="${actionIcon}"/></svg>
          </button>
          <button class="icon-btn" type="button" data-action="add" title="Добавить в плейлист" aria-label="Добавить в плейлист">
            <svg class="icon"><use href="#i-plus"/></svg>
          </button>
        </div>
      </div>`;
    })
    .join("");
}

function emptyState(title, text) {
  return `<div class="empty"><strong>${escapeHtml(title)}</strong><p>${escapeHtml(text)}</p></div>`;
}

function renderAll() {
  for (const view of VALID_VIEWS.concat(["album"])) {
    const section = $(`#view-${view}`);
    if (section) section.hidden = true;
  }
  const section = $(`#view-${state.view}`);
  if (section) section.hidden = false;

  for (const button of $$(".nav-item")) {
    const target = button.dataset.nav;
    const active = target === state.view || (state.view === "album" && target === "albums");
    button.classList.toggle("active", active);
  }

  if (state.view === "library") renderLibrary();
  else if (state.view === "albums") renderAlbums();
  else if (state.view === "album") renderAlbumDetail();
  else if (state.view === "playlists") {
    renderPlaylists();
    renderPlaylistDetail();
  } else if (state.view === "downloads") {
    renderQueue();
    renderOffline();
  } else if (state.view === "settings") renderSettings();

  updateHeader();
  updateStorageMini();
}

function renderLibrary() {
  const query = state.search.trim().toLowerCase();
  const tracks = query
    ? state.tracks.filter((track) =>
        `${track.title} ${track.artist} ${track.album} ${track.albumartist}`
          .toLowerCase()
          .includes(query),
      )
    : state.tracks;
  state.viewList = tracks;

  const offlineCount = state.tracks.filter((track) => track.offline).length;
  const totalSize = state.tracks.reduce((sum, track) => sum + (Number(track.size) || 0), 0);
  setText(
    "#library-subtitle",
    state.tracks.length
      ? `${state.tracks.length} ${plural(state.tracks.length, "трек", "трека", "треков")} • ${offlineCount} офлайн • ${formatBytes(totalSize)}`
      : "Библиотека пуста",
  );

  const list = $("#library-list");
  if (!tracks.length) {
    list.innerHTML = state.tracks.length
      ? emptyState("Ничего не найдено", "Попробуйте изменить запрос или очистить поиск.")
              : emptyState(
          "Библиотека пуста",
          "Нажмите «Загрузить музыку» или положите файлы в папку /users/{id}/music и выполните синхронизацию.",
        );
    return;
  }
  list.innerHTML = trackRows(tracks);
}

function fileExtension(name) {
  const index = String(name || "").lastIndexOf(".");
  return index >= 0 ? String(name).slice(index).toLowerCase() : "";
}

function uploadStatusText(item) {
  if (item.status === "pending") return "В очереди";
  if (item.status === "uploading") return `Отправка ${Math.round((item.ratio || 0) * 100)}%`;
  if (item.status === "done") return "Загружено";
  return `Ошибка: ${item.error || "не удалось загрузить"}`;
}

function renderUploadPanel() {
  const card = $("#upload-card");
  if (!card) return;
  if (!uploadItems.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const done = uploadItems.filter((item) => item.status === "done").length;
  const failed = uploadItems.filter((item) => item.status === "failed").length;
  const finished = done + failed;
  setChip(
    "#upload-state",
    uploading ? `Загрузка ${finished + 1} из ${uploadItems.length}` : `${done} из ${uploadItems.length}`,
    failed ? "bad" : uploading ? "warn" : "ok",
  );
  $("#upload-list").innerHTML = uploadItems
    .map((item) => {
      const ratio = item.status === "done" ? 1 : item.ratio || 0;
      return `<div class="queue-item${item.status === "failed" ? " failed" : ""}">
        <span class="q-name">${escapeHtml(item.name)}</span>
        <span class="q-status">${escapeHtml(uploadStatusText(item))}</span>
        <span class="q-bar"><i style="width:${Math.round(ratio * 100)}%"></i></span>
      </div>`;
    })
    .join("");
}

function uploadSingleFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("files", file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", api("library/upload"));
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = `HTTP ${xhr.status}`;
      try {
        message = JSON.parse(xhr.responseText).detail || message;
      } catch {
      }
      reject(new Error(message));
    });
    xhr.addEventListener("error", () => reject(new Error("Сетевая ошибка")));
    xhr.addEventListener("abort", () => reject(new Error("Загрузка отменена")));
    xhr.send(form);
  });
}

async function uploadMusic(files) {
  if (uploading) {
    toast("Загрузка уже выполняется", "error");
    return;
  }
  const accepted = [];
  let skipped = 0;
  for (const file of files) {
    if (AUDIO_EXTENSIONS.has(fileExtension(file.name))) accepted.push(file);
    else skipped += 1;
  }
  if (!accepted.length) {
    toast("Выберите аудиофайлы: MP3, FLAC, Opus, OGG, M4A, AAC, WAV, WebM, MP4 или MKV", "error");
    return;
  }
  if (!navigator.onLine) {
    toast("Нет сети — загрузка музыки на сервер недоступна", "error");
    return;
  }
  if (skipped) toast(`Пропущено файлов с неподдерживаемым форматом: ${skipped}`, "error");

  uploading = true;
  const button = $("#upload-btn");
  if (button) button.disabled = true;
  uploadItems = accepted.map((file) => ({
    name: file.name,
    file,
    status: "pending",
    ratio: 0,
    error: null,
  }));
  renderUploadPanel();

  let saved = 0;
  for (const item of uploadItems) {
    item.status = "uploading";
    renderUploadPanel();
    try {
      await uploadSingleFile(item.file, (ratio) => {
        item.ratio = ratio;
        renderUploadPanel();
      });
      item.status = "done";
      item.ratio = 1;
      saved += 1;
    } catch (error) {
      item.status = "failed";
      item.error = error.message;
    }
    renderUploadPanel();
  }

  uploading = false;
  if (button) button.disabled = false;
  renderUploadPanel();

  if (saved) {
    await manualSync(false);
    renderAll();
    toast(`Загружено на сервер: ${saved} ${plural(saved, "файл", "файла", "файлов")}`);
  }
}

function renderAlbums() {
  const grid = $("#albums-grid");
  setText(
    "#albums-subtitle",
    state.albums.length
      ? `${state.albums.length} ${plural(state.albums.length, "альбом", "альбома", "альбомов")} в библиотеке`
      : "Альбомов пока нет",
  );
  if (!state.albums.length) {
    grid.innerHTML = emptyState("Альбомов нет", "Они появятся после синхронизации библиотеки с сервером.");
    grid.style.display = "block";
    return;
  }
  grid.style.display = "";
  grid.innerHTML = state.albums
    .map(
      (album) => `<button class="album-card" type="button" data-album="${album.id}">
        <div class="album-art"><span>${escapeHtml(firstLetter(album.title))}</span><img data-cover src="${albumCoverUrl(
          album.id,
        )}" alt="" loading="lazy"></div>
        <span class="album-name">${escapeHtml(album.title)}</span>
        <span class="album-artist">${escapeHtml(album.artist)} • ${album.track_count} тр.</span>
      </button>`,
    )
    .join("");
}

function renderAlbumDetail() {
  const album = state.albums.find((item) => item.id === state.albumId);
  if (!album) {
    state.view = "albums";
    renderAll();
    return;
  }
  const tracks = album.track_ids.map((id) => state.byId.get(id)).filter(Boolean);
  state.viewList = tracks;
  $("#album-hero").innerHTML = `
    ${coverMarkup(albumCoverUrl(album.id), album.title, "album-art")}
    <div class="hero-text">
      <h1>${escapeHtml(album.title)}</h1>
      <p>${escapeHtml(album.artist)}${album.year ? ` • ${album.year}` : ""} • ${tracks.length} тр. • ${formatTime(
        album.duration,
      )}</p>
      <div class="hero-actions">
        <button class="btn primary" type="button" id="album-play-all">
          <svg class="icon"><use href="#i-play"/></svg><span>Играть альбом</span>
        </button>
      </div>
    </div>`;
  $("#album-tracks").innerHTML = trackRows(tracks);
  $("#album-play-all").addEventListener("click", () => {
    if (tracks.length) player.playQueue(tracks, 0);
  });
}

function renderPlaylists() {
  const container = $("#playlists-list");
  setText(
    "#playlists-subtitle",
    state.playlists.length
      ? `${state.playlists.length} ${plural(state.playlists.length, "плейлист", "плейлиста", "плейлистов")} локально`
      : "Плейлистов пока нет",
  );
  if (!state.playlists.length) {
    container.style.display = "block";
    container.innerHTML = emptyState(
      "Плейлистов нет",
      "Создайте плейлист кнопкой выше или добавьте трек через «+» в списке.",
    );
    return;
  }
  container.style.display = "";
  container.innerHTML = state.playlists
    .map((playlist) => {
      const items = state.playlistItems.get(playlist.id) || [];
      return `<button class="playlist-card${state.activePlaylistId === playlist.id ? " active" : ""}" type="button" data-playlist="${playlist.id}">
        <span class="playlist-icon"><svg class="icon"><use href="#i-playlists"/></svg></span>
        <span><strong>${escapeHtml(playlist.name)}</strong><span>${items.length} ${plural(items.length, "трек", "трека", "треков")}</span></span>
      </button>`;
    })
    .join("");
}

function renderPlaylistDetail() {
  const detail = $("#playlist-detail");
  const playlist = state.playlists.find((item) => item.id === state.activePlaylistId);
  if (!playlist) {
    detail.hidden = true;
    return;
  }
  detail.hidden = false;
  const tracks = playlistTracks(playlist.id);
  state.viewList = tracks;
  setText("#playlist-detail-title", playlist.name);
  setText(
    "#playlist-detail-meta",
    `${tracks.length} ${plural(tracks.length, "трек", "трека", "треков")} • ${formatTime(
      tracks.reduce((sum, track) => sum + (Number(track.duration) || 0), 0),
    )}`,
  );
  const list = $("#playlist-tracks");
  list.innerHTML = tracks.length
    ? trackRows(tracks, { playlistId: playlist.id })
    : emptyState("Плейлист пуст", "Нажмите «+» у любого трека в библиотеке, чтобы добавить его сюда.");
  for (const row of $$(".track-row", list)) {
    row.dataset.playlist = String(playlist.id);
  }
}

function queueStatusText(item) {
  const progress = downloadProgress.get(item.trackId);
  if (item.status === "failed") return `Ошибка: ${item.error || "не удалось скачать"}`;
  if (!progress) return "В очереди";
  if (progress.status === "checking") return "Проверка SHA-256…";
  if (progress.status === "saving") return "Запись в OPFS…";
  if (progress.status === "loading") {
    return `Загрузка ${Math.round((progress.ratio || 0) * 100)}%`;
  }
  if (progress.status === "failed") return `Ошибка: ${progress.error || "не удалось скачать"}`;
  return "В очереди";
}

function renderQueue() {
  const container = $("#download-queue");
  if (!container) return;
  setChip(
    "#queue-state",
    state.queue.length
      ? `${state.queue.length} ${plural(state.queue.length, "задача", "задачи", "задач")}`
      : "Пусто",
    state.queue.some((item) => item.status === "failed") ? "bad" : "",
  );
  if (!state.queue.length) {
    container.innerHTML = '<p class="settings-line">Очередь пуста. Скачайте трек из библиотеки — он появится здесь.</p>';
    return;
  }
  container.innerHTML = state.queue
    .map((item) => {
      const progress = downloadProgress.get(item.trackId);
      const ratio = progress ? progress.ratio || 0 : 0;
      const failed = item.status === "failed";
      return `<div class="queue-item${failed ? " failed" : ""}">
        <span class="q-name">${escapeHtml(item.artist ? `${item.artist} — ${item.title}` : item.title)}</span>
        <span class="q-status">${escapeHtml(queueStatusText(item))}</span>
        <span class="q-bar"><i style="width:${Math.round(ratio * 100)}%"></i></span>
        ${failed ? '<span></span><button class="btn ghost" type="button" data-action="retry">Повторить</button>' : ""}
      </div>`;
    })
    .join("");
}

function renderOffline() {
  const tracks = offlineTracks();
  state.viewList = tracks;
  const size = tracks.reduce((sum, track) => sum + (Number(track.offlineSize) || 0), 0);
  setText(
    "#downloads-subtitle",
    tracks.length
      ? `${tracks.length} ${plural(tracks.length, "трек", "трека", "треков")} • ${formatBytes(size)} в OPFS на этом устройстве`
      : "Офлайн-копии в OPFS",
  );
  setChip("#offline-total", tracks.length ? formatBytes(size) : "Пусто");
  const list = $("#offline-list");
  list.innerHTML = tracks.length
    ? trackRows(tracks)
    : emptyState(
        "Нет офлайн-музыки",
        "Скачайте треки при связи с сервером — они будут играть без интернета.",
      );
  setText(
    "#bg-sync-hint",
    isBackgroundSyncSupported()
      ? "Background Sync включён: отложенные загрузки продолжатся при подходящей сети."
      : "Background Sync не поддерживается браузером — очередь продолжится при открытом приложении.",
  );
}

function renderSettings() {
  const user = auth.user;
  setChip("#account-chip", user ? `id ${user.id}` : "—", user ? "ok" : "warn");
  setText("#account-name", user?.username || "—");
  setText("#account-id", user ? String(user.id) : "—");
  setText("#account-music", user ? `/users/${user.id}/music` : "—");

  renderNetwork();
  renderStorage();
  renderSwInfo();
  const swSupported = "serviceWorker" in navigator;
  setChip("#sw-chip", swSupported ? "активен" : "нет", swSupported ? "ok" : "warn");
  setText(
    "#sw-text",
    swSupported
      ? state.sw.registration
        ? "Service Worker зарегистрирован и управляет офлайн-оболочкой."
        : "Service Worker регистрируется…"
      : "Service Worker не поддерживается этим браузером.",
  );
  setChip(
    "#library-chip",
    state.tracks.length ? `${state.tracks.length} тр.` : "пусто",
    state.tracks.length ? "ok" : "warn",
  );
  setText(
    "#library-text",
    state.tracks.length
      ? `Локальный индекс: ${state.tracks.length} ${plural(
          state.tracks.length,
          "трек",
          "трека",
          "треков",
        )}, ${state.albums.length} ${plural(state.albums.length, "альбом", "альбома", "альбомов")}. Версия ${state.libraryVersion ?? "—"}.`
      : "Локальный индекс пуст. Синхронизируйтесь с сервером.",
  );
}

function renderNetwork() {
  const pill = $("#net-pill");
  const label = $("#net-label");
  if (!pill || !label) return;
  let pillState = "checking";
  let text = "Проверка связи…";
  if (network.checking) {
    pillState = "checking";
    text = "Проверка сервера…";
  } else if (network.serverReachable) {
    pillState = "online";
    text = network.health?.tracks != null ? `Сервер на связи • ${network.health.tracks} тр.` : "Сервер на связи";
  } else if (network.serverReachable === false) {
    pillState = "offline";
    text = navigator.onLine ? "Сервер недоступен" : "Офлайн";
  }
  pill.dataset.state = pillState;
  label.textContent = text;

  const connection = network.connection || {};
  setText("#kv-online", navigator.onLine ? "да" : "нет");
  setText(
    "#kv-server",
    network.serverReachable === null
      ? "не проверен"
      : network.serverReachable
        ? `доступен${network.health?.version ? ` (v${network.health.version})` : ""}`
        : "недоступен",
  );
  setText(
    "#kv-type",
    connection.supported
      ? connection.type || connection.effectiveType || "не определён"
      : "API не поддерживается",
  );
  setText(
    "#kv-speed",
    connection.supported && (connection.downlink != null || connection.rtt != null)
      ? `${connection.downlink ?? "—"} Мбит/с / ${connection.rtt ?? "—"} мс`
      : "—",
  );
  setText("#kv-save", connection.supported ? (connection.saveData ? "включена" : "нет") : "—");
  setText("#kv-checked", timeAgo(network.lastCheck));
  const chip = $("#conn-chip");
  if (chip) {
    if (network.checking) setChip("#conn-chip", "проверка", "warn");
    else if (network.serverReachable) setChip("#conn-chip", "на связи", "ok");
    else setChip("#conn-chip", "нет связи", "bad");
  }
}

function renderStorage() {
  const info = state.storage;
  if (!info) return;
  const ratio = info.quota > 0 ? Math.min(info.usage / info.quota, 1) : 0;
  $("#storage-bar").style.width = `${(ratio * 100).toFixed(2)}%`;
  $("#mini-bar").style.width = `${(ratio * 100).toFixed(2)}%`;
  setText(
    "#storage-text",
    info.supported
      ? `Занято ${formatBytes(info.usage)} из ${formatBytes(info.quota)} (${(ratio * 100).toFixed(1)}%)`
      : "Storage API не поддерживается браузером.",
  );
  setText("#mini-usage", `${Math.round(ratio * 100)}%`);
  const offline = offlineTracks();
  const offlineBytes = offline.reduce((sum, track) => sum + (Number(track.offlineSize) || 0), 0);
  setText(
    "#mini-note",
    offline.length ? `Офлайн: ${offline.length} тр. • ${formatBytes(offlineBytes)}` : "Офлайн-музыка на этом устройстве",
  );
  setChip(
    "#persist-chip",
    info.persisted ? "постоянное" : "не постоянное",
    info.persisted ? "ok" : "warn",
  );
  const persistBtn = $("#persist-btn");
  if (persistBtn) persistBtn.disabled = info.persisted;
  setText(
    "#storage-hint",
    !opfsSupported()
      ? "OPFS не поддерживается: офлайн-музыка недоступна в этом браузере."
      : info.persisted
        ? "Браузер не должен очищать данные ASH без вашего участия."
        : "Storage API: браузер может очистить данные без разрешения на постоянное хранение.",
  );
}

async function renderSwInfo() {
  if (!("serviceWorker" in navigator) || !window.caches) return;
  try {
    const names = await caches.keys();
    state.sw.caches = names.filter((name) => name.startsWith("ash-"));
    setText(
      "#cache-list",
      state.sw.caches.length ? `Кэши: ${state.sw.caches.join(", ")}` : "Кэши: пока пусто",
    );
    const registration = state.sw.registration || (await navigator.serviceWorker.getRegistration());
    state.sw.registration = registration;
    setText(
      "#sw-text",
      registration
        ? `Service Worker активен. Scope: ${registration.scope.replace(location.origin, "")}`
        : "Service Worker ещё не активирован.",
    );
  } catch {
    setText("#cache-list", "Кэши: нет доступа");
  }
}

function updateHeader() {
  const queueBadge = $("#queue-badge");
  if (queueBadge) {
    queueBadge.hidden = state.queue.length === 0;
    queueBadge.textContent = state.queue.length;
  }
  const navCount = $("#nav-offline-count");
  const offline = offlineTracks().length;
  if (navCount) {
    navCount.hidden = offline === 0;
    navCount.textContent = offline;
  }
  const syncBtn = $("#sync-btn");
  if (syncBtn) {
    syncBtn.classList.toggle("loading", syncState.running);
    syncBtn.disabled = syncState.running;
    syncBtn.title = syncState.running ? "Синхронизация выполняется…" : "Синхронизировать библиотеку и загрузки";
  }
  const installBtn = $("#install-btn");
  if (installBtn) installBtn.hidden = !state.installPrompt;
}

function updateStorageMini() {
  if (state.storage) renderStorage();
}

async function updateStorageUI() {
  try {
    state.storage = await storageInfo();
    renderStorage();
  } catch {
  }
}

function renderPlayer(snapshot) {
  const track = snapshot.track;
  if (track) {
    setText("#np-title", track.title);
    setText("#np-artist", track.artist);
    const cover = $("#np-cover");
    const letter = firstLetter(track.album);
    if (cover.dataset.track !== track.id) {
      cover.dataset.track = track.id || "";
      cover.innerHTML = `<span>${escapeHtml(letter)}</span><img data-cover src="${trackCoverUrl(
        track.id,
      )}" alt="">`;
    }
  } else {
    setText("#np-title", "Ничего не играет");
    setText("#np-artist", "Выберите трек");
  }

  const playIcon = $("#play-icon use");
  if (playIcon) playIcon.setAttribute("href", snapshot.playing ? "#i-pause" : "#i-play");
  $("#btn-play").setAttribute("aria-label", snapshot.playing ? "Пауза" : "Играть");

  const sourceChip = $("#np-source");
  sourceChip.hidden = snapshot.source !== "offline";
  sourceChip.textContent = "OPFS";

  const seek = $("#seek");
  const duration = snapshot.duration || 0;
  seek.max = String(duration || 0);
  if (!seeking) {
    seek.value = String(Math.min(snapshot.time || 0, duration));
    setRangeFill(seek, duration ? (snapshot.time || 0) / duration : 0);
    setText("#time-current", formatTime(snapshot.time));
  }
  setText("#time-total", formatTime(duration));

  const volume = $("#volume");
  volume.value = String(snapshot.volume);
  setRangeFill(volume, snapshot.volume);

  if (snapshot.error && snapshot.error !== lastErrorShown) {
    lastErrorShown = snapshot.error;
    toast(snapshot.error, "error");
  }
  if (!snapshot.error) lastErrorShown = null;
}

function playRow(row) {
  const index = Number(row.dataset.index);
  const list = state.viewList;
  if (!list.length || Number.isNaN(index)) return;
  player.playQueue(list, index);
}

async function ensurePersistence() {
  if (!opfsSupported()) return false;
  try {
    if (await navigator.storage.persisted()) return true;
  } catch {
  }
  const granted = await requestPersistence();
  if (granted) await updateStorageUI();
  return granted;
}

async function startOffline(track) {
  if (!navigator.onLine) {
    toast("Нет сети — скачивание можно начать при подключении к серверу", "error");
    return;
  }
  await ensurePersistence();
  await enqueueDownload(track);
  await refreshQueue();
  renderAll();
  toast("Трек добавлен в очередь загрузки");
  registerBackgroundSync();
  const result = await runSync({ reason: "download", library: false });
  if (!result.ok && result.reason === "unreachable") {
    toast("Сервер недоступен — загрузка останется в очереди", "error");
  }
}

async function toggleOffline(track) {
  if (!track) return;
  if (track.offline) {
    if (!confirmAction(`Удалить офлайн-копию «${track.title}»?`)) return;
    await removeTrackDownload(track.id);
    toast("Офлайн-копия удалена");
    updateStorageUI();
    return;
  }
  await startOffline(track);
}

async function removeFromActivePlaylist(trackId) {
  if (state.activePlaylistId == null) return;
  await removePlaylistItem(state.activePlaylistId, trackId);
  toast("Трек убран из плейлиста");
}

function onTrackListClick(event) {
  const row = event.target.closest(".track-row");
  if (!row) return;
  const actionButton = event.target.closest("[data-action]");
  if (actionButton) {
    event.stopPropagation();
    const track = state.byId.get(row.dataset.id);
    const action = actionButton.dataset.action;
    if (action === "offline") toggleOffline(track);
    else if (action === "add") openPlaylistDialog(track);
    else if (action === "unplaylist") removeFromActivePlaylist(row.dataset.id);
    return;
  }
  playRow(row);
}

async function loadPlaylistItems() {
  const items = await dbGetAll(STORES.playlistItems);
  items.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
  state.playlistItems = new Map();
  for (const item of items) {
    if (!state.playlistItems.has(item.playlistId)) state.playlistItems.set(item.playlistId, []);
    state.playlistItems.get(item.playlistId).push(item);
  }
}

async function removePlaylistItem(playlistId, trackId) {
  await dbDelete(STORES.playlistItems, `${playlistId}:${trackId}`);
  await loadPlaylistItems();
  renderPlaylists();
  renderPlaylistDetail();
}

async function addTrackToPlaylist(playlistId, trackId) {
  await dbPut(STORES.playlistItems, {
    key: `${playlistId}:${trackId}`,
    playlistId,
    trackId,
    addedAt: Date.now(),
  });
  await loadPlaylistItems();
}

function renderPlaylistDialogList() {
  const container = $("#playlist-dialog-list");
  if (!state.playlists.length) {
    container.innerHTML = '<p class="settings-line">Плейлистов пока нет — создайте первый ниже.</p>';
    return;
  }
  container.innerHTML = state.playlists
    .map((playlist) => {
      const contains = playlistTrackIds(playlist.id).includes(state.dialogTrack?.id);
      return `<button class="dialog-item" type="button" data-playlist="${playlist.id}">
        <span>${escapeHtml(playlist.name)}</span>
        <small>${contains ? "уже добавлен" : `${playlistTrackIds(playlist.id).length} ${plural(playlistTrackIds(playlist.id).length, "трек", "трека", "треков")}`}</small>
      </button>`;
    })
    .join("");
}

function openPlaylistDialog(track) {
  if (!track) return;
  state.dialogTrack = track;
  setText("#playlist-dialog-title", `Добавить «${track.title}»`);
  renderPlaylistDialogList();
  $("#new-playlist-name").value = "";
  $("#playlist-dialog").showModal();
}

async function createPlaylist(name, { addCurrent = false } = {}) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return null;
  const id = await dbPut(STORES.playlists, { name: trimmed, createdAt: Date.now() });
  state.playlists = await dbGetAll(STORES.playlists);
  if (addCurrent && state.dialogTrack) {
    await addTrackToPlaylist(id, state.dialogTrack.id);
  }
  await loadPlaylistItems();
  return id;
}

async function deleteActivePlaylist() {
  const playlist = state.playlists.find((item) => item.id === state.activePlaylistId);
  if (!playlist) return;
  if (!confirmAction(`Удалить плейлист «${playlist.name}»?`)) return;
  const items = state.playlistItems.get(playlist.id) || [];
  for (const item of items) await dbDelete(STORES.playlistItems, item.key);
  await dbDelete(STORES.playlists, playlist.id);
  state.playlists = await dbGetAll(STORES.playlists);
  state.activePlaylistId = null;
  await loadPlaylistItems();
  renderAll();
  toast("Плейлист удалён");
}

function openAlbum(albumId) {
  state.albumId = albumId;
  state.view = "album";
  renderAll();
}

function onLibraryEvent(event) {
  const detail = event.detail || {};
  if (Array.isArray(detail.tracks)) {
    state.tracks = detail.tracks;
    state.libraryVersion = detail.version ?? null;
    state.libraryScannedAt = detail.scannedAt ?? null;
    rebuildIndexes();
    renderAll();
    updateStorageUI();
  }
}

function onTrackEvent(event) {
  const detail = event.detail || {};
  if (detail.track) {
    const index = state.tracks.findIndex((track) => track.id === detail.track.id);
    if (index >= 0) state.tracks[index] = { ...state.tracks[index], ...detail.track };
    rebuildIndexes();
    player?.updateTrack(detail.track);
    renderAll();
    updateStorageUI();
  }
}

function onSyncEvent(event) {
  const detail = event.detail || {};
  updateHeader();
  if (syncState.running) {
    setText("#net-label", "Синхронизация…");
  } else {
    renderNetwork();
  }
  clearTimeout(queueTimer);
  queueTimer = setTimeout(async () => {
    state.queue = await queueList();
    updateHeader();
    if (state.view === "downloads") {
      renderQueue();
      renderOffline();
    }
    if (state.view === "settings") renderSettings();
  }, 180);
}

async function refreshQueue() {
  state.queue = await queueList();
  updateHeader();
  if (state.view === "downloads") renderQueue();
}

async function manualSync(message = true) {
  const result = await runSync({ reason: "manual" });
  if (!message) return result;
  if (result.ok) {
    const downloaded = result.downloaded || 0;
    toast(
      `Синхронизация завершена: ${state.tracks.length} ${plural(
        state.tracks.length,
        "трек",
        "трека",
        "треков",
      )}${downloaded ? `, скачано ${downloaded}` : ""}`,
    );
  } else if (result.reason === "locked") {
    toast("Синхронизация уже идёт в другой вкладке", "error");
  } else if (result.reason === "offline") {
    toast("Нет сети — доступна только офлайн-музыка", "error");
  } else if (result.reason === "unreachable") {
    toast("Сервер ASH недоступен. Библиотека работает офлайн.", "error");
  } else if (result.reason === "scan-error") {
    toast(`Сервер не смог прочитать папку музыки: ${result.error}`, "error");
  } else {
    toast(syncState.error || "Ошибка синхронизации", "error");
  }
  await refreshQueue();
  await updateStorageUI();
  return result;
}

function handleServiceWorkerMessage(event) {
  const data = event.data || {};
  if (data.type === "ash-background-sync") {
    toast("Background Sync: продолжаю отложенные загрузки");
    runSync({ reason: "background" }).then(() => refreshQueue());
  }
}

async function initServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    state.sw.supported = false;
    return;
  }
  state.sw.supported = true;
  try {
    const registration = await navigator.serviceWorker.register("sw.js", { scope: "./" });
    state.sw.registration = registration;
    navigator.serviceWorker.addEventListener("message", handleServiceWorkerMessage);
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          toast("Доступно обновление ASH — откройте «Настройки» → «Обновить приложение»");
        }
      });
    });
  } catch (error) {
    toast(`Service Worker не зарегистрирован: ${error.message}`, "error");
  }
}

async function updateServiceWorker() {
  try {
    const registration = state.sw.registration || (await navigator.serviceWorker.getRegistration());
    if (!registration) {
      toast("Service Worker не зарегистрирован", "error");
      return;
    }
    await registration.update();
    if (registration.waiting) {
      registration.waiting.postMessage({ type: "SKIP_WAITING" });
      toast("Обновление активировано, перезагрузка…");
      setTimeout(() => location.reload(), 700);
    } else {
      toast("Обновлений нет — вы на актуальной версии");
    }
  } catch (error) {
    toast(`Не удалось обновить: ${error.message}`, "error");
  }
}

function clearUiCache() {
  if (!state.sw.registration || !navigator.serviceWorker.controller) {
    caches?.keys?.().then(async (names) => {
      for (const name of names.filter((item) => item.startsWith("ash-"))) await caches.delete(name);
      toast("Кэш интерфейса очищен");
    });
    return;
  }
  navigator.serviceWorker.controller.postMessage({ type: "CLEAR_CACHES" });
  toast("Кэш интерфейса очищен, перезагрузка…");
  setTimeout(() => location.reload(), 700);
}

async function loadLocalData() {
  await reconcileOfflineTracks();
  state.tracks = await loadCachedTracks();
  rebuildIndexes();
  state.playlists = await dbGetAll(STORES.playlists);
  state.playlists.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  await loadPlaylistItems();
  state.libraryVersion = await settingGet("library_version", null);
  await updateStorageUI();
}

function setView(view) {
  if (!VALID_VIEWS.includes(view)) return;
  state.view = view;
  if (location.hash !== `#${view}`) {
    history.replaceState(null, "", `#${view}`);
  }
  renderAll();
}

function applyInitialRoute() {
  const params = new URLSearchParams(location.search);
  const requested = params.get("view");
  const hashView = location.hash.replace("#", "");
  const view = VALID_VIEWS.includes(requested)
    ? requested
    : VALID_VIEWS.includes(hashView)
      ? hashView
      : "library";
  state.view = view;
  history.replaceState(null, "", `#${view}`);
}

function bindEvents() {
  for (const button of $$(".nav-item")) {
    button.addEventListener("click", () => setView(button.dataset.nav));
  }

  $("#search-input").addEventListener("input", (event) => {
    state.search = event.target.value;
    renderLibrary();
  });

  $("#upload-btn").addEventListener("click", () => $("#upload-input").click());
  $("#upload-input").addEventListener("change", (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (files.length) uploadMusic(files);
  });

  $("#library-list").addEventListener("click", onTrackListClick);
  $("#album-tracks").addEventListener("click", onTrackListClick);
  $("#playlist-tracks").addEventListener("click", onTrackListClick);
  $("#offline-list").addEventListener("click", onTrackListClick);

  document.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target.classList?.contains("track-row")) {
      event.preventDefault();
      const row = event.target;
      const actionButton = row.querySelector("[data-action]");
      if (actionButton) actionButton.focus();
      else playRow(row);
    }
  });

  $("#albums-grid").addEventListener("click", (event) => {
    const card = event.target.closest("[data-album]");
    if (card) openAlbum(card.dataset.album);
  });

  $("#album-back").addEventListener("click", () => {
    state.view = "albums";
    history.replaceState(null, "", "#albums");
    renderAll();
  });

  $("#playlists-list").addEventListener("click", async (event) => {
    const card = event.target.closest("[data-playlist]");
    if (!card) return;
    state.activePlaylistId = Number(card.dataset.playlist);
    renderPlaylists();
    renderPlaylistDetail();
  });

  $("#new-playlist-btn").addEventListener("click", async () => {
    const name = prompt("Название плейлиста");
    if (!name || !name.trim()) return;
    const id = await createPlaylist(name);
    state.activePlaylistId = id;
    renderPlaylists();
    renderPlaylistDetail();
    toast("Плейлист создан");
  });

  $("#playlist-play-all").addEventListener("click", () => {
    const tracks = playlistTracks(state.activePlaylistId);
    if (tracks.length) player.playQueue(tracks, 0);
  });

  $("#playlist-delete").addEventListener("click", deleteActivePlaylist);

  $("#downloads-sync-btn").addEventListener("click", () => manualSync());
  $("#sync-btn").addEventListener("click", () => manualSync());

  $("#download-queue").addEventListener("click", async (event) => {
    const button = event.target.closest('[data-action="retry"]');
    if (!button) return;
    await retryDownloads();
    await refreshQueue();
    toast("Повторная попытка запущена");
  });

  $("#btn-play").addEventListener("click", () => player.toggle());
  $("#btn-prev").addEventListener("click", () => player.previous());
  $("#btn-next").addEventListener("click", () => player.next());

  const seek = $("#seek");
  seek.addEventListener("pointerdown", () => {
    seeking = true;
  });
  seek.addEventListener("input", () => {
    const duration = Number(seek.max) || 0;
    setText("#time-current", formatTime(Number(seek.value)));
    setRangeFill(seek, duration ? Number(seek.value) / duration : 0);
  });
  seek.addEventListener("change", () => {
    player.seek(Number(seek.value));
    seeking = false;
  });

  $("#volume").addEventListener("input", (event) => {
    player.setVolume(event.target.value);
  });

  $("#persist-btn").addEventListener("click", async () => {
    const granted = await requestPersistence();
    await updateStorageUI();
    toast(
      granted
        ? "Постоянное хранение разрешено — браузер не вытеснит офлайн-треки"
        : "Браузер не дал постоянное хранение: установи ASH как приложение (или добавь в закладки и разреши уведомления) и попробуй снова — в Chrome диалога нет, решение принимает браузер",
      granted ? "" : "error",
    );
  });

  $("#refresh-storage-btn").addEventListener("click", async () => {
    await updateStorageUI();
    toast("Данные Storage API обновлены");
  });

  $("#probe-btn").addEventListener("click", async () => {
    const ok = await probeServer();
    toast(ok ? "Сервер ASH отвечает" : "Сервер ASH недоступен", ok ? "" : "error");
  });

  $("#logout-btn").addEventListener("click", async () => {
    if (!confirmAction("Выйти из аккаунта?")) return;
    await logout();
    location.reload();
  });

  $("#update-sw-btn").addEventListener("click", updateServiceWorker);
  $("#clear-cache-btn").addEventListener("click", clearUiCache);

  $("#rescan-btn").addEventListener("click", async () => {
    const button = $("#rescan-btn");
    button.disabled = true;
    try {
      const response = await fetch(api("library/rescan"), { method: "POST", cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      toast(
        `Сервер пересканирован: ${body.tracks} ${plural(body.tracks, "трек", "трека", "треков")}, ${body.albums} ${plural(
          body.albums,
          "альбом",
          "альбома",
          "альбомов",
        )}`,
      );
      await manualSync(false);
      renderAll();
    } catch (error) {
      toast(`Скан не удался: ${error.message}`, "error");
    } finally {
      button.disabled = false;
    }
  });

  $("#clear-offline-btn").addEventListener("click", async () => {
    if (!confirmAction("Удалить все офлайн-копии и очередь загрузок с этого устройства?")) return;
    try {
      const count = await clearAllOffline();
      await loadLocalData();
      renderAll();
      toast(`Удалено офлайн-копий: ${count}`);
    } catch (error) {
      toast(`Не удалось очистить: ${error.message}`, "error");
    }
  });

  $("#playlist-dialog-list").addEventListener("click", async (event) => {
    const item = event.target.closest("[data-playlist]");
    if (!item || !state.dialogTrack) return;
    await addTrackToPlaylist(Number(item.dataset.playlist), state.dialogTrack.id);
    renderPlaylists();
    if (state.view === "playlists") renderPlaylistDetail();
    $("#playlist-dialog").close();
    toast("Трек добавлен в плейлист");
  });

  $("#playlist-dialog-create").addEventListener("click", async () => {
    const input = $("#new-playlist-name");
    if (!input.value.trim()) {
      input.focus();
      return;
    }
    const id = await createPlaylist(input.value, { addCurrent: true });
    state.activePlaylistId = id;
    renderPlaylists();
    if (state.view === "playlists") renderPlaylistDetail();
    $("#playlist-dialog").close();
    toast("Плейлист создан, трек добавлен");
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.installPrompt = event;
    updateHeader();
  });

  $("#install-btn").addEventListener("click", async () => {
    if (!state.installPrompt) return;
    state.installPrompt.prompt();
    try {
      await state.installPrompt.userChoice;
    } catch {
    }
    state.installPrompt = null;
    updateHeader();
  });

  window.addEventListener("appinstalled", () => {
    toast("ASH установлен на устройство");
    state.installPrompt = null;
    updateHeader();
  });

  window.addEventListener("hashchange", () => {
    const view = location.hash.replace("#", "");
    if (VALID_VIEWS.includes(view) && view !== state.view) {
      state.view = view;
      renderAll();
    }
  });

  window.addEventListener("ash:library", onLibraryEvent);
  window.addEventListener("ash:track", onTrackEvent);
  window.addEventListener("ash:sync", onSyncEvent);
  window.addEventListener("ash:network", () => {
    renderNetwork();
    updateHeader();
  });

  document.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (target && target.tagName === "IMG" && target.hasAttribute("data-cover")) {
        target.remove();
      }
    },
    true,
  );
}

async function init() {
  const user = await requireAuth();
  setDbUser(user.id);

  applyInitialRoute();
  try {
    await restoreVolume($("#audio"));
  } catch {
  }

  player = new Player($("#audio"));
  player.subscribe(renderPlayer);
  bindEvents();

  try {
    await loadLocalData();
  } catch (error) {
    toast(`Локальная база недоступна: ${error.message}`, "error");
  }
  renderAll();
  await refreshQueue();
  initNetworkMonitor();
  await initServiceWorker();
  renderAll();

  if (!opfsSupported()) {
    toast("OPFS не поддерживается: офлайн-загрузки недоступны", "error");
  }

  const reachable = await probeServer();
  if (reachable) {
    await manualSync(false);
    await refreshQueue();
  } else {
    toast("Сервер недоступен — включён офлайн-режим", "error");
  }
  await updateStorageUI();
  renderAll();
  setInterval(() => {
    if (document.visibilityState === "visible" && !syncState.running) {
      updateStorageUI();
    }
  }, 60_000);
}

init().catch((error) => {
  console.error(error);
  toast(`ASH не смог запуститься: ${error.message}`, "error");
});
