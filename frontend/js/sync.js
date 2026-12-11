
import {
  STORES,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
  replaceTracks,
  settingSet,
  updateTrackFields,
} from "./db.js";
import { deleteMedia, hasMedia, saveMedia } from "./storage.js";
import { api, fetchJson } from "./utils.js";

const LOCK_NAME = "ash-sync";
const MAX_ATTEMPTS = 3;

const connectionApi =
  navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;

export const network = {
  browserOnline: navigator.onLine,
  serverReachable: null,
  checking: false,
  health: null,
  lastCheck: null,
  lastError: null,
  connection: {
    supported: Boolean(connectionApi),
    type: null,
    effectiveType: null,
    downlink: null,
    rtt: null,
    saveData: false,
  },
};

export const syncState = {
  running: false,
  reason: null,
  error: null,
  lastSyncAt: null,
  lastResult: null,
};

export const downloadProgress = new Map();

let syncPromise = null;
let lastProgressEmit = 0;

export function isBackgroundSyncSupported() {
  return "serviceWorker" in navigator && "SyncManager" in window;
}

export async function registerBackgroundSync() {
  if (!isBackgroundSyncSupported()) return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    await registration.sync.register("ash-sync");
    return true;
  } catch {
    return false;
  }
}

function readConnection() {
  const info = network.connection;
  if (!connectionApi) {
    info.supported = false;
    return;
  }
  info.supported = true;
  info.type = connectionApi.type || null;
  info.effectiveType = connectionApi.effectiveType || null;
  info.downlink = Number.isFinite(connectionApi.downlink) ? connectionApi.downlink : null;
  info.rtt = Number.isFinite(connectionApi.rtt) ? connectionApi.rtt : null;
  info.saveData = Boolean(connectionApi.saveData);
}

export function emitNetwork() {
  window.dispatchEvent(new CustomEvent("ash:network", { detail: snapshotNetwork() }));
}

export function snapshotNetwork() {
  return {
    ...network,
    connection: { ...network.connection },
  };
}

export function emitSync() {
  window.dispatchEvent(
    new CustomEvent("ash:sync", {
      detail: {
        ...syncState,
        progress: Object.fromEntries(downloadProgress),
        queueCount: null,
      },
    }),
  );
}

function emitProgress() {
  const now = Date.now();
  if (now - lastProgressEmit > 120) {
    lastProgressEmit = now;
    emitSync();
  }
}

export async function probeServer({ timeout = 4000 } = {}) {
  network.checking = true;
  readConnection();
  emitNetwork();
  network.browserOnline = navigator.onLine;

  if (!navigator.onLine) {
    network.checking = false;
    network.serverReachable = false;
    network.health = null;
    network.lastCheck = new Date().toISOString();
    network.lastError = "Браузер сообщает об отсутствии сети";
    emitNetwork();
    return false;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(api("health"), {
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    network.health = body;
    network.serverReachable = body && body.status === "ok";
    network.lastError = null;
    return network.serverReachable;
  } catch (error) {
    network.health = null;
    network.serverReachable = false;
    network.lastError =
      error.name === "AbortError" ? "Сервер не ответил вовремя" : "Сервер недоступен";
    return false;
  } finally {
    clearTimeout(timer);
    network.checking = false;
    network.lastCheck = new Date().toISOString();
    emitNetwork();
  }
}

export async function loadCachedTracks() {
  return dbGetAll(STORES.tracks);
}

export async function syncLibrary() {
  if (!navigator.onLine) return { ok: false, reason: "offline" };
  const payload = await fetchJson("library");
  const incoming = Array.isArray(payload.tracks) ? payload.tracks : [];

  if (payload.scan_error && !incoming.length) {
    return { ok: false, reason: "scan-error", error: payload.scan_error };
  }

  const previous = await dbGetAll(STORES.tracks);
  const local = new Map(previous.map((track) => [track.id, track]));
  const merged = incoming.map((track) => {
    const old = local.get(track.id);
    if (!old || !old.offline) return track;
    return {
      ...track,
      offline: true,
      offlineSha: old.offlineSha || null,
      offlineSize: old.offlineSize || 0,
      downloadedAt: old.downloadedAt || null,
      mime: track.mime || old.mime,
    };
  });

  const removed = await replaceTracks(merged);
  for (const trackId of removed) {
    const offline = local.get(trackId)?.offline;
    if (offline && !payload.scan_error) await deleteMedia(trackId);
    await removeQueueForTrack(trackId);
  }

  await settingSet("library_version", payload.version ?? null);
  await settingSet("library_scanned_at", payload.scanned_at ?? null);
  await settingSet("library_sync_at", new Date().toISOString());

  window.dispatchEvent(
    new CustomEvent("ash:library", {
      detail: {
        tracks: merged,
        removed,
        version: payload.version ?? null,
        scannedAt: payload.scanned_at ?? null,
        scanError: payload.scan_error ?? null,
      },
    }),
  );
  return { ok: true, tracks: merged.length, removed };
}

export async function queueList() {
  const items = await dbGetAll(STORES.queue);
  return items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function queueCount() {
  return (await dbGetAll(STORES.queue)).length;
}

async function removeQueueForTrack(trackId) {
  const items = await dbGetAll(STORES.queue);
  const matches = items.filter((item) => item.trackId === trackId);
  for (const item of matches) await dbDelete(STORES.queue, item.id);
  if (matches.length) emitSync();
}

export async function enqueueDownload(track) {
  const items = await queueList();
  const existing = items.find((item) => item.trackId === track.id);
  if (existing) {
    if (existing.status !== "failed") return false;
    await dbPut(STORES.queue, { ...existing, status: "pending", attempts: 0, error: null });
    emitSync();
    return true;
  }
  await dbPut(STORES.queue, {
    op: "download",
    trackId: track.id,
    title: track.title,
    artist: track.artist,
    status: "pending",
    attempts: 0,
    error: null,
    createdAt: Date.now(),
  });
  emitSync();
  return true;
}

export async function retryFailedQueue() {
  const items = await queueList();
  for (const item of items) {
    if (item.status === "failed") {
      await dbPut(STORES.queue, { ...item, status: "pending", attempts: 0, error: null });
    }
  }
  emitSync();
}

export async function removeTrackDownload(trackId) {
  await removeQueueForTrack(trackId);
  await deleteMedia(trackId);
  const updated = await updateTrackFields(trackId, {
    offline: false,
    offlineSha: null,
    offlineSize: 0,
    downloadedAt: null,
  });
  downloadProgress.delete(trackId);
  emitSync();
  window.dispatchEvent(new CustomEvent("ash:track", { detail: { trackId, track: updated } }));
  return true;
}

export async function clearAllOffline() {
  const tracks = await dbGetAll(STORES.tracks);
  const offlineTracks = tracks.filter((track) => track.offline);
  await Promise.allSettled(offlineTracks.map((track) => deleteMedia(track.id)));
  for (const track of offlineTracks) {
    await updateTrackFields(track.id, {
      offline: false,
      offlineSha: null,
      offlineSize: 0,
      downloadedAt: null,
    });
  }
  const items = await dbGetAll(STORES.queue);
  for (const item of items) await dbDelete(STORES.queue, item.id);
  downloadProgress.clear();
  emitSync();
  window.dispatchEvent(new CustomEvent("ash:track", { detail: {} }));
  return offlineTracks.length;
}

export async function requestDownload(track) {
  await enqueueDownload(track);
  registerBackgroundSync();
  const result = await runSync({ reason: "download", library: false });
  if (!result.ok && result.reason === "offline") {
    throw new Error("Нет сети — трек останется в очереди до подключения");
  }
  if (!result.ok && result.reason === "unreachable") {
    throw new Error("Сервер недоступен — трек останется в очереди");
  }
  return result;
}

export async function retryDownloads() {
  await retryFailedQueue();
  return runSync({ reason: "retry", library: false });
}

export async function runSync({ reason = "manual", library = true } = {}) {
  if (syncPromise) return syncPromise;
  if (!navigator.onLine) {
    syncState.error = "Нет сети";
    emitSync();
    return { ok: false, reason: "offline" };
  }
  if (!navigator.locks || !navigator.locks.request) {
    return startSync({ reason, library });
  }

  let result = { ok: false, reason: "locked" };
  await navigator.locks.request(
    LOCK_NAME,
    { ifAvailable: true, mode: "exclusive" },
    async (lock) => {
      if (!lock) {
        syncState.error = "Синхронизация уже выполняется в другой вкладке";
        emitSync();
        return;
      }
      result = await startSync({ reason, library });
    },
  );
  return result;
}

async function startSync({ reason, library }) {
  syncState.running = true;
  syncState.reason = reason;
  syncState.error = null;
  emitSync();

  syncPromise = (async () => {
    try {
      const reachable = await probeServer();
      if (!reachable) {
        syncState.error = "Сервер недоступен";
        return { ok: false, reason: "unreachable" };
      }
      let libraryResult = null;
      if (library) libraryResult = await syncLibrary();

      const downloaded = await processQueue();
      syncState.lastSyncAt = new Date().toISOString();
      syncState.lastResult = { downloaded, library: libraryResult };
      return { ok: true, downloaded, library: libraryResult };
    } catch (error) {
      syncState.error = error.message || "Ошибка синхронизации";
      return { ok: false, reason: "error", error };
    } finally {
      syncState.running = false;
      syncPromise = null;
      emitSync();
    }
  })();

  return syncPromise;
}

async function processQueue() {
  const items = await queueList();
  let downloaded = 0;
  for (const item of items) {
    if (!navigator.onLine) break;
    if (item.op !== "download" || item.status === "failed" || item.status === "active") continue;
    const ok = await processDownload(item);
    if (ok) downloaded += 1;
  }
  return downloaded;
}

async function processDownload(item) {
  const track = await dbGet(STORES.tracks, item.trackId);
  if (!track) {
    await dbDelete(STORES.queue, item.id);
    emitSync();
    return false;
  }

  await dbPut(STORES.queue, { ...item, status: "active", error: null });
  emitSync();

  const info = { loaded: 0, total: 0, ratio: 0, status: "loading" };
  downloadProgress.set(item.trackId, info);
  emitSync();

  try {
    const meta = await fetchJson(`tracks/${encodeURIComponent(item.trackId)}`);
    const expected = String(meta.sha256 || "").toLowerCase();
    if (!expected) throw new Error("Сервер не вернул SHA-256 трека");

    const response = await fetch(api(`tracks/${item.trackId}/download`), { cache: "no-store" });
    if (!response.ok) throw new Error(`Сервер вернул HTTP ${response.status}`);

    const declared = Number(response.headers.get("content-length")) || Number(meta.size) || 0;
    info.total = declared;
    const blob = await readWithProgress(response, info, item.trackId);

    info.status = "checking";
    emitSync();
    const actual = await sha256Blob(blob);
    if (actual !== expected) {
      throw new Error("SHA-256 не совпал: файл повреждён при передаче");
    }
    if (declared > 0 && blob.size !== declared) {
      throw new Error(`Неверный размер: ${blob.size} из ${declared} байт`);
    }

    info.status = "saving";
    emitSync();
    await saveMedia(item.trackId, blob, (loaded, total) => {
      info.loaded = loaded;
      info.total = total;
      info.ratio = total > 0 ? loaded / total : 0;
      emitProgress();
    });

    const updated = await updateTrackFields(item.trackId, {
      offline: true,
      offlineSha: actual,
      offlineSize: blob.size,
      downloadedAt: new Date().toISOString(),
      mime: meta.mime || track.mime || "audio/mpeg",
    });

    await dbDelete(STORES.queue, item.id);
    downloadProgress.delete(item.trackId);
    window.dispatchEvent(
      new CustomEvent("ash:track", { detail: { trackId: item.trackId, track: updated } }),
    );
    emitSync();
    return true;
  } catch (error) {
    const attempts = (item.attempts || 0) + 1;
    const failed = attempts >= MAX_ATTEMPTS;
    const message = error.message || String(error);
    await dbPut(STORES.queue, {
      ...item,
      status: failed ? "failed" : "pending",
      attempts,
      error: message,
    });
    downloadProgress.set(item.trackId, {
      loaded: 0,
      total: item.total || 0,
      ratio: 0,
      status: failed ? "failed" : "queued",
      error: message,
    });
    emitSync();
    return false;
  }
}

async function readWithProgress(response, info, trackId) {
  if (!response.body) {
    const blob = await response.blob();
    info.loaded = blob.size;
    info.total = blob.size;
    info.ratio = 1;
    emitSync();
    return blob;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    info.loaded = received;
    info.ratio = info.total > 0 ? Math.min(received / info.total, 1) : 0;
    emitProgress();
  }
  const blob = new Blob(chunks, { type: "application/octet-stream" });
  info.loaded = blob.size;
  info.total = blob.size;
  info.ratio = 1;
  emitSync();
  return blob;
}

export async function sha256Blob(blob) {
  if (!crypto.subtle) {
    throw new Error("Web Crypto недоступен: нужен HTTPS или localhost");
  }
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function reconcileOfflineTracks() {
  const tracks = await dbGetAll(STORES.tracks);
  const offlineTracks = tracks.filter((track) => track.offline);
  for (const track of offlineTracks) {
    if (!(await hasMedia(track.id))) {
      await updateTrackFields(track.id, {
        offline: false,
        offlineSha: null,
        offlineSize: 0,
        downloadedAt: null,
      });
    }
  }
}

export function initNetworkMonitor() {
  network.browserOnline = navigator.onLine;
  readConnection();
  emitNetwork();

  window.addEventListener("online", async () => {
    network.browserOnline = true;
    emitNetwork();
    const reachable = await probeServer();
    if (reachable) runSync({ reason: "online" });
  });

  window.addEventListener("offline", () => {
    network.browserOnline = false;
    network.serverReachable = false;
    network.lastCheck = new Date().toISOString();
    network.lastError = "Браузер сообщает об отсутствии сети";
    emitNetwork();
    emitSync();
  });

  if (connectionApi && typeof connectionApi.addEventListener === "function") {
    connectionApi.addEventListener("change", () => {
      readConnection();
      emitNetwork();
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") probeServer();
  });

  setInterval(() => {
    if (document.visibilityState === "visible") probeServer();
  }, 90_000);
}
