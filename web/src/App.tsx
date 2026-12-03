import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  defaultConfig, validateConfig,
  type ScreensaverConfig, type Item, type Fit,
} from './core/config';
import { placeItem } from './core/previewMath';
import { type PackageInput, type MediaFile } from './core/payload';
import { writeSidecarZip, writeEmbeddedScr, findSignature, SIGNED_MEDIA_LIMIT } from './core/payload';
import { writeIntuneWin } from './core/intunewin';
import { type InstallOptions, installCmd, INSTALL_FILE, intuneValues, STUB_NAME } from './core/scripts';
import { type Source } from './core/stream';
import { saveWithWriter, downloadText } from './core/browser';
import { publishPs1, publishFileName } from './core/publish';
import './App.css';

const FITS: Fit[] = ['cover', 'contain', 'stretch'];
const PREVIEW_W = 480, PREVIEW_H = 270;

// Browser File already satisfies Source (size + slice().arrayBuffer()).
type Loaded = { file: File; url: string; w: number; h: number; isVideo: boolean };

function sanitizePath(name: string): string {
  const base = name.replace(/[^A-Za-z0-9 ._()-]/g, '_').slice(0, 120) || 'file';
  return 'media/' + base;
}

function App() {
  const [config, setConfig] = useState<ScreensaverConfig>(() => ({ ...defaultConfig(), name: 'ScreenSaver-v1' }));
  const [opts, setOpts] = useState<InstallOptions>({ timeoutSec: 300, passwordOnResume: true });
  const [sel, setSel] = useState(0);
  const [stub, setStub] = useState<{ src: Source; name: string; placeholder: boolean; signed: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [showScripts, setShowScripts] = useState(false);
  const files = useRef<Map<string, Loaded>>(new Map());
  const canvas = useRef<HTMLCanvasElement>(null);

  // Load the bundled player stub so the app is self-contained. Users can replace it below.
  useEffect(() => {
    const url = import.meta.env.BASE_URL + STUB_NAME + '?v=0.1.23';
    fetch(url).then(async r => {
      if (!r.ok) return;
      const blob = await r.blob();
      const placeholder = r.headers.get('x-stub-placeholder') !== null || blob.size < 20_000;
      const signed = findSignature(new Uint8Array(await blob.arrayBuffer())) !== null;
      setStub({ src: blob as unknown as Source, name: STUB_NAME, placeholder, signed });
    }).catch(() => {});
  }, []);

  const validation = useMemo(() => validateConfig(config), [config]);
  const mediaBytes = config.items.reduce((n, it) => n + (files.current.get(it.file)?.file.size ?? 0), 0);
  const canExport = config.items.length > 0 && stub != null && !stub.placeholder && validation.errors.length === 0;

  const addMedia = useCallback((incoming: File[]) => {
    if (!incoming.length) return;
    setConfig(c => {
      const items = [...c.items];
      for (const f of incoming) {
        let path = sanitizePath(f.name);
        let n = 2;
        while (items.some(i => i.file === path)) path = sanitizePath(f.name.replace(/(\.[^.]*)?$/, `_${n++}$1`));
        const isVideo = f.type.startsWith('video') || /\.(mp4|webm|mov|m4v)$/i.test(f.name);
        const url = URL.createObjectURL(f);
        files.current.set(path, { file: f, url, w: 0, h: 0, isVideo });
        const item: Item = isVideo
          ? { type: 'video', file: path, fit: c.defaults.fit, zoom: 1, offsetX: 0, offsetY: 0, repeat: 1, muted: true }
          : { type: 'image', file: path, durationSec: c.defaults.imageDurationSec, fit: c.defaults.fit, zoom: 1, offsetX: 0, offsetY: 0, kenBurns: false };
        items.push(item);
      }
      return { ...c, items };
    });
  }, []);

  const removeItem = (i: number) => setConfig(c => {
    const it = c.items[i];
    const lo = files.current.get(it.file);
    if (lo) { URL.revokeObjectURL(lo.url); files.current.delete(it.file); }
    const items = c.items.filter((_, k) => k !== i);
    setSel(s => Math.max(0, Math.min(s, items.length - 1)));
    return { ...c, items };
  });

  const move = (i: number, d: number) => setConfig(c => {
    const j = i + d;
    if (j < 0 || j >= c.items.length) return c;
    const items = [...c.items];
    [items[i], items[j]] = [items[j], items[i]];
    setSel(j);
    return { ...c, items };
  });

  const patchItem = (i: number, patch: Partial<Item>) => setConfig(c => {
    const items = c.items.map((it, k) => k === i ? { ...it, ...patch } as Item : it);
    return { ...c, items };
  });

  // Preview the selected item.
  useEffect(() => {
    const cv = canvas.current; if (!cv) return;
    const ctx = cv.getContext('2d'); if (!ctx) return;
    ctx.fillStyle = config.background || '#000';
    ctx.fillRect(0, 0, PREVIEW_W, PREVIEW_H);
    const it = config.items[sel]; if (!it) return;
    const lo = files.current.get(it.file); if (!lo) return;
    const draw = (el: CanvasImageSource, nw: number, nh: number) => {
      const r = placeItem(PREVIEW_W, PREVIEW_H, nw, nh, it.fit, it.zoom, it.offsetX, it.offsetY);
      ctx.save();
      ctx.beginPath(); ctx.rect(0, 0, PREVIEW_W, PREVIEW_H); ctx.clip();
      try { ctx.drawImage(el, r.x, r.y, r.w, r.h); } catch { /* frame not ready */ }
      ctx.restore();
    };
    if (lo.isVideo) {
      const v = document.createElement('video');
      v.src = lo.url; v.muted = true; v.preload = 'metadata';
      v.onloadeddata = () => { v.currentTime = Math.min(0.1, v.duration || 0.1); };
      v.onseeked = () => draw(v, v.videoWidth, v.videoHeight);
    } else {
      const im = new Image();
      im.src = lo.url;
      im.onload = () => draw(im, im.naturalWidth, im.naturalHeight);
    }
  }, [config, sel]);

  const mediaInput = (): { stub: Source; media: MediaFile[] } | null => {
    if (!stub) return null;
    const media: MediaFile[] = config.items.map(it => ({ path: it.file, src: files.current.get(it.file)!.file as unknown as Source }));
    return { stub: stub.src, media };
  };

  async function run(kind: 'sidecar' | 'embedded' | 'intunewin') {
    const mi = mediaInput(); if (!mi) return;
    const input: PackageInput = { config, stub: mi.stub, media: mi.media };
    const name = config.name.replace(/[^A-Za-z0-9 ._-]/g, '_') || 'Screensaver';
    setBusy(kind); setProgress(0); setMsg(null);
    const onProgress = (done: number, total: number) => setProgress(total ? done / total : 0);
    try {
      let res;
      if (kind === 'sidecar')
        res = await saveWithWriter(`${name}.zip`, { 'application/zip': ['.zip'] }, s => writeSidecarZip(input, s, { onProgress }));
      else if (kind === 'embedded')
        res = await saveWithWriter(`${name}.scr`, { 'application/octet-stream': ['.scr'] }, s => writeEmbeddedScr(input, s));
      else
        res = await saveWithWriter(`${name}.intunewin`, { 'application/octet-stream': ['.intunewin'] }, s => writeIntuneWin(input, opts, s, { onProgress }));
      if (res.saved) setMsg({ kind: 'ok', text: `Saved ${name}: ${(res.bytes / 1_048_576).toFixed(1)} MB.` });
    } catch (e) {
      setMsg({ kind: 'err', text: 'Export failed: ' + (e instanceof Error ? e.message : String(e)) });
    } finally {
      setBusy(null); setProgress(0);
    }
  }

  const iv = useMemo(() => intuneValues(config, opts), [config, opts]);
  const selItem = config.items[sel];

  return (
    <div className="vss">
      <header className="vss-top">
        <h1>Screensaver Maker</h1>
        <p>Turn your photos and videos into one Windows screensaver file (.scr), and package it for Microsoft Intune. Everything runs in your browser and nothing is uploaded.</p>
      </header>

      <div className="vss-grid">
        <section className="panel">
          <h2>1. Media</h2>
          <label className="filebtn">
            + Add images or videos
            <input type="file" accept="image/*,video/*" multiple hidden onChange={e => { addMedia(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          </label>
          <ol className="medialist">
            {config.items.map((it, i) => (
              <li key={it.file} className={i === sel ? 'active' : ''} onClick={() => setSel(i)}>
                <span className="badge">{it.type === 'video' ? 'VID' : 'IMG'}</span>
                <span className="mpath">{it.file.replace('media/', '')}</span>
                <span className="mactions">
                  <button type="button" title="Move up" disabled={i === 0} onClick={e => { e.stopPropagation(); move(i, -1); }}>↑</button>
                  <button type="button" title="Move down" disabled={i === config.items.length - 1} onClick={e => { e.stopPropagation(); move(i, 1); }}>↓</button>
                  <button type="button" title="Remove" onClick={e => { e.stopPropagation(); removeItem(i); }}>✕</button>
                </span>
              </li>
            ))}
            {config.items.length === 0 && <li className="empty">No media yet. Add at least one file.</li>}
          </ol>
        </section>

        <section className="panel">
          <h2>2. Preview</h2>
          <canvas ref={canvas} width={PREVIEW_W} height={PREVIEW_H} className="preview" />
          {selItem && (
            <div className="itemcfg">
              <label>Fit
                <select value={selItem.fit} onChange={e => patchItem(sel, { fit: e.target.value as Fit })}>
                  {FITS.map(f => <option key={f} value={f}>{f}</option>)}
                </select>
              </label>
              <label>Zoom {selItem.zoom.toFixed(2)}
                <input type="range" min={1} max={3} step={0.05} value={selItem.zoom} onChange={e => patchItem(sel, { zoom: +e.target.value })} />
              </label>
              <label>Pan X {selItem.offsetX.toFixed(2)}
                <input type="range" min={-1} max={1} step={0.05} value={selItem.offsetX} onChange={e => patchItem(sel, { offsetX: +e.target.value })} />
              </label>
              <label>Pan Y {selItem.offsetY.toFixed(2)}
                <input type="range" min={-1} max={1} step={0.05} value={selItem.offsetY} onChange={e => patchItem(sel, { offsetY: +e.target.value })} />
              </label>
              {selItem.type === 'image'
                ? <label>Seconds <input type="number" min={1} max={600} value={selItem.durationSec} onChange={e => patchItem(sel, { durationSec: +e.target.value })} /></label>
                : <label className="chk"><input type="checkbox" checked={selItem.muted} onChange={e => patchItem(sel, { muted: e.target.checked })} /> Muted</label>}
            </div>
          )}
        </section>

        <section className="panel">
          <h2>3. Settings</h2>
          <label>Name <input value={config.name} onChange={e => setConfig(c => ({ ...c, name: e.target.value }))} /></label>
          <label>Vendor <input value={config.vendor} onChange={e => setConfig(c => ({ ...c, vendor: e.target.value }))} /></label>
          <label>Version <input value={config.version} onChange={e => setConfig(c => ({ ...c, version: e.target.value }))} /></label>
          <label>Background <input type="color" value={config.background} onChange={e => setConfig(c => ({ ...c, background: e.target.value }))} /></label>
          <label className="chk"><input type="checkbox" checked={config.shuffle} onChange={e => setConfig(c => ({ ...c, shuffle: e.target.checked }))} /> Shuffle order</label>
          <hr />
          <h3>Deployment</h3>
          <label>Idle timeout (seconds) <input type="number" min={60} max={86400} value={opts.timeoutSec} onChange={e => setOpts(o => ({ ...o, timeoutSec: +e.target.value }))} /></label>
          <label className="chk"><input type="checkbox" checked={opts.passwordOnResume} onChange={e => setOpts(o => ({ ...o, passwordOnResume: e.target.checked }))} /> Require password on resume</label>
        </section>

        <section className="panel export">
          <h2>4. Export</h2>
          {validation.errors.length > 0 && (
            <ul className="errs">{validation.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          )}
          <div className="btns">
            <button type="button" disabled={!canExport || !!busy} onClick={() => run('embedded')}>
              {busy === 'embedded' ? 'Working…' : 'Download screensaver (.scr)'}
            </button>
            <button type="button" disabled={!canExport || !!busy} onClick={() => run('intunewin')}>
              {busy === 'intunewin' ? 'Working…' : 'Intune package (.intunewin)'}
            </button>
                        <button type="button" className="ghost" onClick={() => setShowScripts(s => !s)}>
              {showScripts ? 'Hide' : 'Show'} install script &amp; Intune values
            </button>
          </div>
          {stub?.signed && mediaBytes > SIGNED_MEDIA_LIMIT && (
            <p className="err">Your media is {(mediaBytes / 1048576).toFixed(0)} MB. Windows keeps a code signature only with up to about {SIGNED_MEDIA_LIMIT / 1048576} MB inside, so this .scr will be unsigned. Shorten or compress the video to keep it signed.</p>
          )}
          {stub?.placeholder && <p className="err">The screensaver player could not be loaded, so export is disabled. Reload the page.</p>}
          <p className="stubline">The .scr holds the player and all your media in one file. Windows marks files downloaded from the internet: if SmartScreen shows "Windows protected your PC", choose More info, then Run anyway, or right-click the file, Properties, tick Unblock. To install it, right-click the .scr and choose Install.</p>
          {busy && <div className="bar"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
          {msg && <p className={msg.kind === 'ok' ? 'ok' : 'err'}>{msg.text}</p>}

          {showScripts && (
            <div className="scripts">
              <div className="srow">
                <strong>{INSTALL_FILE}</strong>
                <button type="button" onClick={() => downloadText(INSTALL_FILE, installCmd(config))}>Download</button>
              </div>
              <div className="srow">
                <strong>{publishFileName(config)}</strong>
                <button type="button" onClick={() => downloadText(publishFileName(config), publishPs1(config))}>Download</button>
              </div>
              <p className="stubline">Creates the app in Intune for you: put it next to the .intunewin and run <code>powershell -ExecutionPolicy Bypass -File .\{publishFileName(config)}</code>. It signs you in to Microsoft Graph, creates the Win32 app with the values below and uploads the package. Add <code>-AssignToGroup "Group name"</code> to assign it as Required, and <code>-Supersede "ScreenSaver-v1"</code> to replace an older version.</p>
              <h4>Intune: add as a Windows app (.intunewin)</h4>
              <dl className="iv">
                <dt>Install command</dt><dd><code>{iv.installCommand}</code></dd>
                <dt>Uninstall command</dt><dd><code>{iv.uninstallCommand}</code></dd>
                <dt>Install behavior</dt><dd>{iv.installBehavior}</dd>
                <dt>Detection rule</dt><dd><pre>{iv.detection}</pre></dd>
                <dt>Return codes</dt><dd><pre>{iv.returnCodes}</pre></dd>
                <dt>Policy (force the screensaver)</dt><dd><pre>{iv.policy}</pre></dd>
              </dl>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default App;
