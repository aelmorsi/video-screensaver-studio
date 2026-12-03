// Output A writers.
//  - writeSidecarZip (default, DECISIONS D3): ZIP with the untouched stub as <Name>.scr and a
//    <Name>.content folder next to it. The stub signature stays valid.
//  - writeEmbeddedScr (advanced, SPEC 3.6): stub + STORE zip + 32 byte trailer in one .scr file.
//    Appending breaks any existing Authenticode signature on the stub.
import type { ScreensaverConfig } from './config';
import { carrierLayout } from './authenticode';
import { validateConfig } from './config';
import {
  type ByteSink, type Source, type RunOptions, CountingSink, ZipStreamWriter, checkCancel,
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

/**
 * Payload version 2 (signed player, DECISIONS D9): the zip bytes are XORed with this position
 * based mask. Windows 26100 reports a signature as malformed when its certificate table contains
 * readable ZIP structures; the mask hides them. Not a security measure.
 */
export const maskByte = (i: number) => (i * 167 + 0x5a) & 0xff;

/**
 * Largest certificate table Windows accepted in CI (Windows build 26100): 63 MiB was Valid,
 * 65 MiB malformed, 127 MiB and more HashMismatch, so there is a 64 MiB cap. Above this the writer
 * removes the signature and writes a plain unsigned file instead (a broken signature looks worse
 * to antivirus engines than none).
 */
export const MAX_SIGNED_TABLE = 63 * 1024 * 1024;
/** Media budget that keeps a signed .scr signed (table minus certificates and zip overhead). */
export const SIGNED_MEDIA_LIMIT = 62 * 1024 * 1024;

class MaskSink implements ByteSink {
  private pos = 0;
  private inner: ByteSink;
  constructor(inner: ByteSink) { this.inner = inner; }
  async write(b: Uint8Array) {
    const m = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) m[i] = b[i] ^ maskByte(this.pos + i);
    this.pos += b.length;
    await this.inner.write(m);
  }
}

export function buildTrailer(payloadOffset: number, payloadLength: number, version = 1): Uint8Array {
  const t = new Uint8Array(TRAILER_SIZE);
  const dv = new DataView(t.buffer);
  t.set(new TextEncoder().encode(TRAILER_MAGIC), 0);
  dv.setUint32(8, version, true); // 1 plain, 2 masked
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

/** Where the Authenticode certificate table sits in a PE file, if it is signed. */
export interface SignatureInfo { dirOffset: number; certOffset: number; certSize: number; checksumOffset: number }

/** PE image checksum (ImageHlp CheckSumMappedFile): 16 bit one's complement sum + file length. */
export class PeChecksumSink implements ByteSink {
  private sum = 0;
  private pos = 0;
  private odd = -1; // pending low byte when a chunk ended on an odd offset
  private skipAt: number;
  constructor(skipAt: number) { this.skipAt = skipAt; }
  async write(b: Uint8Array) {
    for (let i = 0; i < b.length; i++, this.pos++) {
      const v = this.pos >= this.skipAt && this.pos < this.skipAt + 4 ? 0 : b[i];
      if (this.odd < 0) this.odd = v;
      else { this.sum += this.odd | (v << 8); this.odd = -1; }
    }
    if (this.sum > 2 ** 50) this.fold();
  }
  private fold() { while (this.sum > 0xffff) this.sum = (this.sum % 0x10000) + Math.floor(this.sum / 0x10000); }
  value() {
    if (this.odd >= 0) { this.sum += this.odd; this.odd = -1; }
    this.fold();
    return (this.sum + this.pos) >>> 0;
  }
}

export function findSignature(pe: Uint8Array): SignatureInfo | null {
  if (pe.length < 64 || pe[0] !== 0x4d || pe[1] !== 0x5a) return null;
  const dv = new DataView(pe.buffer, pe.byteOffset, pe.byteLength);
  const peOff = dv.getUint32(0x3c, true);
  if (peOff + 24 + 2 > pe.length || dv.getUint32(peOff, true) !== 0x00004550) return null;
  const magic = dv.getUint16(peOff + 24, true);
  const dirOffset = peOff + 24 + (magic === 0x20b ? 112 : 96) + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY
  if (dirOffset + 8 > pe.length) return null;
  const certOffset = dv.getUint32(dirOffset, true), certSize = dv.getUint32(dirOffset + 4, true);
  if (!certOffset || !certSize || certOffset + certSize !== pe.length) return null;
  if (dv.getUint32(certOffset, true) !== certSize) return null; // one WIN_CERTIFICATE spanning the table
  return { dirOffset, certOffset, certSize, checksumOffset: peOff + 24 + 64 };
}

const zeroSource = (size: number): Source => ({ size, slice: (s, e) => ({ arrayBuffer: async () => new ArrayBuffer(Math.max(0, Math.min(e, size) - s)) }) });

async function writePayloadZip(p: PackageInput, sink: ByteSink, opt: RunOptions, tick?: (n: number) => void, dry = false) {
  // Fixed mtime: the player ignores it, and identical input then gives an identical .scr
  // (reproducible builds, stable player cache folder, stable hashes in the cross tests).
  const zip = new ZipStreamWriter(sink, new Date(2020, 0, 1));
  const cfg = configBytes(p.config);
  await zip.addFile('config.json', { size: cfg.length, slice: (s, e) => ({ arrayBuffer: async () => cfg.slice(s, e).buffer as ArrayBuffer }) }, false, opt);
  for (const m of p.media) await zip.addFile(m.path, dry ? zeroSource(m.src.size) : m.src, false, opt, tick);
  await zip.end();
}

/**
 * stub bytes, then a STORE zip with config.json + media/*, then the trailer. Returns the file size.
 * Signed stub (DECISIONS D9): the certificate table is rebuilt so an extra, unsigned certificate in
 * the PKCS#7 carries [trailer][zip]; the security directory Size and the PE checksum are updated.
 * None of these bytes are covered by the Authenticode digest, so the signature stays valid.
 */
export async function writeEmbeddedScr(p: PackageInput, sink: ByteSink, opt: RunOptions = {}): Promise<number> {
  assertPackageInput(p);
  const total = totalBytes(p);
  let done = 0;
  const tick = (n: number) => { done += n; opt.onProgress?.(done, total); };
  const stubAll = new Uint8Array(await p.stub.slice(0, p.stub.size).arrayBuffer());
  const sig = findSignature(stubAll);

  if (!sig) {
    const out = new CountingSink(sink);
    checkCancel(opt.signal);
    await out.write(stubAll);
    tick(stubAll.length);
    const payloadOffset = out.count;
    await writePayloadZip(p, out, opt, tick);
    await out.write(buildTrailer(payloadOffset, out.count - payloadOffset));
    return out.count;
  }

  // ZIP STORE length does not depend on the bytes: a dry run over zero-filled sources of the same
  // sizes gives the exact length before anything is written.
  const counter = new CountingSink({ write: async () => {} });
  await writePayloadZip(p, counter, opt, undefined, true);
  const zipLen = counter.count;
  const lay = carrierLayout(stubAll.subarray(sig.certOffset), TRAILER_SIZE + zipLen);
  if (lay.tableSize > MAX_SIGNED_TABLE) {
    // Too large to stay signed: drop the certificate table, then the plain (version 1) layout.
    const bare = stubAll.slice(0, sig.certOffset);
    const bv = new DataView(bare.buffer);
    bv.setUint32(sig.dirOffset, 0, true); bv.setUint32(sig.dirOffset + 4, 0, true);
    bv.setUint32(sig.checksumOffset, 0, true);
    const out = new CountingSink(sink);
    checkCancel(opt.signal);
    await out.write(bare);
    tick(stubAll.length);
    const payloadOffset = out.count;
    await writePayloadZip(p, out, opt, tick);
    await out.write(buildTrailer(payloadOffset, out.count - payloadOffset));
    return out.count;
  }
  const pe = stubAll.slice(0, sig.certOffset);
  const dv = new DataView(pe.buffer);
  dv.setUint32(sig.dirOffset + 4, lay.tableSize, true);
  const trailerAt = sig.certOffset + lay.head.length;
  const trailer = buildTrailer(trailerAt + TRAILER_SIZE, zipLen, 2);

  const emit = async (target: ByteSink, progress: boolean) => {
    const out = new CountingSink(target);
    checkCancel(opt.signal);
    await out.write(pe);
    await out.write(lay.head);
    if (progress) tick(stubAll.length);
    await out.write(trailer);
    const zipStart = out.count;
    await writePayloadZip(p, new MaskSink(out), opt, progress ? tick : undefined);
    if (out.count - zipStart !== zipLen) throw new Error('payload size changed while writing');
    if (lay.valuePad) await out.write(new Uint8Array(lay.valuePad));
    await out.write(lay.tail);
    return out.count;
  };
  // Pass 1: PE checksum of the final file (outside the digest; a stale one is an AV heuristic flag).
  const ck = new PeChecksumSink(sig.checksumOffset);
  await emit(ck, false);
  dv.setUint32(sig.checksumOffset, ck.value(), true);
  return emit(sink, true);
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
