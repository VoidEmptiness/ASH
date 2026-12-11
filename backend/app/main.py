from __future__ import annotations

import logging
import mimetypes
import re
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Iterator
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config
from .accounts import SESSION_TTL, AccountStore, AuthError, User
from .library import AUDIO_EXTS, MIME_BY_EXT, Library

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
)
log = logging.getLogger("ash")

accounts = AccountStore(config.DATA_DIR)
STARTED_AT = time.time()

SESSION_COOKIE = "ash_session"
PUBLIC_API_PATHS = {
    "/api/health",
    "/api/auth/status",
    "/api/auth/setup",
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/docs",
    "/api/docs/oauth2-redirect",
    "/api/openapi.json",
}

_libraries: dict[int, Library] = {}
_libraries_lock = threading.Lock()


def library_for(user_id: int) -> Library:
    with _libraries_lock:
        library = _libraries.get(user_id)
        if library is None:
            user_dir = config.USERS_DIR / str(user_id)
            library = Library(
                user_dir / "music",
                user_dir,
                legacy_dir=config.DATA_DIR / "users" / str(user_id),
            )
            _libraries[user_id] = library
        return library


@asynccontextmanager
async def lifespan(_: FastAPI):
    for user in accounts.all_users():
        library = library_for(user.id)
        try:
            await run_in_threadpool(library.scan)
        except Exception:
            log.exception("Не удалось просканировать библиотеку %s", user.username)
        log.info("Библиотека пользователя %s: %s треков", user.username, len(library.tracks))
    log.info("ASH %s готов: аккаунтов %s", config.VERSION, accounts.count())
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


def _session_token(request: Request) -> str | None:
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        return token
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip() or None
    return None


def _current_user(request: Request) -> User | None:
    return accounts.resolve_session(_session_token(request))


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=SESSION_TTL,
        httponly=True,
        samesite="lax",
        path="/",
    )


@app.middleware("http")
async def require_auth(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in PUBLIC_API_PATHS and request.method != "OPTIONS":
        user = _current_user(request)
        if user is None:
            return JSONResponse(status_code=401, content={"detail": "Требуется вход"})
        request.state.user = user
    return await call_next(request)


def _prepare_library(user_id: int) -> None:
    try:
        library_for(user_id).music_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        log.warning("Не удалось создать папку музыки для id=%s: %s", user_id, exc)


async def current_library(request: Request) -> Library:
    user: User = request.state.user
    library = library_for(user.id)
    await run_in_threadpool(library.ensure_scanned)
    return library


def _track_or_404(library: Library, track_id: str):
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


class Credentials(BaseModel):
    username: str = ""
    password: str = ""


@app.get("/api/auth/status")
async def auth_status(request: Request) -> dict:
    user = _current_user(request)
    return {
        "initialized": accounts.initialized(),
        "user_count": accounts.count(),
        "user": user.public() if user else None,
    }


@app.post("/api/auth/setup")
async def auth_setup(body: Credentials, response: Response) -> dict:
    if accounts.initialized():
        raise HTTPException(status_code=409, detail="Главный аккаунт уже создан")
    try:
        user = accounts.create(body.username, body.password)
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    _prepare_library(user.id)
    _set_session_cookie(response, accounts.create_session(user))
    return {"user": user.public()}


@app.post("/api/auth/register")
async def auth_register(body: Credentials, response: Response) -> dict:
    if not accounts.initialized():
        raise HTTPException(status_code=409, detail="Сначала создайте главный аккаунт")
    try:
        user = accounts.create(body.username, body.password)
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    _prepare_library(user.id)
    _set_session_cookie(response, accounts.create_session(user))
    return {"user": user.public()}


@app.post("/api/auth/login")
async def auth_login(body: Credentials, response: Response) -> dict:
    if not accounts.initialized():
        raise HTTPException(status_code=409, detail="Аккаунтов ещё нет — создайте главный аккаунт")
    try:
        user = accounts.authenticate(body.username, body.password)
    except AuthError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    _set_session_cookie(response, accounts.create_session(user))
    return {"user": user.public()}


@app.post("/api/auth/logout")
async def auth_logout(request: Request, response: Response) -> dict:
    accounts.delete_session(_session_token(request))
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"status": "ok"}


@app.get("/api/auth/me")
async def auth_me(request: Request) -> dict:
    user: User = request.state.user
    return {"user": user.public()}


@app.get("/api/health")
async def health(request: Request) -> dict:
    user = _current_user(request)
    tracks = albums = 0
    if user:
        library = library_for(user.id)
        tracks = len(library.tracks)
        albums = len(library.albums)
    return {
        "status": "ok",
        "name": "ASH",
        "full_name": "Auralis Self Hosted",
        "version": config.VERSION,
        "server_time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "uptime_seconds": round(time.time() - STARTED_AT, 1),
        "tracks": tracks,
        "albums": albums,
        "auth_required": True,
    }


@app.get("/api/library")
async def get_library(library: Library = Depends(current_library)) -> dict:
    await run_in_threadpool(library.refresh_if_stale)
    return library.library_payload()


@app.post("/api/library/rescan")
async def rescan(library: Library = Depends(current_library)) -> dict:
    before = len(library.tracks)
    await run_in_threadpool(library.scan)
    return {
        "status": "ok",
        "version": library.version,
        "tracks": len(library.tracks),
        "albums": len(library.albums),
        "added": max(len(library.tracks) - before, 0),
    }


UPLOAD_CHUNK = 1024 * 1024
_UNSAFE_NAME_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]')


def _upload_name(raw: str) -> str:
    name = (raw or "").replace("\\", "/").split("/")[-1].strip()
    name = _UNSAFE_NAME_CHARS.sub("_", name).lstrip(".")
    return name


def _unique_upload_path(directory: Path, name: str) -> Path:
    target = directory / name
    if not target.exists():
        return target
    index = 2
    while True:
        candidate = directory / f"{target.stem} ({index}){target.suffix}"
        if not candidate.exists():
            return candidate
        index += 1


@app.post("/api/library/upload")
async def upload_tracks(
    files: list[UploadFile] = File(...),
    library: Library = Depends(current_library),
) -> dict:
    if not files:
        raise HTTPException(status_code=400, detail="Не выбрано ни одного файла")
    await run_in_threadpool(library.music_dir.mkdir, parents=True, exist_ok=True)

    saved: list[str] = []
    rejected: list[str] = []
    for upload in files:
        original = upload.filename or ""
        name = _upload_name(original)
        if not name or Path(name).suffix.lower() not in AUDIO_EXTS:
            rejected.append(original or "без имени")
            await upload.close()
            continue

        target = _unique_upload_path(library.music_dir, name)
        temp = target.with_name(f"{target.name}.part")
        size = 0
        try:
            with temp.open("wb") as handle:
                while chunk := await upload.read(UPLOAD_CHUNK):
                    handle.write(chunk)
                    size += len(chunk)
            if size == 0:
                raise OSError("пустой файл")
            temp.replace(target)
        except OSError as exc:
            temp.unlink(missing_ok=True)
            raise HTTPException(
                status_code=500, detail=f"Не удалось сохранить {name}: {exc}"
            ) from exc
        finally:
            await upload.close()
        saved.append(target.name)

    if not saved:
        raise HTTPException(
            status_code=400,
            detail="Неподдерживаемый формат. Принимаются MP3, FLAC, Opus, OGG, M4A, AAC, WAV, WebM, MP4 и MKV",
        )

    await run_in_threadpool(library.scan)
    log.info("Загружено файлов: %s (%s)", len(saved), ", ".join(saved))
    return {
        "status": "ok",
        "saved": saved,
        "rejected": rejected,
        "version": library.version,
        "tracks": len(library.tracks),
        "albums": len(library.albums),
    }


@app.get("/api/sync/manifest")
async def sync_manifest(library: Library = Depends(current_library)) -> dict:
    return library.sync_manifest()


@app.get("/api/tracks/{track_id}")
async def track_meta(track_id: str, library: Library = Depends(current_library)) -> dict:
    track = _track_or_404(library, track_id)
    payload = track.to_dict()
    payload["sha256"] = await run_in_threadpool(library.ensure_hash, track)
    return payload


@app.get("/api/tracks/{track_id}/stream")
async def stream_track(track_id: str, request: Request, library: Library = Depends(current_library)) -> Response:
    track = _track_or_404(library, track_id)
    path = library.path_for(track)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Файл отсутствует на сервере")
    media_type = MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")
    return _audio_response(request, path, media_type)


@app.get("/api/tracks/{track_id}/download")
async def download_track(
    track_id: str,
    request: Request,
    library: Library = Depends(current_library),
) -> Response:
    track = _track_or_404(library, track_id)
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
async def album_cover(album_id: str, library: Library = Depends(current_library)) -> Response:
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
async def track_cover(track_id: str, library: Library = Depends(current_library)) -> Response:
    track = _track_or_404(library, track_id)
    art = await run_in_threadpool(library.cover_for_track, track)
    if not art:
        raise HTTPException(status_code=404, detail="Обложка не найдена")
    data, mime = art
    return Response(
        content=data,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=86400"},
    )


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
