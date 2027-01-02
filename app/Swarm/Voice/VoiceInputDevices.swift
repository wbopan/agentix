@preconcurrency import AVFoundation
import AgentixCore
import Foundation
import Observation
#if os(macOS)
import AppKit
import AudioToolbox
import CoreAudio
#else
import UIKit
#endif

// MARK: - Voice Input Device Model & Discovery

struct VoiceInputDevice: Identifiable, Hashable, Sendable {
    let uid: String
    let name: String
    let isSystemDefault: Bool
    let isVirtual: Bool
#if os(macOS)
    let deviceID: AudioDeviceID
#endif

    var id: String { uid }
}

/// Manages available microphones and persisted user selection (`Prefs.voiceInputDeviceUID`).
/// Passive metadata queries only: opening Settings never activates `AVAudioSession` or lights the mic dot.
@Observable @MainActor
final class VoiceInputDeviceManager {
    static let shared = VoiceInputDeviceManager()
    nonisolated static let didChangeSelectionNotification = Notification.Name("SwarmVoiceInputDeviceDidChange")

    static var defaultOptionTitle: String {
#if os(macOS)
        "System Default".localized
#else
        "Automatic".localized
#endif
    }

    private(set) var devices: [VoiceInputDevice] = []
    private(set) var selectedUID: String

    /// Validated selection for UI pickers and menus: falls back to `""` (`System Default` / `Automatic`)
    /// when a previously selected external device is unplugged.
    var effectiveSelectedUID: String {
        guard !selectedUID.isEmpty, devices.contains(where: { $0.uid == selectedUID }) else {
            return ""
        }
        return selectedUID
    }

    private var routeObserver: NSObjectProtocol?
#if os(macOS)
    private let listenerQueue = DispatchQueue(label: "dev.agentix.audio-devices")
    private var devicesListener: AudioObjectPropertyListenerBlock?
    private var defaultInputListener: AudioObjectPropertyListenerBlock?
#endif

    private init() {
        self.selectedUID = UserDefaults.standard.string(forKey: Prefs.voiceInputDeviceUID) ?? ""
        refresh()
        installListeners()
    }

    isolated deinit {
        if let routeObserver {
            NotificationCenter.default.removeObserver(routeObserver)
        }
#if os(macOS)
        if let devicesListener {
            var addr = Self.systemPropertyAddress(kAudioHardwarePropertyDevices)
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, listenerQueue, devicesListener)
        }
        if let defaultInputListener {
            var addr = Self.systemPropertyAddress(kAudioHardwarePropertyDefaultInputDevice)
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, listenerQueue, defaultInputListener)
        }
#endif
    }

    func select(uid: String) {
        let normalized = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized != selectedUID else { return }
        selectedUID = normalized
        if normalized.isEmpty {
            UserDefaults.standard.removeObject(forKey: Prefs.voiceInputDeviceUID)
        } else {
            UserDefaults.standard.set(normalized, forKey: Prefs.voiceInputDeviceUID)
        }
        NotificationCenter.default.post(name: Self.didChangeSelectionNotification, object: nil)
    }

    func refresh() {
#if os(macOS)
        devices = CoreAudioInputHAL.listInputDevices()
#else
        let inputs = AVAudioSession.sharedInstance().availableInputs ?? []
        if !inputs.isEmpty {
            devices = Self.mapIOSInputs(inputs)
        }
#endif
    }

#if os(iOS)
    func recordAvailableInputs(_ inputs: [AVAudioSessionPortDescription]) {
        guard !inputs.isEmpty else { return }
        devices = Self.mapIOSInputs(inputs)
    }

    private static func mapIOSInputs(_ inputs: [AVAudioSessionPortDescription]) -> [VoiceInputDevice] {
        var seen = Set<String>()
        var out: [VoiceInputDevice] = []
        for port in inputs {
            guard !port.uid.isEmpty, seen.insert(port.uid).inserted else { continue }
            out.append(VoiceInputDevice(
                uid: port.uid,
                name: port.portName,
                isSystemDefault: false,
                isVirtual: false
            ))
        }
        return out
    }
#endif

    private func installListeners() {
#if os(macOS)
        let block: AudioObjectPropertyListenerBlock = { _, _ in
            Task { @MainActor in
                VoiceInputDeviceManager.shared.refresh()
            }
        }
        var devAddr = Self.systemPropertyAddress(kAudioHardwarePropertyDevices)
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &devAddr, listenerQueue, block) == noErr {
            devicesListener = block
        }
        var defAddr = Self.systemPropertyAddress(kAudioHardwarePropertyDefaultInputDevice)
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defAddr, listenerQueue, block) == noErr {
            defaultInputListener = block
        }
#else
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.refresh()
            }
        }
#endif
    }

#if os(macOS)
    private nonisolated static func systemPropertyAddress(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
    }
#endif
}

// MARK: - macOS CoreAudio HAL Helpers & Native Context Menu

#if os(macOS)
enum CoreAudioInputHAL {
    static func defaultInputDeviceID() -> AudioDeviceID {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var id: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &id) == noErr else {
            return 0
        }
        return id
    }

    static func inputChannelCount(for deviceID: AudioDeviceID) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, raw) == noErr else { return 0 }
        let abl = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return abl.reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    static func isHidden(_ deviceID: AudioDeviceID) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyIsHidden,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var hidden: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &hidden) == noErr else { return false }
        return hidden != 0
    }

    static func isAlive(_ deviceID: AudioDeviceID) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var alive: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &alive) == noErr else { return false }
        return alive != 0
    }

    static func transportType(for deviceID: AudioDeviceID) -> UInt32 {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var transport: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &transport) == noErr else { return 0 }
        return transport
    }

    static func stringProperty(_ deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &cfStr) == noErr,
              let value = cfStr?.takeRetainedValue() else {
            return nil
        }
        return value as String
    }

    static func inputStreamFormat(for deviceID: AudioDeviceID) -> AudioStreamBasicDescription? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamFormat,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &asbd) == noErr else { return nil }
        return asbd
    }

    static func nominalSampleRate(for deviceID: AudioDeviceID) -> Double {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var rate: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &rate) == noErr else { return 0 }
        return rate
    }

    static func listInputDevices() -> [VoiceInputDevice] {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size > 0 else {
            return []
        }
        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var ids = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
            return []
        }

        let defaultID = defaultInputDeviceID()
        var result: [VoiceInputDevice] = []
        for id in ids {
            guard inputChannelCount(for: id) > 0, !isHidden(id) else { continue }
            guard let uid = stringProperty(id, selector: kAudioDevicePropertyDeviceUID),
                  !uid.isEmpty,
                  !uid.hasPrefix("CADefaultDeviceAggregate") else { continue }
            let name = stringProperty(id, selector: kAudioObjectPropertyName) ?? uid
            let transport = transportType(for: id)
            let isVirtual = transport == kAudioDeviceTransportTypeVirtual || transport == kAudioDeviceTransportTypeAggregate
            result.append(VoiceInputDevice(
                uid: uid,
                name: name,
                isSystemDefault: id == defaultID,
                isVirtual: isVirtual,
                deviceID: id
            ))
        }
        return result.sorted { lhs, rhs in
            if lhs.isVirtual != rhs.isVirtual { return !lhs.isVirtual }
            let cmp = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return lhs.uid < rhs.uid
        }
    }

    static func resolveCaptureDevice(preferredUID: String) -> (deviceID: AudioDeviceID, followsSystemDefault: Bool)? {
        let devices = listInputDevices()
        if !preferredUID.isEmpty,
           let matched = devices.first(where: { $0.uid == preferredUID && isAlive($0.deviceID) }) {
            return (matched.deviceID, false)
        }
        let defaultID = defaultInputDeviceID()
        if defaultID != 0, inputChannelCount(for: defaultID) > 0, isAlive(defaultID) {
            return (defaultID, true)
        }
        if let first = devices.first(where: { isAlive($0.deviceID) }) {
            return (first.deviceID, true)
        }
        return nil
    }
}

/// Presents the microphone menu at the pointer (a right click on the Mac composer's mic button).
@MainActor
enum MacVoiceInputMenu {
    private final class MenuTarget: NSObject {
        @objc func selectInput(_ sender: NSMenuItem) {
            guard let uid = sender.representedObject as? String else { return }
            MainActor.assumeIsolated { VoiceInputDeviceManager.shared.select(uid: uid) }
        }
    }

    static func present() {
        let manager = VoiceInputDeviceManager.shared
        manager.refresh()
        let menu = NSMenu(title: "")
        let target = MenuTarget()
        let selected = manager.effectiveSelectedUID
        let mic = NSImage(systemSymbolName: "mic", accessibilityDescription: nil)

        func appendOption(title: String, uid: String, checked: Bool) {
            let item = NSMenuItem(title: title, action: #selector(MenuTarget.selectInput(_:)), keyEquivalent: "")
            item.target = target
            item.representedObject = uid
            item.state = checked ? .on : .off
            item.image = mic
            menu.addItem(item)
        }

        appendOption(title: VoiceInputDeviceManager.defaultOptionTitle, uid: "", checked: selected.isEmpty)
        if !manager.devices.isEmpty {
            menu.addItem(.separator())
            for device in manager.devices {
                appendOption(title: device.name, uid: device.uid, checked: selected == device.uid)
            }
        }
        withExtendedLifetime(target) {
            _ = menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
        }
    }
}
#endif

