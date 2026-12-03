// DECISIONS D9: keep the player's Authenticode signature valid with the payload inside the file.
// Windows 11 24H2 / Server 2025 enforce the MS13-098 check by default, so no data may follow the
// PKCS#7 blob in the certificate table (beyond 7 zero bytes of alignment). The payload is placed
// instead in one extra, unsigned X.509 certificate appended to SignedData.certificates (the
// technique Google's certificate_tag uses for tagged Chrome installers). That SET is not covered by
// the signature and certificates outside the signer chain are not validated. The extra certificate
// carries one private extension (OID 2.25.<uuid>) whose OCTET STRING holds the 32 byte trailer
// followed by the STORE zip, so the zip is contiguous and the player reads it by offset.

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));

// Template: self-signed ECDSA P-256 certificate "CN=Screensaver Maker payload" (openssl, no
// extensions), tbsCertificate content and the signatureAlgorithm + signatureValue that follow it.
const TBS_V1 = hex(
  '020101300a06082a8648ce3d04030230243122302006035504030c1953637265656e7361766572204d616b6572207061796c6f61643020170d3236313230333135333631385a180f32313236313130393135333631385a30243122302006035504030c1953637265656e7361766572204d616b6572207061796c6f61643059301306072a8648ce3d020106082a8648ce3d03010703420004a234e5edbd582b0ae287aec9c3fabbd467bc26839fd1d44cb836b64c810136aad4b631c5f6f41669aa2f9bae147cb351d008779360af5ed7379a0e71020bef6d',
);
const CERT_TAIL = hex(
  '300a06082a8648ce3d0403020349003046022100bedcad56e4a4b2ec08371e958854cb10f047b74897eefccfb3ac5a2d5811c431022100d280e9914515d6b443f0f3a1d6f7e255df4e4efce72ae5b6a789f93a4f4e1b0c',
);
const VERSION_V3 = hex('a003020102');
/** 2.25.16846558868267681965815987686476346049 */
export const PAYLOAD_OID = hex('06136999acc3dedbbe82b589a78cb6c1a880dfe541');
const SIGNED_DATA_OID = hex('06092a864886f70d010702');

export function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const b: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v % 256);
  return [0x80 | b.length, ...b];
}
const header = (tag: number, len: number) => Uint8Array.from([tag, ...derLength(len)]);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const sizeOf = (tag: number, len: number) => header(tag, len).length + len;

interface Tlv { tag: number; hl: number; len: number }
function readTlv(b: Uint8Array, pos: number): Tlv {
  if (pos + 2 > b.length) throw new Error('signature: DER truncated');
  const tag = b[pos], l0 = b[pos + 1];
  if (l0 < 0x80) return { tag, hl: 2, len: l0 };
  const k = l0 & 0x7f;
  if (k === 0 || k > 4) throw new Error('signature: unsupported DER length');
  let len = 0;
  for (let i = 0; i < k; i++) len = len * 256 + b[pos + 2 + i];
  return { tag, hl: 2 + k, len };
}

export interface CarrierLayout {
  /** New WIN_CERTIFICATE bytes before the carrier value (8 byte header + PKCS#7 up to the value). */
  head: Uint8Array;
  /** Zero bytes to write after the caller's data, still inside the carrier value (alignment). */
  valuePad: number;
  /** Bytes after the carrier value: end of the extra certificate and the rest of SignedData. */
  tail: Uint8Array;
  /** New certificate table size: WIN_CERTIFICATE.dwLength = security directory Size = 8 + DER. */
  tableSize: number;
}

/**
 * Rebuild the certificate table so an extra certificate carries `valueLen` bytes.
 * `table` is the stub's certificate table (WIN_CERTIFICATE header + PKCS#7 + alignment).
 */
export function carrierLayout(table: Uint8Array, valueLen: number): CarrierLayout {
  const pk = table.subarray(8);
  const ci = readTlv(pk, 0);
  if (ci.tag !== 0x30) throw new Error('signature: ContentInfo expected');
  let p = ci.hl;
  if (!SIGNED_DATA_OID.every((v, i) => pk[p + i] === v)) throw new Error('signature: not PKCS#7 SignedData');
  p += SIGNED_DATA_OID.length;
  const ex = readTlv(pk, p);
  if (ex.tag !== 0xa0) throw new Error('signature: [0] content expected');
  p += ex.hl;
  const sd = readTlv(pk, p);
  if (sd.tag !== 0x30) throw new Error('signature: SignedData expected');
  const childStart = p + sd.hl, sdEnd = childStart + sd.len;
  if (sdEnd !== ci.hl + ci.len || sdEnd > pk.length) throw new Error('signature: unexpected PKCS#7 layout');
  let certs: { pos: number; t: Tlv } | null = null;
  for (let q = childStart; q < sdEnd; ) {
    const t = readTlv(pk, q);
    if (t.tag === 0xa0) { certs = { pos: q, t }; break; }
    q += t.hl + t.len;
  }
  if (!certs) throw new Error('signature: no certificates in SignedData');
  const pre = pk.subarray(childStart, certs.pos);
  const oldCerts = pk.subarray(certs.pos + certs.t.hl, certs.pos + certs.t.hl + certs.t.len);
  const post = pk.subarray(certs.pos + certs.t.hl + certs.t.len, sdEnd);

  // Windows (MS13-098 check, default on build 26100) wants nothing after the DER, so the table is
  // aligned to 8 by zero bytes at the end of the carrier value instead of padding after the PKCS#7.
  for (let valuePad = 0; valuePad < 16; valuePad++) {
    const r = build(valueLen + valuePad);
    if (r.tableSize % 8 === 0) return { ...r, valuePad };
  }
  throw new Error('signature: no aligned layout');

  function build(vLen: number) {
  // extra certificate, from the inside out
  const extLen = PAYLOAD_OID.length + sizeOf(0x04, vLen);
  const extsLen = sizeOf(0x30, extLen);
  const a3Len = sizeOf(0x30, extsLen);
  const tbsLen = VERSION_V3.length + TBS_V1.length + sizeOf(0xa3, a3Len);
  const certLen = sizeOf(0x30, tbsLen) + CERT_TAIL.length;
  const certsLen = oldCerts.length + sizeOf(0x30, certLen);
  const sdLen = pre.length + sizeOf(0xa0, certsLen) + post.length;
  const exLen = sizeOf(0x30, sdLen);
  const ciLen = SIGNED_DATA_OID.length + sizeOf(0xa0, exLen);
  const tableSize = 8 + sizeOf(0x30, ciLen);

  const win = new Uint8Array(8);
  new DataView(win.buffer).setUint32(0, tableSize, true);
  win.set(table.subarray(4, 8), 4); // wRevision, wCertificateType unchanged
  const head = cat(
    win,
    header(0x30, ciLen), SIGNED_DATA_OID, header(0xa0, exLen), header(0x30, sdLen), pre,
    header(0xa0, certsLen), oldCerts,
    header(0x30, certLen), header(0x30, tbsLen), VERSION_V3, TBS_V1,
    header(0xa3, a3Len), header(0x30, extsLen), header(0x30, extLen), PAYLOAD_OID, header(0x04, vLen),
  );
  const tail = cat(CERT_TAIL, post);
  if (head.length + vLen + tail.length !== tableSize) throw new Error('signature: layout size mismatch');
  return { head, tail, tableSize };
  }
}
