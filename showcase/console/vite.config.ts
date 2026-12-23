import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// Standalone static demo: relative base so the build can be served from any path.
export default defineConfig({
  base: './',
  plugins: [vue()],
  server: { host: '127.0.0.1', port: 5187, strictPort: true },
  preview: { host: '127.0.0.1', port: 5187, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
});
