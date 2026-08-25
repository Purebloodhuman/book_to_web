/**
 * Resolution hook so CLI scripts can import the app's server modules.
 *
 * Two things Node cannot do on its own: the `@/*` path alias from tsconfig,
 * and the `server-only` package, which throws by design outside a Next server.
 */
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const SRC = pathToFileURL(process.cwd() + '/src/').href;

export async function resolve(specifier, context, next) {
  if (specifier === 'server-only') {
    return { url: new URL('./server-only-stub.mjs', import.meta.url).href, shortCircuit: true };
  }

  if (specifier.startsWith('@/')) {
    const base = SRC + specifier.slice(2);
    for (const candidate of [base, base + '.ts', base + '.tsx', base + '/index.ts']) {
      if (existsSync(new URL(candidate))) {
        return next(candidate, context);
      }
    }
  }

  // App code is bundler-resolved, so relative imports omit the extension.
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    if (!/\.[a-z]+$/i.test(specifier) && context.parentURL) {
      const base = new URL(specifier, context.parentURL).href;
      for (const candidate of [base + '.ts', base + '.tsx', base + '/index.ts']) {
        if (existsSync(new URL(candidate))) return next(candidate, context);
      }
    }
  }

  return next(specifier, context);
}
