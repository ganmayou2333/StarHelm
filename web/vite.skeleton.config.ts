import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPreferenceBootScript } from './src/theme/preferences.ts';

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const skeletonRoot = path.join(webRoot, 'skeleton');

export default defineConfig(({ command }) => {
  const devEntry = '/@fs/' + path.join(webRoot, 'src', 'app', 'main.tsx').replaceAll('\\', '/');
  return {
    root: skeletonRoot,
    // The Hub serves the skeleton from the root of the site; absolute assets are
    // required so a refreshed deep link such as /sessions/demo still loads them.
    base: '/',
    plugins: [
      react(),
      {
        name: 'starhelm-skeleton-preference-boot',
        transformIndexHtml: {
          order: 'pre',
          handler(html: string) {
            const script = createPreferenceBootScript();
            let output = html;
            if (command === 'serve') {
              // The HTML entry lives outside src; in dev Vite needs the /@fs URL
              // to resolve the source module while the build keeps the relative import.
              output = output.replace('../src/app/main.tsx', devEntry);
            }
            const marker = '    <meta name="color-scheme" content="light dark" />';
            return output.replace(
              marker,
              marker + '\n    <script data-starhelm-boot>\n' + script + '\n    </script>',
            );
          },
        },
      },
    ],
    server: {
      host: '127.0.0.1',
      port: 5175,
      strictPort: true,
      fs: {
        allow: [webRoot],
      },
    },
    preview: {
      host: '127.0.0.1',
      port: 4174,
      strictPort: true,
    },
    build: {
      outDir: path.join(webRoot, 'dist-skeleton'),
      emptyOutDir: true,
    },
  };
});
