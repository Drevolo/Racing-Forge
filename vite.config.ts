import { defineConfig } from 'vite';

// Configuração base do Vite. Sem plugins de framework: o projeto é
// Vite + TypeScript vanilla com Canvas 2D para gráficos.
export default defineConfig({
  // GitHub Pages serve em /<repo>/; local/dev usa raiz.
  base: process.env.GITHUB_ACTIONS ? '/Racing-Forge/' : '/',
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
  },
});
