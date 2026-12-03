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
