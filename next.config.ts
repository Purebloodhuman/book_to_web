import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // pdf.js loads its worker from disk at runtime, so it must stay outside the
  // server bundle and its files must be shipped alongside the functions.
  serverExternalPackages: ['pdfjs-dist'],
  outputFileTracingIncludes: {
    '/api/ingest/**': ['./node_modules/pdfjs-dist/legacy/build/**'],
  },
};

export default nextConfig;
