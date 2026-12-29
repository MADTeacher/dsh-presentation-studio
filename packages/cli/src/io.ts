/**
 * Потоки вывода CLI. Команды пишут только через `Io` — так их легко вызывать
 * из тестов напрямую, без подмены `process.stdout`.
 *
 * @module io
 */

export interface Io {
  /** Основной результат (таблица, JSON, пути) — stdout. */
  out(text: string): void;
  /** Диагностика и ошибки — stderr. */
  err(text: string): void;
}

export const processIo: Io = {
  out(text: string): void {
    process.stdout.write(text);
  },
  err(text: string): void {
    process.stderr.write(text);
  },
};
