
import { settingGet, settingSet } from "./db.js";
import { network } from "./sync.js";
import { hasMedia, readMedia } from "./storage.js";
import { albumCoverUrl, trackStreamUrl } from "./utils.js";

export class Player {
  constructor(audio) {
    this.audio = audio;
    this.queue = [];
    this.index = -1;
    this.current = null;
    this.source = null;
    this.loading = false;
    this.lastError = null;
    this.objectUrl = null;
    this.listeners = new Set();
    this.bindAudio();
    this.bindMediaSession();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot() {
    const audio = this.audio;
    return {
      track: this.current,
      queue: this.queue,
      index: this.index,
      playing: !audio.paused && !audio.ended && audio.readyState > 0,
      time: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
      volume: audio.volume,
      loading: this.loading,
      source: this.source,
      error: this.lastError,
    };
  }

  notify() {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  bindAudio() {
    const audio = this.audio;
    const notify = () => this.notify();
    audio.addEventListener("play", notify);
    audio.addEventListener("pause", notify);
    audio.addEventListener("timeupdate", notify);
    audio.addEventListener("durationchange", notify);
    audio.addEventListener("volumechange", notify);
    audio.addEventListener("waiting", () => {
      this.loading = true;
      this.notify();
    });
    audio.addEventListener("playing", () => {
      this.loading = false;
      this.lastError = null;
      this.notify();
    });
    audio.addEventListener("canplay", () => {
      this.loading = false;
      this.notify();
    });
    audio.addEventListener("ended", () => {
      if (this.index >= 0 && this.index < this.queue.length - 1) {
        this.playIndex(this.index + 1);
      } else {
        this.notify();
      }
    });
    audio.addEventListener("error", () => {
      this.loading = false;
      if (!audio.src) return;
      this.lastError = "Не удалось воспроизвести файл. Проверьте, доступен ли трек офлайн.";
      this.notify();
    });
  }

  bindMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const safe = (action, handler) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
      }
    };
    safe("play", () => this.resume());
    safe("pause", () => this.pause());
    safe("previoustrack", () => this.previous());
    safe("nexttrack", () => this.next());
    safe("seekbackward", (details) => this.seek(this.audio.currentTime - (details.seekOffset || 10)));
    safe("seekforward", (details) => this.seek(this.audio.currentTime + (details.seekOffset || 10)));
    safe("seekto", (details) => this.seek(details.seekTime || 0));
  }

  updateMediaSession(track) {
    if (!("mediaSession" in navigator) || !("MediaMetadata" in window)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: [
          { src: albumCoverUrl(track.album_id), sizes: "512x512", type: "image/jpeg" },
        ],
      });
    } catch {
    }
  }

  revokeObjectUrl() {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  async playQueue(tracks, startIndex = 0) {
    if (!tracks.length) return;
    this.queue = tracks.slice();
    await this.playIndex(Math.max(0, Math.min(startIndex, tracks.length - 1)));
  }

  async playIndex(index) {
    const track = this.queue[index];
    if (!track) return;
    this.index = index;
    this.current = track;
    this.lastError = null;
    this.source = null;
    await this.load(track);
  }

  async load(track) {
    this.loading = true;
    this.notify();
    this.revokeObjectUrl();
    this.audio.pause();

    try {
      let source;
      let src;
      if (track.offline && (await hasMedia(track.id))) {
        const blob = await readMedia(track.id, track.mime);
        src = URL.createObjectURL(blob);
        this.objectUrl = src;
        source = "offline";
      } else if (network.serverReachable && navigator.onLine) {
        src = trackStreamUrl(track.id);
        source = "server";
      } else {
        throw new Error("Трек недоступен офлайн — скачайте его, когда сервер на связи");
      }

      this.source = source;
      this.audio.src = src;
      this.audio.load();
      this.updateMediaSession(track);
      this.notify();

      try {
        await this.audio.play();
      } catch (error) {
        if (error.name === "NotAllowedError") {
          this.lastError = "Браузер заблокировал автозапуск — нажмите «Играть»";
        } else if (error.name !== "AbortError") {
          throw error;
        }
      }
    } catch (error) {
      this.loading = false;
      this.lastError = error.message || "Не удалось открыть трек";
      this.notify();
    }
  }

  async resume() {
    if (!this.current) return;
    if (this.audio.ended) this.audio.currentTime = 0;
    try {
      await this.audio.play();
    } catch (error) {
      this.lastError =
        error.name === "NotAllowedError"
          ? "Нажмите «Играть» ещё раз, чтобы разрешить воспроизведение"
          : error.message || "Не удалось запустить воспроизведение";
      this.notify();
    }
  }

  pause() {
    this.audio.pause();
  }

  async toggle() {
    if (this.audio.paused || this.audio.ended) return this.resume();
    this.pause();
    return undefined;
  }

  async next() {
    if (!this.queue.length) return;
    if (this.index < this.queue.length - 1) return this.playIndex(this.index + 1);
    this.audio.pause();
    this.audio.currentTime = 0;
    this.notify();
    return undefined;
  }

  async previous() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      return;
    }
    if (this.index > 0) return this.playIndex(this.index - 1);
    this.audio.currentTime = 0;
    return undefined;
  }

  seek(seconds) {
    if (!Number.isFinite(this.audio.duration)) return;
    const target = Math.min(Math.max(seconds, 0), this.audio.duration);
    this.audio.currentTime = target;
    this.notify();
  }

  setVolume(value) {
    const volume = Math.min(Math.max(Number(value) || 0, 0), 1);
    this.audio.volume = volume;
    settingSet("volume", volume).catch(() => {});
    this.notify();
  }

  updateTrack(track) {
    if (!track) return;
    let changed = false;
    this.queue = this.queue.map((item) => {
      if (item.id !== track.id) return item;
      changed = true;
      return { ...item, ...track };
    });
    if (this.current && this.current.id === track.id) {
      this.current = { ...this.current, ...track };
      changed = true;
    }
    if (changed) this.notify();
  }
}

export async function restoreVolume(audio) {
  const volume = await settingGet("volume", 0.85);
  audio.volume = Math.min(Math.max(Number(volume) || 0, 0), 1);
}
