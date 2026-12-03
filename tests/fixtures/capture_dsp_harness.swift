import Foundation

// Deterministic checks for the capture-dsp region of audio_daemon.swift.
// Prints one `name value` line per measurement; tests/test_capture_dsp.py
// asserts the thresholds.

/// Shifts every random seed, to look at how results spread (default 0).
let seedShift = UInt64(ProcessInfo.processInfo.environment["CAPTURE_DSP_SEED"] ?? "") ?? 0

struct Random {
    var state: UInt64
    init(_ seed: UInt64) { state = (seed &+ seedShift &* 1000) &* 0x9E3779B97F4A7C15 | 1 }
    mutating func next() -> Double {
        state ^= state << 13; state ^= state >> 7; state ^= state << 17
        return Double(state >> 11) / Double(1 << 53)
    }
    mutating func signed() -> Float { Float(next() * 2 - 1) }
}

/// Speech-like test signal: pitched pulses with a moving pitch and breath
/// noise through gliding resonances, in syllables with pauses. Peak about 0.3.
func speech(seed: UInt64, seconds: Double, rate: Double, pauses: Bool = true) -> [Float] {
    var random = Random(seed)
    let count = Int(seconds * rate)
    var out = [Float](repeating: 0, count: count)
    var index = 0
    var phase = 0.0
    var states = [(Double, Double)](repeating: (0, 0), count: 4)
    var formants = [500.0, 1500.0, 2500.0, 3600.0]
    var pitch = 140.0
    while index < count {
        let voiced = random.next() < 0.75
        let length = Int((0.08 + 0.22 * random.next()) * rate)
        let gap = Int((pauses && random.next() < 0.2 ? 0.5 + random.next() : 0.02 + 0.08 * random.next()) * rate)
        let pitchTo = max(85, min(260, pitch * (0.8 + 0.45 * random.next())))
        let targets = [280 + 520 * random.next(), 900 + 1500 * random.next(), 2300 + 900 * random.next(), 3300 + 700 * random.next()]
        let level = 0.4 + 0.6 * random.next()
        let from = formants
        let pitchFrom = pitch
        var n = 0
        while n < length && index < count {
            let progress = Double(n) / Double(length)
            let envelope = pow(sin(Double.pi * progress), 0.6)
            var excitation: Double
            if voiced {
                let now = pitchFrom + (pitchTo - pitchFrom) * progress
                phase += now * (1 + 0.02 * Double(random.signed())) / rate
                if phase >= 1 { phase -= 1 }
                let pulse = phase < 0.08 ? 1.0 : -0.087
                excitation = pulse * (1 + 0.1 * Double(random.signed())) + 0.12 * Double(random.signed())
            } else {
                excitation = 0.6 * Double(random.signed())
            }
            var sample = 0.0
            for f in 0..<4 {
                let centre = from[f] + (targets[f] - from[f]) * progress
                let r = 0.985 - 0.01 * Double(f)
                let theta = 2 * Double.pi * centre / rate
                let y = excitation * (1 - r) + 2 * r * cos(theta) * states[f].0 - r * r * states[f].1
                states[f] = (y, states[f].0)
                sample += y / Double(f + 1)
            }
            out[index] = Float(sample * envelope * level)
            n += 1; index += 1
        }
        formants = targets
        pitch = pitchTo
        index += gap
    }
    var peak: Float = 1e-9
    for v in out { peak = max(peak, abs(v)) }
    let scale = 0.3 / peak
    for i in 0..<count { out[i] *= scale }
    return out
}

/// Sparse room response: a direct path after `delay` seconds, then decaying reflections.
func roomResponse(seed: UInt64, delay: Double, gain: Float, rate: Double) -> [(Int, Float)] {
    var random = Random(seed)
    var taps: [(Int, Float)] = [(Int(delay * rate), gain)]
    for _ in 0..<48 {
        let later = 0.001 + 0.12 * random.next()
        let amplitude = gain * 0.6 * Float(exp(-later / 0.035)) * random.signed()
        taps.append((Int((delay + later) * rate), amplitude))
    }
    return taps
}

func convolve(_ signal: [Float], _ taps: [(Int, Float)]) -> [Float] {
    var out = [Float](repeating: 0, count: signal.count)
    for (offset, gain) in taps {
        var i = offset
        while i < signal.count {
            out[i] += gain * signal[i - offset]
            i += 1
        }
    }
    return out
}

func energy(_ samples: ArraySlice<Float>) -> Double {
    var sum = 0.0
    for v in samples { sum += Double(v) * Double(v) }
    return sum
}

func decibels(_ ratio: Double) -> Double { 10 * log10(max(ratio, 1e-30)) }

struct Device {
    var samples: [Float]
    var nominalRate: Double
    var actualRate: Double
    var chunk: Int
    /// Seconds between the end of a chunk and its delivery.
    var latency: Double = 0.002
    var jitter: Double = 0
    var timestamps = true
    var skipZeroChunks = false
    /// Device time ranges during which nothing is delivered.
    var outages: [(Double, Double)] = []
    var start: Double = 0
    /// Added to every device timestamp (a device that stamps something other
    /// than the first sample).
    var stampOffset: Double = 0
    /// Chunks that would arrive inside one of these ranges arrive together at
    /// its end (the delivering thread was starved).
    var starved: [(Double, Double)] = []
}

struct Result {
    var left: [Float] = []
    var right: [Float] = []
    var timeline: CaptureTimeline
}

/// Deliver both devices' chunks in arrival order, draining after each, the
/// way the daemon does. `muted` gives the meeting-mute state at a mic chunk.
func record(
    mic: Device, system: Device?, echoCancellation: Bool, gain: Float = 1,
    seed: UInt64 = 7, startTime: Double = 100, muted: ((Double) -> Bool)? = nil
) -> Result {
    struct Event { let arrival: Double; let isMic: Bool; let range: Range<Int>; let time: Double }
    var random = Random(seed)
    var events: [Event] = []
    for (isMic, device) in [(true, mic), (false, system)] {
        guard let device = device else { continue }
        var first = 0
        while first + device.chunk <= device.samples.count {
            let time = device.start + Double(first) / device.actualRate
            let end = time + Double(device.chunk) / device.actualRate
            let out = device.outages.contains { time >= $0.0 && time < $0.1 }
            if !out {
                var arrival = end + device.latency + device.jitter * random.next()
                for (from, to) in device.starved where arrival >= from && arrival < to {
                    arrival = to + Double(first) * 1e-12
                }
                events.append(Event(arrival: arrival, isMic: isMic, range: first..<(first + device.chunk), time: time))
            }
            first += device.chunk
        }
    }
    events.sort { $0.arrival < $1.arrival }
    let timeline = CaptureTimeline(
        startTime: startTime, dualSource: system != nil, echoCancellation: echoCancellation, micGain: gain)
    var result = Result(timeline: timeline)
    func collect(_ frames: [Int16]) {
        var i = 0
        while i < frames.count {
            result.left.append(Float(frames[i])); result.right.append(Float(frames[i + 1]))
            i += 2
        }
    }
    for event in events {
        let device = event.isMic ? mic : system!
        let samples = Array(device.samples[event.range])
        let host: Double? = device.timestamps ? startTime + event.time + device.stampOffset : nil
        if event.isMic {
            timeline.pushMic(
                samples, sampleRate: device.nominalRate, hostTime: host, now: startTime + event.arrival,
                muted: muted?(event.time) ?? false)
        } else {
            if device.skipZeroChunks && !samples.contains(where: { $0 != 0 }) { continue }
            timeline.pushSystem(
                samples.map { $0 * 32767 }, sampleRate: device.nominalRate, hostTime: host,
                now: startTime + event.arrival)
        }
        collect(timeline.drain())
    }
    collect(timeline.drain(final: true))
    return result
}

/// Lag (frames) at which `b` best matches `a` inside `range`, searched ±`reach`.
func bestLag(_ a: [Float], _ b: [Float], range: Range<Int>, reach: Int) -> Int {
    var best = 0
    var bestValue = -Double.infinity
    var lag = -reach
    while lag <= reach {
        var sum = 0.0
        var i = range.lowerBound
        while i < range.upperBound {
            let j = i + lag
            if j >= 0 && j < b.count && i < a.count { sum += Double(a[i]) * Double(b[j]) }
            i += 4
        }
        if sum > bestValue { bestValue = sum; best = lag }
        lag += 1
    }
    return best
}

func report(_ name: String, _ value: Double) {
    print("\(name) \(String(format: "%.4f", value))")
}

let only = CommandLine.arguments.dropFirst().first
func section(_ name: String, _ body: () -> Void) {
    if let only = only, !name.hasPrefix(only) { return }
    let started = Date()
    body()
    FileHandle.standardError.write(Data("  [\(name) \(String(format: "%.2f", Date().timeIntervalSince(started)))s]\n".utf8))
}

// ── FFT ──────────────────────────────────────────────
section("fft") {
    let size = 64
    let fft = RadixTwoFFT(size: size)
    var random = Random(3)
    var re = (0..<size).map { _ in random.signed() }
    var im = (0..<size).map { _ in random.signed() }
    let originalRe = re, originalIm = im
    var worst = 0.0
    re.withUnsafeMutableBufferPointer { r in
        im.withUnsafeMutableBufferPointer { i in
            fft.transform(r.baseAddress!, i.baseAddress!, inverse: false)
        }
    }
    for bin in 0..<size {
        var sumRe = 0.0, sumIm = 0.0
        for n in 0..<size {
            let angle = -2 * Double.pi * Double(bin * n) / Double(size)
            sumRe += Double(originalRe[n]) * cos(angle) - Double(originalIm[n]) * sin(angle)
            sumIm += Double(originalRe[n]) * sin(angle) + Double(originalIm[n]) * cos(angle)
        }
        worst = max(worst, abs(sumRe - Double(re[bin])), abs(sumIm - Double(im[bin])))
    }
    report("fft_forward_error", worst)
    re.withUnsafeMutableBufferPointer { r in
        im.withUnsafeMutableBufferPointer { i in
            fft.transform(r.baseAddress!, i.baseAddress!, inverse: true)
        }
    }
    var roundTrip = 0.0
    for n in 0..<size {
        roundTrip = max(roundTrip, abs(Double(re[n]) / Double(size) - Double(originalRe[n])))
        roundTrip = max(roundTrip, abs(Double(im[n]) / Double(size) - Double(originalIm[n])))
    }
    report("fft_round_trip_error", roundTrip)
}

// ── Resampler ────────────────────────────────────────
section("resampler") {
    for (label, rate) in [("44100", 44100.0), ("16000", 16000.0), ("96000", 96000.0)] {
        let frequency = 1000.0
        let input = (0..<Int(rate * 2)).map { Float(sin(2 * Double.pi * frequency * Double($0) / rate)) }
        let resampler = StreamResampler(inputRate: rate)
        var out: [Float] = []
        var offset = 0
        while offset < input.count {
            let end = min(input.count, offset + 1237)
            input[offset..<end].withUnsafeBufferPointer { resampler.feed($0, into: &out) }
            offset = end
        }
        report("resample_\(label)_frames_per_second", Double(out.count) / 2.0)
        // Fit the expected tone and measure what is left.
        var sumSS = 0.0, sumCC = 0.0, sumSC = 0.0, sumXS = 0.0, sumXC = 0.0, total = 0.0
        for n in 4800..<(out.count - 4800) {
            let s = sin(2 * Double.pi * frequency * Double(n) / CAPTURE_RATE)
            let c = cos(2 * Double.pi * frequency * Double(n) / CAPTURE_RATE)
            let x = Double(out[n])
            sumSS += s * s; sumCC += c * c; sumSC += s * c; sumXS += x * s; sumXC += x * c; total += x * x
        }
        let det = sumSS * sumCC - sumSC * sumSC
        let a = (sumXS * sumCC - sumXC * sumSC) / det
        let b = (sumXC * sumSS - sumXS * sumSC) / det
        let fitted = a * a * sumSS + b * b * sumCC + 2 * a * b * sumSC
        report("resample_\(label)_snr_db", decibels(fitted / max(total - fitted, 1e-30)))
        report("resample_\(label)_gain", (a * a + b * b).squareRoot())
    }
    var random = Random(11)
    let input = (0..<48000).map { _ in random.signed() }
    let resampler = StreamResampler(inputRate: 48000)
    var out: [Float] = []
    input.withUnsafeBufferPointer { resampler.feed($0, into: &out) }
    var differences = 0
    for n in 0..<out.count where out[n] != input[n] { differences += 1 }
    report("resample_48000_differences", Double(differences))
    report("resample_48000_latency_frames", Double(input.count - out.count))
}

// ── Timeline ─────────────────────────────────────────

/// Remote utterances in the system channel; the mic hears them `echoDelay` later.
func meeting(seconds: Double, micRate: Double, echoDelay: Double, utterances: [(Double, Double)]) -> (mic: [Float], system: [Float]) {
    let remote = speech(seed: 21, seconds: seconds, rate: 48000, pauses: false)
    var system = [Float](repeating: 0, count: remote.count)
    for (from, to) in utterances {
        for n in Int(from * 48000)..<min(remote.count, Int(to * 48000)) { system[n] = remote[n] }
    }
    // The echo, sampled on the mic's own clock.
    var mic = [Float](repeating: 0, count: Int(seconds * micRate))
    for n in 0..<mic.count {
        let source = (Double(n) / micRate - echoDelay) * 48000
        let base = Int(source.rounded(.down))
        if base >= 0 && base + 1 < system.count {
            let fraction = Float(source - Double(base))
            mic[n] = 0.5 * (system[base] + (system[base + 1] - system[base]) * fraction)
        }
    }
    return (mic, system)
}

let utterances: [(Double, Double)] = [(2.0, 5.0), (9.3, 12.0), (15.7, 19.0), (24.2, 27.0)]

func lagsMs(_ result: Result, utterances: [(Double, Double)]) -> [Double] {
    utterances.map { from, to in
        let range = Int((from + 0.3) * 48000)..<Int((to - 0.3) * 48000)
        return Double(bestLag(result.right, result.left, range: range, reach: 4800)) / 48.0
    }
}

/// Lag of the microphone channel behind the system channel inside a stretch
/// of the written file, in milliseconds.
func fileLagMs(_ result: Result, from: Double, to: Double) -> Double {
    Double(bestLag(result.right, result.left, range: Int(from * 48000)..<Int(to * 48000), reach: 4800)) / 48.0
}

section("timeline_silent_system") {
    // The reported bug: the process tap delivers nothing audible between
    // remote utterances. The echo must stay 20 ms behind the system channel.
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    let mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    for (label, skip) in [("kept", false), ("dropped", true)] {
        var system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
        system.skipZeroChunks = skip
        let result = record(mic: mic, system: system, echoCancellation: false)
        let lags = lagsMs(result, utterances: utterances)
        report("silent_system_\(label)_worst_lag_error_ms", lags.map { abs($0 - 20) }.max()!)
        report("silent_system_\(label)_seconds", Double(result.left.count) / 48000)
    }
}

section("timeline_mic_gap") {
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    mic.outages = [(7.0, 7.8), (13.0, 13.4)]
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("mic_gap_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
    report("mic_gap_realignments", Double(result.timeline.realignments))
}

section("timeline_drift") {
    // Ten minutes with the microphone's clock 150 ppm fast.
    let long: [(Double, Double)] = [(2.0, 6.0), (300.0, 304.0), (590.0, 596.0)]
    let actual = 48000.0 * 1.00015
    let source = meeting(seconds: 600, micRate: actual, echoDelay: 0.02, utterances: long)
    let mic = Device(samples: source.mic, nominalRate: 48000, actualRate: actual, chunk: 4800, latency: 0.004)
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("drift_worst_lag_error_ms", lagsMs(result, utterances: long).map { abs($0 - 20) }.max()!)
    report("drift_realignments", Double(result.timeline.realignments))
    report("drift_seconds", Double(result.left.count) / 48000)
}

section("timeline_rates") {
    let source = meeting(seconds: 30, micRate: 44100, echoDelay: 0.02, utterances: utterances)
    let mic = Device(samples: source.mic, nominalRate: 44100, actualRate: 44100, chunk: 4410, latency: 0.004)
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("rates_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
    report("rates_seconds", Double(result.left.count) / 48000)
}

section("timeline_wrong_rate") {
    // The system device delivers 44.1 kHz audio while 48 kHz was declared.
    let remote = speech(seed: 21, seconds: 30, rate: 44100, pauses: false)
    var system = [Float](repeating: 0, count: remote.count)
    for (from, to) in utterances {
        for n in Int(from * 44100)..<min(remote.count, Int(to * 44100)) { system[n] = remote[n] }
    }
    var micSamples = [Float](repeating: 0, count: 30 * 48000)
    for n in 0..<micSamples.count {
        let source = (Double(n) / 48000 - 0.02) * 44100
        let base = Int(source.rounded(.down))
        if base >= 0 && base + 1 < system.count {
            micSamples[n] = 0.5 * (system[base] + (system[base + 1] - system[base]) * Float(source - Double(base)))
        }
    }
    let mic = Device(samples: micSamples, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    let device = Device(samples: system, nominalRate: 48000, actualRate: 44100, chunk: 512)
    let result = record(mic: mic, system: device, echoCancellation: false)
    report("wrong_rate_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
    report("wrong_rate_corrections", Double(result.timeline.rateCorrections))
    report("wrong_rate_seconds", Double(result.left.count) / 48000)
}

section("timeline_wrong_rate_untimed") {
    // The same, and the device gives no timestamps: arrival times have to do.
    let remote = speech(seed: 21, seconds: 30, rate: 44100, pauses: false)
    var system = [Float](repeating: 0, count: remote.count)
    for (from, to) in utterances {
        for n in Int(from * 44100)..<min(remote.count, Int(to * 44100)) { system[n] = remote[n] }
    }
    var micSamples = [Float](repeating: 0, count: 30 * 48000)
    for n in 0..<micSamples.count {
        let source = (Double(n) / 48000 - 0.02) * 44100
        let base = Int(source.rounded(.down))
        if base >= 0 && base + 1 < system.count {
            micSamples[n] = 0.5 * (system[base] + (system[base + 1] - system[base]) * Float(source - Double(base)))
        }
    }
    let mic = Device(samples: micSamples, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    var device = Device(samples: system, nominalRate: 48000, actualRate: 44100, chunk: 512, latency: 0.002, jitter: 0.003)
    device.timestamps = false
    let result = record(mic: mic, system: device, echoCancellation: false)
    // The first utterance falls inside the four seconds the check needs.
    let later = Array(utterances.dropFirst())
    report("wrong_rate_untimed_worst_lag_error_ms", lagsMs(result, utterances: later).map { abs($0 - 20) }.max()!)
    report("wrong_rate_untimed_corrections", Double(result.timeline.rateCorrections))
}

section("timeline_stale_stamps") {
    // A microphone whose timestamps are always a second and a half old.
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    mic.stampOffset = -1.5
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("stale_stamps_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
    report("stale_stamps_left_energy", energy(result.left[144000..<1200000]) > 0 ? 1 : 0)
}

section("timeline_starved") {
    // The microphone's delivery thread is starved for 1.6 s during the second
    // utterance and then hands over its backlog at once.
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    mic.starved = [(9.8, 11.4)]
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    let after = [utterances[2], utterances[3]]
    report("starved_later_worst_lag_error_ms", lagsMs(result, utterances: after).map { abs($0 - 20) }.max()!)
    report("starved_first_lag_error_ms", abs(lagsMs(result, utterances: [utterances[0]])[0] - 20))
    report("starved_seconds", Double(result.left.count) / 48000)
}

section("timeline_all_halted") {
    // Capture as a whole delivers nothing for seven seconds. That stretch is
    // not written out as silence, and the channels stay in step after it.
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    var system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    mic.outages = [(13.0, 20.0)]
    system.outages = [(13.0, 20.0)]
    let result = record(mic: mic, system: system, echoCancellation: false)
    let skipped = result.timeline.skipped
    report("all_halted_skipped_seconds", skipped)
    report("all_halted_seconds", Double(result.left.count) / 48000)
    report("all_halted_before_lag_error_ms", abs(lagsMs(result, utterances: [utterances[1]])[0] - 20))
    report("all_halted_after_lag_error_ms", abs(fileLagMs(result, from: 24.6 - skipped, to: 26.6 - skipped) - 20))
}

section("timeline_stall") {
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    let mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    var system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    system.outages = [(5.5, 9.0), (20.0, 23.0)]
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("stall_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
    report("stall_seconds", Double(result.left.count) / 48000)

    // A system source that never delivers still leaves a full microphone track.
    var dead = system
    dead.outages = [(0, 1000)]
    let alone = record(mic: mic, system: dead, echoCancellation: false)
    report("dead_system_seconds", Double(alone.left.count) / 48000)
    report("dead_system_right_energy", energy(alone.right[...]))
    report("dead_system_left_matches", energy(alone.left[96000..<240000]) > 0 ? 1 : 0)
}

section("timeline_late_stamp") {
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    mic.stampOffset = 0.1
    let system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("late_stamp_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
}

section("timeline_arrival") {
    // No device timestamps: arrival time stands in, with delivery jitter.
    let source = meeting(seconds: 30, micRate: 48000, echoDelay: 0.02, utterances: utterances)
    var mic = Device(samples: source.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004, jitter: 0.006)
    mic.timestamps = false
    var system = Device(samples: source.system, nominalRate: 48000, actualRate: 48000, chunk: 512, latency: 0.002, jitter: 0.004)
    system.timestamps = false
    let result = record(mic: mic, system: system, echoCancellation: false)
    report("arrival_worst_lag_error_ms", lagsMs(result, utterances: utterances).map { abs($0 - 20) }.max()!)
}

section("timeline_exact") {
    // Equal rates and clocks: samples pass through untouched.
    var random = Random(5)
    let micSamples = (0..<240000).map { _ in random.signed() * 0.9 }
    let systemSamples = (0..<240000).map { _ in Float(Int16(random.signed() * 20000)) / 32767 }
    let mic = Device(samples: micSamples, nominalRate: 48000, actualRate: 48000, chunk: 4800)
    let system = Device(samples: systemSamples, nominalRate: 48000, actualRate: 48000, chunk: 512)
    let result = record(mic: mic, system: system, echoCancellation: false, gain: 2.4)
    var micDifferences = 0, systemDifferences = 0
    let frames = min(result.left.count, 200000)
    for n in 0..<frames {
        let expected = Float(Int16(max(-32767, min(32767, micSamples[n] * 32767 * 2.4))))
        if result.left[n] != expected { micDifferences += 1 }
        if result.right[n] != Float(Int16(systemSamples[n] * 32767)) { systemDifferences += 1 }
    }
    report("exact_frames", Double(frames))
    report("exact_mic_differences", Double(micDifferences))
    report("exact_system_differences", Double(systemDifferences))

    let alone = record(mic: mic, system: nil, echoCancellation: false, gain: 1)
    report("mic_only_seconds", Double(alone.left.count) / 48000)
    report("mic_only_right_energy", energy(alone.right[...]))
    // The very last sample is in the file too.
    var tailDifferences = 0
    for n in 239900..<240000 where alone.left[n] != Float(Int16(micSamples[n] * 32767)) { tailDifferences += 1 }
    report("mic_only_tail_differences", Double(tailDifferences))

    // Muted between 1 s and 2 s of microphone time.
    let muted = record(mic: mic, system: system, echoCancellation: false, gain: 1) { $0 >= 1.0 && $0 < 2.0 }
    report("muted_energy", energy(muted.left[52800..<91200]))
    report("unmuted_before_energy", energy(muted.left[9600..<43200]) > 0 ? 1 : 0)
    report("unmuted_after_energy", energy(muted.left[100800..<144000]) > 0 ? 1 : 0)
    let mutedCancelled = record(mic: mic, system: system, echoCancellation: true, gain: 1) { $0 >= 1.0 && $0 < 2.0 }
    report("muted_cancelled_energy", energy(mutedCancelled.left[(52800 + 768)..<(91200 + 768)]))
}

// ── Echo cancellation ────────────────────────────────

func echoScene(seconds: Double, nearLevel: Float, echoGain: Float, nearFrom: Double = 0, changeAt: Double? = nil) -> (mic: [Float], system: [Float], near: [Float], echo: [Float]) {
    let far = speech(seed: 31, seconds: seconds, rate: 48000)
    var echo = convolve(far, roomResponse(seed: 4, delay: 0.022, gain: echoGain, rate: 48000))
    if let changeAt = changeAt {
        // The volume is turned down 12 dB and the laptop moves.
        let moved = convolve(far, roomResponse(seed: 9, delay: 0.027, gain: echoGain * 0.25, rate: 48000))
        for n in Int(changeAt * 48000)..<echo.count { echo[n] = moved[n] }
    }
    var near = speech(seed: 77, seconds: seconds, rate: 48000)
    for n in 0..<near.count { near[n] = Double(n) / 48000 < nearFrom ? 0 : near[n] * nearLevel }
    var random = Random(13)
    var mic = [Float](repeating: 0, count: far.count)
    for n in 0..<mic.count { mic[n] = echo[n] + near[n] + 0.0003 * random.signed() }
    return (mic, far, near, echo)
}

func cancel(_ scene: (mic: [Float], system: [Float], near: [Float], echo: [Float]), on: Bool = true) -> Result {
    let mic = Device(samples: scene.mic, nominalRate: 48000, actualRate: 48000, chunk: 4800, latency: 0.004)
    let system = Device(samples: scene.system, nominalRate: 48000, actualRate: 48000, chunk: 512)
    return record(mic: mic, system: system, echoCancellation: on)
}

let lead = CaptureTimeline.echoLeadFrames

section("echo_far_only") {
    let scene = echoScene(seconds: 30, nearLevel: 0, echoGain: 0.3)
    let started = Date()
    let result = cancel(scene)
    let elapsed = Date().timeIntervalSince(started)
    report("echo_realtime_share", elapsed / 30)
    for (label, from, to) in [("3s", 3.0, 6.0), ("10s", 10.0, 20.0), ("20s", 20.0, 29.0)] {
        let range = Int(from * 48000)..<Int(to * 48000)
        let before = energy(scene.mic[range]) * 32767 * 32767
        let after = energy(result.left[(range.lowerBound + lead)..<(range.upperBound + lead)])
        report("echo_reduction_\(label)_db", decibels(before / after))
    }
    report("echo_overloaded", result.timeline.echoCancellerOverloaded ? 1 : 0)
    report("echo_right_lag_frames", Double(bestLag(scene.system.map { $0 * 32767 }, result.right, range: 240000..<1200000, reach: 1000)))
}

section("echo_double_talk") {
    // Both sides talk from 12 s on; before that only the remote side.
    let scene = echoScene(seconds: 40, nearLevel: 1, echoGain: 0.3, nearFrom: 12)
    let result = cancel(scene)
    let range = Int(14.0 * 48000)..<Int(39.0 * 48000)
    var nearEnergy = 0.0, residual = 0.0, echoEnergy = 0.0
    for n in range {
        let near = Double(scene.near[n]) * 32767
        let out = Double(result.left[n + lead])
        nearEnergy += near * near
        // Everything in the output that is not the attendee's own voice.
        residual += (out - near) * (out - near)
        echoEnergy += Double(scene.echo[n]) * 32767 * Double(scene.echo[n]) * 32767
    }
    report("double_talk_echo_reduction_db", decibels(echoEnergy / residual))
    report("double_talk_voice_to_residual_db", decibels(nearEnergy / residual))
}

section("echo_headphones") {
    // No echo path at all: the microphone must come through untouched.
    var scene = echoScene(seconds: 20, nearLevel: 1, echoGain: 0)
    scene.mic = scene.near
    let result = cancel(scene)
    var worst: Float = 0
    for n in 0..<(scene.mic.count - 48000) {
        let expected = Float(Int16(max(-32767, min(32767, scene.mic[n] * 32767))))
        worst = max(worst, abs(result.left[n + lead] - expected))
    }
    report("headphones_worst_difference", Double(worst))
    report("headphones_adoptions", Double(result.timeline.echoAdoptions))

    // Five minutes of two unrelated voices and no echo path.
    let far = speech(seed: 101, seconds: 300, rate: 48000)
    let near = speech(seed: 202, seconds: 300, rate: 48000)
    let long = cancel((mic: near, system: far, near: near, echo: []))
    var longWorst: Float = 0
    for n in 0..<(near.count - 48000) {
        let expected = Float(Int16(max(-32767, min(32767, near[n] * 32767))))
        longWorst = max(longWorst, abs(long.left[n + lead] - expected))
    }
    report("unrelated_voices_worst_difference", Double(longWorst))
    report("unrelated_voices_adoptions", Double(long.timeline.echoAdoptions))
}

section("echo_conversation") {
    // Turn taking with some overlap, the way a meeting goes.
    let seconds = 90.0
    let far = speech(seed: 31, seconds: seconds, rate: 48000, pauses: false)
    var near = speech(seed: 77, seconds: seconds, rate: 48000, pauses: false)
    var system = far
    // Remote talks 0–8, attendee 7–14, remote 13–22, both 22–26, attendee 26–30, ... repeating every 30 s.
    func remoteOn(_ t: Double) -> Bool { let u = t.truncatingRemainder(dividingBy: 30); return u < 8 || (u >= 13 && u < 26) }
    func attendeeOn(_ t: Double) -> Bool { let u = t.truncatingRemainder(dividingBy: 30); return (u >= 7 && u < 14) || u >= 22 }
    for n in 0..<far.count {
        let t = Double(n) / 48000
        if !remoteOn(t) { system[n] = 0 }
        if !attendeeOn(t) { near[n] = 0 }
    }
    let echo = convolve(system, roomResponse(seed: 4, delay: 0.022, gain: 0.3, rate: 48000))
    var random = Random(13)
    var mic = [Float](repeating: 0, count: far.count)
    for n in 0..<mic.count { mic[n] = echo[n] + near[n] + 0.0003 * random.signed() }
    let result = cancel((mic: mic, system: system, near: near, echo: echo))
    var remoteOnlyEcho = 0.0, remoteOnlyResidual = 0.0, overlapEcho = 0.0, overlapResidual = 0.0, voice = 0.0, voiceResidual = 0.0
    for n in Int(30.0 * 48000)..<Int(89.0 * 48000) {
        let t = Double(n) / 48000
        let nearNow = Double(near[n]) * 32767
        let echoNow = Double(echo[n]) * 32767
        let extra = Double(result.left[n + lead]) - nearNow
        if remoteOn(t) && !attendeeOn(t) { remoteOnlyEcho += echoNow * echoNow; remoteOnlyResidual += extra * extra }
        if remoteOn(t) && attendeeOn(t) { overlapEcho += echoNow * echoNow; overlapResidual += extra * extra }
        if attendeeOn(t) { voice += nearNow * nearNow; voiceResidual += extra * extra }
    }
    report("conversation_remote_only_reduction_db", decibels(remoteOnlyEcho / remoteOnlyResidual))
    report("conversation_overlap_reduction_db", decibels(overlapEcho / overlapResidual))
    report("conversation_voice_to_residual_db", decibels(voice / voiceResidual))
    report("conversation_adoptions", Double(result.timeline.echoAdoptions))
}

section("echo_path_change") {
    let scene = echoScene(seconds: 40, nearLevel: 0, echoGain: 0.3, changeAt: 20)
    let result = cancel(scene)
    var worstGain = -Double.infinity
    var block = Int(20.0 * 48000)
    while block + 9600 < Int(39.0 * 48000) {
        let before = energy(scene.mic[block..<(block + 9600)]) * 32767 * 32767
        let after = energy(result.left[(block + lead)..<(block + 9600 + lead)])
        if before > 1e7 { worstGain = max(worstGain, decibels(after / before)) }
        block += 9600
    }
    report("path_change_worst_added_db", worstGain)
    let range = Int(30.0 * 48000)..<Int(39.0 * 48000)
    report("path_change_recovered_reduction_db", decibels(
        energy(scene.mic[range]) * 32767 * 32767 / energy(result.left[(range.lowerBound + lead)..<(range.upperBound + lead)])))
}

section("echo_quiet_echo") {
    // Speakers low: the echo is 30 dB below the attendee's voice.
    let scene = echoScene(seconds: 40, nearLevel: 1, echoGain: 0.01, nearFrom: 0)
    let result = cancel(scene)
    let range = Int(20.0 * 48000)..<Int(39.0 * 48000)
    var nearEnergy = 0.0, residual = 0.0, echoEnergy = 0.0
    for n in range {
        let near = Double(scene.near[n]) * 32767
        let out = Double(result.left[n + lead])
        nearEnergy += near * near
        residual += (out - near) * (out - near)
        echoEnergy += Double(scene.echo[n]) * 32767 * Double(scene.echo[n]) * 32767
    }
    report("quiet_echo_reduction_db", decibels(echoEnergy / residual))
    report("quiet_echo_voice_to_residual_db", decibels(nearEnergy / residual))
}
