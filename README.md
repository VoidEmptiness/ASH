# ASH — Auralis Self Hosted

Собственный музыкальный плеер с офлайн-режимом: библиотека живёт на вашем сервере, музыка хранится в браузере и играет без интернета. Тёмная пепельная тема, установка как PWA, запуск в Docker, бэкенд на Python.


## Быстрый старт (Docker)

```bash
git clone https://github.com/VoidEmptiness/ASH.git
cd ASH
mkdir -p users data
docker compose up -d --build
```

Папки `users` и `data` создаются от вашего пользователя (uid 1000) — от него же
работает контейнер, поэтому права совпадают без `sudo`.

Откройте **http://localhost:7667** (порт задан в `docker-compose.yml`).

При первом запуске ASH попросит создать главный аккаунт (id 0). Дальше можно
регистрировать другие аккаунты — они получают id 1, 2, 3 и так далее.

- Музыка лежит **на диске хоста**, не в томе Докера `./users/{user_id}/music` (в контейнере это `/users/{user_id}/music`). Файлы можно класть, читать и заменять напрямую.
- Аккаунты, сессии и хэши паролей — в SQLite `./data/ash.db` **на диске хоста** (в контейнере `/data/ash.db`); пароли хранятся как PBKDF2-SHA256 с солью.
- Обложки и кэш хэшей лежат рядом с музыкой: `./users/{user_id}/covers` и `./users/{user_id}/hashes.json`.
- Проверить состояние: `curl http://localhost:7667/api/health`.
- Пересканировать библиотеку: кнопка в «Настройках» или
  `curl -X POST http://localhost:7667/api/library/rescan`.
- Логи: `docker compose logs -f ash`.

### Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `ASH_USERS_DIR` | `/users` | Папки аккаунтов: `{ASH_USERS_DIR}/{id}/music` |
| `ASH_DATA_DIR` | `/data` | База аккаунтов и сессий SQLite (на хосте `./data`) |
| `ASH_FRONTEND_DIR` | `../frontend` | Собранная PWA |

## Как устроено офлайн-хранилище

| Технология | Что хранит ASH |
|---|---|
| **OPFS** | Аудиофайлы (`opfs:/ash-media/<track-id>.media`), включая MP3, FLAC, Opus, обложки-файлы |
| **IndexedDB** | Треки и метаданные, плейлисты, настройки, очередь синхронизации, флаги офлайн-копий — отдельная база `ash-db-u{id}` на каждый аккаунт |
| **Cache Storage** | HTML, CSS, JS, иконки интерфейса (`ash-shell-*`), обложки (`ash-covers`) |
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
| `GET` | `/api/health` | Доступность и версия (без входа) |
| `GET` | `/api/auth/status` | Создан ли главный аккаунт, текущий пользователь |
| `POST` | `/api/auth/setup` | Создать главный аккаунт (id 0), только при пустой базе |
| `POST` | `/api/auth/register` | Зарегистрировать новый аккаунт |
| `POST` | `/api/auth/login` | Вход, устанавливает cookie-сессию |
| `POST` | `/api/auth/logout` | Выход |
| `GET` | `/api/auth/me` | Текущий аккаунт |
| `GET` | `/api/library` | Треки и альбомы |
| `POST` | `/api/library/rescan` | Пересканировать папку музыки |
| `POST` | `/api/library/upload` | Загрузить аудиофайлы (`multipart/form-data`, поле `files`) |
| `GET` | `/api/tracks/{id}` | Метаданные трека + SHA-256 |
| `GET` | `/api/tracks/{id}/stream` | Аудиопоток с `Range` |
| `GET` | `/api/tracks/{id}/download` | Файл целиком, `ETag` и `X-ASH-SHA256` |
| `GET` | `/api/albums/{id}/cover` | Обложка альбома |
| `GET` | `/api/sync/manifest` | Манифест версии библиотеки и хэшей |
| `GET` | `/api/docs` | OpenAPI-документация |

## Структура проекта

```
backend/app/
  main.py      HTTP API, аккаунты, сессии, Range-стриминг, раздача PWA
  accounts.py  аккаунты, PBKDF2-хэши паролей с солью, сессии
  library.py   сканирование, метаданные, обложки, SHA-256
frontend/
  index.html   разметка приложения
  manifest.webmanifest
  sw.js        Service Worker, Cache Storage, Background Sync
  js/app.js    интерфейс, виды, плейлисты, настройки
  js/auth.js   вход, первый запуск, регистрация, выход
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
- Сервер не изменяет музыку, но кэш хэшей и обложки пишет в папку аккаунта: `./users/{id}/hashes.json` и `./users/{id}/covers` (в контейнере `/users/{id}`).
- Папки аккаунтов создаются в `./users/{id}/music` автоматически. Контейнер работает от uid 1000, поэтому папки `./users` и `./data` должны принадлежать uid 1000 (обычный пользователь, создавший их через `mkdir -p users data`).
- Если права не совпадают (в `docker compose logs ash` видно `Permission denied`), выполните на хосте: `sudo chown -R 1000:1000 users data` и перезапустите `docker compose restart ash`.
- Базу можно читать напрямую: `sqlite3 data/ash.db 'select id, username from users;'` (SQLite в режиме WAL — рядом с `ash.db` лежат `ash.db-wal` и `ash.db-shm`, копируйте все три файла вместе).
- Музыку можно загрузить прямо из интерфейса кнопкой «Загрузить музыку» в библиотеке или положить файлы в папку аккаунта; добавленные на диске файлы подхватываются кнопкой «Пересканировать» в настройках или `POST /api/library/rescan`.
- Все `/api/*`, кроме `health` и `auth/*`, требуют cookie-сессии входа.
