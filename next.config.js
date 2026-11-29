/** @type {import('next').NextConfig} */
// A static export (out/) served from the root of flasher.powermining.io by
// Cloudflare Workers static assets (wrangler.jsonc), so there is no basePath.
const nextConfig = {
  reactStrictMode: true,
  output: 'export',
  images: {
    unoptimized: true,
  },
}

module.exports = nextConfig
