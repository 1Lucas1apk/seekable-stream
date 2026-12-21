// ID3v2 stores the payload length as four 7-bit integers, excluding the
// header and the optional v2.4 footer. Never scan embedded artwork for sync.
export function mp3AudioStart(probe) {
    if (probe.toString('latin1', 0, 3) !== 'ID3') return 0;
    if (probe.length < 10) return null;
    let size = 0;
    for (const byte of probe.subarray(6, 10)) {
        if (byte > 127) return null;
        size = size * 128 + byte;
    }
    const footer = probe[3] === 4 && (probe[5] & 16) ? 10 : 0;
    return 10 + size + footer;
}

const mpeg1Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function frameHeader(data, at) {
    if (at + 4 > data.length || data[at] !== 0xff || (data[at + 1] & 0xe6) !== 0xe2) return null;
    const version = (data[at + 1] >> 3) & 3;
    if (version === 1) return null;
    const mpeg1 = version === 3;
    const kbps = (mpeg1 ? mpeg1Rates : mpeg2Rates)[data[at + 2] >> 4];
    const baseRate = [44100, 48000, 32000][(data[at + 2] >> 2) & 3];
    const rate = baseRate / (mpeg1 ? 1 : version === 2 ? 2 : 4);
    if (!kbps || !rate) return null;
    const samples = mpeg1 ? 1152 : 576;
    const padding = (data[at + 2] >> 1) & 1;
    const size = Math.floor(samples * kbps * 1000 / (8 * rate)) + padding;
    const mono = (data[at + 3] >> 6) === 3;
    const sideInfo = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    return { kbps, rate, samples, size, xing: 4 + sideInfo };
}

export function mp3SeekInfo(data, audioBytes) {
    const frame = frameHeader(data, 0);
    if (!frame || frame.size > audioBytes) return null;
    const first = data.subarray(0, frame.size);
    const marker = first.toString('latin1', frame.xing, frame.xing + 4);
    if (marker === 'Xing' || marker === 'Info') {
        let cursor = frame.xing + 4;
        if (cursor + 8 > first.length) return null;
        const flags = first.readUInt32BE(cursor);
        const frames = first.readUInt32BE(cursor + 4);
        // Even the smallest supported Layer III frame occupies 24 bytes.
        if (!(flags & 1) || !frames || frames * 24 > audioBytes) return null;
        cursor += 8;
        const durationMs = frames * frame.samples * 1000 / frame.rate;
        if (flags & 2) {
            if (cursor + 4 > first.length) return null;
            const bytes = first.readUInt32BE(cursor);
            if (bytes >= frame.size && bytes <= audioBytes) audioBytes = bytes;
            cursor += 4;
        }
        let toc;
        if (marker === 'Xing' && (flags & 4) && cursor + 100 <= first.length) {
            const entries = first.subarray(cursor, cursor + 100);
            if (entries[99] && entries.every((v, i) => !i || v >= entries[i - 1])) toc = entries;
        }
        return { durationMs, audioBytes, toc, source: 'container' };
    }

    // Confirm a second Layer III frame before trusting a bare sync word.
    const next = frameHeader(data, frame.size);
    if (!next || next.rate !== frame.rate || next.kbps !== frame.kbps) return null;
    return { durationMs: audioBytes * 8 / frame.kbps, audioBytes, source: 'estimated' };
}

export function mp3Offset(info, ms) {
    const fraction = Math.min(1, ms / info.durationMs);
    if (!info.toc || fraction === 1) return Math.floor(fraction * info.audioBytes);
    // Xing entries give the byte position in 256ths at each whole percent.
    const percent = fraction * 100;
    const index = Math.floor(percent);
    const a = info.toc[index];
    const b = info.toc[index + 1] ?? 256;
    return Math.floor(info.audioBytes * (a + (b - a) * (percent - index)) / 256);
}
