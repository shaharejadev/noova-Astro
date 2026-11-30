// @ts-check
import { defineConfig } from 'astro/config';

// Vercel exposes the production domain at build time; locally fall back to the dev server.
const production = process.env.VERCEL_PROJECT_PRODUCTION_URL;

// https://astro.build/config
export default defineConfig({
  site: production ? `https://${production}` : 'http://localhost:4321',
  // Keep whitespace between inline elements exactly as in the WordPress markup.
  compressHTML: false,
  build: { inlineStylesheets: 'never' },
});
