# Callflow Studio for Windows x64

Open the Windows setup program and choose where to install Callflow Studio.
Once setup finishes, open **Callflow Studio** from the Start menu. If you have
the portable ZIP, extract the entire archive and open **Callflow Studio.exe**.

Use **File → Open Project Folder** to choose an existing folder or create one.
Studio keeps that project's Case database, imported captures, and drafts in
`.callflow-studio` inside the folder and reopens the last project when you
start the app. **File → Current Project** shows its location. **File → Open
Default Workspace** returns to the default workspace at
`%LOCALAPPDATA%\CallflowStudio`. Windows uninstall leaves your projects in place.

Open **Case actions → Import PCAP**, choose a PCAP or PCAPNG, and select
**Decode capture**. You can supply a topology JSON or hosts file under **Node
mapping**. Select messages to create a private draft. Capture import, filtering,
and field reading work offline.

Studio displays its interface in English by default. Capture filenames, case
titles, and notes support Unicode, including Chinese characters. The capture
reader displays arrival times in UTC for newly decoded captures.

To use capture descriptions and **AI Assistant**, open **File → Configure AI**
and enter the model ID and API key for your OpenAI API project. Studio reopens
the current project after saving. AI requests send selected evidence to the
OpenAI Responses API. Studio stores the new settings in your Windows user
profile, associated with the current project.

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

Set `$makensis` to the path to `makensis.exe` from NSIS 3.11 and build the
setup program from the resulting Windows payload.

```powershell
python -B scripts/desktop/installer/build_windows_installer.py --makensis $makensis --payload "$build\CallflowStudio-win-x64" --output "$build\CallflowStudio-Setup.exe" --version 0.1.0
```
