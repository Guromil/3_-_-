import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    fs: { allow: ['../..'] },
    proxy: {
      '/api': process.env.ENERGY_API_TARGET || 'http://127.0.0.1:8090',
    },
  },
});
