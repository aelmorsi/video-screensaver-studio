// Writes test outputs from the TS writers for the cross tests:
//   tests/out/sample.intunewin, tests/out/sample-folder.zip, tests/out/Sample.scr (embedded),
//   tests/out/sample-sidecar.zip, tests/out/expected.json (sha256 of every source file)
// --signed <stub> also writes tests/out/SampleSigned.scr from an Authenticode signed stub (D9),
// --big <MB> adds tests/out/SampleSignedBig.scr with one large media file.
// Usage: npx tsx ../tests/make-sample.mts [stubPath|-] [--small]   (run from /web)
import { mkdirSync, readFileSync, createWriteStream, writeFileSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { defaultConfig } from '../web/src/core/config';
import { bytesSource, type ByteSink } from '../web/src/core/stream';
import { writeIntuneWin, writePackageFolderZip, sourceFolder } from '../web/src/core/intunewin';
import { writeEmbeddedScr, writeSidecarZip } from '../web/src/core/payload';

const out = new URL('./out/', import.meta.url);
mkdirSync(out, { recursive: true });

function fileSink(name: string): ByteSink & { close(): Promise<void> } {
  const ws = createWriteStream(new URL(name, out));
  return {
    write: c => new Promise((res, rej) => ws.write(c, e => (e ? rej(e) : res()))),
    close: () => new Promise(res => ws.end(res)),
  };
}

const stubPath = process.argv[2];
const small = process.argv.includes('--small');
const stub = stubPath && existsSync(stubPath) ? new Uint8Array(readFileSync(stubPath)) : (() => {
  const b = new Uint8Array(randomBytes(small ? 16 * 1024 : 64 * 1024)); b[0] = 0x4d; b[1] = 0x5a; return b;
})();

const cfg = { ...defaultConfig(), name: 'Sample', vendor: 'Contoso', version: '1.0.0' };
cfg.items = [
  { type: 'image', file: 'media/a.jpg', durationSec: 5, fit: 'cover', zoom: 1, offsetX: 0, offsetY: 0, kenBurns: false },
  { type: 'video', file: 'media/b.mp4', fit: 'cover', zoom: 1, offsetX: 0, offsetY: 0, repeat: 1, muted: true },
];
const media = [
  { path: 'media/a.jpg', src: bytesSource(new Uint8Array(randomBytes(small ? 20_000 : 200_000))) },
  { path: 'media/b.mp4', src: bytesSource(new Uint8Array(randomBytes(small ? 40_000 : 3_000_000))) },
];
const input = { config: cfg, stub: bytesSource(stub), media };
const opts = { timeoutSec: 300, passwordOnResume: true };

const expected: Record<string, string> = {};
for (const f of await sourceFolder(input, opts)) {
  const b = new Uint8Array(await f.src.slice(0, f.src.size).arrayBuffer());
  expected[f.path] = createHash('sha256').update(b).digest('hex');
}
writeFileSync(new URL('expected.json', out), JSON.stringify(expected, null, 2));

for (const [name, fn] of [
  ['sample.intunewin', (s: ByteSink) => writeIntuneWin(input, opts, s)],
  ['sample-folder.zip', (s: ByteSink) => writePackageFolderZip(input, opts, s)],
  ['Sample.scr', (s: ByteSink) => writeEmbeddedScr(input, s)],
  ['sample-sidecar.zip', (s: ByteSink) => writeSidecarZip(input, s)],
] as const) {
  const s = fileSink(name);
  await fn(s);
  await s.close();
  console.log('wrote', name);
}

const si = process.argv.indexOf('--signed');
if (si > 0) {
  const signed = { ...input, stub: bytesSource(new Uint8Array(readFileSync(process.argv[si + 1]))) };
  const s = fileSink('SampleSigned.scr');
  await writeEmbeddedScr(signed, s);
  await s.close();
  console.log('wrote SampleSigned.scr');
  // --big <MB>: same, with one large video, to check WinVerifyTrust with a large carrier certificate.
  const bi = process.argv.indexOf('--big');
  if (bi > 0) {
    const mb = Number(process.argv[bi + 1]);
    const big = new Uint8Array(mb * 1024 * 1024);
    for (let o = 0; o < big.length; o += 65536) big.set(randomBytes(Math.min(65536, big.length - o)), o);
    const bigInput = { ...signed, config: { ...cfg, items: [cfg.items[1]] }, media: [{ path: 'media/b.mp4', src: bytesSource(big) }] };
    const b = fileSink('SampleSignedBig.scr');
    await writeEmbeddedScr(bigInput, b);
    await b.close();
    console.log(`wrote SampleSignedBig.scr (${mb} MB media)`);
  }
}
