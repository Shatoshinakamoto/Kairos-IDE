// Import this first in a test about a part of the window that this fork switches off on Windows (KWB-18, KWB-08).
//
// The window asks which system the services run on, not which one it runs on itself, and hides what is off there.
// So a test about Prototype, Sync or phone access has to say "the services run on Linux", else it finds nothing on
// a Windows PC. That Windows really hides these parts is checked in platform-off.test.mjs, on every system.
// On macOS and Linux nothing changes. Added in this fork on 2026-12-26.
import { LOCAL_HOST, setRemoteHost } from "@kairos/domain/host";

if (LOCAL_HOST === "windows") setRemoteHost("linux");
