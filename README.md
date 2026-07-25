# Голосовой AI-агент

Голосовой диалог в браузере: запись с микрофона → распознавание речи (whisper.cpp) → ответ LLM → синтез речи (edge-tts). Всё на open-source и локальных инструментах, без платных speech-API.

*Voice AI agent: browser recording → STT (whisper.cpp) → LLM reply → TTS (edge-tts), built on open-source and local tools.*

[![CI](https://github.com/HippocampusEvolve/ai-voice-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/HippocampusEvolve/ai-voice-agent/actions/workflows/ci.yml)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](.nvmrc)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[Живое демо](https://antonov-ai.ru/agents/voice/)

![preview](docs/preview.png)

![demo](docs/demo.gif)

## Как это работает (простыми словами)

Представьте диспетчерскую с тремя специалистами: стенографист, консультант и диктор. Вы говорите в микрофон — браузер записывает звук и отправляет его на сервер. Стенографист (whisper.cpp — открытая модель распознавания речи, работает прямо на CPU сервера) превращает звук в текст. Консультант (языковая модель через OpenRouter) читает вашу реплику вместе с короткой историей диалога и пишет ответ в 1–3 предложения — специально без списков и markdown, потому что текст пойдёт в озвучку. Диктор (edge-tts) синтезирует из ответа MP3, и браузер сразу его проигрывает. Сервер ничего не хранит: временные аудиофайлы удаляются после каждого запроса, в журнал пишутся только метаданные (длительность, латентности).

## Архитектура

```
Браузер (запись микрофона, WebM/Opus)
   │ multipart POST /api/agents/voice/transcribe
   ▼
Node.js server ──► ffmpeg (→ 16 kHz mono WAV) ──► whisper.cpp (STT) ──► текст
   │ POST /api/agents/voice/turn  {messages}
   ▼
OpenRouter (free-модель по рейтингу, fallback при ошибке) ──► ответ 1–3 предложения
   │ POST /api/agents/voice/tts  {text, voice}
   ▼
edge-tts (ru-RU нейроголоса) ──► MP3 ──► браузер проигрывает
```

## Стек

- Node.js (>= 18), без фреймворков — голый `node:http`, статика и API в одном процессе
- whisper.cpp — серверное распознавание речи на CPU (модель ggml-small)
- ffmpeg — конвертация любого входного аудио в 16 kHz mono PCM WAV
- edge-tts — синтез речи (русские нейроголоса Дмитрий/Светлана), open-source CLI
- OpenRouter API — используются free-модели; primary-модель выбирается по внешнему рейтингу, при ошибке провайдера срабатывает fallback
- busboy — потоковый разбор multipart-загрузки аудио
- Audit-лог в JSONL: только метаданные (латентности, размеры, хэши), без содержимого реплик

## Быстрый старт

```bash
cd server
npm install
cp ../.env.example .env      # заполнить OPENROUTER_API_KEY и пути к бинарникам
npm start
```

Открыть `http://127.0.0.1:8787/agents/voice/`.

Внешние инструменты (для полного цикла STT/TTS):

```bash
# ffmpeg
sudo apt install ffmpeg

# whisper.cpp: собрать и скачать модель
git clone https://github.com/ggml-org/whisper.cpp /opt/whisper.cpp
cd /opt/whisper.cpp && cmake -B build && cmake --build build -j --config Release
./models/download-ggml-model.sh small   # появится models/ggml-small.bin

# edge-tts (Python)
pip install edge-tts            # или в venv: укажите EDGE_TTS_BIN=/path/to/venv/bin/edge-tts
```

Без этих бинарников сервер всё равно запускается: `/api/agents/voice/status` честно покажет, что STT/TTS не настроены, а фронтенд предложит распознавание в браузере (Web Speech API).

## Переменные окружения

| Переменная | Обязательна | Описание |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | да (для `/turn`) | Ключ OpenRouter; без него LLM-эндпоинт отвечает 503 |
| `LLM_POOL_HOST` | нет | Адрес прослушивания (по умолчанию `127.0.0.1`) |
| `LLM_POOL_PORT` | нет | Порт (по умолчанию `8787`; учитывается и `PORT`) |
| `OPENROUTER_MODEL` | нет | Жёстко заданная модель; если пусто — топ внешнего рейтинга |
| `LLM_POOL_DEFAULT_MODEL` | нет | Модель, если рейтинг недоступен (`openai/gpt-oss-120b:free`) |
| `OPENROUTER_FALLBACK_MODEL` | нет | Fallback-модель при ошибке провайдера (`openrouter/free`) |
| `OPENROUTER_BASE_URL` | нет | База API OpenRouter |
| `OPENROUTER_SITE_URL` / `OPENROUTER_SITE_TITLE` | нет | Заголовки атрибуции OpenRouter |
| `LLM_POOL_RANKING_URL` | нет | Источник рейтинга free-моделей |
| `LLM_POOL_RANKING_TIMEOUT_MS` | нет | Таймаут запроса рейтинга (9000) |
| `LLM_POOL_RATE_WINDOW_MS` | нет | Окно rate limit (300000) |
| `LLM_POOL_RATE_LIMIT` | нет | Запросов на IP за окно (20) |
| `WHISPER_BIN` | для STT | Путь к `whisper-cli` (по умолчанию `/opt/whisper.cpp/build/bin/whisper-cli`) |
| `WHISPER_MODEL` | для STT | Путь к ggml-модели (по умолчанию `/opt/whisper.cpp/models/ggml-small.bin`) |
| `WHISPER_THREADS` | нет | Потоки CPU для whisper (4) |
| `FFMPEG_BIN` | для STT | Путь/команда ffmpeg (по умолчанию `ffmpeg` из PATH) |
| `EDGE_TTS_BIN` | для TTS | Путь/команда edge-tts (по умолчанию `edge-tts` из PATH) |
| `AUDIT_LOG_PATH` | нет | Файл JSONL-аудита (по умолчанию `server/audit.jsonl`) |

## API

| Метод | Путь | Описание |
| --- | --- | --- |
| GET | `/api/llm-pool/health` | Health сервиса: настроен ли ключ, текущая модель маршрута |
| GET | `/api/llm-pool/quota` | Статус free-tier квоты OpenRouter (скользящее окно ошибок) |
| GET | `/api/agents/voice/status` | Доступность whisper.cpp/ffmpeg/edge-tts, лимиты, голоса, маршрут моделей |
| POST | `/api/agents/voice/transcribe` | multipart (`audio`, `language`) → ffmpeg → whisper.cpp → `{transcript}` |
| POST | `/api/agents/voice/turn` | JSON `{messages, model?}` → LLM → короткий ответ для озвучки |
| POST | `/api/agents/voice/tts` | JSON `{text, voice?}` → edge-tts → `audio/mpeg` (MP3) |

## Ограничения демо

- Rate limit: 20 запросов с одного IP за 5 минут (общий для всех эндпоинтов агента)
- Аудио: до 25 МБ на загрузку и до 60 секунд длительности
- TTS: до 800 символов за один запрос (~50–60 секунд речи)
- История диалога: последние 12 реплик, каждая обрезается до 1500 символов
- Серверный STT/TTS требует установленных whisper.cpp (с моделью), ffmpeg и edge-tts — иначе соответствующие эндпоинты отвечают 503, а `/status` показывает, чего не хватает
- `/api/agents/voice/turn` требует `OPENROUTER_API_KEY`; free-модели имеют дневной лимит на стороне OpenRouter

---

Часть портфолио [antonov-ai.ru](https://antonov-ai.ru) · MIT License
