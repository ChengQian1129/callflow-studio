# Callflow Studio for Windows x64

Extract the entire ZIP and double-click **Callflow Studio.exe**. Studio opens
in its own Windows window. The launcher starts the bundled local service on
`127.0.0.1:18740` and stops it when you close Studio. If the port is in use,
close the other local service and reopen Studio.

Open **Case actions → Import PCAP**, choose a PCAP or PCAPNG, and select
**Decode capture**. You can supply a topology JSON or hosts file under **Node
mapping**. Select messages to create a private draft. Capture import, filtering,
and field reading work offline.

Studio displays its interface in English by default. Capture filenames, case
titles, and notes support Unicode, including Chinese characters. The capture
reader displays arrival times in UTC for newly decoded captures.

Studio keeps its database, captures, settings, and desktop profile in
`%LOCALAPPDATA%\CallflowStudio`. Reuse this directory when upgrading. The
desktop app opens directly into a local workspace. The desktop window keeps its
own draft and session storage. Any unsaved draft
from the previous browser launcher can be opened in that browser and saved as
a private Case so it can also be opened in the desktop app.

To use a real model for capture descriptions and **AI Assistant**, double-click
**Configure AI.cmd**, enter a model enabled for your OpenAI API project, and
enter its API key. Restart Studio after changing the configuration. Requested
AI actions send selected evidence to the configured OpenAI Responses API.
Keep `ai/` within the local data directory private.

The ZIP bundles Electron, Python 3.12 x64, and TShark. The runtime versions and
file hashes are in `manifest.json`. Electron's license and Chromium notices
are in `LICENSE` and `LICENSES.chromium.html`. Python and TShark license files
are in `studio/python` and `studio/decoder`. The Callflow Studio license is
included separately as `LICENSE.Callflow-Studio.txt` in candidates built with
the project license file. The desktop frontend build supplies
`FRONTEND-THIRD-PARTY-NOTICES.txt` for the dependencies bundled in its assets.

## Maintainer build

Install the frontend dependencies with `npm ci`. Type-check the frontend and
build it into a new directory to collect the frontend dependency notices.

```powershell
node node_modules/typescript/bin/tsc
node scripts/build_studio_frontend.mjs "$build\frontend"
```

Install the Python wheels into a clean folder using `pip --target --report`,
including `waitress==3.0.2`.
Download the [official Electron 45.6.1 Windows x64 ZIP](https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-win32-x64.zip).
The packager checks its pinned SHA-256 before unpacking it.

```powershell
python -B scripts/package_windows_studio.py --frontend "$build\frontend" --python-home "$pythonHome" --packages "$build\packages" --install-report "$build\python-install.json" --decoder "$decoder" --electron-zip "$electronZip" --project-license "$projectLicense" --out "$build\CallflowStudio-win-x64"
```

For an isolated test, pass `--data-dir` with an absolute path to the desktop
executable and to **Configure AI.cmd**. The test instance uses port 18740.
