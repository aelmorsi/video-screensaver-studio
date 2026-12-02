// Output B: .intunewin writer (SPEC 4.5, layout checked against SvRooij.ContentPrep Encryptor.cs /
// Packager.cs and maxihafer/content-prep, see docs/DECISIONS.md D4).
//
// outer.intunewin (ZIP, store)
//   IntuneWinPackage/Contents/IntunePackage.intunewin  = [HMAC 32][IV 16][AES-256-CBC(inner zip)]
//   IntuneWinPackage/Metadata/Detection.xml
//
// The HMAC sits at offset 0 of the encrypted file but is only known after all ciphertext exists,
// and the output is a forward only stream. So the inner zip is produced twice from the same
// inputs and mtime: pass 1 computes SHA-256 of the plain zip, its size and the HMAC, pass 2
// streams HMAC + IV + ciphertext. Pass 2 re-hashes the plain zip and fails if it differs.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { PackageInput } from './payload';
import { assertPackageInput, configBytes } from './payload';
import { type InstallOptions, installPs1, uninstallPs1, STUB_NAME } from './scripts';
import {
  type ByteSink, type RunOptions, type Source, CbcEncryptStream, CountingSink, ZipStreamWriter,
  bytesSource, toBase64, checkCancel,
} from './stream';

export const TOOL_VERSION = '1.8.7.0'; // what IntuneWinAppUtil 6.2509.50.0 writes (checked 2026-12-02)
export const SETUP_FILE = 'Install.ps1';
export const INNER_NAME = 'IntunePackage.intunewin';

export interface EncryptionInfo {
  encryptionKey: Uint8Array;
  macKey: Uint8Array;
  iv: Uint8Array;
  mac: Uint8Array;
  fileDigest: Uint8Array;
  unencryptedSize: number;
}

/** The package source folder as zip entries (what IntuneWinAppUtil -c would get). */
export function sourceFolder(p: PackageInput, o: InstallOptions): { path: string; src: Source; deflate: boolean }[] {
  const enc = (s: string) => bytesSource(new TextEncoder().encode(s));
  return [
    { path: SETUP_FILE, src: enc(installPs1(p.config, o)), deflate: true },
    { path: 'Uninstall.ps1', src: enc(uninstallPs1(p.config)), deflate: true },
    { path: STUB_NAME, src: p.stub, deflate: true },
    { path: 'content/config.json', src: bytesSource(configBytes(p.config)), deflate: true },
    ...p.media.map(m => ({ path: `content/${m.path}`, src: m.src, deflate: false })),
  ];
}

async function writeInnerZip(files: ReturnType<typeof sourceFolder>, sink: ByteSink, mtime: Date, opt: RunOptions, tick: (n: number) => void) {
  const zip = new ZipStreamWriter(sink, mtime);
  for (const f of files) await zip.addFile(f.path, f.src, f.deflate, opt, tick);
  await zip.end();
}

export function detectionXml(info: EncryptionInfo): string {
  // Element order and namespaces as IntuneWinAppUtil writes them (XmlSerializer defaults).
  return [
    `<ApplicationInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ToolVersion="${TOOL_VERSION}">`,
    `  <Name>${SETUP_FILE}</Name>`,
    `  <UnencryptedContentSize>${info.unencryptedSize}</UnencryptedContentSize>`,
    `  <FileName>${INNER_NAME}</FileName>`,
    `  <SetupFile>${SETUP_FILE}</SetupFile>`,
    '  <EncryptionInfo>',
    `    <EncryptionKey>${toBase64(info.encryptionKey)}</EncryptionKey>`,
    `    <MacKey>${toBase64(info.macKey)}</MacKey>`,
    `    <InitializationVector>${toBase64(info.iv)}</InitializationVector>`,
    `    <Mac>${toBase64(info.mac)}</Mac>`,
    '    <ProfileIdentifier>ProfileVersion1</ProfileIdentifier>',
    `    <FileDigest>${toBase64(info.fileDigest)}</FileDigest>`,
    '    <FileDigestAlgorithm>SHA256</FileDigestAlgorithm>',
    '  </EncryptionInfo>',
    '</ApplicationInfo>',
  ].join('\r\n');
}

/** Encrypts what is written to it, feeding the HMAC and forwarding ciphertext. */
class EncryptingSink implements ByteSink {
  plainHash = sha256.create();
  plainSize = 0;
  mac: ReturnType<typeof hmac.create>;
  private cbc: CbcEncryptStream;
  private forward?: (c: Uint8Array, final: boolean) => Promise<void>;
  constructor(cbc: CbcEncryptStream, macKey: Uint8Array, iv: Uint8Array, forward?: (c: Uint8Array, final: boolean) => Promise<void>) {
    this.cbc = cbc;
    this.forward = forward;
    this.mac = hmac.create(sha256, macKey);
    this.mac.update(iv);
  }
  async write(c: Uint8Array) {
    this.plainHash.update(c);
    this.plainSize += c.length;
    const ct = await this.cbc.push(c);
    if (ct.length) { this.mac.update(ct); await this.forward?.(ct, false); }
  }
  async finish() {
    const ct = await this.cbc.finish();
    this.mac.update(ct);
    await this.forward?.(ct, true);
    return { digest: this.plainHash.digest(), size: this.plainSize, mac: this.mac.digest() };
  }
}

export interface IntuneWinResult { size: number; info: EncryptionInfo; detectionXml: string }

export async function writeIntuneWin(
  p: PackageInput, o: InstallOptions, sink: ByteSink, opt: RunOptions = {},
  keys?: { encryptionKey: Uint8Array; macKey: Uint8Array; iv: Uint8Array },
): Promise<IntuneWinResult> {
  assertPackageInput(p);
  const files = sourceFolder(p, o);
  const total = 2 * files.reduce((a, f) => a + f.src.size, 0);
  let done = 0;
  const tick = (n: number) => { done += n; opt.onProgress?.(done, total); };
  const encryptionKey = keys?.encryptionKey ?? crypto.getRandomValues(new Uint8Array(32));
  const macKey = keys?.macKey ?? crypto.getRandomValues(new Uint8Array(32));
  const iv = keys?.iv ?? crypto.getRandomValues(new Uint8Array(16));
  const mtime = new Date();

  // Pass 1: digest, size, mac. Ciphertext is discarded.
  const p1 = new EncryptingSink(await CbcEncryptStream.create(encryptionKey, iv), macKey, iv);
  await writeInnerZip(files, p1, mtime, opt, tick);
  const r1 = await p1.finish();
  checkCancel(opt.signal);

  // Pass 2: outer zip, encrypted entry first.
  const out = new CountingSink(sink);
  const outer = new ZipStreamWriter(out, mtime);
  const entry = outer.beginEntry(`IntuneWinPackage/Contents/${INNER_NAME}`, false);
  await entry.push(r1.mac, false);
  await entry.push(iv, false);
  const p2 = new EncryptingSink(await CbcEncryptStream.create(encryptionKey, iv), macKey, iv, entry.push);
  await writeInnerZip(files, p2, mtime, opt, tick);
  const r2 = await p2.finish();
  if (toBase64(r2.digest) !== toBase64(r1.digest) || r2.size !== r1.size) {
    throw new Error('inner zip was not reproducible between passes');
  }
  const info: EncryptionInfo = { encryptionKey, macKey, iv, mac: r1.mac, fileDigest: r1.digest, unencryptedSize: r1.size };
  const xml = detectionXml(info);
  await outer.addFile('IntuneWinPackage/Metadata/Detection.xml', bytesSource(new TextEncoder().encode(xml)), false);
  await outer.end();
  return { size: out.count, info, detectionXml: xml };
}

/** Plain zip of the package folder, for people who run IntuneWinAppUtil themselves. */
export async function writePackageFolderZip(p: PackageInput, o: InstallOptions, sink: ByteSink, opt: RunOptions = {}) {
  assertPackageInput(p);
  const files = sourceFolder(p, o);
  const total = files.reduce((a, f) => a + f.src.size, 0);
  let done = 0;
  const out = new CountingSink(sink);
  await writeInnerZip(files, out, new Date(), opt, n => { done += n; opt.onProgress?.(done, total); });
  return out.count;
}
