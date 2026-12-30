import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** The dev server gives /manage the same page as the real server does. */
const managePage: Plugin = {
  name: 'manage-page',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      req.url = req.url?.replace(/^\/manage\/?(?=\?|$)/, '/manage.html');
      next();
    });
  },
};

export default defineConfig({
  plugins: [react(), managePage],
  build: {
    rollupOptions: {
      // Two pages: the 3D office (/) and the management page (/manage).
      input: ['index.html', 'manage.html'],
      output: {
        // React changes far less often than the app; its own chunk
        // stays in the browser cache across Agent Quarter updates
        // instead of being re-downloaded with every release.
        manualChunks: (id) => (/node_modules\/(react|react-dom|scheduler)\//.test(id) ? 'vendor' : undefined),
      },
    },
  },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:4600', ws: true },
      '/office/v1': { target: 'http://127.0.0.1:4600', ws: true },
    },
  },
});
