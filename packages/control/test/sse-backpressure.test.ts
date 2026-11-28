// A live-event client that stops reading is disconnected once it falls too far behind, instead of growing an
// unbounded queue in control. A client that keeps up gets every event in order.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus, LiveQueue } from '../src/events.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

let t: ReturnType<typeof testControl>;
beforeEach(() => {
  t = testControl();
});
afterEach(() => t.close());
const P = () => fixtures().project.id;

describe('live events: a stalled client', () => {
  it('is closed and unsubscribed after it falls 1,000 events behind', async () => {
    const res = await t.app.request(`/api/v1/projects/${P()}/events`, { headers: { authorization: `Bearer ${t.apiToken}` } });
    const reader = res.body!.getReader();
    await reader.read(); // the `ready` event; then the client stops reading
    await new Promise((r) => setTimeout(r, 10));
    expect(t.ctl.bus.listenerCount(P())).toBe(1);
    for (let i = 0; i < 5_000; i++) t.ctl.bus.publish(P(), { type: 'map.updated', map_version: i });
    expect(t.ctl.bus.listenerCount(P())).toBe(0);
    // The stream ends: whatever was already buffered, then done.
    let done = false;
    for (let i = 0; i < 100 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });
});

describe('LiveQueue', () => {
  it('delivers events in order and drops the subscription on overflow', () => {
    const bus = new EventBus();
    let overflowed = 0;
    const q = new LiveQueue(bus, 'p', { maxEvents: 3, onOverflow: () => overflowed++ });
    bus.publish('p', { type: 'map.updated', map_version: 1 });
    bus.publish('p', { type: 'map.updated', map_version: 2 });
    expect(q.next()).toMatchObject({ event: 'map.updated', data: '{"type":"map.updated","map_version":1}' });
    bus.publish('p', { type: 'map.updated', map_version: 3 });
    bus.publish('p', { type: 'map.updated', map_version: 4 });
    expect(q.size).toBe(3);
    expect(overflowed).toBe(0);
    bus.publish('p', { type: 'map.updated', map_version: 5 });
    expect(overflowed).toBe(1);
    expect(q.overflowed).toBe(true);
    expect(bus.listenerCount('p')).toBe(0);
  });

  it('also caps the queued bytes', () => {
    const bus = new EventBus();
    const q = new LiveQueue(bus, 'p', { maxEvents: 1000, maxBytes: 100 });
    for (let i = 0; i < 5; i++) bus.publish('p', { type: 'map.updated', map_version: i });
    expect(q.overflowed).toBe(true);
  });
});
