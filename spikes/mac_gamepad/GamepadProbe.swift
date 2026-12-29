import CoreHID
import Darwin
import Foundation
import IOKit.hidsystem

private let productName = "Copilot Gamepad Probe"
private let vendorID: UInt32 = 0x1209
private let productID: UInt32 = 0xF001

// A single Generic Desktop / Game Pad collection. No keyboard or mouse usages.
private let descriptor = Data([
    0x05, 0x01, 0x09, 0x05, 0xA1, 0x01,  // Generic Desktop, Game Pad
    0x05, 0x09, 0x19, 0x01, 0x29, 0x10,  // Buttons 1–16
    0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x10, 0x81, 0x02,
    0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x09, 0x33, 0x09, 0x34,
    0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x04, 0x81, 0x02,
    0xC0,
])

private struct ReportDelegate: HIDVirtualDeviceDelegate {
    func hidVirtualDevice(
        _ device: HIDVirtualDevice, receivedSetReportRequestOfType type: HIDReportType,
        id: HIDReportID?, data: Data
    ) async throws {}

    func hidVirtualDevice(
        _ device: HIDVirtualDevice, receivedGetReportRequestOfType type: HIDReportType,
        id: HIDReportID?, maxSize: Int
    ) async throws -> Data {
        Data(repeating: 0, count: min(maxSize, 6))
    }
}

@main
private struct Probe {
    static func main() async {
        let arguments = Array(CommandLine.arguments.dropFirst())
        switch arguments {
        case []:
            let properties = HIDVirtualDevice.Properties(
                descriptor: descriptor, vendorID: vendorID,
                productID: productID, product: productName,
                manufacturer: "Copilot local test", uniqueID: "copilot-gamepad-probe"
            )
            guard let device = HIDVirtualDevice(properties: properties) else {
                print("CoreHID: HIDVirtualDevice initializer returned nil")
                exit(2)
            }

            await device.activate(delegate: ReportDelegate())
            do {
                let clock = SuspendingClock()
                try await device.dispatchInputReport(
                    data: Data(repeating: 0, count: 6), timestamp: clock.now
                )
                print("CoreHID: neutral gamepad report accepted")
                fflush(stdout)
                try await Task.sleep(for: .seconds(12))
            } catch {
                print("CoreHID: \(error)")
                exit(3)
            }
        case ["--iokit"]:
            let properties: [String: Any] = [
                "ReportDescriptor": descriptor,
                "VendorID": vendorID,
                "ProductID": productID,
                "Product": productName,
            ]
            guard let device = IOHIDUserDeviceCreateWithProperties(
                kCFAllocatorDefault, properties as CFDictionary, 0
            ) else {
                print("IOKit: IOHIDUserDeviceCreateWithProperties returned nil")
                exit(2)
            }
            print("IOKit: virtual gamepad created")
            fflush(stdout)
            withExtendedLifetime(device) {
                Thread.sleep(forTimeInterval: 12)
            }
        default:
            print("Usage: gamepad-probe [--iokit]")
            exit(64)
        }
    }
}
