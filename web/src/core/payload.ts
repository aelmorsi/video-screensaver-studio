// Output A writers.
//  - writeSidecarZip (default, DECISIONS D3): ZIP with the untouched stub as <Name>.scr and a
//    <Name>.content folder next to it. The stub signature stays valid.
//  - writeEmbeddedScr (advanced, SPEC 3.6): stub + STORE zip + 32 byte trailer in one .scr file.
//    Appending breaks any existing Authenticode signature on the stub.
import type { ScreensaverConfig } from './config';
import { validateConfig } from './config';
import {
  type ByteSink, type Source, type RunOptions, CountingSink, ZipStreamWriter, readSlices, checkCancel,
} from './stream';

export interface MediaFile { path: string; src: Source }

export interface PackageInput {
  config: ScreensaverConfig;
  stub: Source;
  media: MediaFile[];
}

export const TRAILER_MAGIC = 'VSSPAYLD';
export const TRAILER_SIZE = 32;

export function assertPackageInput(p: PackageInput) {
  const v = validateConfig(p.config);
  if (v.errors.length) throw new Error('config invalid: ' + v.errors.join('; '));
  const paths = new Set(p.media.map(m => m.path));
  for (const it of p.config.items) {
    if (!paths.has(it.file)) throw new Error(`media missing for ${it.file}`);
  }
  if (paths.size !== p.media.length) throw new Error('duplicate media paths');
}

export function configBytes(c: ScreensaverConfig): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(c, null, 2));
}

function totalBytes(p: PackageInput) {
  return p.stub.size + p.media.reduce((a, m) => a + m.src.size, 0);
}

export function buildTrailer(payloadOffset: number, payloadLength: number): Uint8Array {
  const t = new Uint8Array(TRAILER_SIZE);
  const dv = new DataView(t.buffer);
  t.set(new TextEncoder().encode(TRAILER_MAGIC), 0);
  dv.setUint32(8, 1, true); // version
  dv.setUint32(12, 0, true); // reserved
  dv.setBigUint64(16, BigInt(payloadOffset), true);
  dv.setBigUint64(24, BigInt(payloadLength), true);
  return t;
}

export function parseTrailer(t: Uint8Array): { version: number; offset: number; length: number } | null {
  if (t.length !== TRAILER_SIZE) return null;
  if (new TextDecoder().decode(t.subarray(0, 8)) !== TRAILER_MAGIC) return null;
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  return {
    version: dv.getUint32(8, true),
    offset: Number(dv.getBigUint64(16, true)),
    length: Number(dv.getBigUint64(24, true)),
  };
}

/** stub bytes, then a STORE zip with config.json + media/*, then the trailer. Returns the file size. */
export async function writeEmbeddedScr(p: PackageInput, sink: ByteSink, opt: RunOptions = {}): Promise<number> {
  assertPackageInput(p);
  const total = totalBytes(p);
  let done = 0;
  const tick = (n: number) => { done += n; opt.onProgress?.(done, total); };
  const out = new CountingSink(sink);
  for await (const part of readSlices(p.stub)) {
    checkCancel(opt.signal);
    await out.write(part);
    tick(part.length);
  }
  const payloadOffset = out.count;
  // Fixed mtime: the player ignores it, and identical input then gives an identical .scr
  // (reproducible builds, stable player cache folder, stable hashes in the cross tests).
  const zip = new ZipStreamWriter(out, new Date(2020, 0, 1));
  const cfg = configBytes(p.config);
  await zip.addFile('config.json', { size: cfg.length, slice: (s, e) => ({ arrayBuffer: async () => cfg.slice(s, e).buffer as ArrayBuffer }) }, false, opt);
  for (const m of p.media) await zip.addFile(m.path, m.src, false, opt, tick);
  await zip.end();
  const payloadLength = out.count - payloadOffset;
  await out.write(buildTrailer(payloadOffset, payloadLength));
  return out.count;
}

/** ZIP: <Name>.scr (untouched stub) + <Name>.content/config.json + <Name>.content/media/*. */
export async function writeSidecarZip(p: PackageInput, sink: ByteSink, opt: RunOptions = {}): Promise<number> {
  assertPackageInput(p);
  const total = totalBytes(p);
  let done = 0;
  const tick = (n: number) => { done += n; opt.onProgress?.(done, total); };
  const out = new CountingSink(sink);
  const zip = new ZipStreamWriter(out);
  const base = p.config.name;
  await zip.addFile(`${base}.scr`, p.stub, true, opt, tick);
  const cfg = configBytes(p.config);
  await zip.addFile(`${base}.content/config.json`, { size: cfg.length, slice: (s, e) => ({ arrayBuffer: async () => cfg.slice(s, e).buffer as ArrayBuffer }) }, true, opt);
  // Media is already compressed (JPG/PNG/MP4), deflate would burn CPU for nothing.
  for (const m of p.media) await zip.addFile(`${base}.content/${m.path}`, m.src, false, opt, tick);
  await zip.end();
  return out.count;
}

/** The single-file .scr as a Blob-backed Source (used inside the Intune package). */
export async function embeddedScrSource(p: PackageInput, opt: RunOptions = {}): Promise<Source> {
  const parts: Uint8Array[] = [];
  await writeEmbeddedScr(p, { write: async c => { parts.push(c.slice()); } }, opt);
  return new Blob(parts as BlobPart[]) as unknown as Source;
}
