// Cloudflare Worker for flasher.powermining.io.
//
// Everything except /firmware/* is the static export in ./out, served as static
// assets without running this script (wrangler.jsonc: assets.run_worker_first).
//
// /firmware/* comes from the R2 bucket bound as FIRMWARE:
//   /firmware/manifest.json                        built from the bucket listing
//   /firmware/<channel>/<board>/<version>/<file>   an object in the bucket
// Any other /firmware/ path falls through to the static assets, so the images
// still bundled in public/firmware/ keep working during the move to R2.
//
// The upload contract (layout, build.json, rules) is docs/publishing-firmware.md.

// <channel>/<board>/<version>/<file>. Board names come from pm-miner's
// boards/*.yaml (e.g. nerdqaxe++); versions from `git describe`. Version and
// file names start with a letter or digit, so `.` and `..` never match.
const OBJECT_KEY = /^(stable|beta)\/([a-z0-9_+]{1,40})\/([A-Za-z0-9][A-Za-z0-9._+-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._+-]{0,79})$/
const BUILD_JSON = /^(stable|beta)\/([a-z0-9_+]{1,40})\/([A-Za-z0-9][A-Za-z0-9._+-]{0,63})\/build\.json$/
const SHA256_HEX = /^[0-9a-f]{64}$/

// How long the manifest may be served from cache: the delay between an upload
// and the build appearing in the flasher.
const MANIFEST_MAX_AGE = 60
// A version folder is never overwritten (see the contract), so an image can be
// cached; an hour keeps a mistaken re-upload from lingering for long.
const OBJECT_MAX_AGE = 3600

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/firmware/')) {
      return env.ASSETS.fetch(request)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
    }

    if (url.pathname === '/firmware/manifest.json') {
      return serveManifest(request, env, ctx)
    }

    let key
    try {
      key = decodeURIComponent(url.pathname.slice('/firmware/'.length))
    } catch {
      return env.ASSETS.fetch(request)
    }
    if (!OBJECT_KEY.test(key)) {
      // Not an R2 path: a legacy flat file bundled with the site, or a 404.
      return env.ASSETS.fetch(request)
    }
    return serveObject(request, env, key)
  },
}

async function serveObject(request, env, key) {
  const object = request.method === 'HEAD'
    ? await env.FIRMWARE.head(key)
    : await env.FIRMWARE.get(key, { onlyIf: request.headers })
  if (object === null) {
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('ETag', object.httpEtag)
  headers.set('Cache-Control', `public, max-age=${OBJECT_MAX_AGE}`)
  headers.set('X-Content-Type-Options', 'nosniff')
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', key.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/octet-stream')
  }

  // get() with onlyIf returns the metadata without a body when the client's
  // copy is current (If-None-Match matched).
  if (request.method === 'GET' && !('body' in object)) {
    return new Response(null, { status: 304, headers })
  }
  headers.set('Content-Length', String(object.size))
  return new Response(request.method === 'HEAD' ? null : object.body, { headers })
}

async function serveManifest(request, env, ctx) {
  const cache = caches.default
  const cacheKey = new Request(new URL('/firmware/manifest.json', request.url).toString(), { method: 'GET' })

  let response = await cache.match(cacheKey)
  if (!response) {
    const manifest = await buildManifest(env)
    response = new Response(JSON.stringify(manifest, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${MANIFEST_MAX_AGE}`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
    ctx.waitUntil(cache.put(cacheKey, response.clone()))
  }
  return request.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
}

// List the whole bucket once, then read each build.json. A build counts only
// when its build.json is valid and the image it names is in the same folder at
// the size it claims; anything else is listed under "rejected" with the reason,
// so a bad upload is visible instead of silently missing.
export async function buildManifest(env) {
  const sizes = new Map() // key -> size, for every object in the bucket
  const buildFiles = []
  let cursor
  do {
    const page = await env.FIRMWARE.list({ cursor, limit: 1000 })
    for (const obj of page.objects) {
      sizes.set(obj.key, obj.size)
      if (BUILD_JSON.test(obj.key)) buildFiles.push(obj.key)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  const rejected = []
  const builds = await Promise.all(buildFiles.map(async (key) => {
    try {
      return await readBuild(env, key, sizes)
    } catch (err) {
      rejected.push({ key, reason: String(err && err.message ? err.message : err) })
      return null
    }
  }))

  const boards = new Map()
  for (const build of builds) {
    if (!build) continue
    let board = boards.get(build.board)
    if (!board) {
      board = { board: build.board, name: build.board, builds: [] }
      boards.set(build.board, board)
    }
    board.builds.push(build)
  }

  const out = []
  for (const board of boards.values()) {
    board.builds.sort((a, b) => b.date.localeCompare(a.date))
    // The display name comes from the newest build that carries one.
    board.name = (board.builds.find((b) => b.name) || {}).name || board.board
    out.push({
      board: board.board,
      name: board.name,
      builds: board.builds.map(({ board: _b, name: _n, ...rest }) => rest),
    })
  }
  // The flasher picks a device by its name, so two boards must never share
  // one (pm-miner's product_name is "Bitcube" on three boards). Disambiguate
  // with the board id rather than drop either.
  const nameCount = new Map()
  for (const b of out) nameCount.set(b.name, (nameCount.get(b.name) || 0) + 1)
  for (const b of out) {
    if (nameCount.get(b.name) > 1) b.name = `${b.name} (${b.board})`
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  rejected.sort((a, b) => a.key.localeCompare(b.key))

  return { schema: 1, generated: new Date().toISOString(), boards: out, rejected }
}

async function readBuild(env, key, sizes) {
  const [, channel, board, version] = BUILD_JSON.exec(key)
  const object = await env.FIRMWARE.get(key)
  if (object === null) throw new Error('build.json disappeared while reading')

  let meta
  try {
    meta = JSON.parse(await object.text())
  } catch {
    throw new Error('build.json is not valid JSON')
  }

  if (meta.board !== board) throw new Error(`board "${meta.board}" does not match the folder "${board}"`)
  if (meta.version !== version) throw new Error(`version "${meta.version}" does not match the folder "${version}"`)
  if (typeof meta.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*\.bin$/.test(meta.file)) {
    throw new Error('file must be the image file name in this folder, ending in .bin')
  }
  if (typeof meta.sha256 !== 'string' || !SHA256_HEX.test(meta.sha256)) {
    throw new Error('sha256 must be 64 lowercase hex characters')
  }
  if (typeof meta.date !== 'string' || Number.isNaN(Date.parse(meta.date))) {
    throw new Error('date must be an ISO 8601 timestamp')
  }

  const imageKey = `${channel}/${board}/${version}/${meta.file}`
  if (!sizes.has(imageKey)) throw new Error(`image ${meta.file} is not in the folder`)
  if (meta.size !== sizes.get(imageKey)) {
    throw new Error(`size ${meta.size} does not match the uploaded image (${sizes.get(imageKey)} bytes)`)
  }

  const build = {
    board,
    name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined,
    channel,
    version,
    date: new Date(meta.date).toISOString(),
    url: `/firmware/${imageKey}`,
    size: meta.size,
    sha256: meta.sha256,
  }
  if (typeof meta.commit === 'string' && /^[0-9a-f]{7,40}$/.test(meta.commit)) build.commit = meta.commit
  return build
}
