// Diagnostic (D9): signed stub + carrier certificate of several value sizes, to find what
// WinVerifyTrust accepts. Usage: npx tsx tests/sig-variants.mts <signed stub> <out dir>
import { readFileSync, writeFileSync } from 'node:fs';
import { carrierLayout } from '../web/src/core/authenticode';
import { findSignature } from '../web/src/core/payload';
const [stubPath, outDir] = process.argv.slice(2);
const stub = new Uint8Array(readFileSync(stubPath));
const sig = findSignature(stub)!;
const variants: [string, Buffer][] = [
  ['zeros', Buffer.alloc(60000)],
  ['random', Buffer.from(Array.from({ length: 60000 }, () => Math.floor(Math.random() * 256)))],
  ['magic', Buffer.concat([Buffer.from('VSSPAYLD'), Buffer.alloc(60000, 0x41)])],
  ['pk0304', Buffer.concat([Buffer.alloc(100, 0x41), Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(60000, 0x41)])],
  ['pk0506', Buffer.concat([Buffer.alloc(60000, 0x41), Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)])],
  ['mz', Buffer.concat([Buffer.alloc(100, 0x41), Buffer.from('MZ'), Buffer.alloc(60000, 0x41)])],
  ['der30', Buffer.concat([Buffer.from([0x30, 0x82, 0x01, 0x00]), Buffer.alloc(60000, 0x41)])],
];
if (process.argv[4]) {
  const real = readFileSync(process.argv[4]);
  const at = real.indexOf('VSSPAYLD', sig.certOffset, 'latin1');
  const len = Number(real.readBigUInt64LE(at + 24));
  variants.push(['realvalue', real.subarray(at, at + 32 + len)]);
  const zip = real.subarray(at + 32, at + 32 + len);
  variants.push(['realzip', zip]);
  const step = Math.ceil(zip.length / 16);
  for (let k = 0; k < 16; k++) {
    const v = Buffer.alloc(zip.length, 0x41);
    zip.copy(v, k * step, k * step, Math.min(zip.length, (k + 1) * step));
    variants.push([`slice${String(k).padStart(2, '0')}`, v]);
  }
}
for (const [name, v] of variants) {
  const lay = carrierLayout(stub.subarray(sig.certOffset), v.length);
  const pe = stub.slice(0, sig.certOffset);
  new DataView(pe.buffer).setUint32(sig.dirOffset + 4, lay.tableSize, true);
  writeFileSync(`${outDir}/c-${name}.scr`, Buffer.concat([pe, lay.head, v, Buffer.alloc(lay.valuePad), lay.tail]));
}
for (const n of [0, 1000, 70000]) {
  const lay = carrierLayout(stub.subarray(sig.certOffset), n);
  const pe = stub.slice(0, sig.certOffset);
  new DataView(pe.buffer).setUint32(sig.dirOffset + 4, lay.tableSize, true);
  const f = Buffer.concat([pe, lay.head, Buffer.alloc(n + lay.valuePad, 0x41), lay.tail]);
  writeFileSync(`${outDir}/var-${n}.scr`, f);
}

// Same real sample with the PE checksum restored to the stub's value, and zeroed.
const sample = process.argv[4];
if (sample) {
  const s = Buffer.from(readFileSync(sample));
  writeFileSync(`${outDir}/real-ours.scr`, s);
  s.writeUInt32LE(new DataView(stub.buffer).getUint32(sig.checksumOffset, true), sig.checksumOffset);
  writeFileSync(`${outDir}/real-stubck.scr`, s);
  s.writeUInt32LE(0, sig.checksumOffset);
  writeFileSync(`${outDir}/real-zerock.scr`, s);
}
