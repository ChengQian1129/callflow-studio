# Callflow Studio for Windows x64

Extract the ZIP to a writable folder and double-click **Start Callflow.cmd**. Keep
the console open while using Studio in your default browser. Press Ctrl+C in
the console to stop. The application listens on `127.0.0.1:18740`.

Open **Case actions → Import PCAP**, select a PCAP or PCAPNG, then choose
**Decode capture**. Select decoded messages to create a private draft.
If you have a topology JSON or hosts file, add it under **Node mapping** before
decoding. Studio uses protocol evidence and the supplied mapping to identify
participants. Endpoints with missing or conflicting evidence appear as Unknown.

The launcher creates a local Studio account on first start. By default the
database, imported captures and settings are stored under
`%LOCALAPPDATA%\CallflowStudio`. Use a separate directory and port for each
independent test.

```powershell
& '.\Start Callflow.cmd' --data-dir 'D:\Callflow QA\data' --port 18741
```

The package includes the production web assets, Python 3.12 x64, Python wheels
and the TShark 4.6.9 offline decoder. Windows and a supported browser are the
runtime prerequisites. See `manifest.json` for exact versions and file hashes.
Python's license is in `python/LICENSE.txt`. TShark is part of Wireshark and
its license is in `decoder/COPYING.txt`. The signed Windows decoder is
from Wireshark 4.6.9. [Corresponding upstream source](https://gitlab.com/wireshark/wireshark/-/tree/v4.6.9)

To configure AI, double-click **Configure AI.cmd**, enter a model ID enabled
for your OpenAI API project and enter its API key when prompted. The terminal
hides the key as you type. The credentials are saved in the local data
directory under `ai/ai_upstreams.json`. Treat that directory as private.
Restart **Start Callflow.cmd** and use the existing capture-description action
on your selected messages. That action sends its evidence context to the
configured OpenAI Responses API. Import and field reading work offline.

The selected model chooses from evidence already verified by Studio. Studio
validates the selection and drafts descriptions using its existing retained
evidence. An unavailable provider leaves import, filtering and field reading
available.

In **AI Assistant**, select a message from an imported capture before asking
about its evidence. Studio sends the question and a short summary of the
selected message and its associated exchange to the configured model. In a
saved Case, exchange messages must belong to that version of the Case. Studio
resolves frame links locally. While the selection stays open, a follow-up can
include the preceding question for up to 30 minutes. Without a configured
model, you can still read fields and use **Find similar Cases** when available.

## Maintainer build

Run these commands from the maintained `callflow-lab` checkout. Set the path
variables to a fresh output directory, a clean Windows x64 Python 3.12 base
installation and the installed Windows TShark directory.

```powershell
npm.cmd run build -- --outDir="$build\frontend"
& "$pythonHome\python.exe" -m pip install --only-binary=:all: --target "$build\packages" --report "$build\python-install.json" -r requirements.txt waitress==3.0.2
& "$pythonHome\python.exe" scripts/package_windows_studio.py --frontend "$build\frontend" --python-home "$pythonHome" --packages "$build\packages" --install-report "$build\python-install.json" --decoder "$decoder" --browser-only --out "$build\CallflowStudio-win-browser-qa-x64"
```

For an internal build with an authorized, capture-specific MAP participant
review, add `--include-map-role-review <pcap-sha256>`. The build takes the
selected review from the maintained `lab-data/map-participant-reviews` directory.
The standard build omits these capture-specific records.
