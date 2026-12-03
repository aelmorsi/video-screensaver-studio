// Browser glue for the streaming writers: a ByteSink that writes straight to a file the user picks
// (File System Access API), with a Blob + anchor fallback for browsers without it. Nothing here is
// used by the Node tests, so it keeps DOM types out of the pure core.
import { type ByteSink, MemorySink } from './stream';

type SaveFilePickerOptions = {
  suggestedName?: string;
  types?: { description: string; accept: Record<string, string[]> }[];
};
interface WindowWithPicker {
  showSaveFilePicker?: (o: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
}

/** True when the browser can stream to disk (Chromium). Firefox/Safari use the Blob fallback. */
export function canStreamToDisk(): boolean {
  return typeof (window as unknown as WindowWithPicker).showSaveFilePicker === 'function';
}

class WritableStreamSink implements ByteSink {
  private w: FileSystemWritableFileStream;
  constructor(w: FileSystemWritableFileStream) { this.w = w; }
  async write(c: Uint8Array) { await this.w.write(c as BufferSource); }
  async close() { await this.w.close(); }
}

export interface SaveResult { saved: boolean; bytes: number }

/**
 * Run a writer (payload/intunewin) against a file the user saves.
 * fileName: default name + extension. accept: mime -> extensions for the picker.
 * Returns saved:false if the user cancelled the native dialog.
 */
export async function saveWithWriter(
  fileName: string,
  accept: Record<string, string[]>,
  run: (sink: ByteSink) => Promise<number | { size: number } | void>,
): Promise<SaveResult> {
  const win = window as unknown as WindowWithPicker;
  const ext = fileName.slice(fileName.lastIndexOf('.'));
  if (win.showSaveFilePicker) {
    let handle: FileSystemFileHandle;
    try {
      handle = await win.showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description: ext.replace('.', '').toUpperCase() + ' file', accept }],
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return { saved: false, bytes: 0 };
      throw e;
    }
    const writable = await handle.createWritable();
    const sink = new WritableStreamSink(writable);
    const r = await run(sink);
    await sink.close();
    return { saved: true, bytes: typeof r === 'number' ? r : (r?.size ?? 0) };
  }
  // Fallback: build in memory, then download as a Blob.
  const mem = new MemorySink();
  await run(mem);
  const bytes = mem.bytes();
  const mime = Object.keys(accept)[0] || 'application/octet-stream';
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { saved: true, bytes: bytes.length };
}

/** Download a small text file (scripts, json). */
export function downloadText(fileName: string, text: string, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
