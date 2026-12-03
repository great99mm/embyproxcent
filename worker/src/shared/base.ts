import {ZodError} from 'zod';

export interface Env {
  DB: D1Database;
  MASTER_KEY: string;
  ADMIN_BOOTSTRAP_PASSWORD?: string;
  ASSETS?: Fetcher;
}
export type Row = Record<string, string | number | null>;
export const now = () => Math.floor(Date.now() / 1000);
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'INVALID_REQUEST',
  ) {
    super(message);
  }
}
export function check(
  condition: unknown,
  message: string,
  status = 400,
  code?: string,
): asserts condition {
  if (!condition) throw new HttpError(status, message, code);
}
export const stmt = (db: D1Database, sql: string, ...args: unknown[]) =>
  db.prepare(sql).bind(...args);
export async function rows<T = Row>(db: D1Database, sql: string, ...args: unknown[]) {
  return (await stmt(db, sql, ...args).all<T>()).results;
}
export async function one<T = Row>(db: D1Database, sql: string, ...args: unknown[]) {
  return stmt(db, sql, ...args).first<T>();
}
export function success(data: unknown, headers?: HeadersInit) {
  const h = new Headers(headers);
  h.set('Cache-Control', 'no-store');
  return Response.json({ok: true, data}, {headers: h});
}
export function failure(error: unknown) {
  let e = error;
  if (e instanceof ZodError) {
    const detail = e.issues
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('；');
    e = new HttpError(400, '字段格式不正确：' + detail);
  }
  if (
    e instanceof Error &&
    /UNIQUE constraint failed|FOREIGN KEY constraint failed/.test(e.message)
  ) {
    e = new HttpError(409, '记录重复或关联对象不存在', 'CONFLICT');
  }
  if (!(e instanceof HttpError)) {
    console.error('请求处理失败', e instanceof Error ? e.name : '未知错误');
    e = new HttpError(500, '服务暂时不可用', 'INTERNAL_ERROR');
  }
  const {status, message, code} = e as HttpError;
  return Response.json(
    {ok: false, error: message, code},
    {status, headers: {'Cache-Control': 'no-store'}},
  );
}
// 结构化消息流式限长，避免客户端用缺失或伪造的 Content-Length 耗尽内存。
export async function readBytes(body: ReadableStream<Uint8Array> | null, max: number) {
  const reader = body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > max) {
          void reader.cancel().catch(() => {});
          throw new HttpError(413, '结构化消息过大');
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const buffer = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer;
}
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'JSON 格式无效');
  }
}
export async function body(req: Request) {
  return parseJson(new TextDecoder().decode(await readBytes(req.body, 2 * 1024 * 1024)));
}
