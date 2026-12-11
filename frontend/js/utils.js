
export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export function plural(count, one, few, many) {
  const abs = Math.abs(Number(count) || 0);
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (mod100 > 10 && mod100 < 20) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** power;
  return `${value >= 10 || power === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[power]}`;
}

export function api(path) {
  return new URL(`api/${path.replace(/^\/+/, "")}`, document.baseURI).toString();
}

export function trackStreamUrl(trackId) {
  return api(`tracks/${encodeURIComponent(trackId)}/stream`);
}

export function albumCoverUrl(albumId) {
  return api(`albums/${encodeURIComponent(albumId)}/cover`);
}

export function trackCoverUrl(trackId) {
  return api(`tracks/${encodeURIComponent(trackId)}/cover`);
}

export function debounce(fn, wait = 200) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export async function fetchJson(path, options = {}) {
  const response = await fetch(api(path), {
    cache: "no-store",
    headers: { Accept: "application/json" },
    ...options,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

export function timeAgo(date) {
  if (!date) return "—";
  const diff = Math.max(0, Date.now() - new Date(date).getTime());
  if (diff < 15_000) return "только что";
  if (diff < 60_000) return `${Math.floor(diff / 1000)} с назад`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} мин назад`;
  return new Date(date).toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
}

export function confirmAction(message) {
  return window.confirm(message);
}
