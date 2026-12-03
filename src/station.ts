import {
  GroundStationReceiver,
  type LinkQuality,
  type ReceiverOptions,
  type SignalQuality,
} from "./receiver.js";
import { DEFAULT_SATELLITE_ID, type DownlinkMessage, type ReceivedFrame } from "./telemetry.js";

/** What one satellite's link looks like right now. */
export interface SatelliteSnapshot {
  id: string;
  link: LinkQuality;
  signal: SignalQuality | null;
}

/**
 * One station, several payloads.
 *
 * Each satellite shares the same radio but not the same sequence space: every frame
 * is routed to a receiver kept for its id, so a second satellite's `seq 1` is a
 * fresh start rather than a duplicate of the first one's, losses are counted against
 * the right pass, each satellite keeps its own timeout deadline, and the signal
 * window only averages frames that satellite actually sent.
 */
export class GroundStation {
  private readonly options: ReceiverOptions;
  private readonly receivers = new Map<string, GroundStationReceiver>();

  constructor(options: ReceiverOptions = {}) {
    this.options = options;
  }

  /** Feed one decoded message; returns it stamped with its arrival time. */
  receive(message: DownlinkMessage, receivedAt?: Date): ReceivedFrame {
    const id = message.satelliteId ?? DEFAULT_SATELLITE_ID;
    return this.receiverFor(id).receive(message, receivedAt);
  }

  /** Declare overdue slots lost for every satellite; returns the total declared. */
  checkTimeouts(at?: number): number {
    let declared = 0;
    for (const receiver of this.receivers.values()) {
      declared += receiver.checkTimeouts(at);
    }
    return declared;
  }

  /** Stop every satellite's timeout watch. Call when the pass is over. */
  stop(): void {
    for (const receiver of this.receivers.values()) {
      receiver.stop();
    }
  }

  /** Satellites that have sent at least one frame, in id order. */
  get satellites(): SatelliteSnapshot[] {
    return [...this.receivers.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, receiver]) => ({ id, link: receiver.link, signal: receiver.signal }));
  }

  private receiverFor(id: string): GroundStationReceiver {
    let receiver = this.receivers.get(id);
    if (receiver === undefined) {
      // The label only reaches the plain timeout log line; the panel uses the id.
      receiver = new GroundStationReceiver({ ...this.options, label: id });
      this.receivers.set(id, receiver);
    }
    return receiver;
  }
}
