# Publishing firmware to the flasher

How a firmware build gets from the build pipeline to <https://flasher.powermining.io>.
The flasher reads its firmware list from Cloudflare R2 at runtime, so publishing a
build is an upload. The site does not need to be redeployed.

The Worker that enforces these rules is `worker/index.js`.

## Credentials

- **Bucket:** `pm-firmware`, in the Cloudflare account set in `wrangler.jsonc` (`account_id`).
- **S3 endpoint:** `https://<account_id>.r2.cloudflarestorage.com`, region `auto`.
- **Token:** an R2 API token with **Object Read & Write** on `pm-firmware` only. Austris
  creates it; the build box keeps it. Never commit it or print it in a CI log.

## Layout

```
<channel>/<board>/<version>/<board>.bin     the merged image (build_<board>/<board>.bin)
<channel>/<board>/<version>/build.json      describes the image; upload it LAST
```

- `channel`: `beta` (every build from `develop`) or `stable` (promoted, see below).
- `board`: the pm-miner board name, as in `boards/<board>.yaml` (`pm_bitcube`, `aura_duo`, …).
- `version`: `git describe --tags` of the commit built (for example `v0.2b-739-g3aa8696`).
  It must start with a letter or digit and use only `A–Z a–z 0–9 . _ + -`. The tags must
  be on GitHub, or a fresh clone describes as a bare hash.

Optional extra files in the same folder (for example `<board>_no_nvs.hex` for web-UI OTA
users) are allowed. The flasher ignores them, but they can be downloaded.

## build.json

```json
{
  "board": "pm_bitcube",
  "name": "Bitcube",
  "version": "v0.2b-739-g3aa8696",
  "commit": "3aa8696479f6e5dd0e1c7ee15d8fed5b3b1548bf",
  "date": "2026-11-10T07:48:07Z",
  "file": "pm_bitcube.bin",
  "size": 11988768,
  "sha256": "3a31669ed37224d27b4882abb9152a53a5bc6d2ac5f79f1f66e7f5e19e13f441"
}
```

| Field | Required | Rule |
|---|---|---|
| `board` | yes | Equal to the `<board>` folder. |
| `name` | no | The device name shown in the flasher. The newest build's name wins. If two boards end up with the same name, the board id is appended. |
| `version` | yes | Equal to the `<version>` folder. |
| `commit` | no | The full or short git hash (lowercase hex). |
| `date` | yes | The build (or commit) time in ISO 8601. Newest is listed first. |
| `file` | yes | The image's file name in this folder, ending `.bin`. |
| `size` | yes | The image size in bytes. It must equal the uploaded object's size. |
| `sha256` | yes | The SHA-256 of the image, 64 lowercase hex characters. The flasher refuses to flash a download that does not match it. |

The channel is not in `build.json`; it comes from the folder. That is what lets a
promotion copy both files unchanged.

## Rules

1. **Upload the image first and `build.json` last.** A build appears only once its
   `build.json` exists and checks out, so a half-finished upload is never offered.
2. **Never overwrite a version folder.** If a build is wrong, delete it and publish a new
   version. Browsers may cache an image for up to an hour.
3. **Never publish** a `--debug-inject` build (`build_<board>_inject/`, which has an
   unauthenticated endpoint), a `--production-test` build (`build_<board>_qc/`), or a
   build from a dirty tree (a version ending `-dirty`).
4. **Promote, don't rebuild.** Stable = copy an existing beta folder's two files
   byte-for-byte to `stable/<board>/<version>/`. The flasher shows a version that exists
   in both channels once, as stable.
5. **Delete `build.json` first** when removing a build, then the image.
6. **Retention:** keep every stable build; keep the newest 15 betas per board and delete
   older ones (rule 5 order).

## Checking a publish

`https://flasher.powermining.io/firmware/manifest.json` is rebuilt from the bucket at
most 60 s after an upload. A new build is either listed under its board, or listed under
`rejected` with the reason (size mismatch, missing image, folder/field mismatch, …).

## Publishing with the script (Linux, macOS, WSL or Windows)

`scripts/publish-firmware.py` follows every rule above and checks the image before
uploading anything. It confirms the version embedded in the image is
`<ota_id>@<git describe>` for that board, refuses `_inject` and `_qc` folders, a dirty
checkout and an existing version, and uploads `build.json` last.

One-time setup: `python -m pip install boto3`, then set the token in the environment.

```bash
# bash / WSL
export R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...
```
```powershell
# PowerShell
$env:R2_ACCESS_KEY_ID="..."; $env:R2_SECRET_ACCESS_KEY="..."
```

After `python tools/build_pipeline.py <board>` in pm-miner:

```bash
python scripts/publish-firmware.py publish pm_bitcube --repo ../pm-miner --dry-run   # check
python scripts/publish-firmware.py publish pm_bitcube --repo ../pm-miner             # upload as beta
python scripts/publish-firmware.py promote pm_bitcube v0.2b-750-gabc1234             # beta -> stable
python scripts/publish-firmware.py list                                              # what is in the bucket
```

## Example without the script (bash, AWS CLI)

```bash
BOARD=pm_bitcube
NAME="Bitcube"
VER=$(git describe --tags)               # refuse to publish if it ends in -dirty
BIN=build_$BOARD/$BOARD.bin
DEST=s3://pm-firmware/beta/$BOARD/$VER
EP=https://<account_id>.r2.cloudflarestorage.com   # with AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY set

python3 - "$BOARD" "$NAME" "$VER" "$(git rev-parse HEAD)" "$(git log -1 --format=%cI)" "$BIN" > build.json <<'PY'
import hashlib, json, os, sys
board, name, ver, commit, date, path = sys.argv[1:]
data = open(path, "rb").read()
print(json.dumps({"board": board, "name": name, "version": ver, "commit": commit, "date": date,
                  "file": os.path.basename(path), "size": len(data),
                  "sha256": hashlib.sha256(data).hexdigest()}, indent=2))
PY

aws s3 cp "$BIN"     "$DEST/$BOARD.bin"  --endpoint-url "$EP" --content-type application/octet-stream
aws s3 cp build.json "$DEST/build.json"  --endpoint-url "$EP" --content-type application/json
```

rclone and `wrangler r2 object put pm-firmware/<key> --file <file> --remote` work the same
way. If a recent AWS CLI rejects the upload over checksum headers, set
`AWS_REQUEST_CHECKSUM_CALCULATION=when_required`.
