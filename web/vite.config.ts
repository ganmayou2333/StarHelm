import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // The assets are addressed absolutely: a deep link such as /sessions/abc
  // is answered with the application document, and the document has to ask
  // for its assets from the root of the host, not from the deep link.
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
