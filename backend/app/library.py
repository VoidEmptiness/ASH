from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import shutil
import struct
import subprocess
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
    ".mp4",
    ".mkv",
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
    ".mp4": "video/mp4",
    ".mkv": "video/x-matroska",
}
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
IMAGE_STEMS = ("cover", "folder", "front", "album", "albumart")
MATROSKA_EXTS = {".webm", ".mkv"}
VIDEO_EXTS = {".webm", ".mkv", ".mp4"}
CHUNK = 1024 * 256

_EBML_SEGMENT = 0x18538067
_EBML_INFO = 0x1549A966
_EBML_TIMECODE_SCALE = 0x2AD7B1
_EBML_DURATION = 0x4489
_EBML_ATTACHMENTS = 0x1941A469
_EBML_ATTACHED_FILE = 0x61A7
_EBML_FILE_DATA = 0x465C
_EBML_FILE_MIME = 0x4660
_MAX_COVER_BYTES = 20 * 1024 * 1024


def _read_ebml_vint(handle, is_id: bool) -> tuple[int, bool]:
    first = handle.read(1)
    if not first:
        raise EOFError("конец файла")
    byte = first[0]
    length = 1
    mask = 0x80
    while not (byte & mask):
        mask >>= 1
        length += 1
        if length > 8:
            raise ValueError("некорректный EBML VINT")
    value = byte if is_id else byte & (mask - 1)
    extra = handle.read(length - 1)
    if len(extra) != length - 1:
        raise EOFError("конец файла")
    for part in extra:
        value = (value << 8) | part
    unknown = not is_id and value == (1 << (7 * length)) - 1
    return value, unknown


def _iter_ebml_elements(handle, end: int):
    while handle.tell() < end:
        try:
            element_id, _ = _read_ebml_vint(handle, True)
            size, unknown = _read_ebml_vint(handle, False)
        except (EOFError, ValueError):
            return
        start = handle.tell()
        stop = end if unknown else min(start + size, end)
        yield element_id, start, stop
        handle.seek(stop)


def _parse_matroska_info(handle, start: int, stop: int) -> float:
    scale = 1_000_000
    units: float | None = None
    for element_id, data_start, data_stop in _iter_ebml_elements(handle, stop):
        handle.seek(data_start)
        raw = handle.read(data_stop - data_start)
        if element_id == _EBML_TIMECODE_SCALE and raw:
            scale = int.from_bytes(raw, "big")
        elif element_id == _EBML_DURATION and len(raw) in (4, 8):
            units = struct.unpack(">f" if len(raw) == 4 else ">d", raw)[0]
    if not units:
        return 0.0
    return units * scale / 1_000_000_000


def _parse_matroska_attachment(handle, start: int, stop: int) -> tuple[bytes, str] | None:
    data: bytes | None = None
    mime: str | None = None
    for element_id, data_start, data_stop in _iter_ebml_elements(handle, stop):
        handle.seek(data_start)
        if element_id == _EBML_FILE_MIME:
            mime = handle.read(data_stop - data_start).decode("ascii", "replace")
        elif element_id == _EBML_FILE_DATA:
            if data_stop - data_start > _MAX_COVER_BYTES:
                return None
            data = handle.read(data_stop - data_start)
    if data and (mime or "").startswith("image/"):
        return data, mime or sniff_image_mime(data)
    return None


def _read_matroska(path: Path, size: int) -> tuple[float, tuple[bytes, str] | None]:
    """Длительность и вложенная обложка для WebM/MKV без внешних зависимостей."""
    duration = 0.0
    cover: tuple[bytes, str] | None = None
    with path.open("rb") as handle:
        for element_id, _start, stop in _iter_ebml_elements(handle, size):
            if element_id != _EBML_SEGMENT:
                continue
            for child_id, child_start, child_stop in _iter_ebml_elements(handle, stop):
                if child_id == _EBML_INFO:
                    duration = _parse_matroska_info(handle, child_start, child_stop)
                elif child_id == _EBML_ATTACHMENTS and cover is None:
                    for file_id, file_start, file_stop in _iter_ebml_elements(handle, child_stop):
                        if file_id != _EBML_ATTACHED_FILE:
                            continue
                        cover = _parse_matroska_attachment(handle, file_start, file_stop)
                        if cover:
                            break
            break
    return duration, cover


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

    def __init__(
        self, music_dir: Path, user_dir: Path, legacy_dir: Path | None = None
    ) -> None:
        self.music_dir = music_dir
        self.user_dir = user_dir
        self.covers_dir = user_dir / "covers"
        self.hashes_path = user_dir / "hashes.json"
        if legacy_dir is not None:
            self._migrate_legacy_cache(legacy_dir)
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
        self._matroska_cache: dict[str, tuple[int, int, float, tuple[bytes, str] | None]] = {}
        self._video_cover_misses: set[str] = set()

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
            for cache_dir in (self.user_dir, self.covers_dir):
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

        if duration <= 0 and path.suffix.lower() in MATROSKA_EXTS:
            duration = self._matroska_meta(path)[0]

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

    def _migrate_legacy_cache(self, legacy_dir: Path) -> None:
        """Переносит обложки и кэш хэшей из старого /data/users/{id}."""
        legacy_hashes = legacy_dir / "hashes.json"
        if legacy_hashes.is_file() and not self.hashes_path.exists():
            try:
                self.user_dir.mkdir(parents=True, exist_ok=True)
                shutil.move(str(legacy_hashes), str(self.hashes_path))
                log.info("Кэш хэшей перенесён в %s", self.hashes_path)
            except OSError as exc:
                log.warning("Не удалось перенести кэш хэшей из %s: %s", legacy_dir, exc)

        legacy_covers = legacy_dir / "covers"
        if not legacy_covers.is_dir():
            return
        moved = 0
        try:
            self.covers_dir.mkdir(parents=True, exist_ok=True)
            for item in legacy_covers.iterdir():
                target = self.covers_dir / item.name
                if item.is_file() and not target.exists():
                    shutil.move(str(item), str(target))
                    moved += 1
            if not any(legacy_covers.iterdir()):
                legacy_covers.rmdir()
        except OSError as exc:
            log.warning("Не удалось перенести обложки из %s: %s", legacy_covers, exc)
            return
        if moved:
            log.info("Перенесено обложек в %s: %s", self.covers_dir, moved)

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
            self.user_dir.mkdir(parents=True, exist_ok=True)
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
            video_art = self._video_cover(album_id, track)
            if video_art:
                return self._store_cover(album_id, video_art)
        return None

    def cover_for_track(self, track: Track) -> tuple[bytes, str] | None:
        """Обложка конкретного трека, а не всего альбома."""
        cached = self._cached_cover(track.id)
        if cached:
            return cached

        path = self.path_for(track)
        art = self._embedded_cover(path)
        if art:
            return self._store_cover(track.id, art)
        folder_art = self._folder_cover(path.parent)
        if folder_art:
            return self._store_cover(track.id, folder_art)
        video_art = self._video_cover(track.id, track)
        if video_art:
            return self._store_cover(track.id, video_art)
        return None

    def _matroska_meta(self, path: Path) -> tuple[float, tuple[bytes, str] | None]:
        try:
            stat = path.stat()
        except OSError:
            return 0.0, None
        key = str(path)
        cached = self._matroska_cache.get(key)
        if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
            return cached[2], cached[3]
        try:
            duration, cover = _read_matroska(path, stat.st_size)
        except Exception as exc:
            log.debug("Matroska %s: %s", path, exc)
            duration, cover = 0.0, None
        self._matroska_cache[key] = (stat.st_mtime_ns, stat.st_size, duration, cover)
        return duration, cover

    def _video_cover(self, scope: str, track: Track) -> tuple[bytes, str] | None:
        """Кадр-обложка из видеофайла, если встроенной обложки нет (нужен ffmpeg)."""
        path = self.path_for(track)
        if path.suffix.lower() not in VIDEO_EXTS or not shutil.which("ffmpeg"):
            return None
        miss_key = f"{scope}:{track.id}:{track.mtime}"
        if miss_key in self._video_cover_misses:
            return None
        seek = 5.0 if track.duration < 20 else min(track.duration * 0.2, 60.0)
        command = [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            f"{seek:.1f}",
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-vf",
            "scale=640:-2",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]
        try:
            result = subprocess.run(command, capture_output=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("Не удалось извлечь кадр из %s: %s", path, exc)
            self._video_cover_misses.add(miss_key)
            return None
        data = result.stdout
        if not data.startswith(b"\xff\xd8\xff"):
            self._video_cover_misses.add(miss_key)
            return None
        return data, "image/jpeg"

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
        if path.suffix.lower() in MATROSKA_EXTS:
            cover = self._matroska_meta(path)[1]
            if cover:
                return cover
            self._cover_cache_hits[str(path)] = False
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
