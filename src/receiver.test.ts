import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GroundStationReceiver } from "./receiver.js";
import type { DownlinkMessage } from "./telemetry.js";

/** A message with the ground radio's reading attached. */
function message(sequence: number, rssiDbm = -80, snrDb = 10): DownlinkMessage {
  return {
    frame: { sequence, uptimeMs: sequence * 1000, batteryV: 4, temperatureC: 20 },
    signal: { rssiDbm, snrDb },
  };
}

/** A message from a link that measures nothing, e.g. plain UDP. */
function blind(sequence: number): DownlinkMessage {
  return { frame: message(sequence).frame, signal: null };
}

/** Feed a sequence of frame numbers through a silent receiver. */
function feed(sequences: number[], messages?: DownlinkMessage[]): GroundStationReceiver {
  const receiver = new GroundStationReceiver({ log: () => {}, frameTimeoutMs: 0 });
  const source = messages ?? sequences.map((sequence) => message(sequence));
  for (const item of source) receiver.receive(item);
  return receiver;
}

/** Receiver on a manually advanced clock, so timeout deadlines are testable. */
function clockReceiver(frameTimeoutMs: number) {
  let now = 0;
  const receiver = new GroundStationReceiver({
    log: () => {},
    frameTimeoutMs,
    now: () => now,
  });
  return {
    receiver,
    advance(ms: number): void {
      now += ms;
    },
    get now(): number {
      return now;
    },
  };
}

describe("frame loss accounting", () => {
  it("counts a contiguous run as received with no loss", () => {
    const { link } = feed([1, 2, 3]);

    assert.equal(link.received, 3);
    assert.equal(link.lost, 0);
    assert.equal(link.duplicates, 0);
    assert.equal(link.lossRate, 0);
    assert.equal(link.lastSequence, 3);
  });

  it("counts a single missing sequence as one lost frame", () => {
    const { link } = feed([1, 2, 5]);

    assert.equal(link.received, 3);
    assert.equal(link.lost, 2);
    assert.equal(link.lossRate, 0.4);
  });

  it("accumulates loss across several gaps", () => {
    const { link } = feed([1, 2, 5, 6, 10]);

    assert.equal(link.received, 5);
    assert.equal(link.lost, 5); // 3, 4 and 7, 8, 9
    assert.equal(link.lossRate, 5 / 10);
  });

  it("treats a repeated sequence as a duplicate, not as loss", () => {
    const { link } = feed([1, 2, 2, 3]);

    assert.equal(link.received, 3);
    assert.equal(link.lost, 0);
    assert.equal(link.duplicates, 1);
    assert.equal(link.lossRate, 0);
  });

  it("does not count a late arrival as a second loss or move lastSequence back", () => {
    const { link } = feed([1, 3, 2]);

    assert.equal(link.received, 2);
    assert.equal(link.lost, 1); // 2 was missing when 3 arrived
    assert.equal(link.duplicates, 1); // frame 2 showing up late is not new data
    assert.equal(link.lastSequence, 3);
  });

  it("does not count frames before the first arrival as lost", () => {
    const { link } = feed([42, 43]);

    assert.equal(link.received, 2);
    assert.equal(link.lost, 0);
    assert.equal(link.lastSequence, 43);
  });

  it("reports a zero loss rate when nothing was received", () => {
    const { link } = feed([]);

    assert.deepEqual(link, { received: 0, lost: 0, duplicates: 0, lastSequence: null, lossRate: 0 });
  });

  it("counts frames without a signal reading exactly like any other", () => {
    const { link } = feed([], [blind(1), blind(2), blind(5)]);

    assert.equal(link.received, 3);
    assert.equal(link.lost, 2);
    assert.equal(link.lastSequence, 5);
  });
});

describe("signal window", () => {
  it("leaves duplicates out of the averaged signal", () => {
    const receiver = feed([], [message(1, -80), message(2, -70), message(2, -70)]);

    // -75 means the duplicate was excluded; including it would give -73.33.
    assert.equal(receiver.signal?.avgRssiDbm, -75);
    assert.equal(receiver.signal?.minRssiDbm, -80);
    assert.equal(receiver.signal?.maxRssiDbm, -70);
    assert.equal(receiver.signal?.lastRssiDbm, -70);
  });

  it("only averages the most recent windowSize frames", () => {
    const receiver = new GroundStationReceiver({ windowSize: 2, log: () => {}, frameTimeoutMs: 0 });
    receiver.receive(message(1, -90));
    receiver.receive(message(2, -60));
    receiver.receive(message(3, -50));

    assert.equal(receiver.signal?.avgRssiDbm, -55);
    assert.equal(receiver.signal?.minRssiDbm, -60);
  });

  it("has no signal before the first frame", () => {
    assert.equal(feed([]).signal, null);
  });

  it("has no signal when the link reports no radio readings", () => {
    const receiver = feed([], [blind(1), blind(2)]);

    assert.equal(receiver.signal, null);
    assert.equal(receiver.link.received, 2);
  });

  it("averages only the frames that carried a reading", () => {
    const receiver = feed([], [message(1, -80), blind(2), message(3, -60)]);

    assert.equal(receiver.signal?.avgRssiDbm, -70);
    assert.equal(receiver.signal?.lastRssiDbm, -60);
  });
});

describe("timeout loss detection", () => {
  it("declares the expected sequence lost once the timeout passes", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));

    advance(999);
    assert.equal(receiver.checkTimeouts(), 0);
    assert.equal(receiver.link.lost, 0);

    advance(1);
    assert.equal(receiver.checkTimeouts(), 1);
    assert.equal(receiver.link.lost, 1);
    assert.equal(receiver.link.received, 1);
    assert.equal(receiver.link.lossRate, 0.5);
    assert.equal(receiver.link.lastSequence, 1);

    receiver.stop();
  });

  it("counts every slot that elapsed while nothing arrived", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));

    advance(3500);
    assert.equal(receiver.checkTimeouts(), 3);
    assert.equal(receiver.link.lost, 3);
    assert.equal(receiver.link.lossRate, 3 / 4);

    receiver.stop();
  });

  it("accepts the next real frame after timed-out slots without extra loss", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));
    advance(2000);
    assert.equal(receiver.checkTimeouts(), 2); // sequences 2 and 3

    receiver.receive(message(4));

    assert.equal(receiver.link.received, 2);
    assert.equal(receiver.link.lost, 2);
    assert.equal(receiver.link.duplicates, 0);
    assert.equal(receiver.link.lastSequence, 4);

    receiver.stop();
  });

  it("treats a frame arriving after its slot expired as already lost", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));
    advance(1000);
    receiver.checkTimeouts();

    receiver.receive(message(2));

    assert.equal(receiver.link.lost, 1);
    assert.equal(receiver.link.received, 1);
    assert.equal(receiver.link.duplicates, 1);

    receiver.stop();
  });

  it("restarts the deadline on every arrival", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));

    advance(700);
    receiver.receive(message(2));
    advance(900);
    assert.equal(receiver.checkTimeouts(), 0);

    advance(100);
    assert.equal(receiver.checkTimeouts(), 1);

    receiver.stop();
  });

  it("does not restart the deadline for a duplicate", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));

    advance(600);
    receiver.receive(message(1)); // duplicate: not evidence that 2 is still coming
    advance(400);

    assert.equal(receiver.checkTimeouts(), 1);
    assert.equal(receiver.link.lost, 1);
    assert.equal(receiver.link.received, 1);
    assert.equal(receiver.link.duplicates, 1);

    receiver.stop();
  });

  it("does not restart the deadline for a frame that arrived after its slot expired", () => {
    const { receiver, advance } = clockReceiver(1000);
    receiver.receive(message(1));

    advance(1000);
    assert.equal(receiver.checkTimeouts(), 1); // sequence 2 is gone

    advance(300);
    receiver.receive(message(2)); // late and out-of-order: must not look like progress
    assert.equal(receiver.link.duplicates, 1);

    advance(700);
    assert.equal(receiver.checkTimeouts(), 1); // 1000ms after frame 1, not 700
    assert.equal(receiver.link.lost, 2);
    assert.equal(receiver.link.received, 1);

    receiver.stop();
  });

  it("does nothing when timeout detection is disabled", () => {
    const { receiver, advance } = clockReceiver(0);
    receiver.receive(message(1));

    advance(60_000);
    assert.equal(receiver.checkTimeouts(), 0);
    assert.equal(receiver.link.lost, 0);
  });

  it("does nothing before the first frame", () => {
    const { receiver, advance } = clockReceiver(1000);

    advance(60_000);
    assert.equal(receiver.checkTimeouts(), 0);
    assert.equal(receiver.link.lost, 0);
  });
});
