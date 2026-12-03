import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Served from https://www.abdallaelmorsi.net/tools/video-screensaver/ and from GitHub artifacts.
// Relative base so the same build works at any path with no external hosts (no CDNs, no telemetry).
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { assetsInlineLimit: 0 },
})
