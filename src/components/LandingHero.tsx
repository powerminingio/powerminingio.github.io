'use client'

import { useState, useEffect, useRef } from 'react'
import { ComputerIcon, Download, Usb, Zap } from 'lucide-react'
import { Button } from './ui/button'
import { ESPLoader, Transport } from 'esptool-js'
import { md5 } from 'js-md5'
import { useTranslation } from 'react-i18next'
import Selector from './Selector'
import { loadFirmwareCatalog, sha256Hex, type FirmwareDevice, type FirmwareOption } from '@/lib/firmware-catalog'
import { Card, CardTitle, Field, Notice, Pill } from './ui/pm'
import { FlashProgress, MacTerm, ProgressRing, type FlashPhase } from './ui/pm-flasher'
import { terminalTheme } from '@/lib/terminal-theme'
import { detectPlatform, type PlatformInfo } from '@/lib/platform'
import { requestSerialPort } from '@/lib/serial'
import { findNvsRegion, TABLE_OFFSET, TABLE_SIZE } from '@/lib/partitions'
import { resetIntoApp } from '@/lib/reset'
import BleConfigurator from './BleConfigurator'
import WidgetStudio from './WidgetStudio'

import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

// Browsers with Web Serial on the desktop (src/lib/platform.ts). Brave is a
// common choice among miners; Firefox needs 151 or later.
const SUPPORTED_BROWSERS = [
  { name: 'Google Chrome', url: 'https://www.google.com/chrome/' },
  { name: 'Microsoft Edge', url: 'https://www.microsoft.com/edge/download' },
  { name: 'Brave', url: 'https://brave.com/download/' },
  { name: 'Mozilla Firefox', url: 'https://www.firefox.com/' },
]

export default function LandingHero() {
  const { t } = useTranslation();
  const [selectedDevice, setSelectedDevice] = useState<string>('')
  const [selectedBoardVersion, setSelectedBoardVersion] = useState('')
  const [selectedFirmware, setSelectedFirmware] = useState('')
  const [status, setStatus] = useState('')
  // `status` stays the human sentence; `phase` and `percent` carry the same
  // moment in a form the progress bar can render.
  const [phase, setPhase] = useState<FlashPhase>('idle')
  const [percent, setPercent] = useState<number | null>(null)
  const [isConnecting, setIsConnecting] = useState(false)
  const [isConnected, setIsConnected] = useState(false)
  const [isFlashing, setIsFlashing] = useState(false)
  const [isLogging, setIsLogging] = useState(false)
  const [hasLogs, setHasLogs] = useState(false)
  // null until the effect runs; see the render guard below.
  const [platform, setPlatform] = useState<PlatformInfo | null>(null)
  const serialPortRef = useRef<any>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const terminalContainerRef = useRef<HTMLDivElement>(null)
  const readerRef = useRef<ReadableStreamDefaultReader | null>(null)
  const textDecoderRef = useRef<TextDecoderStream | null>(null)
  const readableStreamClosedRef = useRef<Promise<void> | null>(null)
  const logsRef = useRef<string>('')
  const [keepConfig, setKeepConfig] = useState(false);

  useEffect(() => {
    setPlatform(detectPlatform());
  }, []);

  // Loaded at runtime so a newly released build shows up without a redeploy.
  const [devices, setDevices] = useState<FirmwareDevice[]>([])
  const [catalogFailed, setCatalogFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    loadFirmwareCatalog()
      .then((list) => { if (!cancelled) setDevices(list) })
      .catch((err) => {
        console.error('Firmware list unavailable', err)
        if (!cancelled) setCatalogFailed(true)
      })
    return () => { cancelled = true }
  }, []);

  // Deliberately keyed on isLogging alone. `t` changes identity on every
  // language switch, and including it would dispose the terminal mid-session
  // and take the scrollback with it.
  useEffect(() => {
    if (terminalContainerRef.current && !terminalRef.current && isLogging) {
      const term = new Terminal({
        convertEol: true,
        scrollback: 5000,
        fontSize: 12,
        fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
        theme: terminalTheme,
      });
      terminalRef.current = term;
      term.open(terminalContainerRef.current);
      const opening = t('status.loggingStarted');
      term.writeln(opening);
      logsRef.current = opening + '\n';
      setHasLogs(true);
    }

    return () => {
      if (terminalRef.current) {
        terminalRef.current.dispose();
        terminalRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLogging]);

  type Firmware = FirmwareOption
  type Board = { name: string; supported_firmware?: Firmware[] }

  const device: { name?: string; boards?: Board[]; supported_firmware?: Firmware[] } =
    selectedDevice !== ''
      ? devices.find(d => d.name == selectedDevice)!
      : {};

  // A device lists boards only when it has hardware revisions a buyer must tell
  // apart. A product with one indivisible board carries its firmware directly,
  // and the Board step is skipped rather than shown with an invented name.
  const boards: Board[] = device.boards ?? [];
  const hasBoards = boards.length > 0;

  const board = selectedBoardVersion !== ''
    ? boards.find(b => b.name == selectedBoardVersion)
    : undefined;

  const localFirmwareOptions: Firmware[] =
    (hasBoards ? board?.supported_firmware : device.supported_firmware) ?? [];

  // The manifest lists newest first, so this preselects the latest release;
  // older versions stay one click away.
  useEffect(() => {
    setSelectedFirmware(localFirmwareOptions[0]?.version ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDevice, selectedBoardVersion]);

  const handleConnect = async () => {
    setIsConnecting(true)
    setPhase('connecting')
    setPercent(null)
    setStatus(t('status.connecting'))

    try {
      // Native Web Serial on the desktop, web-serial-polyfill over WebUSB on
      // Android. The port is interface-compatible either way, so nothing below
      // this line needs to know which one it got.
      const port = await requestSerialPort(platform?.serial ?? 'native')
      await port.open({
        baudRate: 115200,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'none'
      })

      serialPortRef.current = port
      setIsConnected(true)
      setPhase('connected')
      setStatus(t('status.connected'))
    } catch (error) {
      console.error('Connection failed:', error)
      setPhase('error')
      setStatus(`${t('status.connectionFailed')}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setIsConnecting(false)
    }
  }

  const handleDisconnect = async () => {
    if (isLogging) {
      await stopSerialLogging();
    }
    try {
      if (serialPortRef.current?.readable) {
        await serialPortRef.current.close();
      }
      serialPortRef.current = null;
      setIsConnected(false)
      setPhase('idle')
      setPercent(null)
      setStatus("")
    } catch (error) {
      console.error('Disconnect error:', error);
      setPhase('error')
      setStatus(`${t('status.disconnectError')}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const handleKeepConfigToggle = (event: React.ChangeEvent<HTMLInputElement>) => {
    setKeepConfig(event.target.checked);
  };

  const startSerialLogging = async () => {
    if (!serialPortRef.current) {
      setStatus(t('status.connectFirst'));
      return;
    }

    try {
      setIsLogging(true);
      const port = serialPortRef.current;

      // First ensure any existing connections are cleaned up
      if (readerRef.current) {
        await readerRef.current.cancel();
      }
      if (readableStreamClosedRef.current) {
        await readableStreamClosedRef.current;
      }

      // Set up text decoder stream
      const decoder = new TextDecoderStream();
      const inputDone = port.readable.pipeTo(decoder.writable);
      const inputStream = decoder.readable;
      const reader = inputStream.getReader();

      textDecoderRef.current = decoder;
      readableStreamClosedRef.current = inputDone;
      readerRef.current = reader;

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            reader.releaseLock();
            break;
          }
          terminalRef.current?.write(value);
          logsRef.current += value;
        }
      } catch (error) {
        console.error('Error in read loop:', error);
      }
    } catch (error) {
      console.error('Serial logging error:', error);
      setPhase('error')
      setStatus(`${t('status.loggingError')}: ${error instanceof Error ? error.message : String(error)}`);
    }
    setIsLogging(false);
  };

  const stopSerialLogging = async () => {
    try {
      if (readerRef.current) {
        await readerRef.current.cancel();
        readerRef.current = null;
      }
      if (readableStreamClosedRef.current) {
        await readableStreamClosedRef.current;
        readableStreamClosedRef.current = null;
      }
      if (textDecoderRef.current) {
        textDecoderRef.current = null;
      }
    } catch (error) {
      console.error('Error stopping serial logging:', error);
    } finally {
      setIsLogging(false);
    }
  };

  const downloadLogs = () => {
    const blob = new Blob([logsRef.current], { type: 'text/plain' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    a.href = url;
    a.download = `miner-logs-${timestamp}.txt`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  };

  const handleStartFlashing = async () => {
    if (!serialPortRef.current) {
      setStatus(t('status.connectFirst'))
      return
    }

    if (!selectedDevice || (hasBoards && !selectedBoardVersion)) {
      setStatus(t('status.selectBoth'))
      return
    }
    
    if (!selectedFirmware) {
      setStatus(t('status.selectBoth'))
      return
    }

    setIsFlashing(true)
    setPhase('preparing')
    setPercent(null)
    setStatus(t('status.preparing'))

    try {
      // Stop logging if it's active
      if (isLogging) {
        await stopSerialLogging();
      }

      // Close the current connection
      if (serialPortRef.current.readable) {
        await serialPortRef.current.close();
      }

      // Create transport and ESPLoader for flashing
      const transport = new Transport(serialPortRef.current);
      const loader = new ESPLoader({
        transport,
        baudrate: 115200,
        romBaudrate: 115200,
        terminal: {
          clean() { },
          writeLine(data: string) {
            // setStatus(data);
          },
          write(data: string) {
            // setStatus(data);
          },
        },
      });

      await loader.main();

      const localFirmware = localFirmwareOptions.find(f => f.version === selectedFirmware);
      if (!localFirmware) {
        throw new Error('No firmware available for the selected device and board version');
      }

      setPhase('downloading');
      setStatus(t('status.downloadFirmware'));

      // From firmware.powermining.io (R2 behind Cloudflare's CDN, CORS-enabled
      // for this site), not from this deploy, so integrity is checked below.
      const firmwareResponse = await fetch(localFirmware.path);
      if (!firmwareResponse.ok) {
        throw new Error(`Failed to load firmware file (status ${firmwareResponse.status})`);
      }
      const firmwareArrayBuffer = await firmwareResponse.arrayBuffer();

      // Refuse anything but the published image: a truncated download, a stale
      // cache or a swapped object would otherwise be written to the device.
      const actualSha256 = await sha256Hex(firmwareArrayBuffer);
      if (actualSha256 !== localFirmware.sha256) {
        console.error(`Firmware SHA-256 mismatch: expected ${localFirmware.sha256}, got ${actualSha256}`);
        throw new Error(t('status.checksumMismatch'));
      }

      const firmwareUint8Array = new Uint8Array(firmwareArrayBuffer)

      // Where NVS sits differs per board, so read it from the partition table
      // this very image carries rather than assuming a fixed offset and size.
      let nvs = keepConfig ? findNvsRegion(firmwareUint8Array) : null;

      if (keepConfig && nvs === null) {
        // Writing the whole image here would erase the settings the user just
        // asked to keep, so stop instead and say why.
        throw new Error(t('status.nvsNotFound'));
      }

      // Keeping NVS is safe only when the miner already has this NVS layout.
      // On an older partition table (or none) part of the image's NVS range
      // held something else, such as the old otadata, so the miner must be
      // flashed whole (pm-miner BUILD.md section 5): warn, and write nothing
      // unless the user agrees to the settings being reset.
      if (nvs) {
        const current = findNvsRegion(await loader.readFlash(TABLE_OFFSET, TABLE_SIZE), 0);
        if (current?.offset !== nvs.offset || current?.size !== nvs.size) {
          if (!window.confirm(t('status.layoutChanged'))) {
            throw new Error(t('status.layoutChangeDeclined'));
          }
          nvs = null;
        }
      }

      setPhase('flashing')
      setPercent(0)
      setStatus(t('status.flashing', { percent: 0 }))

      let parts;

      if (nvs) {
        const nvsEnd = nvs.offset + nvs.size;
        parts = [
          {
            data: firmwareUint8Array.subarray(0, nvs.offset), // Data before NVS
            address: 0,
          },
          {
            data: firmwareUint8Array.subarray(nvsEnd), // Data after NVS
            address: nvsEnd,
          },
        ];
      } else {
        parts = [
          {
            data: firmwareUint8Array, // Entire firmware binary
            address: 0,
          },
        ];
      }

      await loader.writeFlash({
        fileArray: parts,
        flashSize: "keep",
        flashMode: "keep",
        flashFreq: "keep",
        eraseAll: false,
        compress: true,
        reportProgress: (fileIndex, written, total) => {
          const percent = Math.round((written / total) * 100)
          setPercent(percent)
          if (percent == 100) {
            setStatus(t('status.completed'))
          } else {
            setStatus(t('status.flashing', { percent: percent }))
          }
        },
        // A real hash, so esptool-js compares it against the device's own
        // flash MD5 and throws on a bad write instead of silently skipping.
        calculateMD5Hash: (image) => md5(image),
      })

      setPercent(100)
      setStatus(t('status.completed'))
      
      // Pulse EN so the chip leaves the bootloader and runs what we just wrote.
      // esptool-js's own hard_reset cannot do this — see src/lib/reset.ts.
      const outcome = await resetIntoApp(loader)
      console.info(`Reset after flashing: ${outcome}`)

      // A device on internal USB re-enumerates as it reboots, so the port going
      // away here is the expected outcome of a *successful* reset, not a
      // failure. Keep teardown out of the main try: throwing from it used to
      // report "Flashing failed" after a flash that worked.
      try {
        await transport.disconnect()
        if (serialPortRef.current?.readable) {
          await serialPortRef.current.close()
        }
      } catch (error) {
        console.info('Serial port went away while resetting, as expected', error)
      }

      // Released either way, so the UI never thinks it still holds a dead port.
      serialPortRef.current = null
      setIsConnected(false)

      setPhase('done')
      setStatus(t('status.success'))
    } catch (error) {
      console.error('Flashing failed:', error)
      setPhase('error')
      setPercent(null)
      setStatus(`${t('status.flashingFailed')}: ${error instanceof Error ? error.message : String(error)}. ${t('status.tryAgain')}`)
    } finally {
      setIsFlashing(false)
    }
  }

  const heroHeading = (
    <div className="space-y-3">
      <h1 className="text-[clamp(32px,4vw,48px)] font-bold leading-[1.08] tracking-[-0.022em]">
        {t('hero.title')}
      </h1>
      <p className="mx-auto max-w-[52ch] text-[clamp(15px,1.4vw,18px)] leading-relaxed text-muted-foreground">
        {t('hero.description')}
      </p>
    </div>
  )

  const shell = (children: React.ReactNode) => (
    <section className="relative z-10 mx-auto w-full max-w-[1100px] px-4 py-12 text-center sm:px-8 md:py-20">
      <div className="flex flex-col items-center gap-6">
        {heroHeading}
        {children}
      </div>
    </section>
  )

  // The check runs in an effect, so the first paint does not know the answer
  // yet. Show the heading alone rather than a flasher we may be about to
  // replace with "this browser can't do that".
  if (platform === null) {
    return shell(null)
  }

  if (platform.blocker !== null) {
    const osLabel = platform.osLabel || t('errors.browserCompatibility.thisSystem')
    const message =
      platform.blocker === 'insecure'
        ? t('errors.browserCompatibility.insecure')
        : platform.blocker === 'mobile'
          ? t('errors.browserCompatibility.mobile')
          : t('errors.browserCompatibility.description', { os: osLabel })

    // Only the engine case has something to download: there is no supported
    // browser to install on iOS, and an insecure page is fixed by its URL.
    const downloads =
      platform.blocker === 'engine' ? (
        <>
          <span>{t('errors.browserCompatibility.getBrowser')}</span>
          {SUPPORTED_BROWSERS.map((browser) => (
            <a
              key={browser.name}
              className="text-primary underline-offset-[3px] hover:underline"
              href={browser.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {browser.name}
            </a>
          ))}
        </>
      ) : undefined

    return shell(
      <Notice
        tone="warning"
        role="alert"
        title={t('errors.browserCompatibility.title')}
        className="max-w-[560px]"
        actions={downloads}
      >
        <p className="mt-1">{message}</p>
      </Notice>,
    )
  }

  return (
    <section className="relative z-10 mx-auto w-full max-w-[1100px] px-4 py-12 sm:px-8 md:py-20">
      <div className="flex flex-col items-center gap-8 text-center">
        {heroHeading}

        {/* Pairs from md: 768 - 64 (sm:px-8) = 704 usable, and 2*330 + 24 gap
            = 684. 340px would fit exactly and break on the first scrollbar.
            From lg there is room for 400px, so the cards stop being pinched. */}
        <div className="flex w-full flex-col items-center gap-6 md:flex-row md:items-start md:justify-center">
          <Card
            glass
            labelledBy="flash-title"
            className="w-full max-w-[330px] space-y-3 text-left lg:max-w-[400px]"
          >
            <CardTitle id="flash-title" step={1}>
              {t('hero.flashTitle')}
            </CardTitle>

            <p className="text-[13px] leading-relaxed text-muted-foreground">
              {t('hero.flashDescription')}
            </p>

            <Button
              className="w-full"
              onClick={isConnected ? handleDisconnect : handleConnect}
              disabled={isConnecting || isFlashing}
            >
              {isConnected ? t('hero.disconnect') : t('hero.connect')}
              <Usb />
            </Button>

            {platform.snapCaveat && !isConnected && (
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                {t('hero.firefoxSnapHint')}
              </p>
            )}

            <Field label={t('hero.deviceLabel')} htmlFor="device">
              <Selector
                id="device"
                placeholder={t('hero.selectDevice')}
                values={devices.map(d => d.name)}
                onValueChange={(value) => {
                  setSelectedDevice(value)
                  setSelectedBoardVersion('')
                  setSelectedFirmware('')
                }}
                disabled={isConnecting || isFlashing || !isConnected}
              />
            </Field>

            {catalogFailed && (
              <Notice tone="danger" role="alert" title={t('hero.firmwareListUnavailable')} />
            )}

            {selectedDevice && hasBoards && (
              <Field label={t('hero.boardLabel')} htmlFor="board">
                <Selector
                  id="board"
                  placeholder={t('hero.selectBoard')}
                  value={selectedBoardVersion}
                  values={boards.map(b => b.name)}
                  onValueChange={(value) => {
                    setSelectedBoardVersion(value)
                    setSelectedFirmware('')
                  }}
                  disabled={isConnecting || isFlashing}
                />
              </Field>
            )}

            {selectedDevice && (!hasBoards || selectedBoardVersion) && (
              <Field label={t('hero.firmwareLabel')} htmlFor="firmware">
                <Selector
                  id="firmware"
                  placeholder={t('hero.selectFirmware')}
                  value={selectedFirmware}
                  values={localFirmwareOptions.map(f => f.version)}
                  onValueChange={setSelectedFirmware}
                  disabled={isConnecting || isFlashing}
                />
              </Field>
            )}

            <div className="flex items-center gap-2 text-left">
              <input
                type="checkbox"
                id="keepConfig"
                className="pm-check"
                checked={keepConfig}
                onChange={handleKeepConfigToggle}
              />
              <label htmlFor="keepConfig" className="cursor-pointer text-sm text-muted-foreground">
                {t('hero.keepConfig')}
              </label>
            </div>

            <Button
              className="w-full"
              onClick={handleStartFlashing}
              disabled={!selectedDevice || (hasBoards && !selectedBoardVersion) || !selectedFirmware || isConnecting || isFlashing || !isConnected}
            >
              {isFlashing ? t('hero.flashing') : t('hero.startFlashing')}
              {isFlashing ? <ProgressRing percent={percent} title={status} /> : <Zap />}
            </Button>

            <div className="flex gap-2">
              <Button
                className="flex-1"
                variant="outline"
                onClick={isLogging ? stopSerialLogging : startSerialLogging}
                disabled={!isConnected || isFlashing}
              >
                {isLogging ? t('hero.stopLogging') : t('hero.startLogging')}
                <ComputerIcon />
              </Button>
              <Button
                className="flex-1"
                variant="outline"
                onClick={downloadLogs}
                disabled={!hasLogs}
              >
                {t('hero.downloadLogs')}
                <Download />
              </Button>
            </div>

            <p className="text-[13px] leading-relaxed text-muted-foreground">
              {t('hero.loggingDescription')}
            </p>

            {phase !== 'idle' && (
              <FlashProgress
                phase={phase}
                percent={percent}
                status={status}
                label={t(`status.phase.${phase}`)}
              />
            )}

            {/* The port disappears as the miner reboots, so the page cannot
                actually observe it come back. Say so rather than claim it. */}
            {phase === 'done' && (
              <p className="text-left text-[13px] leading-relaxed text-muted-foreground">
                {t('status.resetHint')}
              </p>
            )}
          </Card>

          <div className="flex w-full max-w-[330px] flex-col gap-6 lg:max-w-[400px]">
            <BleConfigurator step={2} available={platform.bluetooth} os={platform.os} />
            <WidgetStudio step={3} />
          </div>
        </div>

        {isLogging && (
          <MacTerm
            ref={terminalContainerRef}
            title={t('hero.startLogging')}
            aside={<Pill tone="success">{t('status.phase.connected')}</Pill>}
            className="w-full max-w-4xl"
          />
        )}
      </div>
    </section>
  )
}
