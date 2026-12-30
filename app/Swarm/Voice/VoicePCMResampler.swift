@preconcurrency import AVFoundation
import AgentixCore
import Foundation

// MARK: - PCM Downmix, Resampling & Metering

/// Safely converts arbitrary channel counts (including >2ch discrete virtual/interface devices where
/// `AVAudioConverter` defaults to `channelMap = [-1]` silence) to mono Float32 before resampling to
/// 16 kHz mono Float32, applying optional real-time speech conditioning (`VoiceSpeechGain`), and
/// quantizing to 16-bit Int16 PCM.
final class VoicePCMResampler {
    static let targetSampleRate: Double = 16_000

    let sourceSampleRate: Double
    private let monoInputFormat: AVAudioFormat
    private let targetFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private var speechGain: VoiceSpeechGain?
    private var monoScratch: [Float] = [Float](repeating: 0, count: 2048)
    private var int16Scratch: [Int16] = [Int16](repeating: 0, count: 1024)
    private var inputBuffer: AVAudioPCMBuffer
    private var outputBuffer: AVAudioPCMBuffer

    init?(sourceSampleRate: Double, enableSpeechGain: Bool = false) {
        guard sourceSampleRate > 0 else { return nil }
        guard let monoFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sourceSampleRate,
            channels: 1,
            interleaved: false
        ), let targetFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Self.targetSampleRate,
            channels: 1,
            interleaved: false
        ), let converter = AVAudioConverter(from: monoFmt, to: targetFmt),
              let inBuf = AVAudioPCMBuffer(pcmFormat: monoFmt, frameCapacity: 2048),
              let outBuf = AVAudioPCMBuffer(pcmFormat: targetFmt, frameCapacity: 1024) else {
            return nil
        }
        self.sourceSampleRate = sourceSampleRate
        self.monoInputFormat = monoFmt
        self.targetFormat = targetFmt
        self.converter = converter
        self.speechGain = enableSpeechGain ? VoiceSpeechGain(sampleRate: Self.targetSampleRate) : nil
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

#if os(macOS)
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
              let channelData = outputBuffer.floatChannelData else {
            return nil
        }

        let outFrames = Int(outputBuffer.frameLength)
        let floatSamples = channelData[0]
        if speechGain != nil {
            speechGain?.process(UnsafeMutableBufferPointer(start: floatSamples, count: outFrames))
        }
        if int16Scratch.count < outFrames {
            int16Scratch = [Int16](repeating: 0, count: outFrames)
        }
        let (pcm, level): (Data, Float) = int16Scratch.withUnsafeMutableBufferPointer { dst in
            guard let base = dst.baseAddress else { return (Data(), 0) }
            VoiceSpeechGain.quantizeInt16(floatSamples, count: outFrames, into: base)
            let lvl = Self.normalizedSpeechLevel(samples: base, frames: outFrames)
            let bytes = Data(bytes: base, count: outFrames * MemoryLayout<Int16>.size)
            return (bytes, lvl)
        }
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

