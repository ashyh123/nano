#!/usr/bin/env swift
//
// shadow-display.swift
// Opt-in macOS Shadow Space helper scaffold (`CGVirtualDisplay`).
//
// SAFETY NOTES:
// - This script is a non-GUI scaffold. Running `probe` or `info` performs zero
//   window creation, zero AppKit UI activation, and zero virtual-display calls.
// - All output is emitted as JSON to stdout for consumption by
//   `packages/workers/src/shadow-display.ts`.
// - Creating real virtual displays requires macOS private CoreGraphics APIs
//   (`CGVirtualDisplay`, `CGVirtualDisplayDescriptor`, `CGVirtualDisplaySettings`,
//   and `CGVirtualDisplayMode`). Those symbols are NOT part of the public SDK
//   headers and are intentionally NOT invoked by this scaffold.
//
// FUTURE OPT-IN INTEGRATION (behind `PA_SHADOW_DISPLAY=1` only):
// 1. Supply an Obj-C bridging header declaring:
//      - `CGVirtualDisplayDescriptor` (name, maxPixelsWide, maxPixelsHigh,
//        sizeInMillimeters, productID, vendorID, serialNum, queue, terminationHandler)
//      - `CGVirtualDisplayMode` (initWithWidth:height:refreshRate:)
//      - `CGVirtualDisplaySettings` (hiDPI, modes)
//      - `CGVirtualDisplay` (initWithDescriptor:, applySettings:, displayID)
//    Or resolve those classes dynamically via `NSClassFromString` / Obj-C runtime
//    to avoid hard-linking private symbols.
// 2. Gate execution strictly behind `PA_SHADOW_DISPLAY=1` and explicit user consent.
// 3. Keep the `CGVirtualDisplay` instance retained for the lifetime of the helper
//    process and release it cleanly on SIGTERM/SIGINT or explicit `destroy`.
// 4. Verify macOS Screen Recording permissions and version compatibility before
//    exposing `create` / `destroy` to `ShadowDisplayHelperRunner`.
//

import Foundation

struct ProbeResponse: Encodable {
    let command: String
    let platform: String
    let osVersion: String
    let optInEnvSet: Bool
    let available: Bool
    let reason: String
    let privateApiClassPresent: Bool
}

struct InfoResponse: Encodable {
    let command: String
    let scaffold: Bool
    let supportedSubcommands: [String]
    let defaultBounds: DefaultBounds
    let optInEnvVar: String
    let optInEnabled: Bool
    let privateApiTarget: String
    let note: String
}

struct DefaultBounds: Encodable {
    let width: Int
    let height: Int
    let scale: Int
}

struct ErrorResponse: Encodable {
    let ok: Bool
    let command: String
    let reason: String
}

func emitJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    do {
        let data = try encoder.encode(value)
        if let json = String(data: data, encoding: .utf8) {
            print(json)
        }
    } catch {
        fputs("{\"ok\":false,\"reason\":\"json_encode_failed\"}\n", stderr)
        exit(1)
    }
}

func isOptInEnabled() -> Bool {
    ProcessInfo.processInfo.environment["PA_SHADOW_DISPLAY"] == "1"
}

func handleProbe() {
    #if os(macOS)
    let platform = "darwin"
    let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
    // Runtime symbol existence check only; never allocates or instantiates a display.
    let classPresent = NSClassFromString("CGVirtualDisplay") != nil
    let available = false
    let reason = classPresent ? "scaffold_only_not_wired" : "cgvirtualdisplay_unavailable"
    #else
    let platform = "non_darwin"
    let osVersion = "unknown"
    let classPresent = false
    let available = false
    let reason = "non_darwin"
    #endif

    emitJSON(
        ProbeResponse(
            command: "probe",
            platform: platform,
            osVersion: osVersion,
            optInEnvSet: isOptInEnabled(),
            available: available,
            reason: reason,
            privateApiClassPresent: classPresent
        )
    )
}

func handleInfo() {
    emitJSON(
        InfoResponse(
            command: "info",
            scaffold: true,
            supportedSubcommands: ["probe", "info"],
            defaultBounds: DefaultBounds(width: 1920, height: 1080, scale: 2),
            optInEnvVar: "PA_SHADOW_DISPLAY",
            optInEnabled: isOptInEnabled(),
            privateApiTarget: "CGVirtualDisplay (private CoreGraphics API)",
            note: "Read-only scaffold. No virtual displays or GUI windows are created by probe or info."
        )
    )
}

let args = Array(CommandLine.arguments.dropFirst())
let subcommand = args.first ?? "info"

switch subcommand {
case "probe":
    handleProbe()
case "info":
    handleInfo()
default:
    emitJSON(
        ErrorResponse(
            ok: false,
            command: subcommand,
            reason: "unsupported_subcommand"
        )
    )
    exit(2)
}
