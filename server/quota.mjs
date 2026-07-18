// antonov-ai.ru OpenRouter quota tracker.
//
// In-process счётчик ошибок типа «free-tier лимит исчерпан». Работает на скользящем
// 15-минутном окне: если за окно набралось ≥ ERROR_THRESHOLD ошибок-индикаторов
// квоты — флаг `exhausted` поднимается. Сбрасывается естественно по истечении окна
// или принудительно после 00:00 UTC (когда OpenRouter обнуляет дневной лимит).
//
// Не персистится — после рестарта сервиса история теряется. Это ок: пользователю
// важен текущий статус, а не история.

const WINDOW_MS = 15 * 60 * 1000;
const ERROR_THRESHOLD = 4;
const HISTORY_RETENTION_MS = 60 * 60 * 1000;

let events = [];

const QUOTA_PATTERNS = [
  /rate limit exceeded/i,
  /free-models-per-(day|min)/i,
  /openrouter returned empty content/i,
  /no endpoints? (available|found)/i,
  /no allowed providers/i
];

export function isQuotaIndicator(message, status) {
  if (status === 429) return true;
  const s = String(message || '');
  return QUOTA_PATTERNS.some((p) => p.test(s));
}

export function recordQuotaError(reason, message) {
  const now = Date.now();
  events.push({
    ts: now,
    reason: String(reason || 'unknown').slice(0, 40),
    message: String(message || '').slice(0, 200)
  });
  // Удаляем всё старше HISTORY_RETENTION_MS, чтобы массив не разрастался.
  const cutoff = now - HISTORY_RETENTION_MS;
  if (events.length > 200 || (events[0] && events[0].ts < cutoff)) {
    events = events.filter((e) => e.ts > cutoff);
  }
}

export function getQuotaStatus() {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  const recent = events.filter((e) => e.ts > cutoff);
  const exhausted = recent.length >= ERROR_THRESHOLD;
  const lastEvent = recent.length ? recent[recent.length - 1] : null;
  return {
    exhausted,
    windowMinutes: WINDOW_MS / 60000,
    threshold: ERROR_THRESHOLD,
    recentErrors: recent.length,
    lastErrorAt: lastEvent ? new Date(lastEvent.ts).toISOString() : null,
    lastErrorReason: lastEvent ? lastEvent.reason : null,
    resetAtUtc: nextUtcMidnightIso(),
    resetMessage: 'Free-tier OpenRouter обнуляется в 00:00 UTC (03:00 МСК)'
  };
}

// Для тестов / диагностики.
export function _reset() {
  events = [];
}

function nextUtcMidnightIso() {
  const now = new Date();
  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0, 0, 0
  ));
  return next.toISOString();
}

// Удобный wrapper: вызвать в catch-блоке любого OpenRouter-вызова — сам определит,
// квота это или другая ошибка, и зарегистрирует только если квота.
export function maybeRecordFromError(reason, error) {
  if (!error) return false;
  const message = error.publicMessage || error.message;
  if (isQuotaIndicator(message, error.status)) {
    recordQuotaError(reason, message);
    return true;
  }
  return false;
}
