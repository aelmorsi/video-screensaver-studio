// Screensaver config schema v1 (SPEC 3.7). Shared by the web UI, the writers and (via the JSON
// schema file) the native player.

export type Fit = 'cover' | 'contain' | 'stretch';
export type MonitorMode = 'replicate' | 'span' | 'primaryOnly';

export interface ImageItem {
  type: 'image';
  file: string;
  durationSec: number;
  fit: Fit;
  zoom: number;
  offsetX: number;
  offsetY: number;
  kenBurns: boolean;
}

export interface VideoItem {
  type: 'video';
  file: string;
  fit: Fit;
  zoom: number;
  offsetX: number;
  offsetY: number;
  repeat: number;
  muted: boolean;
}

export type Item = ImageItem | VideoItem;

export interface ScreensaverConfig {
  schema: 1;
  name: string;
  vendor: string;
  version: string;
  monitors: MonitorMode;
  shuffle: boolean;
  background: string;
  transition: { type: 'none' | 'fade'; durationMs: number };
  audio: { enabled: boolean; volume: number; primaryOnly: boolean };
  exit: { mouseMoveThresholdPx: number; graceMs: number };
  defaults: { imageDurationSec: number; fit: Fit };
  items: Item[];
}

export function defaultConfig(): ScreensaverConfig {
  return {
    schema: 1,
    name: 'Default',
    vendor: 'Contoso',
    version: '1.0.0',
    monitors: 'replicate',
    shuffle: false,
    background: '#000000',
    transition: { type: 'fade', durationMs: 800 },
    audio: { enabled: false, volume: 0.5, primaryOnly: true },
    exit: { mouseMoveThresholdPx: 10, graceMs: 750 },
    defaults: { imageDurationSec: 8, fit: 'cover' },
    items: [],
  };
}

const FITS: Fit[] = ['cover', 'contain', 'stretch'];
const MONITORS: MonitorMode[] = ['replicate', 'span', 'primaryOnly'];
// Vendor and name become folder names and a registry key, so keep them to a safe subset.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const VERSION = /^\d+(\.\d+){1,3}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
// Media paths stay inside media/, no traversal, forward slashes only.
const MEDIA_PATH = /^media\/[A-Za-z0-9 ._()-]{1,128}$/;

export interface ValidationResult {
  errors: string[];
  // Indexes of items that are invalid. The player skips them, the UI blocks output on them.
  badItems: number[];
}

function num(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

export function validateConfig(c: unknown): ValidationResult {
  const errors: string[] = [];
  const badItems: number[] = [];
  if (typeof c !== 'object' || c === null) return { errors: ['config is not an object'], badItems };
  const o = c as Record<string, any>;
  if (o.schema !== 1) errors.push('schema must be 1');
  if (typeof o.name !== 'string' || !SAFE_NAME.test(o.name)) errors.push('name: letters, digits, space . _ - (max 64)');
  if (typeof o.vendor !== 'string' || !SAFE_NAME.test(o.vendor)) errors.push('vendor: letters, digits, space . _ - (max 64)');
  if (typeof o.version !== 'string' || !VERSION.test(o.version)) errors.push('version: numeric like 1.0.0');
  if (!MONITORS.includes(o.monitors)) errors.push('monitors: replicate, span or primaryOnly');
  if (typeof o.shuffle !== 'boolean') errors.push('shuffle must be boolean');
  if (typeof o.background !== 'string' || !COLOR.test(o.background)) errors.push('background: #RRGGBB');
  if (!o.transition || !['none', 'fade'].includes(o.transition.type) || !num(o.transition.durationMs, 0, 10000))
    errors.push('transition: type none|fade, durationMs 0-10000');
  if (!o.audio || typeof o.audio.enabled !== 'boolean' || !num(o.audio.volume, 0, 1) || typeof o.audio.primaryOnly !== 'boolean')
    errors.push('audio: enabled, volume 0-1, primaryOnly');
  if (!o.exit || !num(o.exit.mouseMoveThresholdPx, 0, 1000) || !num(o.exit.graceMs, 0, 10000))
    errors.push('exit: mouseMoveThresholdPx 0-1000, graceMs 0-10000');
  if (!o.defaults || !num(o.defaults.imageDurationSec, 1, 3600) || !FITS.includes(o.defaults.fit))
    errors.push('defaults: imageDurationSec 1-3600, fit');
  if (!Array.isArray(o.items) || o.items.length === 0) {
    errors.push('items: at least one item');
  } else {
    o.items.forEach((it: any, i: number) => {
      const ok =
        it && (it.type === 'image' || it.type === 'video') &&
        typeof it.file === 'string' && MEDIA_PATH.test(it.file) && !it.file.includes('..') &&
        FITS.includes(it.fit) && num(it.zoom, 1, 10) && num(it.offsetX, -1, 1) && num(it.offsetY, -1, 1) &&
        (it.type === 'image'
          ? num(it.durationSec, 1, 3600) && typeof it.kenBurns === 'boolean'
          : Number.isInteger(it.repeat) && it.repeat >= 1 && it.repeat <= 1000 && typeof it.muted === 'boolean');
      if (!ok) badItems.push(i);
    });
    if (badItems.length) errors.push(`invalid items: ${badItems.join(', ')}`);
  }
  return { errors, badItems };
}
