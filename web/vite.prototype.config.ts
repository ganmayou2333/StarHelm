import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.dirname(fileURLToPath(import.meta.url));

// Standalone prototype entry: reuses the web React stack, has no hub dependency,
// and builds to its own root index.html for static/remote preview.
export default defineConfig({
  root: path.join(webRoot, 'src', 'prototype'),
  base: './',
  plugins: [react()],
  build: {
    outDir: path.join(webRoot, 'dist-prototype'),
    emptyOutDir: true,
  },
  server: { port: 5174, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
