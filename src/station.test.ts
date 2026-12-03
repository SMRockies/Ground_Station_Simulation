import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GroundStation } from "./station.js";
import { DEFAULT_SATELLITE_ID, type DownlinkMessage } from "./telemetry.js";

function message(satelliteId: string | undefined, sequence: number, rssiDbm = -80, snrDb = 10): DownlinkMessage {
  return {
    ...(satelliteId === undefined ? {} : { satelliteId }),
    frame: { sequence, uptimeMs: sequence * 1000, batteryV: 4, temperatureC: 20 },
    signal: { rssiDbm, snrDb },
  };
}

function feed(messages: DownlinkMessage[]): GroundStation {
  const station = new GroundStation({ log: () => {}, frameTimeoutMs: 0 });
  for (const item of messages) station.receive(item);
  return station;
}

function satellite(station: GroundStation, id: string) {
  const found = station.satellites.find((candidate) => candidate.id === id);
  assert.ok(found, `no satellite ${id} in ${station.satellites.map((s) => s.id).join(", ")}`);
  return found;
}

describe("multi-satellite station", () => {
  it("counts each satellite's gaps against its own sequence", () => {
    const station = feed([
      message("A", 1),
      message("B", 1),
      message("A", 2),
      message("B", 2),
      message("A", 5), // A lost 3 and 4
      message("B", 3), // B is contiguous
    ]);

    assert.equal(satellite(station, "A").link.received, 3);
    assert.equal(satellite(station, "A").link.lost, 2);
    assert.equal(satellite(station, "B").link.received, 3);
    assert.equal(satellite(station, "B").link.lost, 0);
    assert.equal(satellite(station, "B").link.lastSequence, 3);
  });

  it("does not read another satellite's sequence as a duplicate", () => {
    const station = feed([message("A", 1), message("B", 1), message("A", 2)]);

    assert.equal(satellite(station, "A").link.duplicates, 0);
    assert.equal(satellite(station, "B").link.duplicates, 0);
    assert.equal(satellite(station, "A").link.received, 2);
    assert.equal(satellite(station, "B").link.received, 1);
  });

  it("keeps a duplicate within one satellite, and only that one", () => {
    const station = feed([message("A", 1), message("B", 1), message("A", 1)]);

    assert.equal(satellite(station, "A").link.duplicates, 1);
    assert.equal(satellite(station, "B").link.duplicates, 0);
  });

  it("averages the signal per satellite, never across them", () => {
    const station = feed([
      message("A", 1, -90, 9),
      message("B", 1, -50, 18),
      message("A", 2, -86, 7),
      message("B", 2, -54, 17),
    ]);

    assert.equal(satellite(station, "A").signal?.avgRssiDbm, -88);
    assert.equal(satellite(station, "B").signal?.avgRssiDbm, -52);
    assert.equal(satellite(station, "A").signal?.rating, "fair");
    assert.equal(satellite(station, "B").signal?.rating, "good");
  });

  it("runs a timeout deadline per satellite", () => {
    let now = 0;
    const station = new GroundStation({ log: () => {}, frameTimeoutMs: 1000, now: () => now });

    station.receive(message("A", 1));
    station.receive(message("B", 1));

    // A transmits every 500ms, well inside its deadline, so it never times out;
    // B is silent and loses a slot for every whole second that passes.
    for (let sequence = 2; sequence <= 6; sequence++) {
      now += 500;
      station.receive(message("A", sequence));
      station.checkTimeouts();
    }

    assert.equal(satellite(station, "A").link.lost, 0);
    assert.equal(satellite(station, "A").link.received, 6);
    assert.equal(satellite(station, "B").link.lost, 2);

    station.stop();
  });

  it("treats a frame with no id as the unnamed satellite", () => {
    const station = feed([message(undefined, 1), message(undefined, 2)]);

    assert.deepEqual(
      station.satellites.map((entry) => entry.id),
      [DEFAULT_SATELLITE_ID],
    );
    assert.equal(station.satellites[0]!.link.received, 2);
  });

  it("lists satellites in id order", () => {
    const station = feed([message("B", 1), message("A", 1), message("C", 1)]);

    assert.deepEqual(
      station.satellites.map((entry) => entry.id),
      ["A", "B", "C"],
    );
  });
});
