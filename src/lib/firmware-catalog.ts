import bundled from '@/components/firmware_data.json'

/**
 * The firmware the flasher offers, one entry per device.
 *
 * The source is /firmware/manifest.json, which the Worker builds from the R2
 * bucket (worker/index.js, contract in docs/publishing-firmware.md), so a new
 * build appears without redeploying the site. When the manifest is missing,
 * empty or unreachable (`next dev`, or before R2 holds anything) the list
 * bundled in firmware_data.json is used instead.
 */
export type FirmwareOption = {
  /** Unique within a device; also the label for a stable build. */
  version: string
  channel: 'stable' | 'beta' | 'bundled'
  path: string
  /** Present for every R2 build; the download is refused if it does not match. */
  sha256?: string
}

export type FirmwareDevice = { name: string; supported_firmware: FirmwareOption[] }

type ManifestBuild = {
  channel: 'stable' | 'beta'
  version: string
  date: string
  url: string
  size: number
  sha256: string
}
type Manifest = { schema: number; boards: { board: string; name: string; builds: ManifestBuild[] }[] }

const MANIFEST_URL = '/firmware/manifest.json'

export async function loadFirmwareCatalog(): Promise<FirmwareDevice[]> {
  try {
    const response = await fetch(MANIFEST_URL, { cache: 'no-cache' })
    if (response.ok) {
      const manifest = (await response.json()) as Manifest
      const devices = fromManifest(manifest)
      if (devices.length > 0) return devices
    }
  } catch (err) {
    console.warn('Firmware manifest unavailable; using the bundled list.', err)
  }
  return fromBundled()
}

function fromManifest(manifest: Manifest): FirmwareDevice[] {
  if (manifest?.schema !== 1 || !Array.isArray(manifest.boards)) return []
  return manifest.boards
    .map((board) => {
      const byDate = [...board.builds].sort((a, b) => b.date.localeCompare(a.date))
      const stable = byDate.filter((b) => b.channel === 'stable')
      const stableVersions = new Set(stable.map((b) => b.version))
      // A promoted build exists in both channels with the same bytes; offer it
      // once, as stable.
      const beta = byDate.filter((b) => b.channel === 'beta' && !stableVersions.has(b.version))
      // Newest stable first, so it is the preselected default; betas after it.
      const options: FirmwareOption[] = [...stable, ...beta].map((b) => ({
        version: b.version,
        channel: b.channel,
        path: b.url,
        sha256: b.sha256,
      }))
      return { name: board.name, supported_firmware: options }
    })
    .filter((device) => device.supported_firmware.length > 0)
}

function fromBundled(): FirmwareDevice[] {
  return bundled.devices.map((device) => ({
    name: device.name,
    supported_firmware: device.supported_firmware.map((f) => ({
      version: f.version,
      channel: 'bundled' as const,
      path: f.path,
    })),
  }))
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
