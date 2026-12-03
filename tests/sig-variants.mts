// Diagnostic (D9): signed stub + carrier certificate of several value sizes (random bytes), to
// find what WinVerifyTrust accepts. Usage: npx tsx tests/sig-variants.mts <signed stub> <out dir> <MB...>
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { carrierLayout } from '../web/src/core/authenticode';
import { findSignature } from '../web/src/core/payload';
const [stubPath, outDir, ...sizes] = process.argv.slice(2);
const stub = new Uint8Array(readFileSync(stubPath));
const sig = findSignature(stub)!;
for (const s of sizes) {
  const n = Math.round(Number(s) * 1024 * 1024);
  const lay = carrierLayout(stub.subarray(sig.certOffset), n);
  const pe = stub.slice(0, sig.certOffset);
  new DataView(pe.buffer).setUint32(sig.dirOffset + 4, lay.tableSize, true);
  const v = Buffer.alloc(n + lay.valuePad);
  for (let o = 0; o < n; o += 65536) randomBytes(Math.min(65536, n - o)).copy(v, o);
  writeFileSync(`${outDir}/size-${String(s).padStart(6, '0')}.scr`, Buffer.concat([pe, lay.head, v, lay.tail]));
}
