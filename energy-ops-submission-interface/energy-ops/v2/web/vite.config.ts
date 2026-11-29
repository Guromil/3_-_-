import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    fs: { allow: ['../..'] },
    proxy: {
      '/api': loadEnv(mode, '.', 'ENERGY_API_TARGET').ENERGY_API_TARGET || 'http://127.0.0.1:8090',
    },
  },
}));
