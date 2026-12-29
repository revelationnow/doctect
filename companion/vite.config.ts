import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The page shares the app's PDF code, so it is built from the repository root's dependencies.
export default defineConfig({
  root: path.resolve(__dirname, 'web'),
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, '..') } },
  build: { outDir: path.resolve(__dirname, 'dist'), emptyOutDir: true },
  server: { port: 3100, proxy: { '/api': process.env.COMPANION_API ?? 'http://localhost:8080' } },
});
