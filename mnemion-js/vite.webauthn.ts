import { defineConfig } from 'vite';

// Builds the passkey browser helper (served at /auth/webauthn.js) into one
// self-contained IIFE text module, beside the render fragment. Runs after
// vite.fragment.ts, so it must not empty the shared output folder.
export default defineConfig({
  build: {
    rollupOptions: {
      input: 'src/pages/webauthn-client.ts',
      output: {
        entryFileNames: 'webauthn.client.txt',
        format: 'iife',
        name: 'MnemionWebAuthnBundle',
        inlineDynamicImports: true,
      },
    },
    outDir: 'dist/fragment',
    emptyOutDir: false,
    target: 'es2022',
  },
});
