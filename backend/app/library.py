from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import mutagen
from mutagen.flac import FLAC, Picture
from mutagen.mp4 import MP4

log = logging.getLogger("ash.library")

AUDIO_EXTS = {
    ".mp3",
    ".flac",
    ".opus",
    ".ogg",
    ".m4a",
    ".m4b",
    ".aac",
    ".wav",
    ".webm",
}
MIME_BY_EXT = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".opus": "audio/ogg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".m4b": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".webm": "audio/webm",
}
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
IMAGE_STEMS = ("cover", "folder", "front", "album", "albumart")
CHUNK = 1024 * 256


def short_id(value: str, length: int = 16) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def sniff_image_mime(data: bytes) -> str:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


def _first(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        value = value[0] if value else None
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _to_int(value: Any) -> int | None:
    text = _first(value)
    if not text:
        return None
    for part in text.replace("/", " ").split():
        if part.isdigit():
            return int(part)
    return None


@dataclass
class Track:
    id: str
    title: str
    artist: str
    album: str
    album_id: str
    albumartist: str
    genre: str
    year: int | None
    track_no: int | None
    disc_no: int | None
    duration: float
    format: str
    size: int
    mtime: float
    sha256: str | None = None
    rel_path: str = ""

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("rel_path", None)
        data["mime"] = MIME_BY_EXT.get(Path(self.rel_path).suffix.lower(), "application/octet-stream")
        return data


class Library:

    def __init__(self, music_dir: Path, data_dir: Path) -> None:
        self.music_dir = music_dir
        self.data_dir = data_dir
        self.covers_dir = data_dir / "covers"
        self.hashes_path = data_dir / "hashes.json"
        self._scan_lock = threading.RLock()
        self._hash_lock = threading.Lock()
        self.tracks: dict[str, Track] = {}
        self.albums: dict[str, dict[str, Any]] = {}
        self.version = 0
        self.scanned_at: str | None = None
        self.scan_error: str | None = None
        self._scan_signature: tuple | None = None
        self._hash_cache: dict[str, dict[str, Any]] = self._load_hashes()
        self._cover_cache_hits: dict[str, bool] = {}

    def scan(self) -> None:
        with self._scan_lock:
            started = time.time()
            tracks: dict[str, Track] = {}
            errors = 0
            scan_error: str | None = None
            try:
                self.music_dir.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                scan_error = f"Нет доступа к папке музыки {self.music_dir}: {exc}"
                log.warning(scan_error)
            for cache_dir in (self.data_dir, self.covers_dir):
                try:
                    cache_dir.mkdir(parents=True, exist_ok=True)
                except OSError as exc:
                    log.warning(
                        "Нет доступа к кэшу %s: %s — работаю без кэша", cache_dir, exc
                    )
            if scan_error is None and not self.music_dir.is_dir():
                scan_error = f"Музыкальная папка не найдена: {self.music_dir}"
                log.warning(scan_error)
            if scan_error is None:
                for path in sorted(self.music_dir.rglob("*")):
                    if not path.is_file() or path.suffix.lower() not in AUDIO_EXTS:
                        continue
                    try:
                        track = self._read_track(path)
                    except Exception as exc:
                        errors += 1
                        log.warning("Пропущен %s: %s", path, exc)
                        continue
                    tracks[track.id] = track
            self.tracks = tracks
            self.albums = self._aggregate_albums(tracks)
            self.version = int(time.time() * 1000)
            self.scanned_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self.scan_error = scan_error
            self._scan_signature = self._signature()
            log.info(
                "Скан завершён: %s треков, %s альбомов, ошибок %s, %.2f с",
                len(self.tracks),
                len(self.albums),
                errors,
                time.time() - started,
            )

    def _signature(self) -> tuple:
        if not self.music_dir.is_dir():
            return ()
        items: list[tuple] = []
        stack = [self.music_dir]
        while stack:
            directory = stack.pop()
            try:
                items.append((directory.as_posix(), "dir", directory.stat().st_mtime_ns))
                with os.scandir(directory) as entries:
                    for entry in entries:
                        try:
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                            elif entry.is_file() and Path(entry.name).suffix.lower() in AUDIO_EXTS:
                                stat = entry.stat()
                                items.append((entry.path, stat.st_mtime_ns, stat.st_size))
                        except OSError:
                            continue
            except OSError:
                continue
        return tuple(sorted(items))

    def ensure_scanned(self) -> None:
        if self._scan_signature is None:
            self.scan()

    def refresh_if_stale(self) -> bool:
        signature = self._signature()
        if signature == self._scan_signature:
            return False
        log.info("Папка музыки изменилась — пересканирую библиотеку")
        self.scan()
        return True

    def _read_track(self, path: Path) -> Track:
        rel_path = path.relative_to(self.music_dir).as_posix()
        stat = path.stat()
        tags: Any = None
        duration = 0.0
        try:
            audio = mutagen.File(path, easy=True)
            if audio is not None:
                tags = audio.tags
                duration = float(getattr(audio.info, "length", 0.0) or 0.0)
        except Exception:
            tags = None

        title = _first(tags.get("title")) if tags else None
        artist = _first(tags.get("artist")) if tags else None
        album = _first(tags.get("album")) if tags else None
        albumartist = _first(tags.get("albumartist")) if tags else None
        genre = _first(tags.get("genre")) if tags else None
        year = _to_int(tags.get("date") or tags.get("year")) if tags else None
        track_no = _to_int(tags.get("tracknumber")) if tags else None
        disc_no = _to_int(tags.get("discnumber")) if tags else None

        if not title:
            raw = self._raw_tags(path)
            if raw:
                title = title or raw.get("title")
                artist = artist or raw.get("artist")
                album = album or raw.get("album")
                albumartist = albumartist or raw.get("albumartist")
                genre = genre or raw.get("genre")
                year = year or raw.get("year")
                track_no = track_no or raw.get("track_no")
                disc_no = disc_no or raw.get("disc_no")

        title = title or path.stem
        artist = artist or albumartist or "Неизвестный исполнитель"
        album = album or path.parent.name or "Без альбома"
        albumartist = albumartist or artist
        album_key = f"{albumartist.lower()}\u0000{album.lower()}"

        return Track(
            id=short_id(rel_path),
            title=title,
            artist=artist,
            album=album,
            album_id=short_id(album_key),
            albumartist=albumartist,
            genre=genre or "",
            year=year,
            track_no=track_no,
            disc_no=disc_no,
            duration=round(duration, 2),
            format=path.suffix.lstrip(".").upper(),
            size=stat.st_size,
            mtime=stat.st_mtime,
            sha256=self._known_hash(rel_path, stat.st_mtime, stat.st_size),
            rel_path=rel_path,
        )

    @staticmethod
    def _raw_tags(path: Path) -> dict[str, Any] | None:
        try:
            audio = mutagen.File(path)
        except Exception:
            return None
        tags = getattr(audio, "tags", None)
        if tags is None:
            return None

        def pick(*keys: str) -> str | None:
            for key in keys:
                try:
                    value = tags.get(key)
                except Exception:
                    continue
                if value is None:
                    continue
                if hasattr(value, "text"):
                    value = value.text
                text = _first(value)
                if text:
                    return text
            return None

        return {
            "title": pick("TIT2", "title", "\xa9nam"),
            "artist": pick("TPE1", "artist", "\xa9ART"),
            "albumartist": pick("TPE2", "albumartist", "aART"),
            "album": pick("TALB", "album", "\xa9alb"),
            "genre": pick("TCON", "genre", "\xa9gen"),
            "year": _to_int(pick("TDRC", "date", "year", "\xa9day")),
            "track_no": _to_int(pick("TRCK", "tracknumber", "trkn")),
            "disc_no": _to_int(pick("TPOS", "discnumber", "disk")),
        }

    def _aggregate_albums(self, tracks: dict[str, Track]) -> dict[str, dict[str, Any]]:
        albums: dict[str, dict[str, Any]] = {}
        for track in tracks.values():
            album = albums.setdefault(
                track.album_id,
                {
                    "id": track.album_id,
                    "title": track.album,
                    "artist": track.albumartist,
                    "year": track.year,
                    "genre": track.genre,
                    "track_count": 0,
                    "duration": 0.0,
                    "track_ids": [],
                },
            )
            album["track_count"] += 1
            album["duration"] = round(album["duration"] + track.duration, 2)
            album["track_ids"].append(track.id)
            album["year"] = album["year"] or track.year
            album["genre"] = album["genre"] or track.genre
        for album in albums.values():
            album["track_ids"].sort(
                key=lambda tid: (
                    self.tracks[tid].disc_no or 0,
                    self.tracks[tid].track_no or 0,
                    self.tracks[tid].title.lower(),
                )
            )
        return albums

    def path_for(self, track: Track) -> Path:
        return (self.music_dir / track.rel_path).resolve()

    def get_track(self, track_id: str) -> Track | None:
        return self.tracks.get(track_id)

    def library_payload(self) -> dict[str, Any]:
        return {
            "name": "ASH",
            "full_name": "Auralis Self Hosted",
            "version": self.version,
            "scanned_at": self.scanned_at,
            "scan_error": self.scan_error,
            "tracks": [track.to_dict() for track in self.tracks.values()],
            "albums": sorted(self.albums.values(), key=lambda a: (a["artist"].lower(), a["title"].lower())),
        }

    def sync_manifest(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "scanned_at": self.scanned_at,
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "tracks": [
                {
                    "id": track.id,
                    "size": track.size,
                    "mtime": track.mtime,
                    "sha256": track.sha256,
                }
                for track in self.tracks.values()
            ],
        }

    def _load_hashes(self) -> dict[str, dict[str, Any]]:
        try:
            raw = json.loads(self.hashes_path.read_text("utf-8"))
            return raw if isinstance(raw, dict) else {}
        except (OSError, ValueError):
            return {}

    def _known_hash(self, rel_path: str, mtime: float, size: int) -> str | None:
        entry = self._hash_cache.get(rel_path)
        if entry and entry.get("mtime") == mtime and entry.get("size") == size:
            return entry.get("sha256")
        return None

    def _save_hashes(self) -> None:
        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = self.hashes_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self._hash_cache, ensure_ascii=False), "utf-8")
            tmp.replace(self.hashes_path)
        except OSError as exc:
            log.warning("Не удалось сохранить кэш хэшей: %s", exc)

    def ensure_hash(self, track: Track) -> str:
        if track.sha256:
            return track.sha256
        path = self.path_for(track)
        with self._hash_lock:
            if track.sha256:
                return track.sha256
            entry = self._hash_cache.get(track.rel_path)
            if entry and entry.get("mtime") == track.mtime and entry.get("size") == track.size:
                digest = entry["sha256"]
            else:
                hasher = hashlib.sha256()
                with path.open("rb") as handle:
                    while chunk := handle.read(CHUNK):
                        hasher.update(chunk)
                digest = hasher.hexdigest()
                self._hash_cache[track.rel_path] = {
                    "mtime": track.mtime,
                    "size": track.size,
                    "sha256": digest,
                }
                self._save_hashes()
            track.sha256 = digest
            return digest

    def cover_for_album(self, album_id: str) -> tuple[bytes, str] | None:
        album = self.albums.get(album_id)
        if not album:
            return None
        cached = self._cached_cover(album_id)
        if cached:
            return cached

        for track_id in album["track_ids"][:5]:
            track = self.tracks.get(track_id)
            if not track:
                continue
            path = self.path_for(track)
            art = self._embedded_cover(path)
            if art:
                return self._store_cover(album_id, art)
            folder_art = self._folder_cover(path.parent)
            if folder_art:
                return self._store_cover(album_id, folder_art)
        return None

    def _cached_cover(self, album_id: str) -> tuple[bytes, str] | None:
        for ext in IMAGE_EXTS:
            candidate = self.covers_dir / f"{album_id}{ext}"
            if candidate.is_file():
                try:
                    return candidate.read_bytes(), sniff_image_mime(candidate.read_bytes())
                except OSError:
                    return None
        return None

    def _store_cover(self, album_id: str, art: tuple[bytes, str]) -> tuple[bytes, str]:
        data, mime = art
        ext = {"image/png": ".png", "image/webp": ".webp"}.get(mime, ".jpg")
        try:
            self.covers_dir.mkdir(parents=True, exist_ok=True)
            (self.covers_dir / f"{album_id}{ext}").write_bytes(data)
        except OSError as exc:
            log.warning("Не удалось сохранить обложку: %s", exc)
        return data, mime

    def _embedded_cover(self, path: Path) -> tuple[bytes, str] | None:
        if self._cover_cache_hits.get(str(path)) is False:
            return None
        try:
            audio = mutagen.File(path)
        except Exception:
            return None
        if audio is None:
            return None
        try:
            if isinstance(audio, FLAC) and audio.pictures:
                picture = audio.pictures[0]
                return picture.data, picture.mime or sniff_image_mime(picture.data)
            tags = audio.tags
            if isinstance(audio, MP4) and tags is not None:
                covers = tags.get("covr") or []
                if covers:
                    data = bytes(covers[0])
                    mime = "image/png" if bytes(covers[0])[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
                    return data, mime
            if tags is not None and hasattr(tags, "getall"):
                frames = tags.getall("APIC")
                if frames:
                    return frames[0].data, frames[0].mime or sniff_image_mime(frames[0].data)
            if tags is not None:
                block = tags.get("metadata_block_picture")
                if block:
                    picture = Picture(base64.b64decode(block[0]))
                    return picture.data, picture.mime or sniff_image_mime(picture.data)
        except Exception as exc:
            log.debug("Обложка %s: %s", path, exc)
        self._cover_cache_hits[str(path)] = False
        return None

    @staticmethod
    def _folder_cover(directory: Path) -> tuple[bytes, str] | None:
        for folder in (directory, directory.parent):
            if not folder:
                continue
            for stem in IMAGE_STEMS:
                for ext in IMAGE_EXTS:
                    candidate = folder / f"{stem}{ext}"
                    if candidate.is_file():
                        try:
                            data = candidate.read_bytes()
                            return data, sniff_image_mime(data)
                        except OSError:
                            continue
        return None
