// antonov-ai.ru AI Voice — handler голосового диалога.
//
// Три эндпоинта:
//   - GET  /api/agents/voice/status     — health: бинарь whisper, модель, edge-tts, голоса.
//   - POST /api/agents/voice/transcribe — multipart audio → ffmpeg → whisper.cpp → текст.
//   - POST /api/agents/voice/turn       — JSON {messages,model?} → free-LLM → reply.
//   - POST /api/agents/voice/tts        — JSON {text,voice?} → edge-tts → audio/mpeg.
//
// Stateless: ничего не сохраняем, только строки в audit.jsonl с длительностью аудио + латентностями.
// Файлы временные (mkdtemp в os.tmpdir()), всегда удаляются в finally.

import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { appendAudit, newRunId } from './audit.mjs';

const execFileAsync = promisify(execFile);

const VOICE_AGENT = {
  id: 'voice',
  name: 'antonov-ai Voice',
  nameRu: 'Голос antonov-ai.ru',
  route: 'agent-voice-stt-tts',
  provider: 'openrouter+whisper.cpp+edge-tts'
};

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;     // 25 MB upload cap
const MAX_AUDIO_SECONDS = 60;                  // 60 sec wall-clock cap (Whisper performs)
const MAX_TTS_CHARS = 800;                     // edge-tts один проход — ~50–60 сек речи
const STT_TIMEOUT_MS = 60_000;                 // запас на CPU-инференс small-модели
const TTS_TIMEOUT_MS = 30_000;
const FFMPEG_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 60_000;

const VOICES_RU = [
  { id: 'ru-RU-DmitryNeural', label: 'Дмитрий', gender: 'male' },
  { id: 'ru-RU-SvetlanaNeural', label: 'Светлана', gender: 'female' }
];

const SYSTEM_PROMPT = [
  'antonov-ai.ru — AI-портфолио инженера Антона Антонова: каталог живых AI-систем и наблюдаемый runtime на VPS.',
  'Ты — голосовой ассистент в этом портфолио. Тебе передают распознанную с микрофона реплику пользователя; твой ответ будет озвучен через TTS.',
  'Отвечай по-русски, коротко и по делу — оптимально 1–3 предложения, максимум 5. Не используй markdown, списки, заголовки, эмодзи, ссылки или код — только обычные предложения, потому что текст пойдёт в синтез речи.',
  'Если вопрос неясен — задай один уточняющий вопрос. Не выдумывай факты о сайте: тебе доступен только голосовой диалог без браузера, файлов и инструментов.'
].join(' ');

export function getVoiceAgent() {
  return { ...VOICE_AGENT };
}

export function getVoiceLimits() {
  return {
    maxAudioBytes: MAX_AUDIO_BYTES,
    maxAudioMb: MAX_AUDIO_BYTES / (1024 * 1024),
    maxAudioSeconds: MAX_AUDIO_SECONDS,
    maxTtsChars: MAX_TTS_CHARS,
    voices: VOICES_RU.map((v) => ({ ...v }))
  };
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.publicMessage = message;
  return err;
}

function respondJson(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(payload));
}

function clientIp(request) {
  return (
    request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
    request.socket.remoteAddress ||
    'unknown'
  );
}

// ------------------------------ External binaries ------------------------------

function getBinaries() {
  return {
    // Пути настраиваются через env; дефолты — стандартная сборка whisper.cpp
    // (см. README) и бинарники в PATH для edge-tts / ffmpeg.
    whisperBin: process.env.WHISPER_BIN || '/opt/whisper.cpp/build/bin/whisper-cli',
    whisperModel: process.env.WHISPER_MODEL || '/opt/whisper.cpp/models/ggml-small.bin',
    edgeTtsBin: process.env.EDGE_TTS_BIN || 'edge-tts',
    ffmpegBin: process.env.FFMPEG_BIN || 'ffmpeg'
  };
}

async function probeFile(path) {
  try {
    const s = await stat(path);
    return { ok: true, sizeBytes: s.size };
  } catch (error) {
    return { ok: false, error: error.code || error.message };
  }
}

async function probeBinary(path) {
  // Просто проверяем, что файл существует и исполняем — версии не дёргаем,
  // чтобы не платить ~200 мс на каждый /status.
  // Если задано голое имя команды (без пути) — ищем её в PATH.
  if (!path.includes('/') && !path.includes('\\')) {
    const resolved = await resolveFromPath(path);
    if (!resolved) return { ok: false, error: 'not_found_in_PATH' };
    return probeFile(resolved);
  }
  return probeFile(path);
}

async function resolveFromPath(command) {
  const dirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':');
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, command + suffix);
      try {
        const s = await stat(candidate);
        if (s.isFile()) return candidate;
      } catch { /* keep searching */ }
    }
  }
  return null;
}

async function checkServerStt() {
  const bins = getBinaries();
  const [whisper, model, ffmpeg] = await Promise.all([
    probeBinary(bins.whisperBin),
    probeFile(bins.whisperModel),
    probeBinary(bins.ffmpegBin)
  ]);
  return {
    available: whisper.ok && model.ok && ffmpeg.ok,
    whisperBin: { path: bins.whisperBin, ...whisper },
    whisperModel: { path: bins.whisperModel, ...model },
    ffmpeg: { path: bins.ffmpegBin, ...ffmpeg }
  };
}

async function checkTts() {
  const bins = getBinaries();
  const probe = await probeBinary(bins.edgeTtsBin);
  return {
    available: probe.ok,
    edgeTtsBin: { path: bins.edgeTtsBin, ...probe },
    voices: VOICES_RU.map((v) => ({ ...v }))
  };
}

// ------------------------------ Handlers ------------------------------

export function createVoiceHandlers(deps) {
  const { config, getActiveRoute, summarizeRanking, checkRateLimit, readJsonBody } = deps;

  async function handleStatus(_request, response) {
    const route = await getActiveRoute();
    const [stt, tts] = await Promise.all([checkServerStt(), checkTts()]);
    respondJson(response, 200, {
      agent: getVoiceAgent(),
      limits: getVoiceLimits(),
      stt,
      tts,
      ranking: summarizeRanking(route.ranking),
      route: {
        primaryModel: route.primaryModel,
        fallbackModel: route.fallbackModel,
        source: route.source
      }
    });
  }

  async function handleTranscribe(request, response, startedAt) {
    const ip = clientIp(request);
    checkRateLimit(ip);

    const stt = await checkServerStt();
    if (!stt.available) {
      throw httpError(503, 'Server-side STT (whisper.cpp) is not available on this VPS', 'whisper_unavailable');
    }

    const upload = await readMultipartFile(request, MAX_AUDIO_BYTES);
    if (!upload.file || upload.file.size === 0) {
      throw httpError(400, 'No audio file in multipart body (field name: "audio")', 'no_audio');
    }

    const language = sanitizeLanguage(upload.fields.language);
    const sha256 = createHash('sha256').update(upload.file.buffer).digest('hex');
    const runId = newRunId();

    const tmp = await mkdtemp(join(tmpdir(), 'antonov-voice-'));
    const inputPath = join(tmp, 'in.bin');
    const wavPath = join(tmp, 'in.wav');
    const txtPath = `${wavPath}.txt`;

    try {
      await writeFile(inputPath, upload.file.buffer);

      // Любое входное аудио (webm/opus, ogg, mp3, m4a) гонится через ffmpeg
      // в 16 kHz mono PCM WAV — единственный формат, который Whisper.cpp умеет.
      const ffmpegStartedAt = Date.now();
      const bins = getBinaries();
      try {
        await execFileAsync(
          bins.ffmpegBin,
          ['-y', '-i', inputPath, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
          { timeout: FFMPEG_TIMEOUT_MS }
        );
      } catch (error) {
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'transcribe',
          status: 'ffmpeg_error',
          sha256,
          size_bytes: upload.file.size,
          mime: upload.file.mime || null,
          error_code: 'ffmpeg_failed',
          error_message: (error.stderr?.toString() || error.message || '').slice(0, 240),
          ip
        });
        throw httpError(415, 'Could not decode audio with ffmpeg', 'ffmpeg_failed');
      }
      const ffmpegMs = Date.now() - ffmpegStartedAt;

      const wavStat = await stat(wavPath);
      // 16 kHz mono PCM 16 bit = 32000 bytes/sec. Whisper нагружает CPU
      // линейно по длительности — длинные ролики обрубаем заранее.
      const audioSeconds = Math.max(0, Math.round(wavStat.size / 32000));
      if (audioSeconds > MAX_AUDIO_SECONDS) {
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'transcribe',
          status: 'too_long',
          sha256,
          size_bytes: upload.file.size,
          audio_seconds: audioSeconds,
          mime: upload.file.mime || null,
          ip
        });
        throw httpError(413, `Audio is too long: ${audioSeconds}s (max ${MAX_AUDIO_SECONDS}s)`, 'audio_too_long');
      }

      // whisper-cli аргументы:
      //   -m  путь к модели
      //   -f  путь к WAV
      //   -l  язык (auto = автоопределение)
      //   -nt отключить временные метки
      //   -np убрать прогресс
      //   -otxt сохранить текст в <input>.txt
      //   -t/-bs/-bo тюнинг под CPU: 4 потока, beam=1 (greedy) — ~real-time
      //              factor 1.5x на 4 vCPU AMD EPYC. Beam=5 (дефолт) даёт +5–10%
      //              качества, но плата — лишние секунды ожидания на коротких репликах.
      const threads = numberFromEnv('WHISPER_THREADS', 4);
      const sttStartedAt = Date.now();
      try {
        await execFileAsync(
          bins.whisperBin,
          [
            '-m', bins.whisperModel,
            '-f', wavPath,
            '-l', language,
            '-nt',
            '-np',
            '-otxt',
            '-t', String(threads),
            '-bs', '1',
            '-bo', '1'
          ],
          { timeout: STT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }
        );
      } catch (error) {
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'transcribe',
          status: 'whisper_error',
          sha256,
          size_bytes: upload.file.size,
          audio_seconds: audioSeconds,
          ffmpeg_ms: ffmpegMs,
          error_code: 'whisper_failed',
          error_message: (error.stderr?.toString() || error.message || '').slice(0, 240),
          ip
        });
        throw httpError(502, 'Whisper.cpp failed to transcribe the audio', 'whisper_failed');
      }
      const sttMs = Date.now() - sttStartedAt;

      let transcript = '';
      try {
        transcript = (await readFile(txtPath, 'utf8')).trim();
      } catch {
        transcript = '';
      }

      const totalMs = Date.now() - startedAt;
      await appendAudit({
        run_id: runId,
        case: 'voice',
        stage: 'transcribe',
        status: transcript ? 'ok' : 'empty_transcript',
        sha256,
        size_bytes: upload.file.size,
        mime: upload.file.mime || null,
        audio_seconds: audioSeconds,
        chars: transcript.length,
        language,
        ffmpeg_ms: ffmpegMs,
        stt_ms: sttMs,
        total_ms: totalMs,
        ip
      });

      console.log(
        `[voice] transcribe ip=${ip} bytes=${upload.file.size} sec=${audioSeconds} ` +
        `chars=${transcript.length} ffmpeg_ms=${ffmpegMs} stt_ms=${sttMs} total_ms=${totalMs}`
      );

      respondJson(response, 200, {
        agent: getVoiceAgent(),
        runId,
        transcript,
        language,
        audioSeconds,
        sizeBytes: upload.file.size,
        sha256,
        latency: { ffmpegMs, sttMs, totalMs }
      });
    } finally {
      // Чистим всё временное даже если бросили исключение выше.
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function handleTurn(request, response, startedAt) {
    if (!config.openRouterApiKey) {
      throw httpError(503, 'OPENROUTER_API_KEY is not configured on the server', 'missing_api_key');
    }
    const ip = clientIp(request);
    checkRateLimit(ip);

    const body = await readJsonBody(request);
    const messages = normalizeVoiceMessages(body);
    const route = await getActiveRoute();
    const requestedModel = body.model ? String(body.model).slice(0, 120) : null;
    const primaryModel = requestedModel || route.primaryModel;

    const runId = newRunId();
    const userText = messages[messages.length - 1]?.content || '';
    const userChars = userText.length;

    const llmStartedAt = Date.now();
    const attempts = [];
    let modelUsed = null;
    let fallbackUsed = false;
    let reply = null;
    let usage = null;

    try {
      const result = await callLlm(config, primaryModel, messages);
      reply = result.reply;
      usage = result.usage;
      modelUsed = primaryModel;
      attempts.push({ model: primaryModel, status: 'ok' });
    } catch (error) {
      attempts.push({
        model: primaryModel,
        status: 'error',
        code: error.code || 'provider_error',
        httpStatus: error.status || null,
        message: (error.publicMessage || error.message || '').slice(0, 240)
      });

      const fbModel = route.fallbackModel;
      const canFallback = Boolean(error.retryable && fbModel && fbModel !== primaryModel);
      if (!canFallback) {
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'turn',
          status: 'llm_error',
          user_chars: userChars,
          primary_model: primaryModel,
          error_code: error.code || 'provider_error',
          error_message: (error.publicMessage || error.message || '').slice(0, 240),
          ip
        });
        throw error;
      }
      try {
        const result = await callLlm(config, fbModel, messages);
        reply = result.reply;
        usage = result.usage;
        modelUsed = fbModel;
        fallbackUsed = true;
        attempts.push({ model: fbModel, status: 'ok' });
      } catch (fbError) {
        attempts.push({
          model: fbModel,
          status: 'error',
          code: fbError.code || 'provider_error',
          httpStatus: fbError.status || null,
          message: (fbError.publicMessage || fbError.message || '').slice(0, 240)
        });
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'turn',
          status: 'llm_error',
          user_chars: userChars,
          primary_model: primaryModel,
          fallback_model: fbModel,
          error_code: fbError.code || 'provider_error',
          error_message: (fbError.publicMessage || fbError.message || '').slice(0, 240),
          ip
        });
        fbError.details = { attempts };
        throw fbError;
      }
    }

    const llmMs = Date.now() - llmStartedAt;
    const totalMs = Date.now() - startedAt;

    await appendAudit({
      run_id: runId,
      case: 'voice',
      stage: 'turn',
      status: 'ok',
      user_chars: userChars,
      reply_chars: reply ? reply.length : 0,
      model: modelUsed,
      fallback_used: fallbackUsed,
      llm_ms: llmMs,
      total_ms: totalMs,
      ip
    });

    console.log(
      `[voice] turn ip=${ip} model=${modelUsed} fallback=${fallbackUsed} ` +
      `user_chars=${userChars} reply_chars=${reply ? reply.length : 0} ` +
      `llm_ms=${llmMs} total_ms=${totalMs}`
    );

    respondJson(response, 200, {
      agent: getVoiceAgent(),
      runId,
      reply,
      model: modelUsed,
      fallbackUsed,
      attempts,
      usage: usage || null,
      latency: { llmMs, totalMs }
    });
  }

  async function handleTts(request, response, startedAt) {
    const ip = clientIp(request);
    checkRateLimit(ip);

    const tts = await checkTts();
    if (!tts.available) {
      throw httpError(503, 'edge-tts is not available on this VPS', 'edge_tts_unavailable');
    }

    const body = await readJsonBody(request);
    const text = String(body.text || '').trim();
    if (!text) {
      throw httpError(400, 'text is empty', 'no_text');
    }
    if (text.length > MAX_TTS_CHARS) {
      throw httpError(413, `text exceeds ${MAX_TTS_CHARS} chars`, 'text_too_long');
    }

    const voiceId = sanitizeVoice(body.voice);
    const runId = newRunId();
    const inputHash = createHash('sha256').update(`${voiceId}::${text}`).digest('hex');

    const tmp = await mkdtemp(join(tmpdir(), 'antonov-voice-tts-'));
    const outPath = join(tmp, 'out.mp3');

    try {
      const ttsStartedAt = Date.now();
      const bins = getBinaries();
      try {
        await execFileAsync(
          bins.edgeTtsBin,
          ['--voice', voiceId, '--text', text, '--write-media', outPath],
          { timeout: TTS_TIMEOUT_MS, maxBuffer: 1 * 1024 * 1024 }
        );
      } catch (error) {
        const fullStderr = error.stderr?.toString() || error.message || '';
        // Печатаем полный stderr — короткая обрезка в audit недостаточна для отладки.
        console.error(`[voice] tts subprocess failure (voice=${voiceId} chars=${text.length}):\n${fullStderr}`);
        await appendAudit({
          run_id: runId,
          case: 'voice',
          stage: 'tts',
          status: 'edge_tts_error',
          input_hash: inputHash,
          chars: text.length,
          voice: voiceId,
          error_code: 'edge_tts_failed',
          error_message: fullStderr.slice(0, 1500),
          ip
        });
        throw httpError(502, 'edge-tts failed to synthesize the audio', 'edge_tts_failed');
      }
      const ttsMs = Date.now() - ttsStartedAt;

      const audio = await readFile(outPath);
      const totalMs = Date.now() - startedAt;

      await appendAudit({
        run_id: runId,
        case: 'voice',
        stage: 'tts',
        status: 'ok',
        input_hash: inputHash,
        chars: text.length,
        voice: voiceId,
        audio_bytes: audio.length,
        tts_ms: ttsMs,
        total_ms: totalMs,
        ip
      });

      console.log(
        `[voice] tts ip=${ip} voice=${voiceId} chars=${text.length} ` +
        `audio_kb=${(audio.length / 1024).toFixed(1)} tts_ms=${ttsMs} total_ms=${totalMs}`
      );

      response.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': audio.length,
        'Cache-Control': 'no-store',
        'X-Voice-RunId': runId,
        'X-Voice-LatencyMs': String(ttsMs)
      });
      response.end(audio);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { handleStatus, handleTranscribe, handleTurn, handleTts };
}

// ------------------------------ Helpers ------------------------------

function sanitizeLanguage(value) {
  const v = String(value || 'ru').trim().toLowerCase();
  if (v === 'auto' || v === 'ru' || v === 'en') return v;
  return 'ru';
}

function sanitizeVoice(value) {
  const v = String(value || '').trim();
  const found = VOICES_RU.find((voice) => voice.id === v);
  return found ? found.id : VOICES_RU[0].id;
}

function normalizeVoiceMessages(body) {
  const rawMessages = Array.isArray(body.messages)
    ? body.messages
    : [{ role: 'user', content: body.message }];

  const normalized = rawMessages
    .slice(-12) // короткая история — голос всё равно даёт куски по 1–2 предложения
    .map((m) => ({
      role: m?.role === 'assistant' ? 'assistant' : 'user',
      content: String(m?.content || '').trim().slice(0, 1500)
    }))
    .filter((m) => m.content);

  if (!normalized.length || normalized[normalized.length - 1].role !== 'user') {
    throw httpError(400, 'Last voice message must be a non-empty user message', 'invalid_messages');
  }

  return [{ role: 'system', content: SYSTEM_PROMPT }, ...normalized];
}

async function callLlm(config, model, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${config.openRouterBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.openRouterApiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': config.openRouterSiteUrl,
        'X-OpenRouter-Title': config.openRouterSiteTitle
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.6,
        max_tokens: 320
      }),
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    const wrapped = httpError(504, 'Upstream request timed out or failed', 'upstream_timeout');
    wrapped.retryable = true;
    wrapped.cause = error;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }

  const responseText = await response.text();
  let payload = null;
  try { payload = JSON.parse(responseText); } catch { /* noop */ }

  if (!response.ok) {
    const message = payload?.error?.message || `OpenRouter returned HTTP ${response.status}`;
    const error = httpError(response.status, message, 'openrouter_error');
    error.retryable =
      response.status === 408 ||
      response.status === 409 ||
      response.status === 429 ||
      response.status >= 500 ||
      isRoutingAvailabilityError(message);
    throw error;
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const error = httpError(502, 'OpenRouter returned empty content', 'empty_provider_response');
    error.retryable = true;
    throw error;
  }
  return { reply: content.trim(), usage: payload?.usage || null };
}

function isRoutingAvailabilityError(message) {
  return /no endpoints? (available|found)|no allowed providers/i.test(String(message || ''));
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// ------------------------------ Multipart parsing ------------------------------

async function readMultipartFile(request, maxBytes) {
  const contentType = String(request.headers['content-type'] || '');
  if (!/^multipart\/form-data/i.test(contentType)) {
    throw httpError(415, 'Content-Type must be multipart/form-data', 'invalid_content_type');
  }
  const Busboy = (await import('busboy')).default;
  const busboy = Busboy({
    headers: { 'content-type': contentType },
    limits: { fileSize: maxBytes, files: 1, fields: 8 }
  });

  const fields = {};
  const fileChunks = [];
  let fileMeta = null;
  let fileTooLarge = false;

  return await new Promise((resolve, reject) => {
    busboy.on('field', (name, value) => {
      if (name && typeof value === 'string' && value.length <= 240) {
        fields[name] = value;
      }
    });
    busboy.on('file', (name, stream, info) => {
      if (name !== 'audio') {
        stream.resume();
        return;
      }
      fileMeta = {
        filename: info.filename || null,
        mime: info.mimeType || null,
        encoding: info.encoding || null
      };
      stream.on('data', (chunk) => {
        fileChunks.push(chunk);
      });
      stream.on('limit', () => {
        fileTooLarge = true;
        stream.resume();
      });
    });
    busboy.on('error', (error) =>
      reject(httpError(400, `multipart parse error: ${error.message}`, 'multipart_error'))
    );
    busboy.on('finish', () => {
      if (fileTooLarge) {
        return reject(httpError(413, `Audio exceeds limit of ${maxBytes} bytes`, 'audio_too_large'));
      }
      if (!fileMeta) {
        return resolve({ fields, file: null });
      }
      const buffer = Buffer.concat(fileChunks);
      resolve({
        fields,
        file: { ...fileMeta, buffer, size: buffer.length }
      });
    });
    request.pipe(busboy);
  });
}
