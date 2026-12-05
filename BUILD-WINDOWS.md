# Build Callflow Studio for Windows

This source draft targets Windows x64 with Node.js 24, npm 11 and CPython 3.12.
Use a new output directory outside the unpacked source tree.

For a complete build, pass the CPython installation (with pip), the decoder
distribution folder, the Electron archive, and the NSIS compiler to the build
script. It builds and type-checks the frontend, installs the locked Python wheels,
and produces the Windows setup executable and SHA-256 sidecar. Add
`-PortableZip` when you also need a portable ZIP.

```powershell
& .\scripts\build_windows_release.ps1 -BuildDirectory 'C:/CallflowStudioBuild' -PythonHome $pythonHome -Decoder $decoder -ElectronZip $electronZip -Makensis $makensis -Version 0.1.0
```

Use `-ProcedureData` with a directory containing the approved
`5gc_procedures.json`, `lt_topologies_complete.json`, and `sut_topologies.json`.
Use `-MessageCatalog` for a distributable message library in JSONL format.
The installer manifest records the packaged files and their SHA-256 hashes.

### Build individual stages

1. Install the frontend dependencies and build the frontend.

   ```powershell
   $studioBuild = 'C:/CallflowStudioBuild'
   New-Item -ItemType Directory -Path $studioBuild
   npm.cmd ci --no-audit --no-fund
   node node_modules/typescript/bin/tsc
   node scripts/build_studio_frontend.mjs "$studioBuild/frontend"
   python -B scripts/check_content_distribution.py --dist "$studioBuild/frontend"
   ```

2. Install the exact Windows runtime wheels. Pip checks each wheel against its
   SHA-256 in the lock file.

   ```powershell
   python -m pip install --require-hashes --only-binary=:all: --ignore-installed --target "$studioBuild/packages" --report "$studioBuild/python-install.json" -r windows-runtime-requirements.txt
   ```

3. Set `$pythonHome` to the Windows x64 Python 3.12 installation and `$decoder`
   to the Wireshark 4.6.9 Windows x64 distribution folder containing
   `tshark.exe` and `mergecap.exe`. Set `$electronZip` to the official
   Electron 45.6.1 Windows x64 ZIP. The packager checks the Electron ZIP hash.
   Set `$makensis` to `makensis.exe` from [NSIS 3.11](https://nsis.sourceforge.io/Download).

   ```powershell
   python -B scripts/package_windows_studio.py --frontend "$studioBuild/frontend" --python-home $pythonHome --packages "$studioBuild/packages" --install-report "$studioBuild/python-install.json" --decoder $decoder --electron-zip $electronZip --project-license LICENSE --omit-message-catalog --out "$studioBuild/CallflowStudio-win-x64" --makensis $makensis --installer-version 0.1.0 --installer-only
   ```

4. Open `CallflowStudio-win-x64-Setup.exe` and select an installation folder. After setup, open Callflow
   Studio and use **File → Open Project Folder** to choose where to keep a project.
   Run `Get-FileHash` to check the setup executable against its SHA-256 sidecar.
   To also produce the portable ZIP, omit `--installer-only`.
   Both include `FRONTEND-THIRD-PARTY-NOTICES.txt`.
   The bundled catalog is empty in this source draft. Imported captures,
   original field values and saved local Cases remain available.

The [Electron runtime](https://github.com/electron/electron/releases/tag/v45.6.1)
and [Wireshark corresponding source](https://gitlab.com/wireshark/wireshark/-/tree/v4.6.9)
have their own license terms. Review the exact decoder distribution and its
libraries before publishing a binary built from this draft.
