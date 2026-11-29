/**
 * The firmware the flasher offers, one entry per device.
 *
 * Read at runtime from the manifest that pm-miner's release workflow publishes to
 * R2 (pm-miner tools/ci/publish_flasher.py, BUILD.md section 8), so a release
 * reaches the flasher without a redeploy. The images are served from the same
 * CDN host; each build carries the SHA-256 the download is checked against.
 */
export const MANIFEST_URL = 'https://firmware.powermining.io/manifest.json'

// Display names for the boards pm-miner releases, as their board YAML presents
// the product to people (board.product_name, else board.description). A board
// missing here is shown by its id, so a newly released board is never hidden.
const DEVICE_NAMES: Record<string, string> = {
  pm_bitcube: 'Bitcube',
  aura_duo_parasite: 'Aura Duo',
}

export type FirmwareOption = { version: string; path: string; sha256: string }
export type FirmwareDevice = { name: string; supported_firmware: FirmwareOption[] }

type ManifestBuild = { version: string; url: string; sha256: string }
type Manifest = { schema: number; boards: Record<string, ManifestBuild[]> }

export function devicesFromManifest(manifest: Manifest): FirmwareDevice[] {
  if (manifest?.schema !== 1 || typeof manifest.boards !== 'object' || manifest.boards === null) {
    throw new Error('Unsupported firmware manifest')
  }
  return Object.entries(manifest.boards)
    .map(([board, builds]) => ({
      name: DEVICE_NAMES[board] ?? board,
      // The manifest lists newest first, so the preselected version is the latest.
      supported_firmware: builds.map((b) => ({ version: b.version, path: b.url, sha256: b.sha256 })),
    }))
    .filter((device) => device.supported_firmware.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function loadFirmwareCatalog(): Promise<FirmwareDevice[]> {
  const response = await fetch(MANIFEST_URL, { cache: 'no-cache' })
  if (!response.ok) {
    throw new Error(`Firmware manifest: HTTP ${response.status}`)
  }
  return devicesFromManifest(await response.json())
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
