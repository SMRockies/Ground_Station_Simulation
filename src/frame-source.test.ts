import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  FrameFormatError,
  LineFrameSource,
  parseMessage,
  SimulatedFrameSource,
  UdpFrameSource,
} from "./frame-source.js";
import type { DownlinkMessage } from "./telemetry.js";

function collect(source: { frames(): AsyncIterable<DownlinkMessage> }): Promise<DownlinkMessage[]> {
  return (async () => {
    const messages: DownlinkMessage[] = [];
    for await (const message of source.frames()) messages.push(message);
    return messages;
  })();
}

describe("wire format", () => {
  it("decodes the bare payload line", () => {
    assert.deepEqual(parseMessage("7,700,4.05,21.5"), {
      frame: { sequence: 7, uptimeMs: 700, batteryV: 4.05, temperatureC: 21.5 },
      signal: null,
    });
  });

  it("decodes the payload line with a ground radio's trailing reading", () => {
    assert.deepEqual(parseMessage("7,700,4.05,21.5,-84,9"), {
      frame: { sequence: 7, uptimeMs: 700, batteryV: 4.05, temperatureC: 21.5 },
      signal: { rssiDbm: -84, snrDb: 9 },
    });
  });

  it("decodes a JSON message, including numeric strings and optional readings", () => {
    const withReading = parseMessage(
      '{"sequence":8,"uptimeMs":"800","batteryV":4.04,"temperatureC":21,"rssiDbm":-85,"snrDb":8.5}',
    );
    assert.equal(withReading.frame.sequence, 8);
    assert.equal(withReading.frame.uptimeMs, 800);
    assert.equal(withReading.signal?.snrDb, 8.5);

    const payloadOnly = parseMessage('{"sequence":9,"uptimeMs":900,"batteryV":4.03,"temperatureC":20}');
    assert.equal(payloadOnly.frame.sequence, 9);
    assert.equal(payloadOnly.signal, null);
  });

  it("decodes a leading satellite id before the payload", () => {
    assert.deepEqual(parseMessage("A,7,700,4.05,21.5"), {
      satelliteId: "A",
      frame: { sequence: 7, uptimeMs: 700, batteryV: 4.05, temperatureC: 21.5 },
      signal: null,
    });
  });

  it("decodes a satellite id with a trailing radio reading", () => {
    assert.deepEqual(parseMessage("B-2,7,700,4.05,21.5,-84,9"), {
      satelliteId: "B-2",
      frame: { sequence: 7, uptimeMs: 700, batteryV: 4.05, temperatureC: 21.5 },
      signal: { rssiDbm: -84, snrDb: 9 },
    });
  });

  it("decodes a JSON message's satellite id, and leaves it out when absent", () => {
    const named = parseMessage('{"satellite":"C","sequence":1,"uptimeMs":100,"batteryV":4,"temperatureC":20}');
    assert.equal(named.satelliteId, "C");

    const plain = parseMessage('{"sequence":1,"uptimeMs":100,"batteryV":4,"temperatureC":20}');
    assert.equal(plain.satelliteId, undefined);
  });

  it("rejects a satellite id that is numeric or not a short token", () => {
    // Five fields with a numeric first value is a malformed payload line, not a satellite called "1".
    assert.throws(() => parseMessage("1,2,3,4,5"), FrameFormatError);
    assert.throws(() => parseMessage("not an id,1,2,3,4"), FrameFormatError);
    assert.throws(
      () => parseMessage('{"satellite":"","sequence":1,"uptimeMs":1,"batteryV":4,"temperatureC":20}'),
      FrameFormatError,
    );
    assert.throws(
      () => parseMessage('{"satellite":"A:B","sequence":1,"uptimeMs":1,"batteryV":4,"temperatureC":20}'),
      FrameFormatError,
    );
  });

  it("rejects a line whose field count matches none of the forms", () => {
    assert.throws(() => parseMessage("1,2,3"), FrameFormatError);
    assert.throws(() => parseMessage("1,2,3,4,5,6,7,8"), FrameFormatError);
  });

  it("rejects a half-reported signal reading", () => {
    assert.throws(
      () => parseMessage('{"sequence":1,"uptimeMs":1,"batteryV":4,"temperatureC":20,"rssiDbm":-80}'),
      FrameFormatError,
    );
  });

  it("rejects a value that is not a number", () => {
    assert.throws(() => parseMessage("1,700,4.05,21.5,weak,9"), FrameFormatError);
  });

  it("rejects an empty line and a broken JSON body", () => {
    assert.throws(() => parseMessage("   "), FrameFormatError);
    assert.throws(() => parseMessage('{"sequence":'), FrameFormatError);
  });

  it("rejects a fractional sequence, which the gap arithmetic cannot place", () => {
    assert.throws(() => parseMessage("1.5,700,4.05,21.5"), FrameFormatError);
  });
});

describe("stream frame source", () => {
  it("reassembles frames split across chunks and flushes the trailing line", async () => {
    const warned: string[] = [];
    const source = new LineFrameSource(
      Readable.from(["1,100,4.0,20\n2,2", "00,4.0,20\n3,300,4.0,20"]),
      { name: "test", log: (message) => warned.push(message) },
    );

    assert.deepEqual(
      (await collect(source)).map((message) => message.frame.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(warned, []);
  });

  it("skips a malformed line instead of ending the pass", async () => {
    const warned: string[] = [];
    const source = new LineFrameSource(Readable.from(["1,100,4.0,20\ngarbage\n2,200,4.0,20\n"]), {
      name: "test",
      log: (message) => warned.push(message),
    });

    assert.deepEqual(
      (await collect(source)).map((message) => message.frame.sequence),
      [1, 2],
    );
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /dropped frame/);
  });

  it("ends iteration when closed while waiting for the next line", async () => {
    const stream = new PassThrough();
    const source = new LineFrameSource(stream, { name: "test", log: () => {} });
    const received = collect(source);

    stream.write("1,100,4.0,20\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    source.close();

    assert.deepEqual(
      (await received).map((message) => message.frame.sequence),
      [1],
    );
  });
});

describe("udp frame source", () => {
  it("accepts a frame from a loopback datagram", async () => {
    const source = new UdpFrameSource({ port: 0, log: () => {} });
    const client = createSocket("udp4");

    try {
      const port = await source.ready;
      const iterator = source.frames()[Symbol.asyncIterator]();
      const first = iterator.next();

      await new Promise<void>((resolve, reject) => {
        client.send("7,700,4.0,21,-84,9\n", port, "127.0.0.1", (error) => (error ? reject(error) : resolve()));
      });

      const { value } = await first;
      assert.equal(value?.frame.sequence, 7);
      assert.equal(value?.signal?.rssiDbm, -84);
    } finally {
      source.close();
      client.close();
    }
  });

  it("ends iteration when closed, so a quiet link cannot hold the pass open", async () => {
    const source = new UdpFrameSource({ port: 0, log: () => {} });
    await source.ready;
    const received = collect(source);

    source.close();

    assert.deepEqual(await received, []);
  });
});

describe("simulated frame source", () => {
  it("replays the pass with the dropped sequences missing", async () => {
    const sequenceNumbers = (await collect(new SimulatedFrameSource({ intervalMs: 1 }))).map(
      (message) => message.frame.sequence,
    );

    assert.deepEqual(sequenceNumbers, [1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 14]);
  });

  it("plays the ground radio, so every frame carries a signal reading", async () => {
    const messages = await collect(new SimulatedFrameSource({ intervalMs: 1, totalFrames: 3 }));

    assert.equal(messages.length, 3);
    for (const message of messages) {
      assert.notEqual(message.signal, null);
    }
  });

  it("stops mid-pass when closed", async () => {
    const source = new SimulatedFrameSource({ intervalMs: 5 });
    const received = collect(source);

    await new Promise((resolve) => setTimeout(resolve, 12));
    source.close();

    assert.ok((await received).length < 12);
  });
});
