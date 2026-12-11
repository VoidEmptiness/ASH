FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    ASH_USERS_DIR=/users \
    ASH_DATA_DIR=/data

WORKDIR /srv

RUN useradd --system --uid 1000 --create-home --shell /usr/sbin/nologin ash

COPY backend/requirements.txt /srv/backend/requirements.txt
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir -r /srv/backend/requirements.txt

COPY backend /srv/backend
COPY frontend /srv/frontend

RUN mkdir -p /users /data && chown -R ash:ash /users /data

USER ash

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4)"

CMD ["uvicorn", "app.main:app", "--app-dir", "/srv/backend", "--host", "0.0.0.0", "--port", "8000"]
