// Core tests. Independent checks use node:crypto and fflate's sync unzip, not the code under test.
import { describe, it, expect } from 'vitest';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { defaultConfig, validateConfig, type ScreensaverConfig } from './config';
import { placeItem } from './previewMath';
import { CbcEncryptStream, MemorySink, bytesSource, concat } from './stream';
import { writeEmbeddedScr, writeSidecarZip, parseTrailer, findSignature, maskByte, TRAILER_SIZE, type PackageInput } from './payload';
import { writeIntuneWin, writePackageFolderZip } from './intunewin';
import { installCmd, intuneValues, uninstallCommand } from './scripts';

const golden = JSON.parse(readFileSync(new URL('../../../tests/golden/preview-math.json', import.meta.url), 'utf8'));

function sampleInput(): PackageInput {
  const c: ScreensaverConfig = { ...defaultConfig(), name: 'Lobby', vendor: 'Contoso', version: '1.2.0' };
  const img = new Uint8Array(randomBytes(300_000));
  const vid = new Uint8Array(randomBytes(2_500_000)); // spans several 1 MiB slices
  c.items = [
    { type: 'image', file: 'media/001.jpg', durationSec: 8, fit: 'cover', zoom: 1, offsetX: 0, offsetY: 0, kenBurns: false },
    { type: 'video', file: 'media/intro.mp4', fit: 'contain', zoom: 1.1, offsetX: 0.02, offsetY: 0, repeat: 1, muted: true },
  ];
  const stub = new Uint8Array(randomBytes(150_000));
  stub[0] = 0x4d; stub[1] = 0x5a; // "MZ"
  return { config: c, stub: bytesSource(stub), media: [{ path: 'media/001.jpg', src: bytesSource(img) }, { path: 'media/intro.mp4', src: bytesSource(vid) }] };
}

async function bytesOf(src: { size: number; slice(s: number, e: number): { arrayBuffer(): Promise<ArrayBuffer> } }) {
  return new Uint8Array(await src.slice(0, src.size).arrayBuffer());
}

const opts = { timeoutSec: 300, passwordOnResume: true };

describe('preview math (golden)', () => {
  it(`matches ${golden.cases.length} golden cases`, () => {
    for (const c of golden.cases) {
      const r = placeItem(c.W, c.H, c.w, c.h, c.fit, c.zoom, c.offsetX, c.offsetY);
      for (const k of ['x', 'y', 'w', 'h'] as const) expect(Math.abs(r[k] - c.expect[k])).toBeLessThanOrEqual(golden.tolerancePx);
    }
  });
});

describe('config validation', () => {
  it('accepts the sample and rejects bad values', () => {
    expect(validateConfig(sampleInput().config).errors).toEqual([]);
    const bad = { ...sampleInput().config, vendor: 'Con"toso', items: [{ type: 'image', file: '../x.jpg' }] };
    const v = validateConfig(bad);
    expect(v.errors.length).toBeGreaterThanOrEqual(2);
    expect(v.badItems).toEqual([0]);
  });
});

describe('streaming AES-CBC', () => {
  it('chunked output equals one shot output for odd chunk sizes', async () => {
    const key = randomBytes(32), iv = randomBytes(16);
    const data = randomBytes(100_003);
    const oneShot = (() => { const c = createCipheriv('aes-256-cbc', key, iv); return concat(c.update(data), c.final()); })();
    for (const step of [1, 15, 16, 17, 4096, 65_537]) {
      const s = await CbcEncryptStream.create(new Uint8Array(key), new Uint8Array(iv));
      const parts: Uint8Array[] = [];
      for (let o = 0; o < data.length; o += step) parts.push(await s.push(new Uint8Array(data.subarray(o, o + step))));
      parts.push(await s.finish());
      expect(Buffer.from(concat(...parts)).equals(Buffer.from(oneShot))).toBe(true);
    }
  });
  it('handles exactly block aligned input (full padding block)', async () => {
    const key = randomBytes(32), iv = randomBytes(16), data = randomBytes(64);
    const c = createCipheriv('aes-256-cbc', key, iv);
    const ref = concat(c.update(data), c.final());
    const s = await CbcEncryptStream.create(new Uint8Array(key), new Uint8Array(iv));
    const out = concat(await s.push(new Uint8Array(data)), await s.finish());
    expect(Buffer.from(out).equals(Buffer.from(ref))).toBe(true);
    expect(out.length).toBe(80);
  });
});

describe('Output A embedded payload', () => {
  it('round trips: stub intact, trailer valid, zip readable', async () => {
    const p = sampleInput();
    const sink = new MemorySink();
    const size = await writeEmbeddedScr(p, sink);
    const f = sink.bytes();
    expect(f.length).toBe(size);
    const stub = await bytesOf(p.stub);
    expect(Buffer.from(f.subarray(0, stub.length)).equals(Buffer.from(stub))).toBe(true);
    const t = parseTrailer(f.subarray(f.length - TRAILER_SIZE))!;
    expect(t.version).toBe(1);
    expect(t.offset).toBe(stub.length);
    expect(t.offset + t.length).toBe(f.length - TRAILER_SIZE);
    const files = unzipSync(f.subarray(t.offset, t.offset + t.length));
    expect(Object.keys(files).sort()).toEqual(['config.json', 'media/001.jpg', 'media/intro.mp4']);
    expect(JSON.parse(new TextDecoder().decode(files['config.json'])).name).toBe('Lobby');
    expect(Buffer.from(files['media/intro.mp4']).equals(Buffer.from(await bytesOf(p.media[1].src)))).toBe(true);
  });
  it('payload entries are STORE so the player can read them by offset', async () => {
    const sink = new MemorySink();
    await writeEmbeddedScr(sampleInput(), sink);
    const f = Buffer.from(sink.bytes());
    // every local file header (PK\x03\x04) after the stub must use method 0
    let i = f.indexOf('PK\x03\x04', 150_000, 'latin1');
    let n = 0;
    while (i >= 0) { expect(f.readUInt16LE(i + 8)).toBe(0); n++; i = f.indexOf('PK\x03\x04', i + 4, 'latin1'); }
    expect(n).toBe(3);
  });
});

describe('Output A sidecar zip (default)', () => {
  it('contains the untouched stub and the content folder', async () => {
    const p = sampleInput();
    const sink = new MemorySink();
    await writeSidecarZip(p, sink);
    const files = unzipSync(sink.bytes());
    expect(Object.keys(files).sort()).toEqual(['Lobby.content/config.json', 'Lobby.content/media/001.jpg', 'Lobby.content/media/intro.mp4', 'Lobby.scr']);
    expect(Buffer.from(files['Lobby.scr']).equals(Buffer.from(await bytesOf(p.stub)))).toBe(true);
  });
});

describe('Output B .intunewin', () => {
  it('decrypts with an independent implementation: HMAC, digest, size and contents', async () => {
    const p = sampleInput();
    const progress: [number, number][] = [];
    const sink = new MemorySink();
    const r = await writeIntuneWin(p, opts, sink, { onProgress: (d, t) => progress.push([d, t]) });
    const outer = unzipSync(sink.bytes());
    expect(Object.keys(outer).sort()).toEqual(['IntuneWinPackage/Contents/IntunePackage.intunewin', 'IntuneWinPackage/Metadata/Detection.xml']);
    const xml = new TextDecoder().decode(outer['IntuneWinPackage/Metadata/Detection.xml']);
    const tag = (n: string) => xml.match(new RegExp(`<${n}>([^<]*)</${n}>`))![1];
    const enc = Buffer.from(outer['IntuneWinPackage/Contents/IntunePackage.intunewin']);
    const key = Buffer.from(tag('EncryptionKey'), 'base64');
    const macKey = Buffer.from(tag('MacKey'), 'base64');
    const iv = Buffer.from(tag('InitializationVector'), 'base64');
    expect(enc.subarray(32, 48).equals(iv)).toBe(true);
    const mac = createHmac('sha256', macKey).update(enc.subarray(32)).digest();
    expect(mac.equals(enc.subarray(0, 32))).toBe(true);
    expect(mac.toString('base64')).toBe(tag('Mac'));
    const d = createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([d.update(enc.subarray(48)), d.final()]);
    expect(plain.length).toBe(Number(tag('UnencryptedContentSize')));
    expect(createHash('sha256').update(plain).digest('base64')).toBe(tag('FileDigest'));
    expect(tag('ProfileIdentifier')).toBe('ProfileVersion1');
    expect(tag('SetupFile')).toBe('install.cmd');
    expect(tag('Name')).toBe('install.cmd');
    const inner = unzipSync(new Uint8Array(plain));
    expect(Object.keys(inner).sort()).toEqual(['Lobby.scr', 'install.cmd']);
    // The packaged .scr is the single-file output: stub first, payload trailer last.
    const scr = Buffer.from(inner['Lobby.scr']);
    const stub = Buffer.from(await bytesOf(p.stub));
    expect(scr.subarray(0, stub.length).equals(stub)).toBe(true);
    const t = parseTrailer(new Uint8Array(scr.subarray(scr.length - TRAILER_SIZE)));
    expect(t?.offset).toBe(stub.length);
    const emb = new MemorySink();
    await writeEmbeddedScr(p, emb);
    expect(scr.equals(Buffer.from(emb.bytes()))).toBe(true);
    expect(r.size).toBe(sink.bytes().length);
    const [doneLast, totalLast] = progress.at(-1)!;
    expect(doneLast).toBe(totalLast);
  });
  it('package folder zip has the same file set', async () => {
    const sink = new MemorySink();
    await writePackageFolderZip(sampleInput(), opts, sink);
    expect(Object.keys(unzipSync(sink.bytes())).sort()).toEqual(['Lobby.scr', 'install.cmd']);
  });
  it('cancels', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(writeIntuneWin(sampleInput(), opts, new MemorySink(), { signal: ac.signal })).rejects.toThrow('cancelled');
  });
});

describe('scripts', () => {
  it('install.cmd copies the single .scr to System32 with CRLF and returns the copy result', () => {
    const s = installCmd(sampleInput().config);
    expect(s.includes('\r\n')).toBe(true);
    expect(s).toContain('copy /y "Lobby.scr" "%SystemRoot%\\System32\\"');
    expect(s).toContain('exit /b %errorlevel%');
    expect(s).not.toMatch(/powershell/i);
  });
  it('intune values match the file detection', () => {
    const c = sampleInput().config;
    const v = intuneValues(c, opts);
    expect(v.installCommand).toBe('%windir%\\sysnative\\cmd.exe /c install.cmd');
    expect(v.uninstallCommand).toBe('%windir%\\sysnative\\cmd.exe /c del /f /q %SystemRoot%\\System32\\Lobby.scr');
    expect(uninstallCommand({ ...c, name: 'My Saver' })).toContain('"%SystemRoot%\\System32\\My Saver.scr"');
    expect(v.detection).toContain('File or folder: Lobby.scr');
    expect(v.policy).toContain('300 seconds');
  });
});

describe('publish script', async () => {
  const { publishPs1, publishFileName } = await import('./publish');
  it('fills every placeholder and matches the Intune values', () => {
    const c = sampleInput().config;
    const s = publishPs1(c);
    expect(s).not.toMatch(/__[A-Z]+__/);
    expect(s.includes('\r\n')).toBe(true);
    expect(s).toContain("Install     = '%windir%\\sysnative\\cmd.exe /c install.cmd'");
    expect(s).toContain("Uninstall   = '%windir%\\sysnative\\cmd.exe /c del /f /q %SystemRoot%\\System32\\Lobby.scr'");
    expect(s).toContain("ScrFile     = 'Lobby.scr'");
    expect(publishFileName(c)).toBe('Publish-Lobby.ps1');
  });
});

/** DER helpers for a minimal, structurally valid PKCS#7 SignedData. */
const tlv = (tag: number, ...c: Uint8Array[]) => {
  const body = Buffer.concat(c);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return new Uint8Array(Buffer.concat([Buffer.from([tag, ...len]), body]));
};
const raw = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

/** PE32+ whose security directory points at one WIN_CERTIFICATE (PKCS#7 SignedData) at EOF. */
function fakeSignedPe() {
  const headLen = 0x400, pe = 0x80;
  const signerCert = tlv(0x30, randomBytes(700)), signerInfos = tlv(0x31, tlv(0x30, randomBytes(300)));
  const sd = tlv(0x30, raw('020101'), tlv(0x31), tlv(0x30, raw('06092a864886f70d010701')), tlv(0xa0, signerCert), signerInfos);
  const p7 = tlv(0x30, raw('06092a864886f70d010702'), tlv(0xa0, sd));
  const certLen = 8 + p7.length + ((8 - ((8 + p7.length) % 8)) % 8);
  const f = new Uint8Array(headLen + certLen);
  const dv = new DataView(f.buffer);
  f.set(randomBytes(headLen - 0x200), 0x200); // "code" covered by the digest
  f[0] = 0x4d; f[1] = 0x5a; dv.setUint32(0x3c, pe, true);
  dv.setUint32(pe, 0x00004550, true); dv.setUint16(pe + 24, 0x20b, true);
  const dir = pe + 24 + 112 + 32;
  dv.setUint32(dir, headLen, true); dv.setUint32(dir + 4, certLen, true);
  dv.setUint32(headLen, certLen, true); dv.setUint16(headLen + 4, 0x0200, true); dv.setUint16(headLen + 6, 0x0002, true);
  f.set(p7, headLen + 8);
  return { f, dir, head: headLen, certLen, signerCert, signerInfos };
}

describe('signed stub keeps its Authenticode signature (D9)', () => {
  it('carries the payload in an extra certificate inside the PKCS#7', async () => {
    const { f: stub, dir, head, certLen, signerCert, signerInfos } = fakeSignedPe();
    expect(findSignature(stub)).toMatchObject({ dirOffset: dir, certOffset: head, certSize: certLen });
    const p = { ...sampleInput(), stub: bytesSource(stub) };
    const sink = new MemorySink();
    const size = await writeEmbeddedScr(p, sink);
    const out = sink.bytes();
    expect(out.length).toBe(size);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const table = dv.getUint32(dir + 4, true);
    expect(head + table).toBe(out.length);          // table ends at EOF
    expect(dv.getUint32(head, true)).toBe(table);   // dwLength matches the directory
    expect(table % 8).toBe(0);
    // Every byte the Authenticode digest covers is unchanged (all bytes before the table except
    // the checksum and the security directory size).
    const a = Buffer.from(stub.subarray(0, head)), b = Buffer.from(out.subarray(0, head));
    for (const x of [a, b]) { x.writeUInt32LE(0, dir + 4); x.writeUInt32LE(0, 0x80 + 24 + 64); }
    expect(a.equals(b)).toBe(true);
    // The PKCS#7 is exact DER (no data after it beyond <8 zero bytes): outer length + pad = table.
    const p7 = out.subarray(head + 8);
    expect(p7[0]).toBe(0x30); expect(p7[1]).toBe(0x84 - 1); // 3 byte long form for this size
    const derLen = 2 + 3 + ((p7[2] << 16) | (p7[3] << 8) | p7[4]);
    expect(8 + derLen).toBe(table);                 // nothing after the DER (MS13-098)
    // The signer certificate and signer infos are carried over byte for byte.
    expect(Buffer.from(p7).includes(Buffer.from(signerCert))).toBe(true);
    expect(Buffer.from(p7).includes(Buffer.from(signerInfos))).toBe(true);
    // Trailer inside the table points at the zip right after it, and the zip unzips.
    const at = Buffer.from(out).indexOf('VSSPAYLD', head, 'latin1');
    const t = parseTrailer(out.subarray(at, at + TRAILER_SIZE))!;
    expect(t.offset).toBe(at + TRAILER_SIZE);
    expect(t.version).toBe(2);
    const masked = out.subarray(t.offset, t.offset + t.length);
    expect(Buffer.from(masked).includes(Buffer.from('PK\x03\x04', 'latin1'))).toBe(false); // no visible zip
    const files = unzipSync(masked.map((x, i) => x ^ maskByte(i)));
    expect(Object.keys(files).sort()).toEqual(['config.json', 'media/001.jpg', 'media/intro.mp4']);
  });
  it('derLength uses the minimal DER form', async () => {
    const { derLength } = await import('./authenticode');
    expect(derLength(0x7f)).toEqual([0x7f]);
    expect(derLength(0x80)).toEqual([0x81, 0x80]);
    expect(derLength(0x10000)).toEqual([0x83, 1, 0, 0]);
    expect(derLength(300_000_000)).toEqual([0x84, 0x11, 0xe1, 0xa3, 0x00]);
  });
  it('over the 64 MiB Windows cap the signature is removed cleanly', async () => {
    const { f: stub, dir, head } = fakeSignedPe();
    const big = new Uint8Array(64 * 1024 * 1024);
    const p = { ...sampleInput(), stub: bytesSource(stub) };
    p.media = [{ path: 'media/001.jpg', src: bytesSource(new Uint8Array(10)) }, { path: 'media/intro.mp4', src: bytesSource(big) }];
    const sink = new MemorySink();
    await writeEmbeddedScr(p, sink);
    const out = sink.bytes();
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    expect(dv.getUint32(dir, true)).toBe(0);
    expect(dv.getUint32(dir + 4, true)).toBe(0);
    const t = parseTrailer(out.subarray(out.length - TRAILER_SIZE))!;
    expect(t.version).toBe(1);
    expect(t.offset).toBe(head); // zip starts where the certificate table was
  });
  it('unsigned stubs are left as before', () => {
    expect(findSignature(sampleInputStub())).toBeNull();
  });
});

function sampleInputStub() { const s = new Uint8Array(4096); s[0] = 0x4d; s[1] = 0x5a; return s; }
