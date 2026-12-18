import { execFileSync } from 'node:child_process';

// Synthetic, playable fixtures with no microphone, camera or user files.
// A complete RIFF header makes duration and seeking work from a data URL.
export function sampleAudio() {
    const rate = 16000;
    const frames = rate * 3;
    const wave = Buffer.alloc(44 + frames * 2);
    wave.write('RIFF');
    wave.writeUInt32LE(wave.length - 8, 4);
    wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(rate, 24);
    wave.writeUInt32LE(rate * 2, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write('data', 36);
    wave.writeUInt32LE(frames * 2, 40);
    for (let frame = 0; frame < frames; frame++) {
        const t = (frame % rate) / rate;
        if (t >= 0.2 && t < 0.6) wave.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 660 * t)), 44 + 2 * frame);
    }
    return wave;
}

export function sampleVideo(format) {
    const webm = format === 'webm';
    const codec = webm ? ['-c:v', 'libvpx', '-c:a', 'libopus'] : ['-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov'];
    return execFileSync(process.env.DOCK_FFMPEG || 'ffmpeg', [
        '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=10:d=2',
        '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=10:d=2',
        ...(webm ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4'] : []),
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', ...codec, '-f', format, 'pipe:1'
    ], { windowsHide: true });
}
