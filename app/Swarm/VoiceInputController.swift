@preconcurrency import AVFoundation
import AgentixCore
import Foundation
import Observation
import UIKit
#if targetEnvironment(macCatalyst)
import AudioToolbox
import CoreAudio
import ObjectiveC.runtime
#endif

// MARK: - Voice Input Device Model & Discovery

struct VoiceInputDevice: Identifiable, Hashable, Sendable {
    let uid: String
    let name: String
    let isSystemDefault: Bool
    let isVirtual: Bool
#if targetEnvironment(macCatalyst)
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
#if targetEnvironment(macCatalyst)
        "System Default"
#else
        "Automatic"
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
#if targetEnvironment(macCatalyst)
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
#if targetEnvironment(macCatalyst)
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
#if targetEnvironment(macCatalyst)
        devices = CoreAudioInputHAL.listInputDevices()
#else
        let inputs = AVAudioSession.sharedInstance().availableInputs ?? []
        if !inputs.isEmpty {
            devices = Self.mapIOSInputs(inputs)
        }
#endif
    }

#if !targetEnvironment(macCatalyst)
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
#if targetEnvironment(macCatalyst)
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

#if targetEnvironment(macCatalyst)
    private nonisolated static func systemPropertyAddress(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
    }
#endif
}

// MARK: - Mac Catalyst CoreAudio HAL Helpers & Native Context Menu

#if targetEnvironment(macCatalyst)
private enum CoreAudioInputHAL {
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

/// Presents a native AppKit `NSMenu` at the cursor when right-clicking the Mac composer mic button.
@MainActor
enum MacVoiceInputMenu {
    private static var activeTarget: MenuTarget?

    @MainActor
    private final class MenuTarget: NSObject {
        @objc func selectInput(_ sender: AnyObject) {
            let sel = NSSelectorFromString("representedObject")
            guard sender.responds(to: sel),
                  let raw = sender.perform(sel)?.takeUnretainedValue() as? String else { return }
            VoiceInputDeviceManager.shared.select(uid: raw)
        }
    }

    static func present() {
        let manager = VoiceInputDeviceManager.shared
        manager.refresh()

        guard let menuClass = NSClassFromString("NSMenu") as? NSObject.Type,
              let itemClass = NSClassFromString("NSMenuItem") as? NSObject.Type,
              let eventClass = NSClassFromString("NSEvent") as? NSObject.Type else { return }

        let allocSel = NSSelectorFromString("alloc")
        let initMenuSel = NSSelectorFromString("initWithTitle:")
        let addItemSel = NSSelectorFromString("addItem:")
        let popUpSel = NSSelectorFromString("popUpMenuPositioningItem:atLocation:inView:")
        let initItemSel = NSSelectorFromString("initWithTitle:action:keyEquivalent:")
        let setTargetSel = NSSelectorFromString("setTarget:")
        let setRepObjSel = NSSelectorFromString("setRepresentedObject:")
        let setStateSel = NSSelectorFromString("setState:")
        let setImageSel = NSSelectorFromString("setImage:")
        let separatorSel = NSSelectorFromString("separatorItem")
        let mouseLocSel = NSSelectorFromString("mouseLocation")

        guard let allocMenuMethod = class_getClassMethod(menuClass, allocSel),
              let initMenuMethod = class_getInstanceMethod(menuClass, initMenuSel),
              let addItemMethod = class_getInstanceMethod(menuClass, addItemSel),
              let popUpMethod = class_getInstanceMethod(menuClass, popUpSel),
              let allocItemMethod = class_getClassMethod(itemClass, allocSel),
              let initItemMethod = class_getInstanceMethod(itemClass, initItemSel),
              let setTargetMethod = class_getInstanceMethod(itemClass, setTargetSel),
              let setRepObjMethod = class_getInstanceMethod(itemClass, setRepObjSel),
              let setStateMethod = class_getInstanceMethod(itemClass, setStateSel),
              let setImageMethod = class_getInstanceMethod(itemClass, setImageSel),
              let separatorMethod = class_getClassMethod(itemClass, separatorSel),
              let mouseLocMethod = class_getClassMethod(eventClass, mouseLocSel) else { return }

        typealias AllocFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>
        typealias InitMenuFn = @convention(c) (Unmanaged<AnyObject>, Selector, NSString) -> Unmanaged<AnyObject>
        typealias AddItemFn = @convention(c) (AnyObject, Selector, AnyObject) -> Void
        typealias PopUpFn = @convention(c) (AnyObject, Selector, AnyObject?, CGPoint, AnyObject?) -> Bool
        typealias InitItemFn = @convention(c) (Unmanaged<AnyObject>, Selector, NSString, Selector?, NSString) -> Unmanaged<AnyObject>
        typealias SetObjFn = @convention(c) (AnyObject, Selector, AnyObject?) -> Void
        typealias SetStateFn = @convention(c) (AnyObject, Selector, Int) -> Void
        typealias SeparatorFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>
        typealias MouseLocFn = @convention(c) (AnyClass, Selector) -> CGPoint
        typealias SystemSymbolFn = @convention(c) (AnyClass, Selector, NSString, NSString?) -> Unmanaged<AnyObject>?

        let allocMenu = unsafeBitCast(method_getImplementation(allocMenuMethod), to: AllocFn.self)
        let initMenu = unsafeBitCast(method_getImplementation(initMenuMethod), to: InitMenuFn.self)
        let addItem = unsafeBitCast(method_getImplementation(addItemMethod), to: AddItemFn.self)
        let popUp = unsafeBitCast(method_getImplementation(popUpMethod), to: PopUpFn.self)
        let allocItem = unsafeBitCast(method_getImplementation(allocItemMethod), to: AllocFn.self)
        let initItem = unsafeBitCast(method_getImplementation(initItemMethod), to: InitItemFn.self)
        let setTarget = unsafeBitCast(method_getImplementation(setTargetMethod), to: SetObjFn.self)
        let setRepObj = unsafeBitCast(method_getImplementation(setRepObjMethod), to: SetObjFn.self)
        let setState = unsafeBitCast(method_getImplementation(setStateMethod), to: SetStateFn.self)
        let setImage = unsafeBitCast(method_getImplementation(setImageMethod), to: SetObjFn.self)
        let makeSeparator = unsafeBitCast(method_getImplementation(separatorMethod), to: SeparatorFn.self)
        let mouseLocation = unsafeBitCast(method_getImplementation(mouseLocMethod), to: MouseLocFn.self)

        var micSymbolImage: AnyObject?
        if let imageClass = NSClassFromString("NSImage") as? NSObject.Type {
            let symSel = NSSelectorFromString("imageWithSystemSymbolName:accessibilityDescription:")
            if let symMethod = class_getClassMethod(imageClass, symSel) {
                let makeSym = unsafeBitCast(method_getImplementation(symMethod), to: SystemSymbolFn.self)
                micSymbolImage = makeSym(imageClass, symSel, "mic" as NSString, nil)?.takeUnretainedValue()
            }
        }

        let menu = initMenu(allocMenu(menuClass, allocSel), initMenuSel, "" as NSString).takeRetainedValue()
        let target = MenuTarget()
        activeTarget = target
        let pickSel = #selector(MenuTarget.selectInput(_:))
        let selected = manager.effectiveSelectedUID

        func appendOption(title: String, uid: String, checked: Bool) {
            let item = initItem(
                allocItem(itemClass, allocSel),
                initItemSel,
                title as NSString,
                pickSel,
                "" as NSString
            ).takeRetainedValue()
            setTarget(item, setTargetSel, target)
            setRepObj(item, setRepObjSel, uid as NSString)
            setState(item, setStateSel, checked ? 1 : 0)
            if let micSymbolImage {
                setImage(item, setImageSel, micSymbolImage)
            }
            addItem(menu, addItemSel, item)
        }

        appendOption(title: VoiceInputDeviceManager.defaultOptionTitle, uid: "", checked: selected.isEmpty)
        if !manager.devices.isEmpty {
            let sep = makeSeparator(itemClass, separatorSel).takeUnretainedValue()
            addItem(menu, addItemSel, sep)
            for device in manager.devices {
                appendOption(title: device.name, uid: device.uid, checked: selected == device.uid)
            }
        }

        let point = mouseLocation(eventClass, mouseLocSel)
        _ = popUp(menu, popUpSel, nil, point, nil)
    }
}
#endif

// MARK: - PCM Downmix, Resampling & Metering

/// Safely converts arbitrary channel counts (including >2ch discrete virtual/interface devices where
/// `AVAudioConverter` defaults to `channelMap = [-1]` silence) to mono Float32 before resampling to
/// 16 kHz Int16 mono PCM.
private final class VoicePCMResampler {
    static let targetSampleRate: Double = 16_000

    let sourceSampleRate: Double
    private let monoInputFormat: AVAudioFormat
    private let targetFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private var monoScratch: [Float] = []
    private var inputBuffer: AVAudioPCMBuffer
    private var outputBuffer: AVAudioPCMBuffer

    init?(sourceSampleRate: Double) {
        guard sourceSampleRate > 0 else { return nil }
        guard let monoFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sourceSampleRate,
            channels: 1,
            interleaved: false
        ), let targetFmt = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Self.targetSampleRate,
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: monoFmt, to: targetFmt),
              let inBuf = AVAudioPCMBuffer(pcmFormat: monoFmt, frameCapacity: 2048),
              let outBuf = AVAudioPCMBuffer(pcmFormat: targetFmt, frameCapacity: 1024) else {
            return nil
        }
        self.sourceSampleRate = sourceSampleRate
        self.monoInputFormat = monoFmt
        self.targetFormat = targetFmt
        self.converter = converter
        self.inputBuffer = inBuf
        self.outputBuffer = outBuf
    }

    /// Downmixes an `AVAudioPCMBuffer` (any channel count / common format) into 16 kHz mono Int16 PCM + RMS level.
    func process(buffer: AVAudioPCMBuffer) -> (pcm: Data, level: Float)? {
        let frames = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frames > 0, channels > 0 else { return nil }

        ensureMonoScratch(frames)
        if let floatData = buffer.floatChannelData {
            if buffer.format.isInterleaved && channels > 1 {
                Self.downmixInterleavedFloat32(floatData[0], frames: frames, channels: channels, into: &monoScratch)
            } else {
                Self.downmixPlanarFloat32(floatData, frames: frames, channels: channels, into: &monoScratch)
            }
        } else if let int16Data = buffer.int16ChannelData {
            if buffer.format.isInterleaved && channels > 1 {
                Self.downmixInterleavedInt16(int16Data[0], frames: frames, channels: channels, into: &monoScratch)
            } else {
                Self.downmixPlanarInt16(int16Data, frames: frames, channels: channels, into: &monoScratch)
            }
        } else if let int32Data = buffer.int32ChannelData {
            if buffer.format.isInterleaved && channels > 1 {
                Self.downmixInterleavedInt32(int32Data[0], frames: frames, channels: channels, into: &monoScratch)
            } else {
                Self.downmixPlanarInt32(int32Data, frames: frames, channels: channels, into: &monoScratch)
            }
        } else {
            return nil
        }

        return convertMonoScratch(frames: frames)
    }

#if targetEnvironment(macCatalyst)
    /// Downmixes a CoreAudio HAL `AudioBufferList` into 16 kHz mono Int16 PCM + RMS level.
    func process(bufferList: UnsafePointer<AudioBufferList>, asbd: AudioStreamBasicDescription) -> (pcm: Data, level: Float)? {
        let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: bufferList))
        guard !abl.isEmpty else { return nil }

        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0
        let bits = Int(asbd.mBitsPerChannel)

        if abl.count == 1 {
            let buf = abl[0]
            let channels = max(1, Int(buf.mNumberChannels))
            guard let mData = buf.mData, buf.mDataByteSize > 0 else { return nil }

            if isFloat || bits == 32 && !isSignedInt {
                let bytesPerFrame = channels * MemoryLayout<Float>.size
                let frames = Int(buf.mDataByteSize) / bytesPerFrame
                guard frames > 0 else { return nil }
                ensureMonoScratch(frames)
                let ptr = mData.assumingMemoryBound(to: Float.self)
                Self.downmixInterleavedFloat32(ptr, frames: frames, channels: channels, into: &monoScratch)
                return convertMonoScratch(frames: frames)
            }
            if isSignedInt && bits == 16 {
                let bytesPerFrame = channels * MemoryLayout<Int16>.size
                let frames = Int(buf.mDataByteSize) / bytesPerFrame
                guard frames > 0 else { return nil }
                ensureMonoScratch(frames)
                let ptr = mData.assumingMemoryBound(to: Int16.self)
                Self.downmixInterleavedInt16(ptr, frames: frames, channels: channels, into: &monoScratch)
                return convertMonoScratch(frames: frames)
            }
            if isSignedInt && bits == 32 {
                let bytesPerFrame = channels * MemoryLayout<Int32>.size
                let frames = Int(buf.mDataByteSize) / bytesPerFrame
                guard frames > 0 else { return nil }
                ensureMonoScratch(frames)
                let ptr = mData.assumingMemoryBound(to: Int32.self)
                Self.downmixInterleavedInt32(ptr, frames: frames, channels: channels, into: &monoScratch)
                return convertMonoScratch(frames: frames)
            }
            return nil
        }

        // Non-interleaved multi-buffer list (one buffer per channel).
        guard let firstBuf = abl.first, firstBuf.mData != nil, firstBuf.mDataByteSize > 0 else { return nil }
        if isFloat || bits == 32 && !isSignedInt {
            let frames = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
            guard frames > 0 else { return nil }
            ensureMonoScratch(frames)
            var pointers: [UnsafePointer<Float>] = []
            pointers.reserveCapacity(abl.count)
            for b in abl {
                guard let mData = b.mData, Int(b.mDataByteSize) >= frames * MemoryLayout<Float>.size else { continue }
                pointers.append(UnsafePointer(mData.assumingMemoryBound(to: Float.self)))
            }
            guard !pointers.isEmpty else { return nil }
            Self.downmixFloatPointers(pointers, frames: frames, into: &monoScratch)
            return convertMonoScratch(frames: frames)
        }
        if isSignedInt && bits == 16 {
            let frames = Int(firstBuf.mDataByteSize) / MemoryLayout<Int16>.size
            guard frames > 0 else { return nil }
            ensureMonoScratch(frames)
            var pointers: [UnsafeMutablePointer<Int16>] = []
            pointers.reserveCapacity(abl.count)
            for b in abl {
                guard let mData = b.mData, Int(b.mDataByteSize) >= frames * MemoryLayout<Int16>.size else { continue }
                pointers.append(mData.assumingMemoryBound(to: Int16.self))
            }
            guard !pointers.isEmpty else { return nil }
            pointers.withUnsafeBufferPointer { bufPtr in
                if let base = bufPtr.baseAddress {
                    Self.downmixPlanarInt16(base, frames: frames, channels: bufPtr.count, into: &monoScratch)
                }
            }
            return convertMonoScratch(frames: frames)
        }
        if isSignedInt && bits == 32 {
            let frames = Int(firstBuf.mDataByteSize) / MemoryLayout<Int32>.size
            guard frames > 0 else { return nil }
            ensureMonoScratch(frames)
            var pointers: [UnsafeMutablePointer<Int32>] = []
            pointers.reserveCapacity(abl.count)
            for b in abl {
                guard let mData = b.mData, Int(b.mDataByteSize) >= frames * MemoryLayout<Int32>.size else { continue }
                pointers.append(mData.assumingMemoryBound(to: Int32.self))
            }
            guard !pointers.isEmpty else { return nil }
            pointers.withUnsafeBufferPointer { bufPtr in
                if let base = bufPtr.baseAddress {
                    Self.downmixPlanarInt32(base, frames: frames, channels: bufPtr.count, into: &monoScratch)
                }
            }
            return convertMonoScratch(frames: frames)
        }
        return nil
    }
#endif

    private func ensureMonoScratch(_ frames: Int) {
        if monoScratch.count < frames {
            monoScratch = [Float](repeating: 0, count: frames)
        }
    }

    private func convertMonoScratch(frames: Int) -> (pcm: Data, level: Float)? {
        if Int(inputBuffer.frameCapacity) < frames {
            guard let grown = AVAudioPCMBuffer(pcmFormat: monoInputFormat, frameCapacity: AVAudioFrameCount(frames)) else { return nil }
            inputBuffer = grown
        }
        inputBuffer.frameLength = AVAudioFrameCount(frames)
        guard let dst = inputBuffer.floatChannelData?[0] else { return nil }
        monoScratch.withUnsafeBufferPointer { src in
            guard let base = src.baseAddress else { return }
            dst.update(from: base, count: frames)
        }

        let ratio = Self.targetSampleRate / sourceSampleRate
        let neededOut = AVAudioFrameCount(max(64, ceil(Double(frames) * ratio) + 64))
        if outputBuffer.frameCapacity < neededOut {
            guard let grown = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: neededOut) else { return nil }
            outputBuffer = grown
        }
        outputBuffer.frameLength = 0

        var provided = false
        var convertError: NSError?
        let status = converter.convert(to: outputBuffer, error: &convertError) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return self.inputBuffer
        }
        guard status != .error, convertError == nil, outputBuffer.frameLength > 0,
              let channelData = outputBuffer.int16ChannelData else {
            return nil
        }

        let outFrames = Int(outputBuffer.frameLength)
        let samples = channelData[0]
        let level = Self.normalizedSpeechLevel(samples: samples, frames: outFrames)
        let pcm = Data(bytes: samples, count: outFrames * MemoryLayout<Int16>.size)
        return (pcm, level)
    }

    /// Speech-tuned RMS -> [0, 1] meter (-54 dBFS floor to -12 dBFS ceiling with perceptual lift).
    static func normalizedSpeechLevel(samples: UnsafePointer<Int16>, frames: Int) -> Float {
        guard frames > 0 else { return 0 }
        var sumSq: Double = 0
        for i in 0..<frames {
            let s = Double(samples[i]) / 32768.0
            sumSq += s * s
        }
        let rms = sqrt(sumSq / Double(frames))
        guard rms > 1e-6 else { return 0 }
        let db = 20.0 * log10(rms)
        let linear = max(0.0, min(1.0, (db + 54.0) / 42.0))
        guard linear > 0 else { return 0 }
        return Float(pow(linear, 0.82))
    }

    // Energy-aware downmix: if a multi-channel device (e.g. 8ch virtual/interface bus) only carries
    // audio on 1 or 2 channels while the rest are silent zeros, dividing only by active channels
    // preserves full speech gain instead of attenuating by 1/N.
    private static func downmixInterleavedFloat32(_ src: UnsafePointer<Float>, frames: Int, channels: Int, into dst: inout [Float]) {
        if channels == 1 {
            for i in 0..<frames { dst[i] = max(-1.0, min(1.0, src[i])) }
            return
        }
        var sumSq = [Double](repeating: 0, count: channels)
        for i in 0..<frames {
            let base = i * channels
            for c in 0..<channels {
                let v = Double(src[base + c])
                sumSq[c] += v * v
            }
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: channels)
        for c in 0..<channels {
            let r = sqrt(sumSq[c] * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var activeCount = 0
        var activeMask = [Bool](repeating: false, count: channels)
        for c in 0..<channels where rms[c] >= threshold {
            activeMask[c] = true
            activeCount += 1
        }
        let inv = Float(1.0 / Double(max(1, activeCount)))
        for i in 0..<frames {
            let base = i * channels
            var acc: Float = 0
            for c in 0..<channels where activeMask[c] {
                acc += src[base + c]
            }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }

    private static func downmixPlanarFloat32(_ src: UnsafePointer<UnsafeMutablePointer<Float>>, frames: Int, channels: Int, into dst: inout [Float]) {
        var pointers: [UnsafePointer<Float>] = []
        pointers.reserveCapacity(channels)
        for c in 0..<channels {
            pointers.append(UnsafePointer(src[c]))
        }
        downmixFloatPointers(pointers, frames: frames, into: &dst)
    }

    private static func downmixFloatPointers(_ channels: [UnsafePointer<Float>], frames: Int, into dst: inout [Float]) {
        let count = channels.count
        if count == 1 {
            let ch = channels[0]
            for i in 0..<frames { dst[i] = max(-1.0, min(1.0, ch[i])) }
            return
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: count)
        for c in 0..<count {
            let ch = channels[c]
            var sumSq: Double = 0
            for i in 0..<frames {
                let v = Double(ch[i])
                sumSq += v * v
            }
            let r = sqrt(sumSq * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var active: [UnsafePointer<Float>] = []
        active.reserveCapacity(count)
        for c in 0..<count where rms[c] >= threshold {
            active.append(channels[c])
        }
        let inv = Float(1.0 / Double(max(1, active.count)))
        for i in 0..<frames {
            var acc: Float = 0
            for ch in active { acc += ch[i] }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }

    private static func downmixInterleavedInt16(_ src: UnsafePointer<Int16>, frames: Int, channels: Int, into dst: inout [Float]) {
        let scale: Float = 1.0 / 32768.0
        if channels == 1 {
            for i in 0..<frames { dst[i] = Float(src[i]) * scale }
            return
        }
        var sumSq = [Double](repeating: 0, count: channels)
        for i in 0..<frames {
            let base = i * channels
            for c in 0..<channels {
                let v = Double(src[base + c]) / 32768.0
                sumSq[c] += v * v
            }
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: channels)
        for c in 0..<channels {
            let r = sqrt(sumSq[c] * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var activeCount = 0
        var activeMask = [Bool](repeating: false, count: channels)
        for c in 0..<channels where rms[c] >= threshold {
            activeMask[c] = true
            activeCount += 1
        }
        let inv = scale / Float(max(1, activeCount))
        for i in 0..<frames {
            let base = i * channels
            var acc: Float = 0
            for c in 0..<channels where activeMask[c] {
                acc += Float(src[base + c])
            }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }

    private static func downmixPlanarInt16(_ src: UnsafePointer<UnsafeMutablePointer<Int16>>, frames: Int, channels: Int, into dst: inout [Float]) {
        let scale: Float = 1.0 / 32768.0
        if channels == 1 {
            let ch = src[0]
            for i in 0..<frames { dst[i] = Float(ch[i]) * scale }
            return
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: channels)
        for c in 0..<channels {
            let ch = src[c]
            var sumSq: Double = 0
            for i in 0..<frames {
                let v = Double(ch[i]) / 32768.0
                sumSq += v * v
            }
            let r = sqrt(sumSq * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var active: [UnsafePointer<Int16>] = []
        for c in 0..<channels where rms[c] >= threshold { active.append(UnsafePointer(src[c])) }
        let inv = scale / Float(max(1, active.count))
        for i in 0..<frames {
            var acc: Float = 0
            for ch in active { acc += Float(ch[i]) }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }

    private static func downmixInterleavedInt32(_ src: UnsafePointer<Int32>, frames: Int, channels: Int, into dst: inout [Float]) {
        let scale = Float(1.0 / 2147483648.0)
        if channels == 1 {
            for i in 0..<frames { dst[i] = Float(src[i]) * scale }
            return
        }
        var sumSq = [Double](repeating: 0, count: channels)
        for i in 0..<frames {
            let base = i * channels
            for c in 0..<channels {
                let v = Double(src[base + c]) / 2147483648.0
                sumSq[c] += v * v
            }
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: channels)
        for c in 0..<channels {
            let r = sqrt(sumSq[c] * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var activeCount = 0
        var activeMask = [Bool](repeating: false, count: channels)
        for c in 0..<channels where rms[c] >= threshold {
            activeMask[c] = true
            activeCount += 1
        }
        let inv = scale / Float(max(1, activeCount))
        for i in 0..<frames {
            let base = i * channels
            var acc: Float = 0
            for c in 0..<channels where activeMask[c] {
                acc += Float(src[base + c])
            }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }

    private static func downmixPlanarInt32(_ src: UnsafePointer<UnsafeMutablePointer<Int32>>, frames: Int, channels: Int, into dst: inout [Float]) {
        let scale = Float(1.0 / 2147483648.0)
        if channels == 1 {
            let ch = src[0]
            for i in 0..<frames { dst[i] = Float(ch[i]) * scale }
            return
        }
        let invFrames = 1.0 / Double(frames)
        var maxRMS: Double = 0
        var rms = [Double](repeating: 0, count: channels)
        for c in 0..<channels {
            let ch = src[c]
            var sumSq: Double = 0
            for i in 0..<frames {
                let v = Double(ch[i]) / 2147483648.0
                sumSq += v * v
            }
            let r = sqrt(sumSq * invFrames)
            rms[c] = r
            if r > maxRMS { maxRMS = r }
        }
        guard maxRMS > 1e-7 else {
            for i in 0..<frames { dst[i] = 0 }
            return
        }
        let threshold = max(1e-6, maxRMS * 0.1)
        var active: [UnsafePointer<Int32>] = []
        for c in 0..<channels where rms[c] >= threshold { active.append(UnsafePointer(src[c])) }
        let inv = scale / Float(max(1, active.count))
        for i in 0..<frames {
            var acc: Float = 0
            for ch in active { acc += Float(ch[i]) }
            dst[i] = max(-1.0, min(1.0, acc * inv))
        }
    }
}

// MARK: - Platform Audio Capture

/// Real-time 16 kHz / 16-bit mono Int16 PCM capture with 200 ms (6,400 B) chunking and 20 Hz RMS metering.
/// Isolated from `@MainActor` so the audio callback never blocks or touches UI state directly.
///
/// - Mac Catalyst captures directly from CoreAudio HAL (`AudioDeviceCreateIOProcIDWithBlock`) on the
///   user-selected `AudioDeviceID` (or current macOS default input), because Mac Catalyst's `AVAudioEngine`
///   wraps RemoteIO and rejects `kAudioOutputUnitProperty_CurrentDevice` (`-10879`).
/// - iOS / iPadOS uses `AVAudioSession.setPreferredInput(_:)` + `AVAudioEngine`.
private final class VoiceAudioCapture: @unchecked Sendable {
    static let targetSampleRate: Double = 16_000
    static let chunkBytes: Int = 6_400 // 200 ms @ 16 kHz * 2 B (Int16 mono)
    static let levelInterval: TimeInterval = 0.05 // 20 Hz

    private struct AudioTeardownBox: @unchecked Sendable {
#if targetEnvironment(macCatalyst)
        let halQueue: DispatchQueue
        let deviceID: AudioDeviceID
        let ioProcID: AudioDeviceIOProcID?
        let aliveListener: AudioObjectPropertyListenerBlock?
        let sampleRateListener: AudioObjectPropertyListenerBlock?
        let defaultDeviceListener: AudioObjectPropertyListenerBlock?
#else
        let engine: AVAudioEngine?
#endif
    }

    private let lock = NSLock()
    private let audioQueue = DispatchQueue(label: "dev.agentix.voice-audio", qos: .userInitiated)
    private var pcmAccumulator = Data()
    private var lastLevelTime: TimeInterval = 0
    private var pendingPeakLevel: Float = 0
    private var running = false
    private var generation: Int = 0
    private var preferredDeviceUID: String = ""
    private var onChunk: (@Sendable (Data) -> Void)?
    private var onLevel: (@Sendable (Float) -> Void)?
    private var onInterrupted: (@Sendable () -> Void)?
    private var observers: [NSObjectProtocol] = []

#if targetEnvironment(macCatalyst)
    private let halQueue = DispatchQueue(label: "dev.agentix.voice-hal")
    private var activeDeviceID: AudioDeviceID = 0
    private var activeIOProcID: AudioDeviceIOProcID?
    private var followsSystemDefault = true
    private var aliveListener: AudioObjectPropertyListenerBlock?
    private var sampleRateListener: AudioObjectPropertyListenerBlock?
    private var defaultDeviceListener: AudioObjectPropertyListenerBlock?
#else
    private var engine: AVAudioEngine?
#endif

    deinit {
        _ = stop()
    }

    func start(
        preferredDeviceUID: String,
        onChunk: @escaping @Sendable (Data) -> Void,
        onLevel: @escaping @Sendable (Float) -> Void,
        onInterrupted: @escaping @Sendable () -> Void,
        onStartError: @escaping @Sendable (Error) -> Void
    ) {
        lock.lock()
        let prevObservers = observers
        observers.removeAll()
#if targetEnvironment(macCatalyst)
        let prevTeardown = AudioTeardownBox(
            halQueue: self.halQueue,
            deviceID: activeDeviceID,
            ioProcID: activeIOProcID,
            aliveListener: aliveListener,
            sampleRateListener: sampleRateListener,
            defaultDeviceListener: defaultDeviceListener
        )
        activeDeviceID = 0
        activeIOProcID = nil
        aliveListener = nil
        sampleRateListener = nil
        defaultDeviceListener = nil
#else
        let prevTeardown = AudioTeardownBox(engine: engine)
        engine = nil
#endif
        generation &+= 1
        let expectedGen = generation
        self.preferredDeviceUID = preferredDeviceUID
        self.onChunk = onChunk
        self.onLevel = onLevel
        self.onInterrupted = onInterrupted
        self.pcmAccumulator.removeAll(keepingCapacity: true)
        self.lastLevelTime = 0
        self.pendingPeakLevel = 0
        self.running = true
        lock.unlock()

        for obs in prevObservers {
            NotificationCenter.default.removeObserver(obs)
        }

        // Run blocking AVAudioSession / AVAudioEngine / CoreAudio setup off the main thread so
        // touch-hold tracking and UI updates never stall for 250–300 ms on recording start.
        audioQueue.async { [weak self] in
#if targetEnvironment(macCatalyst)
            Self.teardownCoreAudio(
                halQueue: prevTeardown.halQueue,
                deviceID: prevTeardown.deviceID,
                ioProcID: prevTeardown.ioProcID,
                aliveListener: prevTeardown.aliveListener,
                sampleRateListener: prevTeardown.sampleRateListener,
                defaultDeviceListener: prevTeardown.defaultDeviceListener
            )
#else
            if let prevEngine = prevTeardown.engine {
                prevEngine.inputNode.removeTap(onBus: 0)
                prevEngine.stop()
            }
#endif
            guard let self else { return }
            self.lock.lock()
            let stillCurrent = self.running && self.generation == expectedGen
            self.lock.unlock()
            guard stillCurrent else { return }

            do {
                try self.startCapturePipeline(expectedGeneration: expectedGen)
                self.installObservers(expectedGeneration: expectedGen)
            } catch {
                self.lock.lock()
                let shouldReport = self.running && self.generation == expectedGen
                if shouldReport {
                    self.running = false
                    self.generation &+= 1
                    self.onChunk = nil
                    self.onLevel = nil
                    self.onInterrupted = nil
                }
                let stillIdle = !self.running
                self.lock.unlock()
#if !targetEnvironment(macCatalyst)
                if stillIdle {
                    Self.deactivateAudioSession()
                }
#endif
                if shouldReport {
                    onStartError(error)
                }
            }
        }
    }

    func updatePreferredDeviceUID(_ uid: String) {
        lock.lock()
        guard running, preferredDeviceUID != uid else {
            lock.unlock()
            return
        }
        preferredDeviceUID = uid
        lock.unlock()
        restartCaptureIfRunning()
    }

    func stop() -> Data {
        lock.lock()
        let wasRunning = running
        running = false
        generation &+= 1
        let tail = pcmAccumulator
        pcmAccumulator = Data()
        pendingPeakLevel = 0
        onChunk = nil
        onLevel = nil
        onInterrupted = nil
        let currentObservers = observers
        observers.removeAll()
#if targetEnvironment(macCatalyst)
        let teardown = AudioTeardownBox(
            halQueue: self.halQueue,
            deviceID: activeDeviceID,
            ioProcID: activeIOProcID,
            aliveListener: aliveListener,
            sampleRateListener: sampleRateListener,
            defaultDeviceListener: defaultDeviceListener
        )
        activeDeviceID = 0
        activeIOProcID = nil
        aliveListener = nil
        sampleRateListener = nil
        defaultDeviceListener = nil
#else
        let teardown = AudioTeardownBox(engine: engine)
        engine = nil
#endif
        lock.unlock()

        for obs in currentObservers {
            NotificationCenter.default.removeObserver(obs)
        }

        // Dispatch engine teardown and AVAudioSession deactivation onto the same serial audioQueue
        // so start/stop never race and main-thread finish/cancel stays non-blocking.
        audioQueue.async { [weak self] in
#if targetEnvironment(macCatalyst)
            Self.teardownCoreAudio(
                halQueue: teardown.halQueue,
                deviceID: teardown.deviceID,
                ioProcID: teardown.ioProcID,
                aliveListener: teardown.aliveListener,
                sampleRateListener: teardown.sampleRateListener,
                defaultDeviceListener: teardown.defaultDeviceListener
            )
            _ = wasRunning
            _ = self
#else
            if let currentEngine = teardown.engine {
                currentEngine.inputNode.removeTap(onBus: 0)
                currentEngine.stop()
            }
            if wasRunning {
                let stillIdle: Bool
                if let self {
                    self.lock.lock()
                    stillIdle = !self.running
                    self.lock.unlock()
                } else {
                    stillIdle = true
                }
                if stillIdle {
                    Self.deactivateAudioSession()
                }
            }
#endif
        }
        return tail
    }

    private func notifyInterrupted() {
        lock.lock()
        let cb = running ? onInterrupted : nil
        lock.unlock()
        cb?()
    }

    private func installObservers(expectedGeneration: Int) {
        let center = NotificationCenter.default
        var installed: [NSObjectProtocol] = []
        installed.append(center.addObserver(
            forName: VoiceInputDeviceManager.didChangeSelectionNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            let uid = UserDefaults.standard.string(forKey: Prefs.voiceInputDeviceUID) ?? ""
            self?.updatePreferredDeviceUID(uid)
        })
#if !targetEnvironment(macCatalyst)
        let session = AVAudioSession.sharedInstance()
        installed.append(center.addObserver(
            forName: AVAudioSession.didBecomeInactiveNotification,
            object: session,
            queue: nil
        ) { [weak self] _ in
            self?.notifyInterrupted()
        })
        installed.append(center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: nil
        ) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
            // Only a real device change restarts capture. `.categoryChange` and `.override` are posted
            // by our own setCategory/setActive at start; restarting on them tore down the engine that
            // had just started (iPhone build 96: "Timed out waiting for the next audio packet").
            switch reason {
            case .newDeviceAvailable, .oldDeviceUnavailable:
                Telemetry.log("voice_capture_restart", ["reason": "route"])
                self?.restartCaptureIfRunning()
            default:
                break
            }
        })
        // AVAudioEngine stops itself on a configuration change (sample rate, route, another app taking
        // the session) and the tap goes silent; start a new engine when that happens to ours.
        installed.append(center.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: nil,
            queue: nil
        ) { [weak self] note in
            guard let self, let changed = note.object as? AVAudioEngine else { return }
            self.lock.lock()
            let ours = self.running && self.engine === changed
            self.lock.unlock()
            guard ours else { return }
            Telemetry.log("voice_capture_restart", ["reason": "engine_config"])
            self.restartCaptureIfRunning()
        })
#endif
        lock.lock()
        if running && generation == expectedGeneration {
            let previous = observers
            observers = installed
            lock.unlock()
            for obs in previous { center.removeObserver(obs) }
        } else {
            lock.unlock()
            for obs in installed { center.removeObserver(obs) }
        }
    }

    private func restartCaptureIfRunning() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            guard self.running else {
                self.lock.unlock()
                return
            }
            self.generation &+= 1
            let expectedGen = self.generation
#if targetEnvironment(macCatalyst)
            let oldDev = self.activeDeviceID
            let oldProc = self.activeIOProcID
            let oldAlive = self.aliveListener
            let oldSR = self.sampleRateListener
            let oldDef = self.defaultDeviceListener
            let halQueue = self.halQueue
            self.activeDeviceID = 0
            self.activeIOProcID = nil
            self.aliveListener = nil
            self.sampleRateListener = nil
            self.defaultDeviceListener = nil
            self.lock.unlock()

            Self.teardownCoreAudio(
                halQueue: halQueue,
                deviceID: oldDev,
                ioProcID: oldProc,
                aliveListener: oldAlive,
                sampleRateListener: oldSR,
                defaultDeviceListener: oldDef
            )
#else
            let oldEngine = self.engine
            self.engine = nil
            self.lock.unlock()

            if let oldEngine {
                oldEngine.inputNode.removeTap(onBus: 0)
                oldEngine.stop()
            }
#endif
            do {
                try self.startCapturePipeline(expectedGeneration: expectedGen)
            } catch {
                self.lock.lock()
                let stillCurrent = self.running && self.generation == expectedGen
                self.lock.unlock()
                if stillCurrent {
                    self.notifyInterrupted()
                }
            }
        }
    }

#if targetEnvironment(macCatalyst)
    private static func teardownCoreAudio(
        halQueue: DispatchQueue,
        deviceID: AudioDeviceID,
        ioProcID: AudioDeviceIOProcID?,
        aliveListener: AudioObjectPropertyListenerBlock?,
        sampleRateListener: AudioObjectPropertyListenerBlock?,
        defaultDeviceListener: AudioObjectPropertyListenerBlock?
    ) {
        if let defaultDeviceListener {
            var defAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defAddr, halQueue, defaultDeviceListener)
        }
        if deviceID != 0 {
            if let aliveListener {
                var aliveAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioDevicePropertyDeviceIsAlive,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(deviceID, &aliveAddr, halQueue, aliveListener)
            }
            if let sampleRateListener {
                var srAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioDevicePropertyNominalSampleRate,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(deviceID, &srAddr, halQueue, sampleRateListener)
            }
            if let ioProcID {
                AudioDeviceStop(deviceID, ioProcID)
                AudioDeviceDestroyIOProcID(deviceID, ioProcID)
            }
        }
    }

    private func startCapturePipeline(expectedGeneration: Int) throws {
        lock.lock()
        guard running && generation == expectedGeneration else {
            lock.unlock()
            return
        }
        let preferred = preferredDeviceUID
        lock.unlock()

        guard let resolved = CoreAudioInputHAL.resolveCaptureDevice(preferredUID: preferred) else {
            throw NSError(domain: "SwarmVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone unavailable"])
        }
        let deviceID = resolved.deviceID
        guard let asbd = CoreAudioInputHAL.inputStreamFormat(for: deviceID) else {
            throw NSError(domain: "SwarmVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Microphone format unavailable"])
        }
        let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : CoreAudioInputHAL.nominalSampleRate(for: deviceID)
        guard let resampler = VoicePCMResampler(sourceSampleRate: sampleRate) else {
            throw NSError(domain: "SwarmVoice", code: 3, userInfo: [NSLocalizedDescriptionKey: "Audio converter unavailable"])
        }

        var ioProcID: AudioDeviceIOProcID?
        let createStatus = AudioDeviceCreateIOProcIDWithBlock(&ioProcID, deviceID, nil) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            guard let (pcm, level) = resampler.process(bufferList: inInputData, asbd: asbd) else { return }
            self.handleConvertedPCM(pcm, level: level)
        }
        guard createStatus == noErr, let ioProcID else {
            throw NSError(
                domain: "SwarmVoice",
                code: Int(createStatus),
                userInfo: [NSLocalizedDescriptionKey: "Could not open microphone"]
            )
        }

        let startStatus = AudioDeviceStart(deviceID, ioProcID)
        guard startStatus == noErr else {
            AudioDeviceDestroyIOProcID(deviceID, ioProcID)
            throw NSError(
                domain: "SwarmVoice",
                code: Int(startStatus),
                userInfo: [NSLocalizedDescriptionKey: "Could not start microphone"]
            )
        }

        var installedAlive: AudioObjectPropertyListenerBlock?
        var installedSR: AudioObjectPropertyListenerBlock?
        var installedDef: AudioObjectPropertyListenerBlock?

        let aliveBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self else { return }
            if !CoreAudioInputHAL.isAlive(deviceID) {
                self.restartCaptureIfRunning()
            }
        }
        var aliveAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectAddPropertyListenerBlock(deviceID, &aliveAddr, halQueue, aliveBlock) == noErr {
            installedAlive = aliveBlock
        }

        let srBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.restartCaptureIfRunning()
        }
        var srAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectAddPropertyListenerBlock(deviceID, &srAddr, halQueue, srBlock) == noErr {
            installedSR = srBlock
        }

        if resolved.followsSystemDefault {
            let defBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                guard let self else { return }
                let newDefault = CoreAudioInputHAL.defaultInputDeviceID()
                if newDefault != 0 && newDefault != deviceID {
                    self.restartCaptureIfRunning()
                }
            }
            var defAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defAddr, halQueue, defBlock) == noErr {
                installedDef = defBlock
            }
        }

        lock.lock()
        guard running && generation == expectedGeneration else {
            lock.unlock()
            Self.teardownCoreAudio(
                halQueue: halQueue,
                deviceID: deviceID,
                ioProcID: ioProcID,
                aliveListener: installedAlive,
                sampleRateListener: installedSR,
                defaultDeviceListener: installedDef
            )
            return
        }
        let prevDev = activeDeviceID
        let prevProc = activeIOProcID
        let prevAlive = aliveListener
        let prevSR = sampleRateListener
        let prevDef = defaultDeviceListener
        activeDeviceID = deviceID
        activeIOProcID = ioProcID
        followsSystemDefault = resolved.followsSystemDefault
        aliveListener = installedAlive
        sampleRateListener = installedSR
        defaultDeviceListener = installedDef
        lock.unlock()
        if prevProc != nil || prevAlive != nil || prevSR != nil || prevDef != nil {
            Self.teardownCoreAudio(
                halQueue: halQueue,
                deviceID: prevDev,
                ioProcID: prevProc,
                aliveListener: prevAlive,
                sampleRateListener: prevSR,
                defaultDeviceListener: prevDef
            )
        }
    }
#else
    private func configureAudioSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.defaultToSpeaker, .allowBluetoothHFP, .mixWithOthers]
        )
        try? session.setPreferredSampleRate(Self.targetSampleRate)
        try? session.setPreferredIOBufferDuration(0.05)
        try session.setActive(true, options: [])

        let available = session.availableInputs ?? []
        if !available.isEmpty {
            Task { @MainActor in
                VoiceInputDeviceManager.shared.recordAvailableInputs(available)
            }
        }

        lock.lock()
        let preferred = preferredDeviceUID
        lock.unlock()

        if !preferred.isEmpty, let match = available.first(where: { $0.uid == preferred }) {
            try? session.setPreferredInput(match)
        } else {
            try? session.setPreferredInput(nil)
        }
    }

    private static func deactivateAudioSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private static func resolveInputFormat(for inputNode: AVAudioInputNode, engine: AVAudioEngine) -> AVAudioFormat? {
        func pick() -> AVAudioFormat? {
            let outFmt = inputNode.outputFormat(forBus: 0)
            if outFmt.sampleRate > 0, outFmt.channelCount > 0 { return outFmt }
            let inFmt = inputNode.inputFormat(forBus: 0)
            if inFmt.sampleRate > 0, inFmt.channelCount > 0 { return inFmt }
            return nil
        }
        if let format = pick() { return format }
        engine.prepare()
        return pick()
    }

    private func startCapturePipeline(expectedGeneration: Int) throws {
        lock.lock()
        guard running && generation == expectedGeneration else {
            lock.unlock()
            return
        }
        lock.unlock()

        try configureAudioSession()

        let newEngine = AVAudioEngine()
        let inputNode = newEngine.inputNode
        guard let inputFormat = Self.resolveInputFormat(for: inputNode, engine: newEngine) else {
            throw NSError(domain: "SwarmVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone unavailable"])
        }
        guard let resampler = VoicePCMResampler(sourceSampleRate: inputFormat.sampleRate) else {
            throw NSError(domain: "SwarmVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Audio converter unavailable"])
        }

        try inputNode.__installTap(onBus: 0, bufferSize: 2048, format: inputFormat, error: ()) { [weak self] buffer, _ in
            guard let self, let (pcm, level) = resampler.process(buffer: buffer) else { return }
            self.handleConvertedPCM(pcm, level: level)
        }

        newEngine.prepare()
        try newEngine.start()

        lock.lock()
        guard running && generation == expectedGeneration else {
            lock.unlock()
            newEngine.inputNode.removeTap(onBus: 0)
            newEngine.stop()
            return
        }
        let previousEngine = engine
        engine = newEngine
        lock.unlock()
        if let previousEngine {
            previousEngine.inputNode.removeTap(onBus: 0)
            previousEngine.stop()
        }
    }
#endif

    private func handleConvertedPCM(_ data: Data, level: Float) {
        let now = ProcessInfo.processInfo.systemUptime
        var chunksToEmit: [Data] = []
        var levelToEmit: Float?
        var chunkHandler: (@Sendable (Data) -> Void)?
        var levelHandler: (@Sendable (Float) -> Void)?

        lock.lock()
        guard running else {
            lock.unlock()
            return
        }
        pcmAccumulator.append(data)
        while pcmAccumulator.count >= Self.chunkBytes {
            let slice = Data(pcmAccumulator.prefix(Self.chunkBytes))
            pcmAccumulator.removeFirst(Self.chunkBytes)
            chunksToEmit.append(slice)
        }
        if level > pendingPeakLevel {
            pendingPeakLevel = level
        }
        if now - lastLevelTime >= Self.levelInterval {
            lastLevelTime = now
            levelToEmit = pendingPeakLevel
            pendingPeakLevel = 0
        }
        chunkHandler = onChunk
        levelHandler = onLevel
        lock.unlock()

        if let levelToEmit, let levelHandler {
            levelHandler(levelToEmit)
        }
        if let chunkHandler {
            for chunk in chunksToEmit {
                chunkHandler(chunk)
            }
        }
    }
}

// MARK: - VoiceInputController

/// Coordinates microphone capture, the stream to Volcengine (`VolcStream`), haptic feedback and the web view's
/// voice UI for one `ChatWebHost`.
///
/// The live stream is only for the preview and a fast final. Every chunk is also written to a
/// `VoiceDrafts` file, so nothing said is lost when the stream breaks: the recording goes on, and at
/// the end the device transcribes the whole file again. Leaving the chat, the app quitting or a failure hands
/// the file to `VoiceDrafts`, which brings the text back into that chat's composer.
@MainActor
final class VoiceInputController {
    enum FinishMode: String, Sendable {
        case send
        case stop
    }

    private enum Phase {
        case idle
        case recording
        case finalizing(FinishMode)
    }

    private let capture = VoiceAudioCapture()
    private let apiProvider: () -> API?
    private let deliver: ([String: Any]) -> Void
    private let drafts = VoiceDrafts.shared

    private var phase: Phase = .idle
    private var runToken: Int = 0
    private var draftID: String?
    /// The live stream failed (network, Volcengine, a stuck final); the file is the only copy now.
    private var streamBroken = false
    private var recovering = false
    private var chunks: Int = 0
    /// Audio captured before the stream exists (while the config is fetched).
    private var pendingChunks: [Data] = []
    private var tailPCM: Data?
    private var finishDispatched = false
    private var latestPartialText: String = ""

    private var direct: VolcStream?
    private var directConfig: DirectASRConfig?
    private var chatId: String?
    /// For the timing row each recording logs (`voice_timing`).
    private var startedAt = Date()
    private var firstPartialAt: Date?
    private var stoppedAt: Date?
    private var route = "direct"

    private var createTask: Task<Void, Never>?
    private var streamTask: Task<Void, Never>?
    private var finishTimeoutTask: Task<Void, Never>?

    init(apiProvider: @escaping () -> API?, deliver: @escaping ([String: Any]) -> Void) {
        self.apiProvider = apiProvider
        self.deliver = deliver
    }

    var isActive: Bool {
        if case .idle = phase { return false }
        return true
    }

    var isRecording: Bool {
        if case .recording = phase { return true }
        return false
    }

    func start(sessionId: String?) {
        if isActive {
            suspend()
        }
        runToken += 1
        let token = runToken
        resetState()
        phase = .recording
        startedAt = Date()
        chatId = sessionId
        draftID = drafts.begin(chat: sessionId ?? "")

        Task { @MainActor [weak self] in
            guard let self else { return }
            let granted = await Self.requestMicrophonePermission()
            guard self.runToken == token, case .recording = self.phase else { return }
            guard granted else {
                self.fail(token: token, message: "Microphone access denied")
                return
            }
            guard let api = self.apiProvider() else {
                self.fail(token: token, message: "Voice input unavailable")
                return
            }
            self.beginCaptureAndStream(token: token, api: api, sessionId: sessionId)
        }
    }

    func finish(mode: FinishMode) {
        guard case .recording = phase else { return }
        let token = runToken
        let tail = capture.stop()
        stoppedAt = Date()
        if let draftID {
            drafts.append(draftID, tail)
            drafts.endCapture(draftID)
        }
        phase = .finalizing(mode)
        deliver(["type": "voice", "kind": "finalizing", "mode": mode.rawValue])

        if streamBroken {
            recoverFromFile(token: token)
            return
        }
        tailPCM = tail
        // The live final normally comes within a second or two of the last audio. If it does not, the
        // stream is stuck: transcribe the file instead of sending whatever partial text there was.
        finishTimeoutTask?.cancel()
        finishTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard let self, self.runToken == token, case .finalizing = self.phase else { return }
            self.breakStream(token: token, reason: "finish_timeout")
        }
        maybeDispatchFinish(token: token)
    }

    /// Cancel tapped. A long recording is kept (shown under the composer) in case the tap was a slip.
    func cancel() {
        let wasActive = isActive
        let id = draftID
        stopEverything()
        if let id { drafts.cancelled(id) }
        if wasActive {
            deliver(["type": "voice", "kind": "cancelled"])
        }
    }

    /// The chat went away (navigation, another conversation, the web view reloading, a new recording):
    /// stop the mic and leave the recording to `VoiceDrafts`, which transcribes it for when the chat
    /// opens again. Nothing recorded is dropped.
    func suspend() {
        let wasActive = isActive
        let id = draftID
        stopEverything()
        if let id {
            Telemetry.log("voice_suspended", ["seconds": drafts.seconds(id)])
            drafts.release(id)
        }
        if wasActive {
            deliver(["type": "voice", "kind": "cancelled"])
        }
    }

    private static func requestMicrophonePermission() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: .audio)
        @unknown default:
            return false
        }
    }

    private func beginCaptureAndStream(token: Int, api: API, sessionId: String?) {
        let preferredUID = VoiceInputDeviceManager.shared.selectedUID
        capture.start(
            preferredDeviceUID: preferredUID,
            onChunk: { [weak self] pcm in
                Task { @MainActor [weak self] in
                    self?.enqueueChunk(token: token, pcm: pcm)
                }
            },
            onLevel: { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.runToken == token, case .recording = self.phase else { return }
                    self.deliver(["type": "voice", "kind": "level", "level": Double(level)])
                }
            },
            onInterrupted: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.runToken == token, case .recording = self.phase else { return }
                    // A call, Siri or another app took the microphone: end the recording here and
                    // put what was said into the draft, without sending it.
                    Telemetry.log("voice_interrupted", ["chunks": self.chunks])
                    self.finish(mode: .stop)
                }
            },
            onStartError: { [weak self] error in
                Task { @MainActor [weak self] in
                    self?.fail(token: token, message: error.localizedDescription)
                }
            }
        )

        createTask = Task { @MainActor [weak self] in
            await self?.startDirect(token: token, api: api, sessionId: sessionId)
        }
    }

    private func enqueueChunk(token: Int, pcm: Data) {
        guard runToken == token, case .recording = phase else { return }
        if let draftID { drafts.append(draftID, pcm) }
        guard !streamBroken else { return }
        chunks += 1
        if let direct {
            direct.send(pcm)
        } else {
            pendingChunks.append(pcm)
        }
    }

    private func maybeDispatchFinish(token: Int) {
        guard let direct, runToken == token, !streamBroken, case .finalizing = phase, !finishDispatched else { return }
        finishDispatched = true
        direct.send(tailPCM ?? Data(), last: true)
        tailPCM = nil
    }

    /// The live stream is gone. While recording, the mic keeps going into the file; once finalizing,
    /// the file is transcribed in one piece.
    private func breakStream(token: Int, reason: String) {
        guard runToken == token, isActive else { return }
        if !streamBroken {
            streamBroken = true
            Telemetry.log("voice_stream_broken", [
                "reason": String(reason.prefix(160)),
                "chunks": chunks,
                "seconds": draftID.map { drafts.seconds($0) } ?? 0,
            ])
            direct?.close()
            direct = nil
            pendingChunks.removeAll()
            tailPCM = nil
            createTask?.cancel()
            createTask = nil
            streamTask?.cancel()
            streamTask = nil
        }
        if case .finalizing = phase {
            recoverFromFile(token: token)
        }
    }

    private func recoverFromFile(token: Int) {
        guard runToken == token, case .finalizing(let mode) = phase, !recovering, let id = draftID else { return }
        recovering = true
        route = "file"
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        Task { @MainActor [weak self] in
            let result = await VoiceDrafts.shared.transcribe(id)
            guard let self, self.runToken == token else { return }
            if let result {
                self.deliverFinal(token: token, text: result.text, mode: mode, audioPath: result.audioPath)
            } else if VoiceDrafts.shared.seconds(id) == 0 {
                // Nothing was said (the draft is gone): same as an empty live final.
                self.deliverFinal(token: token, text: "", mode: mode)
            } else {
                self.fail(token: token, message: "Transcription failed. The recording is kept.")
            }
        }
    }

    /// Volcengine's final. With Send Audio as Attachment on, the text lands at once with the path the WAV will
    /// have on the runner, and the audio follows (`VoiceDrafts.attach`).
    private func completeFinal(token: Int, text: String, mode: FinishMode) {
        guard runToken == token, !recovering else { return }
        var audioPath: String?
        if !text.isEmpty, let id = draftID, let pcm = drafts.pcm(id) {
            audioPath = VoiceDrafts.attach(api: apiProvider(), pcm: pcm, config: directConfig)
        }
        deliverFinal(token: token, text: text, mode: mode, audioPath: audioPath)
    }

    private func deliverFinal(token: Int, text: String, mode: FinishMode, audioPath: String? = nil) {
        guard runToken == token else { return }
        logTiming(chars: text.count)
        let id = draftID
        runToken += 1
        stopEverything()

        var event: [String: Any] = [
            "type": "voice",
            "kind": "final",
            "text": text,
            "mode": mode.rawValue,
        ]
        if let audioPath { event["audioPath"] = audioPath }
        if let id {
            if text.isEmpty {
                drafts.remove(id)
            } else {
                // The file goes once the composer says the text is in (`voiceDelivered`).
                drafts.handOver(id, result: .init(text: text, audioPath: audioPath))
                event["draftId"] = id
            }
        }
        deliver(event)
    }

    /// Nothing usable came of it: no microphone, no Volcengine key, or the file could not be transcribed. A
    /// recording with audio in it stays with `VoiceDrafts` (shown under the composer with a retry).
    private func fail(token: Int, message: String) {
        guard runToken == token else { return }
        Telemetry.log("voice_failed", [
            "message": String(message.prefix(160)),
            "chunks": chunks,
        ])
        let id = draftID
        let wasRecovering = recovering
        stopEverything()
        if let id {
            if wasRecovering {
                drafts.disown(id)  // transcribe already marked it failed: it waits for a retry
            } else {
                drafts.release(id)
            }
        }
        deliver([
            "type": "voice",
            "kind": "error",
            "message": message.isEmpty ? "Voice input failed" : message,
        ])
    }

    // MARK: Straight to Volcengine

    /// Streams this recording to Volcengine from the device. The cached key connects at once while the runner
    /// is asked for this conversation's context; the first request waits up to a second for it, then goes with
    /// the last one's. With no key cached and none from the runner, voice input fails with the runner's reason.
    private func startDirect(token: Int, api: API, sessionId: String?) async {
        let fresh = Task { try await DirectASRConfig.fetch(api: api, sessionId: sessionId) }
        var config = DirectASRConfig.cached
        if config == nil {
            do {
                config = try await fresh.value
            } catch {
                fail(token: token, message: "Voice input unavailable: " + error.localizedDescription)
                return
            }
        }
        guard let config, runToken == token, !streamBroken else { return }
        let stream = VolcStream(config: config)
        direct = stream
        directConfig = config
        // Audio from before the stream existed goes first; the stream holds it until the first request is out.
        for chunk in pendingChunks { stream.send(chunk) }
        pendingChunks.removeAll()
        listenDirect(token: token, stream: stream)
        let deadline = Task { try? await Task.sleep(for: .seconds(1)); return nil as DirectASRConfig? }
        let latest = await withTaskGroup(of: DirectASRConfig?.self) { group in
            group.addTask { try? await fresh.value }
            group.addTask { await deadline.value }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        deadline.cancel()
        guard runToken == token, direct === stream else { return }
        if let latest { directConfig = latest }
        stream.begin(start: (latest ?? config).start)
        deliver(["type": "voice", "kind": "ready"])
        maybeDispatchFinish(token: token)
    }

    private func listenDirect(token: Int, stream: VolcStream) {
        streamTask?.cancel()
        streamTask = Task { @MainActor [weak self] in
            for await event in stream.events {
                guard let self, self.runToken == token, !self.streamBroken, self.direct === stream else { return }
                switch event {
                case .partial(let text, let utterances):
                    if self.firstPartialAt == nil { self.firstPartialAt = Date() }
                    self.latestPartialText = text
                    self.deliver([
                        "type": "voice",
                        "kind": "partial",
                        "text": text,
                        "utterances": utterances.map { ["text": $0.text, "definite": $0.definite ?? false] as [String: Any] },
                    ])
                case .final(let text):
                    guard case .finalizing(let mode) = self.phase else { return }
                    self.completeFinal(token: token, text: text.isEmpty ? self.latestPartialText : text, mode: mode)
                    return
                case .error(let message):
                    self.breakStream(token: token, reason: "direct: " + message)
                    return
                }
            }
            guard let self, self.runToken == token, !Task.isCancelled, self.direct === stream else { return }
            self.breakStream(token: token, reason: "direct ended")
        }
    }

    /// One row per recording: which way it went, and how long the first words and the text took.
    private func logTiming(chars: Int) {
        let now = Date()
        var row: [String: Any] = [
            "route": route,
            "chars": chars,
            "seconds": draftID.map { drafts.seconds($0) } ?? 0,
        ]
        if let firstPartialAt { row["first_partial_ms"] = Int(firstPartialAt.timeIntervalSince(startedAt) * 1000) }
        if let stoppedAt { row["stop_to_text_ms"] = Int(now.timeIntervalSince(stoppedAt) * 1000) }
        Telemetry.log("voice_timing", session: chatId, ms: now.timeIntervalSince(startedAt) * 1000, row)
    }

    /// Mic off, stream and timers cancelled, state back to idle. The draft file is left to the caller.
    private func stopEverything() {
        runToken += 1
        createTask?.cancel()
        createTask = nil
        streamTask?.cancel()
        streamTask = nil
        direct?.close()
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        _ = capture.stop()
        resetState()
    }

    private func resetState() {
        phase = .idle
        draftID = nil
        direct = nil
        directConfig = nil
        chatId = nil
        firstPartialAt = nil
        stoppedAt = nil
        route = "direct"
        streamBroken = false
        recovering = false
        chunks = 0
        pendingChunks.removeAll()
        tailPCM = nil
        finishDispatched = false
        latestPartialText = ""
    }
}
