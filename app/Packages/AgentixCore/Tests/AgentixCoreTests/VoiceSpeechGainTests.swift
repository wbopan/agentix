import Foundation
import Testing
@testable import AgentixCore

private func rmsDB(_ samples: [Float]) -> Double {
    guard !samples.isEmpty else { return -120 }
    var sumSq = 0.0
    for s in samples {
        let d = Double(s)
        sumSq += d * d
    }
    return 20.0 * log10(max(sqrt(sumSq / Double(samples.count)), 1e-6))
}

private func peakAbs(_ samples: [Float]) -> Float {
    var m: Float = 0
    for s in samples {
        let a = abs(s)
        if a > m { m = a }
    }
    return m
}

private func sineWave(frequency: Double, rmsDB: Double, sampleRate: Double = 16_000, seconds: Double) -> [Float] {
    let count = Int((sampleRate * seconds).rounded())
    let amplitude = pow(10.0, rmsDB / 20.0) * sqrt(2.0)
    return (0..<count).map { i in
        Float(sin(2.0 * Double.pi * frequency * Double(i) / sampleRate) * amplitude)
    }
}

private func deterministicNoise(rmsDB: Double, count: Int, seed: UInt64 = 0x5EED_CAFE) -> [Float] {
    // Deterministic LCG uniform noise scaled to target RMS (uniform [-a, a] has RMS = a / sqrt(3)).
    var state = seed
    let scale = pow(10.0, rmsDB / 20.0) * sqrt(3.0)
    var out: [Float] = []
    out.reserveCapacity(count)
    for _ in 0..<count {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        let unit = Double((state >> 33) & 0x7FFF_FFFF) / Double(0x7FFF_FFFF) * 2.0 - 1.0
        out.append(Float(unit * scale))
    }
    return out
}

@Test("Silence and stationary office noise are not amplified")
func silenceAndStationaryNoiseNotAmplified() {
    var silenceGain = VoiceSpeechGain(sampleRate: 16_000)
    var silence = [Float](repeating: 0, count: 32_000)
    silenceGain.process(&silence)
    let silenceGainDB = silenceGain.currentGainDB
    #expect(silenceGainDB == 0)
    #expect(peakAbs(silence) == 0)

    var officeGain = VoiceSpeechGain(sampleRate: 16_000)
    var office = deterministicNoise(rmsDB: -45, count: 32_000)
    let inputRMS = rmsDB(office)
    officeGain.process(&office)
    let officeGainDB = officeGain.currentGainDB
    let outputRMS = rmsDB(Array(office.suffix(16_000)))
    #expect(officeGainDB == 0)
    #expect(abs(outputRMS - inputRMS) < 1.5)
}

@Test("Quiet headset speech after silence is lifted toward target level without clipping")
func quietHeadsetSpeechLiftedToTarget() {
    var agc = VoiceSpeechGain(sampleRate: 16_000)
    var signal = [Float](repeating: 0, count: 3_200) // 200 ms gated headset silence
    signal += sineWave(frequency: 220, rmsDB: -44, seconds: 2.0)
    agc.process(&signal)

    let tailRMS = rmsDB(Array(signal.suffix(16_000)))
    let gainDB = agc.currentGainDB
    let peak = peakAbs(signal)
    #expect(gainDB > 20.0 && gainDB <= 24.0)
    #expect(tailRMS > -23.0 && tailRMS < -18.0)
    #expect(peak < 0.97)
}

@Test("Office speech lifts toward target while capping ambient noise floor rise")
func officeSpeechRespectsNoiseFloorCap() {
    var agc = VoiceSpeechGain(sampleRate: 16_000)
    let leadNoise = deterministicNoise(rmsDB: -45, count: 8_000, seed: 1)
    let bgNoise = deterministicNoise(rmsDB: -45, count: 24_000, seed: 2)
    let tone = sineWave(frequency: 240, rmsDB: -32, seconds: 1.5)
    let speechPlusNoise = zip(bgNoise, tone).map(+)
    var signal = leadNoise + speechPlusNoise

    agc.process(&signal)

    let tailRMS = rmsDB(Array(signal.suffix(16_000)))
    let gainDB = agc.currentGainDB
    let noiseFloor = agc.estimatedNoiseFloorDB
    // With -45 dB room noise and -31 dB floor cap, gain stays <= ~14 dB so noise is never blasted.
    #expect(noiseFloor > -49.0 && noiseFloor < -42.0)
    #expect(gainDB > 10.0 && gainDB <= 15.5)
    #expect(tailRMS > -22.0 && tailRMS < -17.0)
}

@Test("Loud speech attenuates and sudden transients are soft-limited without hard clipping")
func loudSpeechAndSuddenSpikeSoftLimited() {
    var agc = VoiceSpeechGain(sampleRate: 16_000)
    // Ramp gain up on quiet speech, then hit with a sudden 1.5x over-scale transient.
    var signal = sineWave(frequency: 220, rmsDB: -36, seconds: 1.0)
    signal += sineWave(frequency: 220, rmsDB: 0.5, seconds: 1.0)
    agc.process(&signal)

    let maxPeak = peakAbs(signal)
    let finalGain = agc.currentGainDB
    let allFinite = signal.allSatisfy(\.isFinite)
    #expect(maxPeak <= 0.961)
    #expect(finalGain < 0)
    #expect(allFinite)
}

@Test("High-pass filter strips DC offset without startup click and preserves speech band")
func highPassStripsDCWithoutStartupTransient() {
    let baseSignal = [Float](repeating: 0, count: 3_200) + sineWave(frequency: 220, rmsDB: -38, seconds: 2.0)

    var cleanAGC = VoiceSpeechGain(sampleRate: 16_000)
    var clean = baseSignal
    cleanAGC.process(&clean)

    var dcAGC = VoiceSpeechGain(sampleRate: 16_000)
    var withDC = baseSignal.map { $0 + 0.25 }
    dcAGC.process(&withDC)

    let cleanTail = rmsDB(Array(clean.suffix(16_000)))
    let dcTail = rmsDB(Array(withDC.suffix(16_000)))
    let dcGain = dcAGC.currentGainDB
    #expect(abs(dcTail - cleanTail) < 0.5)
    #expect(dcGain > 12.0)
    // Verify 20 Hz rumble is strongly attenuated (~12 dB) by the 80 Hz high-pass filter.
    var rumbleFilter = VoiceSpeechGain(sampleRate: 16_000, config: .init(maxGainDB: 0))
    var rumble = sineWave(frequency: 20, rmsDB: -20, seconds: 1.0)
    rumbleFilter.process(&rumble)
    let rumbleTail = rmsDB(Array(rumble.suffix(8_000)))
    #expect(rumbleTail < -30.0)
}

@Test("Streaming in irregular HAL chunk sizes matches whole-buffer processing")
func chunkSizeInvarianceAndReset() {
    let source = deterministicNoise(rmsDB: -46, count: 4_000, seed: 7)
        + sineWave(frequency: 250, rmsDB: -34, seconds: 1.2)

    var wholeAGC = VoiceSpeechGain(sampleRate: 16_000)
    var whole = source
    wholeAGC.process(&whole)

    var chunkedAGC = VoiceSpeechGain(sampleRate: 16_000)
    var chunked: [Float] = []
    chunked.reserveCapacity(source.count)
    let sizes = [85, 170, 257, 64, 512]
    var offset = 0
    var step = 0
    while offset < source.count {
        let len = min(sizes[step % sizes.count], source.count - offset)
        var slice = Array(source[offset..<(offset + len)])
        chunkedAGC.process(&slice)
        chunked.append(contentsOf: slice)
        offset += len
        step += 1
    }

    var maxDiff: Float = 0
    for (a, b) in zip(whole, chunked) {
        let d = abs(a - b)
        if d > maxDiff { maxDiff = d }
    }
    #expect(maxDiff < 1e-6)

    chunkedAGC.reset()
    let resetGain = chunkedAGC.currentGainDB
    #expect(resetGain == 0)
}

@Test("Supports varied sample rates, sanitizes non-finite input, and quantizes Int16 safely")
func sampleRatesNonFiniteAndQuantization() {
    for rate in [8_000.0, 16_000.0, 44_100.0, 48_000.0] {
        var agc = VoiceSpeechGain(sampleRate: rate)
        var sig = [Float](repeating: 0, count: Int(rate * 0.2))
            + sineWave(frequency: 220, rmsDB: -40, sampleRate: rate, seconds: 1.5)
        sig[10] = .nan
        sig[11] = .infinity
        sig[12] = -.infinity
        agc.process(&sig)
        let tail = rmsDB(Array(sig.suffix(Int(rate * 0.5))))
        let allFinite = sig.allSatisfy(\.isFinite)
        #expect(allFinite)
        #expect(tail > -24.0 && tail < -16.0)
    }

    let floats: [Float] = [0, 1.0, -1.0, 1.8, -2.5, .nan, .infinity, -.infinity]
    var pcm = [Int16](repeating: 123, count: floats.count)
    floats.withUnsafeBufferPointer { src in
        pcm.withUnsafeMutableBufferPointer { dst in
            VoiceSpeechGain.quantizeInt16(src.baseAddress!, count: floats.count, into: dst.baseAddress!)
        }
    }
    #expect(pcm == [0, 32_767, -32_767, 32_767, -32_767, 0, 0, 0])
}

@Test("HAL startup zero frames and isolated mid-stream zero dropouts do not unlock office noise amplification")
func startupZerosAndDropoutsDoNotAmplifyOfficeNoise() {
    // 20 ms and 60 ms HAL startup silence followed by -45 dBFS office noise (plus 40 ms + -50 dBFS room).
    for (leadZeros, noiseDB) in [(320, -45.0), (960, -45.0), (640, -50.0)] {
        var agc = VoiceSpeechGain(sampleRate: 16_000)
        var signal = [Float](repeating: 0, count: leadZeros)
            + deterministicNoise(rmsDB: noiseDB, count: 80_000, seed: 0x1001)
        agc.process(&signal)
        let tailRMS = rmsDB(Array(signal.suffix(16_000)))
        let gainDB = agc.currentGainDB
        #expect(gainDB < 0.5)
        #expect(abs(tailRMS - noiseDB) < 1.5)
    }

    // Isolated 20 ms and 40 ms zero dropouts inside steady -45 dBFS office noise.
    for dropSamples in [320, 640] {
        var agc = VoiceSpeechGain(sampleRate: 16_000)
        var signal = deterministicNoise(rmsDB: -45, count: 16_000, seed: 0x2001)
            + [Float](repeating: 0, count: dropSamples)
            + deterministicNoise(rmsDB: -45, count: 80_000, seed: 0x2002)
        agc.process(&signal)
        let tailRMS = rmsDB(Array(signal.suffix(16_000)))
        let gainDB = agc.currentGainDB
        #expect(gainDB < 0.5)
        #expect(abs(tailRMS - (-45.0)) < 1.5)
    }
}

@Test("Sustained elevated ambient noise and mid-recording noise floor steps converge back to unity gain")
func elevatedAmbientNoiseAndNoiseStepsConvergeToUnity() {
    // Continuous -38 dBFS HVAC and -35 dBFS cafe noise with no leading silence.
    for noiseDB in [-38.0, -35.0] {
        var agc = VoiceSpeechGain(sampleRate: 16_000)
        var signal = deterministicNoise(rmsDB: noiseDB, count: 128_000, seed: 0x3001)
        agc.process(&signal)
        let tailRMS = rmsDB(Array(signal.suffix(16_000)))
        let gainDB = agc.currentGainDB
        let estNF = agc.estimatedNoiseFloorDB
        #expect(gainDB < 0.5)
        #expect(estNF > noiseDB - 2.5)
        #expect(abs(tailRMS - noiseDB) < 1.5)
    }

    // Mid-recording ambient noise step from -55 dBFS to -44 dBFS (e.g. HVAC kicks in).
    var stepAGC = VoiceSpeechGain(sampleRate: 16_000)
    var stepped = deterministicNoise(rmsDB: -55, count: 16_000, seed: 0x4001)
        + deterministicNoise(rmsDB: -44, count: 128_000, seed: 0x4002)
    stepAGC.process(&stepped)
    let steppedTailRMS = rmsDB(Array(stepped.suffix(16_000)))
    let steppedGain = stepAGC.currentGainDB
    let steppedNF = stepAGC.estimatedNoiseFloorDB
    #expect(steppedGain < 0.5)
    #expect(steppedNF > -47.0)
    #expect(abs(steppedTailRMS - (-44.0)) < 1.5)
}

@Test("Non-finite initializer parameters fall back safely without trapping")
func nonFiniteInitParametersAreGuarded() {
    let badConfig = VoiceSpeechGain.Configuration(
        highPassCutoffHz: .infinity,
        targetRMSDB: .nan,
        windowSeconds: .infinity,
        gainSmoothSeconds: .nan,
        limiterKnee: .infinity,
        limiterCeiling: .nan
    )
    for badRate in [Double.infinity, -Double.infinity, Double.nan, 0.0, -48_000.0] {
        var agc = VoiceSpeechGain(sampleRate: badRate, config: badConfig)
        var sig = sineWave(frequency: 220, rmsDB: -30, seconds: 0.25)
        agc.process(&sig)
        let allFinite = sig.allSatisfy(\.isFinite)
        let sr = agc.sampleRate
        #expect(sr == 16_000)
        #expect(allFinite)
    }
}
