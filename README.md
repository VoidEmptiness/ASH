# ASH — Auralis Self Hosted

Собственный музыкальный плеер с офлайн-режимом: библиотека живёт на вашем сервере, музыка хранится в браузере и играет без интернета. Тёмная пепельная тема, установка как PWA, запуск в Docker, бэкенд на Python.


## Быстрый старт (Docker)

```bash
git clone https://github.com/VoidEmptiness/ASH.git
cd ASH
mkdir -p music
# положите свои файлы в ./music
docker compose up -d --build
```

Откройте **http://localhost:7667** (порт задан в `docker-compose.yml`).

- `./music` монтируется в контейнер только для чтения.
- Обложки и кэш хэшей лежат в docker-volume `ash-data`.
- Проверить состояние: `curl http://localhost:7667/api/health`.
- Пересканировать библиотеку: кнопка в «Настройках» или
  `curl -X POST http://localhost:7667/api/library/rescan`.
- Логи: `docker compose logs -f ash`.

### Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `ASH_MUSIC_DIR` | `/music` | Папка с музыкальными файлами |
| `ASH_DATA_DIR` | `/data` | Обложки, кэш SHA-256 |
| `ASH_FRONTEND_DIR` | `../frontend` | Собранная PWA |

## Как устроено офлайн-хранилище

| Технология | Что хранит ASH |
|---|---|
| **OPFS** | Аудиофайлы (`opfs:/ash-media/<track-id>.media`), включая MP3, FLAC, Opus, обложки-файлы |
| **IndexedDB** | Треки и метаданные, плейлисты, настройки, очередь синхронизации, флаги офлайн-копий |
| **Cache Storage** | HTML, CSS, JS, иконки интерфейса (`ash-shell-*`), ответы библиотеки (`ash-runtime-*`), обложки (`ash-covers`) |
| **Storage API** | `estimate()` — занято/доступно, `persisted()`/`persist()` — защита от автоочистки |

- Service Worker отдаёт оболочку из кэша, библиотеку — network-first с офлайн-фолбэком, аудио не перехватывает (браузер сам управляет `Range` и буферизацией).
- При старте ASH читает IndexedDB, поэтому интерфейс и офлайн-треки доступны до ответа сервера.
- Кнопка «Постоянное хранение» в настройках вызывает `navigator.storage.persist()`.

## ASH Sync

| Механизм | Роль в ASH |
|---|---|
| `navigator.onLine` | Быстрая предварительная проверка; не считается доказательством связи |
| Fetch → `/api/health` | Реальная проверка сервера с таймаутом 4 с |
| Network Information API | Тип соединения, `downlink`, `rtt`, `saveData` в настройках |
| IndexedDB Queue | Задачи загрузки переживают перезапуск вкладки и приложения |
| Web Locks API | Блокировка `ash-sync` — параллельная синхронизация из двух вкладок невозможна |
| Background Sync | Регистрирует тег `ash-sync`; Service Worker будит открытые вкладки для продолжения очереди |
| SHA-256 (`crypto.subtle`) | Хэш сверяется с серверным до записи в OPFS; повреждённый файл отбрасывается |

Алгоритм скачивания: `GET /api/tracks/{id}` → SHA-256 и размер → `GET /api/tracks/{id}/download` → проверка хэша и длины → запись в OPFS → отметка `offline` в IndexedDB → задача удаляется из очереди. До 3 попыток, затем задача помечается ошибкой с кнопкой «Повторить».

Удалённые на сервере треки при синхронизации убираются из локального индекса вместе с офлайн-копиями.

## API

| Метод | Путь | Назначение |
|---|---|---|
| `GET` | `/api/health` | Доступность, версия, размер библиотеки |
| `GET` | `/api/library` | Треки и альбомы |
| `POST` | `/api/library/rescan` | Пересканировать папку музыки |
| `GET` | `/api/tracks/{id}` | Метаданные трека + SHA-256 |
| `GET` | `/api/tracks/{id}/stream` | Аудиопоток с `Range` |
| `GET` | `/api/tracks/{id}/download` | Файл целиком, `ETag` и `X-ASH-SHA256` |
| `GET` | `/api/albums/{id}/cover` | Обложка альбома |
| `GET` | `/api/sync/manifest` | Манифест версии библиотеки и хэшей |
| `GET` | `/api/docs` | OpenAPI-документация |

## Структура проекта

```
backend/app/
  main.py      HTTP API, Range-стриминг, раздача PWA
  library.py   сканирование, метаданные, обложки, SHA-256
frontend/
  index.html   разметка приложения
  manifest.webmanifest
  sw.js        Service Worker, Cache Storage, Background Sync
  js/app.js    интерфейс, виды, плейлисты, настройки
  js/db.js     IndexedDB
  js/storage.js OPFS + Storage API
  js/sync.js   ASH Sync
  js/player.js аудиодвижок
  js/utils.js  утилиты
  css/style.css
```

## Ограничения и заметки

- Офлайн-загрузка держит файл в памяти до проверки SHA-256 — для очень больших FLAC на слабых устройствах это заметно. Хэширование «на лету» потребовало бы дополнительного кода.
- Background Sync поддерживается Chromium; Safari/Firefox продолжат очередь при открытом приложении.
- OPFS через `createWritable` требует современного браузера (Chromium 86+, Firefox 111+, Safari 17.4+).
- Сервер не изменяет музыку, но кэш хэшей и обложки пишет в `/data`.
- Папка `music` должна быть читаема пользователем контейнера (uid 1000).
