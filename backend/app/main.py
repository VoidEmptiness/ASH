from __future__ import annotations

import logging
import mimetypes
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Iterator
from urllib.parse import quote

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import config
from .library import MIME_BY_EXT, Library

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
)
log = logging.getLogger("ash")

library = Library(config.MUSIC_DIR, config.DATA_DIR)

STARTED_AT = time.time()


@asynccontextmanager
async def lifespan(_: FastAPI):
    await run_in_threadpool(library.scan)
    log.info("ASH %s готов: %s треков", config.VERSION, len(library.tracks))
    yield


app = FastAPI(
    title="ASH — Auralis Self Hosted",
    version=config.VERSION,
    lifespan=lifespan,
    docs_url="/api/docs",
    redoc_url=None,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-ASH-SHA256", "ETag", "Content-Range", "Accept-Ranges"],
)


def _track_or_404(track_id: str):
    track = library.get_track(track_id)
    if not track:
        raise HTTPException(status_code=404, detail="Трек не найден")
    return track


def _file_chunks(path: Path, start: int, end: int) -> Iterator[bytes]:
    remaining = end - start + 1
    with path.open("rb") as handle:
        handle.seek(start)
        while remaining > 0:
            chunk = handle.read(min(1024 * 256, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Возвращает (start, end) включительно. None — отдавать файл целиком."""
    if not header or not header.lower().startswith("bytes="):
        return None
    spec = header[6:].split(",")[0].strip()
    if not spec:
        return None
    start_text, _, end_text = spec.partition("-")
    try:
        if start_text == "":
            length = int(end_text)
            if length <= 0:
                return None
            return max(size - length, 0), size - 1
        start = int(start_text)
        end = int(end_text) if end_text else size - 1
    except ValueError:
        return None
    if start < 0 or start >= size or end < start:
        return None
    return start, min(end, size - 1)


def _audio_response(request: Request, path: Path, media_type: str) -> Response:
    size = path.stat().st_size
    range_header = request.headers.get("range")
    range_pair = _parse_range(range_header, size)
    if range_header and range_pair is None:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{size}", "Accept-Ranges": "bytes"},
        )
    if range_pair is None:
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Length": str(size),
            "Cache-Control": "public, max-age=31536000, immutable",
        }
        return StreamingResponse(
            _file_chunks(path, 0, size - 1),
            media_type=media_type,
            headers=headers,
        )
    start, end = range_pair
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Range": f"bytes {start}-{end}/{size}",
        "Content-Length": str(end - start + 1),
        "Cache-Control": "public, max-age=31536000, immutable",
    }
    return StreamingResponse(
        _file_chunks(path, start, end),
        status_code=206,
        media_type=media_type,
        headers=headers,
    )


@app.get("/api/health")
async def health() -> dict:
    return {
        "status": "ok",
        "name": "ASH",
        "full_name": "Auralis Self Hosted",
        "version": config.VERSION,
        "server_time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "uptime_seconds": round(time.time() - STARTED_AT, 1),
        "tracks": len(library.tracks),
        "albums": len(library.albums),
        "library_version": library.version,
    }


@app.get("/api/library")
async def get_library() -> dict:
    await run_in_threadpool(library.refresh_if_stale)
    return library.library_payload()


@app.post("/api/library/rescan")
async def rescan() -> dict:
    before = len(library.tracks)
    await run_in_threadpool(library.scan)
    return {
        "status": "ok",
        "version": library.version,
        "tracks": len(library.tracks),
        "albums": len(library.albums),
        "added": max(len(library.tracks) - before, 0),
    }


@app.get("/api/sync/manifest")
async def sync_manifest() -> dict:
    return library.sync_manifest()


@app.get("/api/tracks/{track_id}")
async def track_meta(track_id: str) -> dict:
    track = _track_or_404(track_id)
    payload = track.to_dict()
    payload["sha256"] = await run_in_threadpool(library.ensure_hash, track)
    return payload


@app.get("/api/tracks/{track_id}/stream")
async def stream_track(track_id: str, request: Request) -> Response:
    track = _track_or_404(track_id)
    path = library.path_for(track)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Файл отсутствует на сервере")
    media_type = MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")
    return _audio_response(request, path, media_type)


@app.get("/api/tracks/{track_id}/download")
async def download_track(track_id: str, request: Request) -> Response:
    track = _track_or_404(track_id)
    path = library.path_for(track)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Файл отсутствует на сервере")
    digest = await run_in_threadpool(library.ensure_hash, track)
    media_type = MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")
    size = path.stat().st_size
    filename = f"{track.artist} - {track.title}.{path.suffix.lstrip('.')}"
    headers = {
        "Content-Length": str(size),
        "Content-Type": media_type,
        "Accept-Ranges": "none",
        "ETag": f'"{digest}"',
        "X-ASH-SHA256": digest,
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
        "Cache-Control": "no-store",
    }
    return StreamingResponse(_file_chunks(path, 0, size - 1), media_type=media_type, headers=headers)


@app.get("/api/albums/{album_id}/cover")
async def album_cover(album_id: str) -> Response:
    art = await run_in_threadpool(library.cover_for_album, album_id)
    if not art:
        raise HTTPException(status_code=404, detail="Обложка не найдена")
    data, mime = art
    return Response(
        content=data,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/api/tracks/{track_id}/cover")
async def track_cover(track_id: str) -> Response:
    track = _track_or_404(track_id)
    return await album_cover(track.album_id)


@app.middleware("http")
async def cache_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    elif path in ("/", "/index.html", "/sw.js", "/manifest.webmanifest"):
        response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


if config.FRONTEND_DIR.is_dir():
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    app.mount("/", StaticFiles(directory=str(config.FRONTEND_DIR), html=True), name="frontend")
else:
    @app.get("/")
    async def missing_frontend() -> JSONResponse:
        return JSONResponse(
            status_code=500,
            content={"detail": f"Frontend не найден: {config.FRONTEND_DIR}"},
        )
