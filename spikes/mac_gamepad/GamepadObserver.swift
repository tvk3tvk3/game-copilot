import Foundation
import GameController

@main
private struct GamepadObserver {
    static func main() {
        GCController.shouldMonitorBackgroundEvents = true

        func observe(_ controller: GCController) {
            let name = controller.vendorName ?? "(unidentified)"
            print("connected: \(name) [\(controller.productCategory)]")
            guard let pad = controller.extendedGamepad else {
                print("controller does not expose an extended gamepad profile")
                return
            }
            pad.buttonA.pressedChangedHandler = { _, _, pressed in
                print("\(Date().timeIntervalSince1970) \(name) A \(pressed ? "down" : "up")")
            }
            pad.buttonB.pressedChangedHandler = { _, _, pressed in
                print("\(Date().timeIntervalSince1970) \(name) B \(pressed ? "down" : "up")")
            }
        }

        let center = NotificationCenter.default
        let connections = center.addObserver(
            forName: .GCControllerDidConnect, object: nil, queue: .main
        ) { event in
            if let controller = event.object as? GCController {
                MainActor.assumeIsolated { observe(controller) }
            }
        }
        let disconnections = center.addObserver(
            forName: .GCControllerDidDisconnect, object: nil, queue: .main
        ) { event in
            guard let controller = event.object as? GCController else { return }
            print("disconnected: \(controller.vendorName ?? "(unidentified)")")
        }

        let initial = GCController.controllers()
        print("GameController baseline: \(initial.count) controller(s)")
        initial.forEach(observe)
        let seconds = CommandLine.arguments.dropFirst().first.flatMap(Double.init) ?? 10
        RunLoop.main.run(until: Date().addingTimeInterval(max(0, min(60, seconds))))
        center.removeObserver(connections)
        center.removeObserver(disconnections)
    }
}
