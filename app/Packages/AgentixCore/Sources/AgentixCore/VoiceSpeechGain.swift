import Foundation

/// Lightweight, causal real-time speech conditioning for 16 kHz (or arbitrary-rate) mono Float32 PCM:
/// 1. First-order 80 Hz high-pass filter to strip DC offset and desk/AC rumble without startup clicks.
/// 2. Noise-floor-aware asymmetric speech AGC that lifts quiet microphones toward `-19 dBFS` without
///    amplifying silence or pushing stationary room noise above a comfortable floor.
/// 3. Per-sample linear gain smoothing (~10 ms) to prevent frame-boundary clicks regardless of audio
///    callback chunk size, followed by a sample-by-sample soft-knee `tanh` limiter to prevent clipping.
public struct VoiceSpeechGain: Sendable {
    public struct Configuration: Sendable, Equatable {
        public var highPassCutoffHz: Double
        public var targetRMSDB: Double
        public var minGainDB: Double
        public var maxGainDB: Double
        public var noiseFloorCapDB: Double
        public var speechAbsoluteFloorDB: Double
        public var speechMarginDB: Double
        public var initialNoiseFloorCapDB: Double
        public var windowSeconds: Double
        public var gainSmoothSeconds: Double
        public var limiterKnee: Double
        public var limiterCeiling: Double

        public init(
            highPassCutoffHz: Double = 80,
            targetRMSDB: Double = -19,
            minGainDB: Double = -6,
            maxGainDB: Double = 24,
            noiseFloorCapDB: Double = -31,
            speechAbsoluteFloorDB: Double = -52,
            speechMarginDB: Double = 6,
            initialNoiseFloorCapDB: Double = -46,
            windowSeconds: Double = 0.020,
            gainSmoothSeconds: Double = 0.010,
            limiterKnee: Double = 0.78,
            limiterCeiling: Double = 0.96
        ) {
            self.highPassCutoffHz = highPassCutoffHz
            self.targetRMSDB = targetRMSDB
            self.minGainDB = minGainDB
            self.maxGainDB = maxGainDB
            self.noiseFloorCapDB = noiseFloorCapDB
            self.speechAbsoluteFloorDB = speechAbsoluteFloorDB
            self.speechMarginDB = speechMarginDB
            self.initialNoiseFloorCapDB = initialNoiseFloorCapDB
            self.windowSeconds = windowSeconds
            self.gainSmoothSeconds = gainSmoothSeconds
            self.limiterKnee = limiterKnee
            self.limiterCeiling = limiterCeiling
        }
    }

    public let sampleRate: Double
    public let config: Configuration

    public private(set) var currentGainDB: Double = 0
    public private(set) var estimatedNoiseFloorDB: Double = -55

    private let hpfAlpha: Double
    private let windowSamples: Int
    private let gainSmoothAlpha: Double
    private let limiterHeadroom: Double

    private var hpfInitialized = false
    private var hpfPrevX: Double = 0
    private var hpfPrevY: Double = 0

    private var windowSumSq: Double = 0
    private var windowCount: Int = 0

    private var noiseInitialized = false
    private var silentLeadWindows: Int = 0
    private var speechEnvDB: Double
    private var speechFrames: Int = 0

    private var currentLinearGain: Double = 1
    private var targetLinearGain: Double = 1

    private static let minNoiseFloorDB: Double = -76.0
    private static let digitalSilenceDB: Double = -90.0
    private static let requiredSilentLeadWindows: Int = 5
    private static let maxNoiseDownStepDB: Double = 3.0
    private static let noiseUpCreepDBPerWindow: Double = 0.04

    public init(sampleRate: Double = 16_000, config: Configuration = .init()) {
        let safeRate = (sampleRate.isFinite && sampleRate > 0) ? min(sampleRate, 768_000) : 16_000
        let safeCutoff = (config.highPassCutoffHz.isFinite && config.highPassCutoffHz > 0) ? config.highPassCutoffHz : 0
        let safeTarget = config.targetRMSDB.isFinite ? config.targetRMSDB : -19
        let safeMinGain = config.minGainDB.isFinite ? config.minGainDB : -6
        let safeMaxGain = (config.maxGainDB.isFinite && config.maxGainDB >= safeMinGain) ? config.maxGainDB : max(safeMinGain, 24)
        let safeNoiseCap = config.noiseFloorCapDB.isFinite ? config.noiseFloorCapDB : -31
        let safeAbsFloor = config.speechAbsoluteFloorDB.isFinite ? config.speechAbsoluteFloorDB : -52
        let safeMargin = (config.speechMarginDB.isFinite && config.speechMarginDB >= 0) ? config.speechMarginDB : 6
        let safeInitCap = config.initialNoiseFloorCapDB.isFinite ? config.initialNoiseFloorCapDB : -46
        let safeWindowSec = (config.windowSeconds.isFinite && config.windowSeconds > 0)
            ? min(max(0.005, config.windowSeconds), 1.0)
            : 0.020
        let safeSmoothSec = (config.gainSmoothSeconds.isFinite && config.gainSmoothSeconds > 0)
            ? min(max(0.001, config.gainSmoothSeconds), 1.0)
            : 0.010
        let safeKnee = (config.limiterKnee.isFinite && config.limiterKnee > 0 && config.limiterKnee < 1) ? config.limiterKnee : 0.78
        let safeCeiling = (config.limiterCeiling.isFinite && config.limiterCeiling > safeKnee && config.limiterCeiling <= 1) ? config.limiterCeiling : 0.96

        let sanitized = Configuration(
            highPassCutoffHz: safeCutoff,
            targetRMSDB: safeTarget,
            minGainDB: safeMinGain,
            maxGainDB: safeMaxGain,
            noiseFloorCapDB: safeNoiseCap,
            speechAbsoluteFloorDB: safeAbsFloor,
            speechMarginDB: safeMargin,
            initialNoiseFloorCapDB: safeInitCap,
            windowSeconds: safeWindowSec,
            gainSmoothSeconds: safeSmoothSec,
            limiterKnee: safeKnee,
            limiterCeiling: safeCeiling
        )

        self.sampleRate = safeRate
        self.config = sanitized
        self.speechEnvDB = sanitized.targetRMSDB

        if sanitized.highPassCutoffHz > 0 {
            let rc = 1.0 / (2.0 * Double.pi * sanitized.highPassCutoffHz)
            let dt = 1.0 / safeRate
            self.hpfAlpha = rc / (rc + dt)
        } else {
            self.hpfAlpha = 1.0
        }

        self.windowSamples = max(1, Int((safeRate * sanitized.windowSeconds).rounded()))
        let smoothSamples = max(1.0, safeRate * sanitized.gainSmoothSeconds)
        self.gainSmoothAlpha = 1.0 - exp(-1.0 / smoothSamples)
        self.limiterHeadroom = max(0.01, sanitized.limiterCeiling - sanitized.limiterKnee)
    }

    public mutating func reset() {
        currentGainDB = 0
        estimatedNoiseFloorDB = -55
        hpfInitialized = false
        hpfPrevX = 0
        hpfPrevY = 0
        windowSumSq = 0
        windowCount = 0
        noiseInitialized = false
        silentLeadWindows = 0
        speechEnvDB = config.targetRMSDB
        speechFrames = 0
        currentLinearGain = 1
        targetLinearGain = 1
    }

    public mutating func process(_ samples: inout [Float]) {
        samples.withUnsafeMutableBufferPointer { buffer in
            process(buffer)
        }
    }

    public mutating func process(_ samples: UnsafeMutableBufferPointer<Float>) {
        guard !samples.isEmpty else { return }
        let knee = config.limiterKnee
        let headroom = limiterHeadroom
        let useHPF = config.highPassCutoffHz > 0

        for i in samples.indices {
            let raw = Double(samples[i])
            let xi = raw.isFinite ? raw : 0.0

            let yi: Double
            if useHPF {
                if !hpfInitialized {
                    hpfPrevX = xi
                    hpfPrevY = 0
                    hpfInitialized = true
                    yi = 0
                } else {
                    let filtered = hpfAlpha * (hpfPrevY + xi - hpfPrevX)
                    hpfPrevX = xi
                    hpfPrevY = filtered
                    yi = filtered
                }
            } else {
                yi = xi
            }

            windowSumSq += yi * yi
            windowCount += 1
            if windowCount >= windowSamples {
                let rms = sqrt(windowSumSq / Double(windowCount))
                let rmsDB = 20.0 * log10(max(rms, 1e-6))
                updateWindow(rmsDB: rmsDB)
                windowSumSq = 0
                windowCount = 0
            }

            currentLinearGain += gainSmoothAlpha * (targetLinearGain - currentLinearGain)
            var scaled = yi * currentLinearGain
            let mag = abs(scaled)
            if mag > knee {
                let limited = knee + headroom * tanh((mag - knee) / headroom)
                scaled = scaled >= 0 ? limited : -limited
            }
            samples[i] = Float(max(-1.0, min(1.0, scaled)))
        }
    }

    /// Quantizes normalized mono Float32 samples (`[-1, 1]`) into Int16 PCM, replacing non-finite values with `0`.
    public static func quantizeInt16(
        _ src: UnsafePointer<Float>,
        count: Int,
        into dst: UnsafeMutablePointer<Int16>
    ) {
        guard count > 0 else { return }
        for i in 0..<count {
            let v = Double(src[i])
            guard v.isFinite else {
                dst[i] = 0
                continue
            }
            let clamped = max(-1.0, min(1.0, v))
            let scaled = Int((clamped * 32_767.0).rounded())
            dst[i] = Int16(max(-32_768, min(32_767, scaled)))
        }
    }

    private mutating func updateWindow(rmsDB: Double) {
        if !noiseInitialized {
            if rmsDB <= Self.digitalSilenceDB {
                // Ignore brief HAL startup zero buffers (<= 80 ms) so they do not latch the noise
                // floor to silence; sustained digital silence (>= 100 ms) confirms a gated mic.
                silentLeadWindows += 1
                if silentLeadWindows >= Self.requiredSilentLeadWindows {
                    estimatedNoiseFloorDB = Self.minNoiseFloorDB
                    noiseInitialized = true
                }
                currentGainDB *= 0.997
                targetLinearGain = pow(10.0, currentGainDB / 20.0)
                return
            }
            estimatedNoiseFloorDB = max(Self.minNoiseFloorDB, min(rmsDB, config.initialNoiseFloorCapDB))
            noiseInitialized = true
        } else if rmsDB < estimatedNoiseFloorDB {
            // Bound single-window downward drops so an isolated 20 ms zero dropout never pierces
            // the speech margin, while sustained pauses still converge quickly.
            let stepped = 0.80 * estimatedNoiseFloorDB + 0.20 * rmsDB
            estimatedNoiseFloorDB = max(Self.minNoiseFloorDB, max(stepped, estimatedNoiseFloorDB - Self.maxNoiseDownStepDB))
        } else if rmsDB < estimatedNoiseFloorDB + config.speechMarginDB {
            // Track stationary background noise upward slowly.
            estimatedNoiseFloorDB = 0.992 * estimatedNoiseFloorDB + 0.008 * rmsDB
        } else {
            // Gentle unconditional upward drift prevents permanent floor lock-in if stationary
            // ambient noise (HVAC, cafe, noise step) sits above the speech margin.
            estimatedNoiseFloorDB = min(rmsDB, estimatedNoiseFloorDB + Self.noiseUpCreepDBPerWindow)
        }

        let speechThreshold = max(config.speechAbsoluteFloorDB, estimatedNoiseFloorDB + config.speechMarginDB)
        if rmsDB > speechThreshold {
            speechFrames += 1
            if speechFrames == 1 {
                speechEnvDB = rmsDB
            } else if rmsDB > speechEnvDB {
                // Fast upward envelope tracking locks onto true spoken syllable loudness.
                speechEnvDB = 0.70 * speechEnvDB + 0.30 * rmsDB
            } else {
                // Slow downward envelope tracking prevents gain pumping across weak consonants.
                speechEnvDB = 0.96 * speechEnvDB + 0.04 * rmsDB
            }

            var desiredGain = max(config.minGainDB, min(config.maxGainDB, config.targetRMSDB - speechEnvDB))
            if estimatedNoiseFloorDB > -70.0 {
                // Keep stationary ambient room noise below `noiseFloorCapDB`.
                desiredGain = min(desiredGain, max(0.0, config.noiseFloorCapDB - estimatedNoiseFloorDB))
            }

            let gainAlpha: Double
            if desiredGain < currentGainDB {
                gainAlpha = 0.25
            } else {
                gainAlpha = speechFrames <= 12 ? 0.22 : 0.05
            }
            currentGainDB = (1.0 - gainAlpha) * currentGainDB + gainAlpha * desiredGain
        } else if rmsDB > config.speechAbsoluteFloorDB {
            // Audible non-speech ambient floor: release boost back toward unity promptly.
            currentGainDB *= 0.97
        } else {
            // Quiet inter-word pause / gated silence: hold gain gently across breaths.
            currentGainDB *= 0.997
        }

        targetLinearGain = pow(10.0, currentGainDB / 20.0)
    }
}
