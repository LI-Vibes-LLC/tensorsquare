import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // The CSP forbids inline scripts and styles, so keep every asset as a file.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 800,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    // Run the server with TS_EXTRA_ORIGINS=http://127.0.0.1:5174 so the dev server may make changes.
    proxy: { '/api': 'http://127.0.0.1:7420' },
  },
});
