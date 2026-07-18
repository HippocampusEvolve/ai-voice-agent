// antonov-ai.ru audit log: единый JSONL-аппендер.
//
// Пишем в файл из переменной AUDIT_LOG_PATH (по умолчанию <serviceDir>/audit.jsonl).
// Если путь недоступен на запись (нет каталога / нет прав) — фолбэк на
// <serviceDir>/audit.jsonl и предупреждение в stderr один раз.
//
// Формат строки:
//   { ts, run_id, case, ...meta }
// Запрещено логировать содержимое запросов/ответов и любые поля с PII.

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const fallbackPath = resolve(dirname(fileURLToPath(import.meta.url)), 'audit.jsonl');
let resolvedPath = null;
let warnedFallback = false;

function targetPath() {
  if (resolvedPath) return resolvedPath;
  const env = (process.env.AUDIT_LOG_PATH || '').trim();
  resolvedPath = env || fallbackPath;
  return resolvedPath;
}

export function newRunId() {
  return randomUUID();
}

export async function appendAudit(entry) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    ...entry
  }) + '\n';

  const primary = targetPath();
  try {
    await mkdir(dirname(primary), { recursive: true });
    await appendFile(primary, line, 'utf8');
    return;
  } catch (error) {
    if (!warnedFallback) {
      console.warn(`[audit] cannot write to ${primary}: ${error.message}; falling back to ${fallbackPath}`);
      warnedFallback = true;
    }
  }
  try {
    await mkdir(dirname(fallbackPath), { recursive: true });
    await appendFile(fallbackPath, line, 'utf8');
  } catch (error) {
    console.error(`[audit] fallback write failed: ${error.message}`);
  }
}
