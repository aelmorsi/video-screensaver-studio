// Streaming building blocks shared by the writers. Nothing here holds a whole output in memory:
// sources are read in slices, results go to a ByteSink as they are produced.
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

export const CHUNK = 1 << 20; // 1 MiB read slices

export interface ByteSink {
  write(chunk: Uint8Array): Promise<void>;
}

/** Anything with a size and slice(), so File and Blob work in the browser, Blob in Node. */
export interface Source {
  size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export function bytesSource(b: Uint8Array): Source {
  return {
    size: b.length,
    slice: (s, e) => ({ arrayBuffer: async () => b.slice(s, e).buffer as ArrayBuffer }),
  };
}

export async function* readSlices(src: Source, chunk = CHUNK): AsyncGenerator<Uint8Array> {
  for (let off = 0; off < src.size; off += chunk) {
    yield new Uint8Array(await src.slice(off, Math.min(off + chunk, src.size)).arrayBuffer());
  }
}

/** Counts bytes going through and forwards them. */
export class CountingSink implements ByteSink {
  count = 0;
  private inner: ByteSink;
  constructor(inner: ByteSink) { this.inner = inner; }
  async write(c: Uint8Array) { this.count += c.length; await this.inner.write(c); }
}

/** Collects into memory. Only for tests and small outputs. */
export class MemorySink implements ByteSink {
  parts: Uint8Array[] = [];
  async write(c: Uint8Array) { this.parts.push(c.slice()); }
  bytes(): Uint8Array {
    const n = this.parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

export class CancelledError extends Error { constructor() { super('cancelled'); } }

export interface Progress { (done: number, total: number): void }

export interface RunOptions { signal?: AbortSignal; onProgress?: Progress }

export function checkCancel(signal?: AbortSignal) {
  if (signal?.aborted) throw new CancelledError();
}

/**
 * fflate's Zip emits chunks synchronously while we push. They are queued and drained to the async
 * sink after every push, so memory stays at about one slice plus deflate state.
 */
export class ZipStreamWriter {
  private zip: Zip;
  private queue: Uint8Array[] = [];
  private error: unknown = null;
  private finished = false;
  private sink: ByteSink;
  private mtime: Date;
  constructor(sink: ByteSink, mtime = new Date()) {
    this.sink = sink;
    this.mtime = mtime;
    this.zip = new Zip((err, data, final) => {
      if (err) { this.error = err; return; }
      if (data.length) this.queue.push(data);
      if (final) this.finished = true;
    });
  }

  private async drain() {
    if (this.error) throw this.error;
    while (this.queue.length) await this.sink.write(this.queue.shift()!);
  }

  async addFile(name: string, src: Source, deflate: boolean, opt: RunOptions = {}, onBytes?: (n: number) => void) {
    const entry = deflate ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    entry.mtime = this.mtime;
    this.zip.add(entry);
    if (src.size === 0) { entry.push(new Uint8Array(0), true); await this.drain(); return; }
    let read = 0;
    for await (const part of readSlices(src)) {
      checkCancel(opt.signal);
      read += part.length;
      entry.push(part, read === src.size);
      onBytes?.(part.length);
      await this.drain();
    }
  }

  /** Low level: open an entry and push chunks yourself (the last push must set final). */
  beginEntry(name: string, deflate: boolean) {
    const entry = deflate ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    entry.mtime = this.mtime;
    this.zip.add(entry);
    return {
      push: async (chunk: Uint8Array, final: boolean) => { entry.push(chunk, final); await this.drain(); },
    };
  }

  /** Entry from an async iterable of unknown length (one chunk lookahead to flag the final push). */
  async addIterable(name: string, it: AsyncIterable<Uint8Array>, deflate: boolean) {
    const entry = deflate ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    entry.mtime = this.mtime;
    this.zip.add(entry);
    let prev: Uint8Array | null = null;
    for await (const c of it) {
      if (prev) { entry.push(prev, false); await this.drain(); }
      prev = c;
    }
    entry.push(prev ?? new Uint8Array(0), true);
    await this.drain();
  }

  async end() {
    this.zip.end();
    await this.drain();
    if (!this.finished) throw new Error('zip did not finish');
  }
}

/**
 * Streaming AES-256-CBC with PKCS7 using WebCrypto (SPEC 4.5). WebCrypto pads every call, so for
 * every non final chunk the trailing padding block is dropped and the last real ciphertext block
 * becomes the IV of the next call. Only finish() keeps PKCS7 padding.
 */
export class CbcEncryptStream {
  private pending = new Uint8Array(0);
  private key: CryptoKey;
  private iv: Uint8Array;
  private constructor(key: CryptoKey, iv: Uint8Array) { this.key = key; this.iv = iv; }

  static async create(rawKey: Uint8Array, iv: Uint8Array) {
    const key = await crypto.subtle.importKey('raw', rawKey as BufferSource, { name: 'AES-CBC' }, false, ['encrypt']);
    return new CbcEncryptStream(key, iv.slice());
  }

  private async enc(data: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: this.iv as BufferSource }, this.key, data as BufferSource));
  }

  async push(data: Uint8Array): Promise<Uint8Array> {
    const all = new Uint8Array(this.pending.length + data.length);
    all.set(this.pending); all.set(data, this.pending.length);
    const full = all.length - (all.length % 16);
    this.pending = all.slice(full);
    if (full === 0) return new Uint8Array(0);
    const out = (await this.enc(all.subarray(0, full))).subarray(0, full);
    this.iv = out.slice(full - 16, full);
    return out;
  }

  async finish(): Promise<Uint8Array> {
    const out = await this.enc(this.pending);
    this.pending = new Uint8Array(0);
    return out;
  }
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
