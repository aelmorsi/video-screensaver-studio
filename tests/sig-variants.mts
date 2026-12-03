// Diagnostic (D9): signed stub + carrier certificate of several value sizes, to find what
// WinVerifyTrust accepts. Usage: npx tsx tests/sig-variants.mts <signed stub> <out dir>
import { readFileSync, writeFileSync } from 'node:fs';
import { carrierLayout } from '../web/src/core/authenticode';
import { findSignature } from '../web/src/core/payload';
const [stubPath, outDir] = process.argv.slice(2);
const stub = new Uint8Array(readFileSync(stubPath));
const sig = findSignature(stub)!;
for (const n of [0, 16, 1000, 4000, 16000, 32000, 65000, 70000, 200000, 1_000_000]) {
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
