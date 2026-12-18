// Some hosts reject both blob: and data: on media elements. Decode the same
// bounded local Blob on demand, without a server, external URLs or autoplay.
import { AudioBufferSink, BlobSource, CanvasSink, Input, FLAC, MP3, MP4, OGG, WAVE, WEBM } from 'mediabunny';

function clock(seconds) {
    return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

export async function playLocalMedia(content, blob, kind, signal, failed) {
    const input = new Input({ source: new BlobSource(blob), formats: [MP4, WEBM, WAVE, MP3, OGG, FLAC] });
    const canvas = document.createElement('canvas');
    const controls = document.createElement('div');
    controls.className = 'media-controls';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'secondary dv-button dv-stack';
    toggle.textContent = '播放';
    const seek = document.createElement('input');
    seek.type = 'range';
    seek.step = '0.01';
    seek.setAttribute('aria-label', '播放进度');
    const time = document.createElement('span');
    controls.append(toggle, seek, time);
    let context;
    let run;
    let first;
    let firstPicture;
    let duration;
    let picture;
    let sound;
    let revision = 0;
    const sources = new Set();

    function pause() {
        revision++;
        if (run) cancelAnimationFrame(run.frame);
        run = undefined;
        for (const node of sources) node.stop();
        sources.clear();
        toggle.textContent = '播放';
    }

    function dispose() {
        signal.removeEventListener('abort', dispose);
        pause();
        context?.close().catch(() => {});
        input.dispose();
    }
    function stopWithError() {
        if (signal.aborted) return;
        dispose();
        failed();
    }
    signal.addEventListener('abort', dispose, { once: true });

    function showPosition(position) {
        seek.valueAsNumber = position;
        time.textContent = clock(position) + ' / ' + clock(duration);
    }

    function draw(frame) {
        if (frame) canvas.getContext('2d').drawImage(frame.canvas, 0, 0);
    }

    async function still() {
        if (!picture) return;
        const current = ++revision;
        // The soundtrack may start before the first visible frame.
        const frame = await picture.getCanvas(Math.max(firstPicture, first + seek.valueAsNumber));
        if (current === revision) draw(frame);
    }

    function now() {
        return context ? context.currentTime : performance.now() / 1000;
    }

    // Keep only one pending frame and a short audio queue. Both tracks use
    // the audio clock, so pausing or seeking drops all scheduled sound.
    async function stream(playback, frames, audio) {
        try {
            for await (const frame of frames) {
                if (playback !== run) break;
                const due = frame.timestamp - (audio ? 0.25 : 0);
                while (due > playback.position()) {
                    const delay = Math.min(250, (due - playback.position()) * 1000);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    if (playback !== run) return;
                }
                if (!audio) {
                    draw(frame);
                    continue;
                }
                const offset = Math.max(0, playback.position() - frame.timestamp);
                if (offset >= frame.duration) continue;
                const source = context.createBufferSource();
                source.buffer = frame.buffer;
                source.connect(context.destination);
                sources.add(source);
                source.onended = () => sources.delete(source);
                source.start(playback.origin + frame.timestamp, offset);
            }
        } catch {
            if (playback === run) stopWithError();
        }
    }

    async function play() {
        if (run) return pause();
        const current = ++revision;
        if (sound) {
            context ??= new AudioContext();
            await context.resume();
            if (current !== revision) return;
        }
        if (seek.valueAsNumber >= duration - 0.01) showPosition(0);
        const start = first + seek.valueAsNumber;
        const origin = now() - start;
        const playback = { origin, position: () => now() - origin };
        run = playback;
        toggle.textContent = '暂停';
        if (sound) void stream(playback, sound.buffers(start), true);
        if (picture) void stream(playback, picture.canvases(start), false);
        function update() {
            if (playback !== run) return;
            const position = playback.position() - first;
            showPosition(Math.min(position, duration));
            if (position >= duration) pause();
            else playback.frame = requestAnimationFrame(update);
        }
        update();
    }

    try {
        const video = kind === 'video' && await input.getPrimaryVideoTrack();
        const audio = await input.getPrimaryAudioTrack();
        if (kind === 'video' ? !video : !audio) throw new Error('Missing media track');
        if (video) {
            if (!await video.canDecode()) throw new Error('Unsupported video');
            firstPicture = await video.getFirstTimestamp();
            const width = await video.getDisplayWidth();
            const height = await video.getDisplayHeight();
            const scale = Math.min(1, 1280 / Math.max(width, height));
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            picture = new CanvasSink(video, { width: canvas.width, height: canvas.height, fit: 'contain', poolSize: 2 });
        }
        if (audio) {
            if (!await audio.canDecode()) throw new Error('Unsupported audio');
            sound = new AudioBufferSink(audio);
        }
        // Fragmented MP4 can start after zero even with no leading silence.
        const tracks = [video, audio].filter(Boolean);
        first = await input.getFirstTimestamp(tracks);
        duration = await input.computeDuration(tracks) - first;
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid duration');
        seek.max = String(duration);
        showPosition(0);
        await still();
        signal.throwIfAborted();
        toggle.onclick = () => play().catch(stopWithError);
        seek.oninput = function scrub() {
            pause();
            showPosition(seek.valueAsNumber);
        };
        seek.onchange = () => still().catch(stopWithError);
        content.replaceChildren(...(picture ? [canvas, controls] : [controls]));
    } catch {
        stopWithError();
    }
}
