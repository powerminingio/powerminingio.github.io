/*
 * Checks for the firmware catalog: the R2 manifest pm-miner's release workflow
 * publishes becomes the device list the flasher offers.
 *
 *   node scripts/check-firmware-catalog.js
 */
const ts = require('typescript')
const fs = require('fs')

let bad = 0
const check = (name, ok, detail = '') => {
  if (!ok) bad++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
}

const load = () => {
  const js = ts.transpileModule(fs.readFileSync('src/lib/firmware-catalog.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', js)(mod, mod.exports, require)
  return mod.exports
}

;(async () => {
  const { devicesFromManifest, sha256Hex } = load()
  const build = (version) => ({
    version,
    url: `https://firmware.powermining.io/${version}/b.bin`,
    sha256: version.padEnd(64, '0'),
    size: 1,
    date: '2026-11-29T00:00:00Z',
  })

  {
    const devices = devicesFromManifest({
      schema: 1,
      boards: {
        pm_bitcube: [build('v1.1.0'), build('v1.0.0')],
        aura_duo_parasite: [build('v1.1.0')],
        new_board: [build('v1.1.0')],
        empty_board: [],
      },
    })
    check('one device per board with builds, sorted by name',
      JSON.stringify(devices.map((d) => d.name)) === '["Aura Duo Parasite","Bitcube","new_board"]',
      JSON.stringify(devices.map((d) => d.name)))
    const bitcube = devices.find((d) => d.name === 'Bitcube')
    check('builds keep the manifest order, newest first',
      JSON.stringify(bitcube.supported_firmware.map((f) => f.version)) === '["v1.1.0","v1.0.0"]')
    check('each option carries the download URL and SHA-256',
      bitcube.supported_firmware[0].path === build('v1.1.0').url &&
      bitcube.supported_firmware[0].sha256 === build('v1.1.0').sha256)
  }

  for (const [label, manifest] of [['no schema', { boards: {} }], ['schema 2', { schema: 2, boards: {} }], ['null', null]]) {
    let threw = false
    try { devicesFromManifest(manifest) } catch { threw = true }
    check(`refuses a bad manifest (${label})`, threw)
  }

  check('sha256Hex matches the known digest of "abc"',
    (await sha256Hex(new TextEncoder().encode('abc').buffer)) ===
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')

  console.log(bad ? `\n${bad} FAILED` : '\nall firmware catalog assertions passed')
  process.exit(bad ? 1 : 0)
})()
