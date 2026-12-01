import { rmSync } from 'node:fs';
import path from 'node:path';

// Finish transforms before Chrome starts, and use Vite's static server so
// PostCSS dependency discovery cannot add dev-server watchers during teardown.
export async function serveBuiltFixture({ repo, root, scratch }) {
  let server;
  const close = async () => {
    try {
      await server?.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
  try {
    const { build, preview } = await import('vite');
    const config = {
      configFile: false,
      root,
      logLevel: 'error',
      css: { postcss: repo },
      resolve: { alias: { '@': path.join(repo, 'packages/ui/src'), '@openchamber/sdk': path.join(repo, 'packages/sdk/src/index.ts') } },
      build: { minify: false, target: 'esnext', reportCompressedSize: false },
    };
    await build(config);
    server = await preview({ ...config, appType: 'mpa', preview: { host: '127.0.0.1', port: 0 } });
    return { url: server.resolvedUrls.local[0], close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Could not start or clean up the browser fixture', { cause: error });
    }
    throw error;
  }
}
