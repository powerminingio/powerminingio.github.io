/*
 * Checks for reading the NVS partition from a partition table: from a whole
 * image (the table at 0x8000) and from the 4 KB table read back from a miner,
 * which "Keep configuration" compares before it skips NVS.
 *
 *   node scripts/check-partitions.js
 */
const ts = require('typescript')
const fs = require('fs')

let bad = 0
const check = (name, ok, detail = '') => {
  if (!ok) bad++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
}

const load = () => {
  const js = ts.transpileModule(fs.readFileSync('src/lib/partitions.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', js)(mod, mod.exports, require)
  return mod.exports
}

// A table as ESP-IDF writes it: one 32-byte entry per partition, then 0xFF.
const table = (entries) => {
  const bytes = new Uint8Array(0x1000).fill(0xff)
  entries.forEach(([type, subtype, offset, size], i) => {
    const view = new DataView(bytes.buffer, i * 32, 32)
    bytes.set([0xaa, 0x50, type, subtype], i * 32)
    view.setUint32(4, offset, true)
    view.setUint32(8, size, true)
  })
  return bytes
}
// pm-miner partitions.csv before and after the widgets partition (2026-11-27).
const oldTable = table([[1, 2, 0x9000, 0xc000], [1, 0, 0x15000, 0x2000], [0, 0x10, 0x20000, 0x7f0000]])
const newTable = table([[1, 2, 0x9000, 0x15000], [1, 0, 0x1e000, 0x2000], [0, 0x10, 0x20000, 0x600000]])

const { findNvsRegion, TABLE_OFFSET } = load()

const image = new Uint8Array(0x9000).fill(0xff)
image.set(newTable, TABLE_OFFSET)
const fromImage = findNvsRegion(image)
check('reads NVS from an image', fromImage?.offset === 0x9000 && fromImage?.size === 0x15000, JSON.stringify(fromImage))

const fromDevice = findNvsRegion(oldTable, 0)
check('reads NVS from a table read back from a miner', fromDevice?.offset === 0x9000 && fromDevice?.size === 0xc000,
  JSON.stringify(fromDevice))
check('the old and new layouts differ, so Keep configuration warns', fromDevice.size !== fromImage.size)
check('the same layout matches, so Keep configuration goes ahead',
  JSON.stringify(findNvsRegion(newTable, 0)) === JSON.stringify(fromImage))
check('a blank chip has no table', findNvsRegion(new Uint8Array(0x1000).fill(0xff), 0) === null)
check('a short read has no table', findNvsRegion(new Uint8Array(16), 0) === null)

console.log(bad ? `\n${bad} FAILED` : '\nall partition assertions passed')
process.exit(bad ? 1 : 0)
