import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Vite 构建与开发服务器配置。
 * - 生产构建输出至 web/dist，直接由 Cloudflare Workers Static Assets 托管。
 * - 本地开发时将 /panel/api 与 /control 代理至 Wrangler 本地面板 Worker (127.0.0.1:8787)。
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/panel/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/control': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
          'charts-vendor': ['recharts'],
          'icons-vendor': ['lucide-react'],
        },
      },
    },
  },
});
