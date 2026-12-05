const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

function createMediaElement(options = {}) {
    const listeners = new Map();
    const ranges = options.ranges ?? [{ start: 0, end: 10 }];

    const media = {
        currentTime: options.currentTime ?? 0,
        readyState: options.readyState ?? 0,
        paused: options.paused ?? true,
        buffered: {
            length: ranges.length,
            start(index) {
                return ranges[index].start;
            },
            end(index) {
                return ranges[index].end;
            }
        },
        addEventListener(type, listener) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        dispatch(type, event = {}) {
            for (const listener of Array.from(listeners.get(type) ?? [])) {
                listener(event);
            }
        },
        listenerCount(type) {
            return listeners.get(type)?.size ?? 0;
        }
    };

    return media;
}

function createFakeTimers() {
    const timers = new Map();
    let nextId = 1;

    return {
        timers,
        setTimeout(callback) {
            const id = nextId++;
            timers.set(id, callback);
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        runPending() {
            const pending = Array.from(timers.values());
            timers.clear();
            for (const callback of pending) {
                callback();
            }
        },
        pendingCount() {
            return timers.size;
        }
    };
}

function loadJumper(globals = {}) {
    return loadSource(globals)('player/startup-stall-jumper.ts').default;
}

test('one startup stall commits only one automatic live-edge seek', () => {
    const StartupStallJumper = loadJumper();
    const media = createMediaElement({
        currentTime: 0,
        readyState: 0,
        ranges: [{ start: 100, end: 110 }]
    });
    const seeks = [];
    const jumper = new StartupStallJumper(media, target => seeks.push(target));

    media.dispatch('stalled');
    media.dispatch('stalled');
    media.dispatch('progress');

    assert.deepEqual(seeks, [100]);

    // A later recovery starts a new stall episode and may jump once more.
    media.dispatch('playing');
    media.currentTime = 0;
    media.dispatch('stalled');
    media.dispatch('stalled');

    assert.deepEqual(seeks, [100, 100]);
    jumper.destroy();
});

test('source switching invalidates the previous generation and cancels its plan', () => {
    const clock = createFakeTimers();
    const StartupStallJumper = loadJumper(clock);
    const oldMedia = createMediaElement({
        currentTime: 0,
        readyState: 0,
        ranges: [{ start: 100, end: 110 }]
    });
    const oldSeeks = [];
    const oldJumper = new StartupStallJumper(oldMedia, target => oldSeeks.push(target));

    oldMedia.dispatch('stalled');
    assert.equal(clock.pendingCount(), 1);

    // Fast source switch: the old engine unloads/destroys its jumper before the
    // new stream starts. Its deferred plan must not reach the old callback.
    oldJumper.destroy();
    clock.runPending();
    assert.deepEqual(oldSeeks, []);
    assert.equal(oldMedia.listenerCount('stalled'), 0);
    assert.equal(oldMedia.listenerCount('loadstart'), 0);

    const newMedia = createMediaElement({
        currentTime: 0,
        readyState: 0,
        ranges: [{ start: 200, end: 210 }]
    });
    const newSeeks = [];
    const newJumper = new StartupStallJumper(newMedia, target => newSeeks.push(target));

    newMedia.dispatch('stalled');
    clock.runPending();
    assert.deepEqual(newSeeks, [200]);
    newJumper.destroy();
});

test('resetting a reused jumper cancels the old plan and arms the new source', () => {
    const clock = createFakeTimers();
    const StartupStallJumper = loadJumper(clock);
    const secondRange = { start: 100, end: 110 };
    const media = createMediaElement({
        currentTime: 0,
        readyState: 0,
        ranges: [secondRange]
    });
    const seeks = [];
    const jumper = new StartupStallJumper(media, target => seeks.push(target));

    media.dispatch('stalled');
    assert.equal(clock.pendingCount(), 1);

    jumper.resetForSourceSwitch();
    assert.equal(clock.pendingCount(), 0);
    clock.runPending();
    assert.deepEqual(seeks, []);

    secondRange.start = 200;
    media.dispatch('loadstart');  // Media element source-change notification also resets.
    media.dispatch('stalled');
    clock.runPending();

    assert.deepEqual(seeks, [200]);
    jumper.destroy();
});

test('an explicit user seek cancels a pending automatic jump and wins the episode', () => {
    const clock = createFakeTimers();
    const StartupStallJumper = loadJumper(clock);
    const media = createMediaElement({
        currentTime: 0,
        readyState: 0,
        ranges: [{ start: 100, end: 110 }]
    });
    const automaticSeeks = [];
    const jumper = new StartupStallJumper(media, target => automaticSeeks.push(target));

    media.dispatch('stalled');
    assert.equal(clock.pendingCount(), 1);

    jumper.notifyUserSeek(42);
    assert.equal(clock.pendingCount(), 0);
    clock.runPending();
    assert.deepEqual(automaticSeeks, []);

    // Duplicate stall events in the same user-controlled episode must not
    // re-arm the automatic edge jump.
    media.dispatch('stalled');
    clock.runPending();
    assert.deepEqual(automaticSeeks, []);

    // Playback recovery ends the episode; a later independent stall can use
    // the automatic workaround again.
    media.dispatch('playing');
    media.currentTime = 0;
    media.dispatch('stalled');
    clock.runPending();
    assert.deepEqual(automaticSeeks, [100]);

    jumper.destroy();
});

test('SeekingHandler reports native user seeks but not its own direct seeks', () => {
    const SeekingHandler = loadSource()('player/seeking-handler.ts').default;
    const media = createMediaElement({
        currentTime: 5,
        readyState: 3,
        ranges: [{ start: 0, end: 10 }]
    });
    const userSeeks = [];
    const seeking = new SeekingHandler(
        { accurateSeek: true },
        media,
        () => {},
        target => userSeeks.push(target)
    );

    media.dispatch('seeking');
    assert.deepEqual(userSeeks, [5]);

    seeking.directSeek(7);
    assert.equal(media.currentTime, 7);
    media.dispatch('seeking');
    assert.deepEqual(userSeeks, [5]);

    seeking.destroy();
});
