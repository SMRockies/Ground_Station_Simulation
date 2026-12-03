import type { DownlinkMessage, ReceivedFrame, SignalSample } from "./telemetry.js";

/** Rolling signal metrics over the most recent received frames. */
export interface SignalQuality {
  lastRssiDbm: number;
  avgRssiDbm: number;
  minRssiDbm: number;
  maxRssiDbm: number;
  lastSnrDb: number;
  avgSnrDb: number;
  rating: "good" | "fair" | "poor";
}

/** Link accounting: what arrived versus what the sequence numbers say was sent. */
export interface LinkQuality {
  /** Frames accepted (new sequence numbers only). */
  received: number;
  /** Frames never received: gaps in the sequence plus slots that timed out. */
  lost: number;
  /** Frames whose sequence was already received or already declared lost. */
  duplicates: number;
  /** Highest accepted sequence; late arrivals do not move it back. */
  lastSequence: number | null;
  /** lost / (received + lost), 0 when no frames were sent. */
  lossRate: number;
}

export interface ReceiverOptions {
  /** How many recent frames the rolling signal metrics cover. Default 20. */
  windowSize?: number;
  /**
   * Declare the expected sequence lost when no frame has arrived for this many
   * milliseconds. This is what catches frames dropped at the end of a pass, where
   * no later frame arrives to expose the gap. 0 disables it. Default 2000.
   */
  frameTimeoutMs?: number;
  /** Clock for timeout deadlines, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
  /** Label for the timeout log line, e.g. the satellite id. */
  label?: string;
  /**
   * Called for every accepted frame with what its sequence number meant, so a UI can
   * tag gaps and duplicates. Default: one console.log line per frame.
   */
  log?: (
    frame: ReceivedFrame,
    receiver: GroundStationReceiver,
    sequence: SequenceResult,
  ) => void;
}

/** What a frame's sequence number meant for the link. */
export interface SequenceResult {
  /** Frames missing before this one. 0 for a contiguous arrival. */
  gap: number;
  /** True when this sequence was already received, or already declared lost. */
  duplicate: boolean;
}

const DEFAULT_FRAME_TIMEOUT_MS = 2000;

function computeRating(avgRssiDbm: number, avgSnrDb: number): SignalQuality["rating"] {
  if (avgRssiDbm >= -85 && avgSnrDb >= 8) return "good";
  if (avgRssiDbm >= -100 && avgSnrDb >= 3) return "fair";
  return "poor";
}

function formatState(signal: SignalQuality | null, link: LinkQuality): string {
  const signalPart =
    signal === null ? "" : `avg rssi=${signal.avgRssiDbm.toFixed(1)}dBm quality=${signal.rating} `;
  return `${signalPart}loss=${link.lost}/${link.received + link.lost} (${(link.lossRate * 100).toFixed(1)}%)`;
}

/** One log line per frame: the frame itself, then the running link and signal state. */
export function formatFrame(
  received: ReceivedFrame,
  sequence: SequenceResult,
  signal: SignalQuality | null,
  link: LinkQuality,
): string {
  const { frame, receivedAt, signal: sample } = received;
  const time = receivedAt.toISOString().slice(11, 23);
  const notes: string[] = [];
  if (sequence.gap > 0) {
    notes.push(`LOST ${sequence.gap} frame${sequence.gap === 1 ? "" : "s"} before this one`);
  }
  if (sequence.duplicate) {
    notes.push("DUPLICATE/OUT-OF-ORDER");
  }
  const note = notes.length > 0 ? `  [${notes.join(", ")}]` : "";
  // A frame that named its satellite keeps that name in the plain log, so two
  // payloads on one link stay tellable apart without the dashboard.
  const sender = received.satelliteId === undefined ? "" : `[${received.satelliteId}] `;
  // A link that cannot measure the radio prints nothing rather than invented numbers.
  const radio =
    sample === null ? "" : `rssi=${sample.rssiDbm.toFixed(1)}dBm snr=${sample.snrDb.toFixed(1)}dB `;

  return (
    `${time} ${sender}seq=${frame.sequence} ${radio}` +
    `batt=${frame.batteryV.toFixed(2)}V temp=${frame.temperatureC.toFixed(1)}C` +
    `${note} | ${formatState(signal, link)}`
  );
}

/**
 * Consumes downlink frames, keeps rolling signal quality and frame loss, and logs
 * each frame as it arrives. A frame only reveals its predecessors' loss when it
 * arrives, so an overdue expected sequence is also declared lost on a timeout.
 */
export class GroundStationReceiver {
  private readonly windowSize: number;
  private readonly frameTimeoutMs: number;
  private readonly now: () => number;
  private readonly logger: ReceiverOptions["log"];
  private readonly label: string;
  private window: SignalSample[] = [];
  private receivedCount = 0;
  private lostCount = 0;
  private duplicateCount = 0;
  private expectedSequence: number | null = null;
  private lastSequence: number | null = null;
  private lastArrivalAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ReceiverOptions = {}) {
    this.windowSize = Math.max(1, Math.floor(options.windowSize ?? 20));
    this.frameTimeoutMs = Math.max(0, options.frameTimeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS);
    this.now = options.now ?? Date.now;
    this.logger = options.log;
    this.label = options.label ?? "";
  }

  /** Feed one decoded downlink message. Returns it with its arrival time added. */
  receive(message: DownlinkMessage, receivedAt: Date = new Date()): ReceivedFrame {
    const received: ReceivedFrame = { receivedAt, frame: message.frame, signal: message.signal };
    const sequence = this.accountSequence(received.frame.sequence);

    if (!sequence.duplicate) {
      if (received.signal !== null) {
        this.pushWindow(received.signal);
      }
      // Only new data pushes the deadline out. A duplicate or out-of-order frame
      // says nothing about whether the expected sequence is still coming, so it
      // must not hide a real loss.
      this.lastArrivalAt = this.now();
      this.armWatch();
    }

    if (this.logger) {
      this.logger(received, this, sequence);
    } else {
      console.log(formatFrame(received, sequence, this.signal, this.link));
    }

    return received;
  }

  /**
   * Declare the expected sequence lost once its slot is overdue. Each elapsed
   * `frameTimeoutMs` with no new frame counts one more missing frame, so the
   * frames dropped at the end of a pass are counted too. Returns how many were
   * declared.
   */
  checkTimeouts(at: number = this.now()): number {
    if (this.frameTimeoutMs <= 0 || this.expectedSequence === null || this.lastArrivalAt === null) {
      return 0;
    }

    let declared = 0;
    while (at - this.lastArrivalAt >= this.frameTimeoutMs) {
      const lostSequence = this.expectedSequence;
      this.lostCount += 1;
      this.expectedSequence += 1;
      this.lastArrivalAt += this.frameTimeoutMs;
      declared += 1;

      if (!this.logger) {
        const time = new Date(this.lastArrivalAt).toISOString().slice(11, 23);
        const sender = this.label === "" ? "" : `[${this.label}] `;
        console.log(
          `${time} ${sender}seq=${lostSequence} timed out after ${this.frameTimeoutMs}ms ` +
            `[LOST 1 frame] | ${formatState(this.signal, this.link)}`,
        );
      }
    }

    return declared;
  }

  /** Stop the timeout watch. Call when the pass is over. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Null until a frame arrives carrying a signal reading. */
  get signal(): SignalQuality | null {
    return this.window.length === 0 ? null : this.computeSignal();
  }

  get link(): LinkQuality {
    const sent = this.receivedCount + this.lostCount;
    return {
      received: this.receivedCount,
      lost: this.lostCount,
      duplicates: this.duplicateCount,
      lastSequence: this.lastSequence,
      lossRate: sent === 0 ? 0 : this.lostCount / sent,
    };
  }

  private accountSequence(sequence: number): SequenceResult {
    let gap = 0;
    let duplicate = false;

    if (this.expectedSequence === null) {
      // First frame: nothing before it can be judged lost.
      this.expectedSequence = sequence + 1;
    } else if (sequence < this.expectedSequence) {
      duplicate = true;
      this.duplicateCount += 1;
    } else {
      gap = sequence - this.expectedSequence;
      this.lostCount += gap;
      this.expectedSequence = sequence + 1;
    }

    if (!duplicate) {
      this.receivedCount += 1;
      // A late duplicate must not drag the reported sequence backwards.
      this.lastSequence = sequence;
    }

    return { gap, duplicate };
  }

  /** Start the timeout watch lazily, once frames are actually flowing. */
  private armWatch(): void {
    if (this.frameTimeoutMs <= 0 || this.timer !== null) return;
    this.timer = setInterval(() => this.checkTimeouts(), this.frameTimeoutMs / 2);
    this.timer.unref();
  }

  private pushWindow(sample: SignalSample): void {
    this.window.push(sample);
    if (this.window.length > this.windowSize) {
      this.window.shift();
    }
  }

  /** Rolling metrics over the signal window. Only call while the window is non-empty. */
  private computeSignal(): SignalQuality {
    let rssiSum = 0;
    let snrSum = 0;
    let minRssi = Number.POSITIVE_INFINITY;
    let maxRssi = Number.NEGATIVE_INFINITY;

    for (const sample of this.window) {
      rssiSum += sample.rssiDbm;
      snrSum += sample.snrDb;
      minRssi = Math.min(minRssi, sample.rssiDbm);
      maxRssi = Math.max(maxRssi, sample.rssiDbm);
    }

    const count = this.window.length;
    const last = this.window[count - 1]!;
    const avgRssiDbm = rssiSum / count;
    const avgSnrDb = snrSum / count;

    return {
      lastRssiDbm: last.rssiDbm,
      avgRssiDbm,
      minRssiDbm: minRssi,
      maxRssiDbm: maxRssi,
      lastSnrDb: last.snrDb,
      avgSnrDb,
      rating: computeRating(avgRssiDbm, avgSnrDb),
    };
  }
}
