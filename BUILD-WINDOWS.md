# Build Callflow Studio for Windows

This source draft targets Windows x64 with Node.js 24, npm 11 and CPython 3.12.
Use a new output directory outside the unpacked source tree.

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

   ```powershell
   python -B scripts/package_windows_studio.py --frontend "$studioBuild/frontend" --python-home $pythonHome --packages "$studioBuild/packages" --install-report "$studioBuild/python-install.json" --decoder $decoder --electron-zip $electronZip --project-license LICENSE --omit-message-catalog --out "$studioBuild/CallflowStudio-win-x64"
   ```

4. Build the setup executable with the [NSIS 3.11](https://nsis.sourceforge.io/Download) compiler.
   Set `$makensis` to the path to `makensis.exe`.

   ```powershell
   python -B scripts/desktop/installer/build_windows_installer.py --makensis $makensis --payload "$studioBuild/CallflowStudio-win-x64" --output "$studioBuild/CallflowStudio-Setup.exe" --version 0.1.0
   ```

   Open setup and select an installation folder. After setup, open Callflow
   Studio and use **File → Open Project Folder** to choose where to keep a project.
   Run `Get-FileHash` on the setup executable or portable ZIP to check the result
   against its SHA-256 sidecar. Both include `FRONTEND-THIRD-PARTY-NOTICES.txt`.
   The bundled catalog is empty in this source draft. Imported captures,
   original field values and saved local Cases remain available.

The [Electron runtime](https://github.com/electron/electron/releases/tag/v45.6.1)
and [Wireshark corresponding source](https://gitlab.com/wireshark/wireshark/-/tree/v4.6.9)
have their own license terms. Review the exact decoder distribution and its
libraries before publishing a binary built from this draft.
