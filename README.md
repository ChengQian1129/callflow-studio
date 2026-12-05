# Callflow Studio

Callflow Studio is a Windows desktop application for reading signaling captures. It opens the Callflow interface in its own window and keeps captures, drafts, and private cases on the local computer.

## Windows preview

- Import PCAP and PCAPNG files and inspect recorded messages and fields.
- Find relevant conversations and messages through session detection and filtering.
- Read and edit signaling flows, follow walkthroughs, and reopen saved local work.
- Generate explanations and ask follow-up questions with links to the original frames. Model access is opt-in, and capture reading works offline.
- Use an English interface with Unicode filenames, case titles, and notes.

Follow the [Windows build instructions](BUILD-WINDOWS.md) to build the Windows x64 preview. Open setup and choose an installation folder. Launch Callflow Studio from the Start menu and use **File → Open Project Folder** to choose where to keep a project.

## Project status

The Windows source preview includes Studio and Explore. This build starts with an empty message catalog. Import a capture to populate the workspace.

## License

Project-owned software published under the [PolyForm Noncommercial License 1.0.0](LICENSE) is available for the purposes listed in that license. Commercial use, including internal business use by for-profit organizations, requires separate written permission. Contact the project owner to request commercial licensing.

Third-party components and materials are covered by their own terms.
