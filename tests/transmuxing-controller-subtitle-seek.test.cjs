const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

function controller() {
    const load = loadSource({ self: {} });
    const TransmuxingController = load('core/transmuxing-controller.js').default;
    const instance = new TransmuxingController({
        url: 'https://example.test/stream.ts',
        duration: 60000
    }, {});

    instance._remuxer = {
        getTimestampBase: () => 0,
        seek() {},
        insertDiscontinuity() {}
    };

    return instance;
}

test('drops subtitle packets parsed by an IO generation superseded by a seek', () => {
    for (const [event, handler, packet] of [
        ['timed_id3_metadata_arrived', '_onTimedID3Metadata', { pts: 1000, data: new Uint8Array([1]) }],
        ['pgs_subtitle_arrived', '_onPGSSubtitle', { pts: 1000, data: new Uint8Array([2]) }],
        ['pes_private_data_arrived', '_onPESPrivateData', { pts: 1000, data: new Uint8Array([3]) }]
    ]) {
        const ctl = controller();
        const events = [];
        ctl.on(event, data => events.push(data));

        ctl._currentIOGeneration = 2;

        ctl._activeIOGeneration = 1;
        ctl[handler](Object.assign({}, packet));
        ctl._activeIOGeneration = 0;
        assert.deepEqual(events, [], event);

        const newPacket = Object.assign({}, packet, { pts: 20000 });
        ctl[handler](newPacket);
        assert.equal(events.length, 1, event);
        assert.equal(events[0].pts, 20000, event);
    }
});

test('drops PES private subtitles that only carry a nearest presentation timestamp', () => {
    const ctl = controller();
    const events = [];
    ctl.on('pes_private_data_arrived', data => events.push(data));

    ctl._currentIOGeneration = 2;

    ctl._activeIOGeneration = 1;
    ctl._onPESPrivateData({ nearest_pts: 1000, data: new Uint8Array([4]) });
    ctl._activeIOGeneration = 0;
    assert.deepEqual(events, []);

    const newPacket = { nearest_pts: 20000, data: new Uint8Array([5]) };
    ctl._onPESPrivateData(newPacket);
    assert.deepEqual(events, [newPacket]);
});

test('does not deliver stale data through a replaced demuxer callback after seeking', () => {
    const ctl = controller();
    const ioctl = {};
    const parseCalls = [];
    const demuxer = {
        bindDataSource(loader) {
            loader.onDataArrival = (data, byteStart) => {
                parseCalls.push([data, byteStart]);
                return data.byteLength;
            };
        }
    };
    ctl._demuxer = demuxer;

    ctl._currentIOGeneration = 1;
    ctl._bindDemuxerDataSource(ioctl, 1);
    const oldCallback = ioctl.onDataArrival;

    ctl._currentIOGeneration = 2;
    ctl._bindDemuxerDataSource(ioctl, 2);

    const oldChunk = new Uint8Array([1, 2]).buffer;
    const newChunk = new Uint8Array([3, 4]).buffer;

    assert.equal(oldCallback(oldChunk, 100), 0);
    assert.equal(ctl._activeIOGeneration, 0);
    assert.equal(ioctl.onDataArrival(newChunk, 200), 2);
    assert.equal(ctl._activeIOGeneration, 0);
    assert.deepEqual(parseCalls, [[newChunk, 200]]);
});

test('clears demuxer packet queues when starting a seek generation', () => {
    const ctl = controller();
    let resetCount = 0;
    ctl._demuxer = {
        resetParseState() {
            resetCount++;
        },
        bindDataSource() {}
    };

    ctl._resetDemuxerParseState();

    assert.equal(resetCount, 1);
});

test('TSDemuxer resetParseState drops partial PES and section packets', () => {
    const load = loadSource({ self: {} });
    const TSDemuxer = load('demux/ts-demuxer.ts').default;
    const demuxer = new TSDemuxer({ ts_packet_size: 188, sync_offset: 0 }, {});
    const staleQueue = { stale: true };
    demuxer.pes_slice_queues_[256] = staleQueue;
    demuxer.section_slice_queues_[0] = staleQueue;

    demuxer.resetParseState();

    assert.deepEqual(Object.keys(demuxer.pes_slice_queues_), []);
    assert.deepEqual(Object.keys(demuxer.section_slice_queues_), []);
});

test('keeps non-subtitle metadata behavior unchanged when a seek supersedes an IO generation', () => {
    const ctl = controller();
    const events = [];
    ctl.on('synchronous_klv_metadata_arrived', data => events.push(data));

    ctl._currentIOGeneration = 2;
    const metadata = { pts: 1000, data: new Uint8Array([9]) };
    ctl._onSynchronousKLVMetadata(metadata);

    assert.deepEqual(events, [metadata]);
});
