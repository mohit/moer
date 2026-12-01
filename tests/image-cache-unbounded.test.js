/**
 * Production image-optimizer disk cache.
 *
 * This test fails while `next start` keeps a separate on-disk cache entry for
 * every distinct query string on the same public photo. It passes once that
 * growth is gone: the optimizer is not exposed, or unique query strings on one
 * local photo do not each persist another cache directory.
 *
 * Run (Node 14, the runtime used to exercise sharp 0.26.2 with next 10.0.3):
 *   node tests/image-cache-unbounded.test.js
 */
const assert = require('assert')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')

const nodeMajor = Number(process.versions.node.split('.')[0])
if (nodeMajor !== 14) {
  console.error(
    'Run this test with Node 14 so the locked sharp 0.26.2 native module loads. Current: ' +
      process.version
  )
  process.exit(1)
}
require('sharp')

const ROOT = path.join(__dirname, '..')
const NEXT_BIN = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next')
const CACHE_DIR = path.join(ROOT, '.next', 'cache', 'images')
const PORT = 34567
const HOST = '127.0.0.1'
const UNIQUE_QUERIES = 4
const WIDTH = 640
const QUALITY = 75

// Every next/image source on the home page, plus the other public photo that
// the same optimizer will accept because it lives in public/.
const LOCAL_PHOTOS = [
  '/assets/prewedding-home.png',
  '/assets/gallery-mobile/photo-1.png',
  '/assets/gallery-mobile/photo-2.png',
  '/assets/gallery-mobile/photo-3.png',
  '/assets/gallery-mobile/photo-4.png',
  '/assets/gallery-mobile/photo-5.png',
  '/assets/prewedding-home-dekstop.png',
]

function cacheDirs() {
  if (!fs.existsSync(CACHE_DIR)) return []
  return fs
    .readdirSync(CACHE_DIR)
    .filter((name) => fs.statSync(path.join(CACHE_DIR, name)).isDirectory())
    .sort()
}

function requestImage(localPathWithQuery) {
  const endpoint =
    '/_next/image?url=' +
    encodeURIComponent(localPathWithQuery) +
    '&w=' +
    WIDTH +
    '&q=' +
    QUALITY

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: HOST,
        port: PORT,
        path: endpoint,
        method: 'GET',
        headers: { Accept: 'image/png' },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          resolve({
            status: res.statusCode,
            contentType: String(res.headers['content-type'] || ''),
            bytes: body.length,
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function run(commandArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, commandArgs, {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else {
        reject(
          new Error(
            commandArgs.join(' ') +
              ' exited ' +
              code +
              '\n' +
              stdout +
              '\n' +
              stderr
          )
        )
      }
    })
  })
}

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timed out waiting for next start'))
    }, 60000)
    const onData = (buf) => {
      const text = String(buf)
      if (text.includes('started server') || text.includes('ready')) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error('next start exited early: ' + code))
    })
  })
}

async function main() {
  for (const photo of LOCAL_PHOTOS) {
    const file = path.join(ROOT, 'public', photo)
    assert.ok(fs.existsSync(file), 'missing public photo ' + photo)
  }

  await run([NEXT_BIN, 'build'])

  fs.rmSync(CACHE_DIR, { recursive: true, force: true })

  const server = spawn(
    process.execPath,
    [NEXT_BIN, 'start', '-H', HOST, '-p', String(PORT)],
    {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  let serverLog = ''
  server.stdout.on('data', (chunk) => {
    serverLog += chunk
  })
  server.stderr.on('data', (chunk) => {
    serverLog += chunk
  })

  try {
    await waitForServer(server)

    const failures = []
    for (const photo of LOCAL_PHOTOS) {
      const before = new Set(cacheDirs())
      const responses = []
      for (let i = 0; i < UNIQUE_QUERIES; i++) {
        responses.push(await requestImage(photo + '?cb=' + i))
      }
      const created = cacheDirs().filter((name) => !before.has(name))
      const rejected = responses.every(
        (res) => res.status === 400 || res.status === 404
      )
      const optimized = responses.every(
        (res) =>
          res.status === 200 &&
          res.contentType.startsWith('image/') &&
          res.bytes > 0
      )

      if (rejected) {
        if (created.length !== 0) {
          failures.push(
            photo +
              ' was rejected but still created cache directories: ' +
              created.join(',')
          )
        }
        continue
      }

      if (!optimized) {
        failures.push(
          photo +
            ' did not exercise the optimizer. responses=' +
            JSON.stringify(responses)
        )
        continue
      }
      if (created.length > 1) {
        failures.push(
          photo +
            ' persisted ' +
            created.length +
            ' cache directories for ' +
            UNIQUE_QUERIES +
            ' query strings on the same photo, width, and quality (' +
            created.join(',') +
            ')'
        )
      }
    }

    if (failures.length) {
      throw new Error(failures.join('\n'))
    }
  } finally {
    server.kill('SIGTERM')
    await new Promise((resolve) => server.on('exit', resolve))
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
