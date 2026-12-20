import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { seekableStream } from '../src/index.js';

// Serve an extensionless URL with no duration or format hint.
async function serve(t, data) {
    const ranges = [];
    const server = createServer((req, res) => {
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', 'application/octet-stream');
        if (req.method === 'HEAD') {
            res.setHeader('Content-Length', data.length);
            return res.end();
        }
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
        const start = Number(from);
        const end = Math.min(Number(to), data.length - 1);
        ranges.push([start, end]);
        if (start > end) return res.writeHead(416).end();
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${data.length}`,
            'Content-Length': end - start + 1
        });
        res.end(data.subarray(start, end + 1));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return { url: `http://127.0.0.1:${server.address().port}/audio`, ranges };
}

function cbr() {
    const audio = Buffer.alloc(185 * 16000);
    // MPEG-1 Layer III, 128 kbps, 48 kHz, 384 bytes per frame.
    for (let at = 0; at + 4 <= audio.length; at += 384) {
        audio.writeUInt32BE(0xfffb9400, at);
    }
    return audio;
}

test('141s in a 185s CBR MP3 stays within the file without an extra request', async t => {
    const data = cbr();
    const { url, ranges } = await serve(t, data);
    const { stream, meta } = await seekableStream(url, 141000, 142000);
    assert.equal(meta.durationMs, 185000);
    assert.deepEqual(meta.resolvedRange, { start: 2256000, end: 2272000 });
    assert.deepEqual(await buffer(stream), data.subarray(2256000, 2272001));
    assert.equal(ranges.length, 2);
});

test('skip large ID3v2 artwork for offsets but preserve it at time zero', async t => {
    const tag = Buffer.alloc(32778);
    tag.write('ID3');
    tag[3] = 4;
    tag[7] = 2;
    const data = Buffer.concat([tag, cbr()]);
    const { url, ranges } = await serve(t, data);
    const { stream, meta } = await seekableStream(url, 10000, 11000);
    assert.equal(meta.durationMs, 185000);
    assert.equal(meta.resolvedRange.start, tag.length + 160000);
    assert.deepEqual(ranges[1], [tag.length, tag.length + 2047]);
    await buffer(stream);
    const zero = await seekableStream(url, 0, 100);
    assert.equal(zero.meta.resolvedRange.start, 0);
    assert.equal((await buffer(zero.stream)).toString('ascii', 0, 3), 'ID3');
});

test('Xing frame count and interpolated table override the first frame bitrate', async t => {
    const data = Buffer.alloc(256000);
    data.writeUInt32BE(0xfffb9400);
    data.write('Xing', 36);
    data.writeUInt32BE(7, 40);
    data.writeUInt32BE(1000, 44);
    data.writeUInt32BE(data.length, 48);
    for (let i = 0; i < 100; i++) data[52 + i] = i * 2;
    const { url } = await serve(t, data);
    const { stream, meta } = await seekableStream(url, 12120, 18000);
    assert.equal(meta.durationMs, 24000);
    assert.equal(meta.durationSource, 'container');
    assert.deepEqual(meta.resolvedRange, { start: 101000, end: 150000 });
    assert.equal((await buffer(stream)).length, 49001);
});

test('reserved MPEG bitrate keeps the existing fallback', async t => {
    const data = Buffer.alloc(240000);
    data.writeUInt32BE(0xfffbf400);
    const { url } = await serve(t, data);
    const { stream, meta } = await seekableStream(url, 1000);
    assert.equal(meta.durationMs, 10000);
    assert.equal(meta.resolvedRange.start, 24000);
    await buffer(stream);
});

test('MPEG-2 Layer III uses its own bitrate table and accounts for padding', async t => {
    const data = Buffer.alloc(80000);
    // 64 kbps at 24 kHz, 192 bytes plus one padding byte.
    data.writeUInt32BE(0xfff38600, 0);
    data.writeUInt32BE(0xfff38600, 193);
    const { url } = await serve(t, data);
    const { stream, meta } = await seekableStream(url, 5000);
    assert.equal(meta.durationMs, 10000);
    assert.equal(meta.resolvedRange.start, 40000);
    await buffer(stream);
});
