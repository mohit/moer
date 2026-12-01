'use strict';

/*
 * Spec for the production image endpoint started by `next start`.
 *
 * A source address whose path is the image endpoint again must be refused
 * before the server decodes the nested photo and before it writes an
 * optimized image into .next/cache/images. Closing the endpoint (404 for
 * every image request) also satisfies this spec.
 *
 * These assertions fail on Next.js 10.0.3 because that optimizer accepts a
 * relative source, dispatches it through the server handler, and runs sharp
 * once per nesting level.
 *
 * Run with Node.js 16 (Next.js 10.0.3 and sharp 0.26 do not load on Node 22):
 *   yarn install --frozen-lockfile
 *   yarn build
 *   node tests/image-optimizer-recursion.test.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3467;
const HOST = '127.0.0.1';
const SHARP_LOG = path.join(
  require('os').tmpdir(),
  `sharp-calls-${process.pid}.log`
);
const CACHE_DIR = path.join(ROOT, '.next', 'cache', 'images');

function nest(terminalPath, depth, width, quality) {
  let current = terminalPath;
  for (let i = 0; i < depth; i++) {
    current =
      `/_next/image?url=${encodeURIComponent(current)}` +
      `&w=${width}&q=${quality}`;
  }
  return current;
}

function request(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: HOST,
        port: PORT,
        path: urlPath,
        headers: { accept: 'image/webp,image/png,image/jpeg,*/*' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            type: res.headers['content-type'] || '',
            body,
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`timeout requesting ${urlPath}`));
    });
  });
}

function resetSharpLog() {
  fs.writeFileSync(SHARP_LOG, '');
}

function sharpCallCount() {
  if (!fs.existsSync(SHARP_LOG)) return 0;
  const text = fs.readFileSync(SHARP_LOG, 'utf8');
  if (!text) return 0;
  return text.split('\n').filter((line) => line.length > 0).length;
}

function clearImageCache() {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
}

function cacheFileCount() {
  if (!fs.existsSync(CACHE_DIR)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(CACHE_DIR)) {
    const dir = path.join(CACHE_DIR, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    count += fs.readdirSync(dir).length;
  }
  return count;
}

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let settled = false;
    const timer = setInterval(async () => {
      if (settled) return;
      if (child.exitCode != null) {
        settled = true;
        clearInterval(timer);
        reject(new Error(`next start exited with ${child.exitCode}`));
        return;
      }
      if (Date.now() - started > 30000) {
        settled = true;
        clearInterval(timer);
        reject(new Error('timed out waiting for next start'));
        return;
      }
      try {
        const res = await request('/');
        if (res.status === 200 && res.type.includes('text/html')) {
          settled = true;
          clearInterval(timer);
          resolve();
        }
      } catch (_err) {
        // Server is still binding the port.
      }
    }, 200);
  });
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) {
    console.error('Missing production build. Run `yarn build` first.');
    process.exit(1);
  }

  fs.writeFileSync(SHARP_LOG, '');
  const server = spawn(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'),
      'start',
      '-H',
      HOST,
      '-p',
      String(PORT),
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NODE_OPTIONS: `--require ${path.join(__dirname, 'sharp-call-counter.js')}`,
        SHARP_CALL_LOG: SHARP_LOG,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let serverLog = '';
  server.stdout.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  server.stderr.on('data', (chunk) => {
    serverLog += chunk.toString();
  });

  const failures = [];
  try {
    await waitForServer(server);

    const home = await request('/');
    if (home.status !== 200) {
      failures.push(`invitation page status ${home.status}, expected 200`);
    }

    const cases = [
      {
        name: 'prewedding depth 2 width 64',
        path: nest('/assets/prewedding-home.png', 2, 64, 75),
      },
      {
        name: 'prewedding depth 3 width 64',
        path: nest('/assets/prewedding-home.png', 3, 64, 50),
      },
      {
        name: 'prewedding depth 2 width 640',
        path: nest('/assets/prewedding-home.png', 2, 640, 40),
      },
      {
        name: 'gallery photo-1 depth 2',
        path: nest('/assets/gallery-mobile/photo-1.png', 2, 64, 70),
      },
      {
        name: 'gallery photo-2 depth 2',
        path: nest('/assets/gallery-mobile/photo-2.png', 2, 96, 60),
      },
      {
        name: 'gallery photo-5 depth 3',
        path: nest('/assets/gallery-mobile/photo-5.png', 3, 32, 55),
      },
      {
        name: 'desktop prewedding depth 2',
        path: nest('/assets/prewedding-home-dekstop.png', 2, 64, 45),
      },
      {
        name: 'mixed-case image endpoint depth 2',
        path: (() => {
          const inner = nest('/assets/gallery-mobile/photo-3.png', 1, 64, 35);
          return `/_NeXt/ImAgE?url=${encodeURIComponent(inner)}&w=64&q=35`;
        })(),
      },
    ];

    for (const testCase of cases) {
      clearImageCache();
      resetSharpLog();
      let res;
      try {
        res = await request(testCase.path);
      } catch (err) {
        failures.push(`${testCase.name}: request failed: ${err.message}`);
        continue;
      }
      const sharpCalls = sharpCallCount();
      const cacheFiles = cacheFileCount();
      const refused =
        res.status >= 400 &&
        res.status < 500 &&
        sharpCalls === 0 &&
        cacheFiles === 0 &&
        !res.type.startsWith('image/');
      if (!refused) {
        failures.push(
          `${testCase.name}: status=${res.status} type=${res.type || 'none'} ` +
            `bytes=${res.body.length} sharpCalls=${sharpCalls} cacheFiles=${cacheFiles}`
        );
      } else {
        console.log(`pass ${testCase.name}`);
      }
    }

    clearImageCache();
    resetSharpLog();
    const concurrent = [61, 62, 63, 64].map((quality) =>
      request(nest('/assets/gallery-mobile/photo-4.png', 2, 64, quality))
    );
    const concurrentResults = await Promise.all(concurrent);
    const concurrentSharp = sharpCallCount();
    const concurrentCache = cacheFileCount();
    const concurrentBad = concurrentResults.filter(
      (res) =>
        res.status < 400 ||
        res.status >= 500 ||
        res.type.startsWith('image/')
    );
    if (
      concurrentBad.length > 0 ||
      concurrentSharp !== 0 ||
      concurrentCache !== 0
    ) {
      failures.push(
        `concurrent gallery photo-4 depth 2: bad=${concurrentBad.length} ` +
          `statuses=${concurrentResults.map((res) => res.status).join(',')} ` +
          `sharpCalls=${concurrentSharp} cacheFiles=${concurrentCache}`
      );
    } else {
      console.log('pass concurrent gallery photo-4 depth 2');
    }
  } finally {
    server.kill('SIGTERM');
  }

  if (failures.length > 0) {
    console.error('Image endpoint still optimizes recursive sources:');
    for (const failure of failures) console.error(`FAIL ${failure}`);
    if (serverLog.trim()) {
      console.error('--- next start log ---');
      console.error(serverLog.trim().slice(-4000));
    }
    process.exit(1);
  }

  console.log('recursive image sources were refused before optimization');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
