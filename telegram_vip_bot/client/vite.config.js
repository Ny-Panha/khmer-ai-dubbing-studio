import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../webapp',
    emptyOutDir: true
  },
  server: {
    port: 5175,
    proxy: {
      '/api': 'http://127.0.0.1:3055',
      '/health': 'http://127.0.0.1:3055'
    }
  }
});
