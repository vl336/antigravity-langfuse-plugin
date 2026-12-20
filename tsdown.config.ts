import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: false,
  minify: false,
  deps: {
    alwaysBundle: [/.*/],
    onlyBundle: false,
  },
  outputOptions: {
    inlineDynamicImports: true,
  },
  outExtensions: () => ({ js: '.mjs' }),
});
