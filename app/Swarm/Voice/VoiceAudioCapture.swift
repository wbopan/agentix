@preconcurrency import AVFoundation
import AgentixCore
import Foundation
#if os(macOS)
import AudioToolbox
import CoreAudio
#endif

// MARK: - Platform Audio Capture

/// Real-time 16 kHz / 16-bit mono Int16 PCM capture with 200 ms (6,400 B) chunking and 20 Hz RMS metering.
/// Isolated from `@MainActor` so the audio callback never blocks or touches UI state directly.
///
/// - macOS captures directly from CoreAudio HAL (`AudioDeviceCreateIOProcIDWithBlock`) on the
///   user-selected `AudioDeviceID` (or current macOS default input) for low-latency startup, full
///   non-default microphone selection without system audio ducking or Bluetooth HFP/SCO fallback,
///   and conditions the resampled 16 kHz mono float stream with `VoiceSpeechGain`.
/// - iOS / iPadOS uses `AVAudioSession.setPreferredInput(_:)` + `AVAudioEngine`.
final class VoiceAudioCapture: @unchecked Sendable {
    static let targetSampleRate: Double = 16_000
    static let chunkBytes: Int = 6_400 // 200 ms @ 16 kHz * 2 B (Int16 mono)
    static let levelInterval: TimeInterval = 0.05 // 20 Hz

    private struct AudioTeardownBox: @unchecked Sendable {
#if os(macOS)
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

#if os(macOS)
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
        onStarted: @escaping @Sendable () -> Void,
        onChunk: @escaping @Sendable (Data) -> Void,
        onLevel: @escaping @Sendable (Float) -> Void,
        onInterrupted: @escaping @Sendable () -> Void,
        onStartError: @escaping @Sendable (Error) -> Void
    ) {
        lock.lock()
        let prevObservers = observers
        observers.removeAll()
#if os(macOS)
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
#if os(macOS)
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
                self.lock.lock()
                let ready = self.running && self.generation == expectedGen
                self.lock.unlock()
                if ready { onStarted() }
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
#if os(iOS)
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
#if os(macOS)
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
#if os(macOS)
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
#if os(iOS)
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
#if os(macOS)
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

#if os(macOS)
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
            throw NSError(domain: "SwarmVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone unavailable".localized])
        }
        let deviceID = resolved.deviceID
        guard let asbd = CoreAudioInputHAL.inputStreamFormat(for: deviceID) else {
            throw NSError(domain: "SwarmVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Microphone format unavailable".localized])
        }
        let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : CoreAudioInputHAL.nominalSampleRate(for: deviceID)
        let speechGainEnabled = Prefs.bool(Prefs.voiceSpeechGain, default: SettingsDefaults.voiceSpeechGain)
        guard let resampler = VoicePCMResampler(sourceSampleRate: sampleRate, enableSpeechGain: speechGainEnabled) else {
            throw NSError(domain: "SwarmVoice", code: 3, userInfo: [NSLocalizedDescriptionKey: "Audio converter unavailable".localized])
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
                userInfo: [NSLocalizedDescriptionKey: "Could not open microphone".localized]
            )
        }

        let startStatus = AudioDeviceStart(deviceID, ioProcID)
        guard startStatus == noErr else {
            AudioDeviceDestroyIOProcID(deviceID, ioProcID)
            throw NSError(
                domain: "SwarmVoice",
                code: Int(startStatus),
                userInfo: [NSLocalizedDescriptionKey: "Could not start microphone".localized]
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
            throw NSError(domain: "SwarmVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone unavailable".localized])
        }
        guard let resampler = VoicePCMResampler(sourceSampleRate: inputFormat.sampleRate) else {
            throw NSError(domain: "SwarmVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Audio converter unavailable".localized])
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

