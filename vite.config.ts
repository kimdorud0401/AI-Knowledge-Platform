import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: 'src/web',
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
    // Keep the stable React runtime cacheable across workspace releases.
    rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom/client'] } } },
  },
  server: {
    port: 4311,
    proxy: {
      '/auth': 'http://localhost:4310',
      '/api': 'http://localhost:4310',
      '/mcp': 'http://localhost:4310',
    },
  },
});
