import type { SequenceResult } from "./receiver.js";
import type { GroundStation, SatelliteSnapshot } from "./station.js";
import { DEFAULT_SATELLITE_ID, type ReceivedFrame } from "./telemetry.js";

/** Event lines kept under the satellite rows. */
const EVENT_SLOTS = 7;
/** Satellite blocks drawn before the rest are counted on one line. */
const MAX_SATELLITES = 4;
const ID_WIDTH = 4;
const REFRESH_MS = 100;
const MAX_WIDTH = 72;
const MIN_WIDTH = 44;

type Tone = "ok" | "lost" | "dup";

interface DashboardEvent {
  time: string;
  satelliteId: string;
  text: string;
  tone: Tone;
}

/** Just enough of a stream for the dashboard, so a test or a file can capture it. */
export interface DashboardOutput {
  write(chunk: string): unknown;
  readonly columns?: number;
}

export interface DashboardOptions {
  sourceName: string;
  station: GroundStation;
  timeoutMs: number;
  out?: DashboardOutput;
  color?: boolean;
  initialStatus?: string;
}

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
} as const;

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function truncate(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

function bar(fraction: number, width: number): string {
  const filled = Math.round(Math.max(0, Math.min(1, fraction)) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function stamp(at: Date): string {
  return at.toISOString().slice(11, 23);
}

function idLabel(id: string): string {
  return truncate(id, ID_WIDTH).padEnd(ID_WIDTH);
}

/** One event row. SNR is left out: the satellite rows above carry it. */
function describe(received: ReceivedFrame): string {
  const { frame, signal } = received;
  // A link that cannot measure the radio says so rather than showing invented numbers.
  const radio = signal === null ? "no radio reading" : `rssi ${signal.rssiDbm.toFixed(1)}`;
  return `batt ${frame.batteryV.toFixed(2)}V ${frame.temperatureC.toFixed(1)}C ${radio}`;
}

/**
 * Live terminal panel: one block of meters per satellite, the recent frames tagged
 * with the satellite they came from, and timed-out slots per satellite. It redraws
 * in place on a timer, because a slot that times out has no frame to trigger a paint.
 *
 * Only for an interactive terminal; row and cursor arithmetic assume the panel is
 * the only thing on screen, so a piped or redirected run keeps the plain log lines.
 */
export class TerminalDashboard {
  private readonly out: DashboardOutput;
  private readonly station: GroundStation;
  private readonly sourceName: string;
  private readonly timeoutMs: number;
  private readonly color: boolean;
  private readonly width: number;
  private readonly events: DashboardEvent[] = [];
  private readonly lostSeen = new Map<string, number>();
  private status: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private drawn = 0;

  constructor(options: DashboardOptions) {
    this.out = options.out ?? process.stdout;
    this.station = options.station;
    this.sourceName = options.sourceName;
    this.timeoutMs = options.timeoutMs;
    this.color = options.color ?? process.env["NO_COLOR"] === undefined;
    this.status = options.initialStatus ?? "";

    const columns = this.out.columns ?? 80;
    this.width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, columns - 1));
  }

  start(): void {
    if (this.timer !== null) return;
    this.paint();
    this.timer = setInterval(() => this.tick(), REFRESH_MS);
  }

  /** Stop redrawing and erase the panel, leaving the cursor at its top-left corner. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.erase();
  }

  setStatus(text: string): void {
    this.status = text;
    this.paint();
  }

  /** Record a frame the station accepted; called through the receiver's logger. */
  frame(received: ReceivedFrame, sequence: SequenceResult): void {
    const satelliteId = received.satelliteId ?? DEFAULT_SATELLITE_ID;
    const notes: string[] = [];
    if (sequence.gap > 0) notes.push(`lost ${sequence.gap}`);
    if (sequence.duplicate) notes.push("dup");
    const note = notes.length > 0 ? ` [${notes.join(", ")}]` : "";

    this.record(
      sequence.duplicate ? "dup" : "ok",
      satelliteId,
      stamp(received.receivedAt),
      `seq ${received.frame.sequence}  ${describe(received)}${note}`,
    );
    // A gap is already in that satellite's total; only the timer reports timeouts.
    this.lostSeen.set(satelliteId, this.snapshotOf(satelliteId)?.link.lost ?? 0);
    this.paint();
  }

  /** Draw the current state once, without starting the redraw timer. */
  render(): string[] {
    const satellites = this.station.satellites;
    const shown = satellites.slice(0, MAX_SATELLITES);
    const lines = [this.top()];

    if (shown.length === 0) {
      lines.push(this.row("       waiting for the first frame"));
    }
    for (const satellite of shown) {
      lines.push(...this.satelliteRows(satellite));
    }
    const hidden = satellites.length - shown.length;
    if (hidden > 0) {
      lines.push(this.row(`       +${hidden} more satellite${hidden === 1 ? "" : "s"}`));
    }

    lines.push(this.separator());
    const events = this.events.slice(-EVENT_SLOTS);
    for (let index = 0; index < EVENT_SLOTS; index++) {
      const event = events[index];
      lines.push(event === undefined ? this.row("") : this.eventRow(event));
    }
    lines.push(this.separator());
    lines.push(this.footer());
    lines.push(this.bottom());
    return lines;
  }

  private tick(): void {
    for (const satellite of this.station.satellites) {
      const previous = this.lostSeen.get(satellite.id) ?? 0;
      if (satellite.link.lost > previous) {
        this.record(
          "lost",
          satellite.id,
          stamp(new Date()),
          `slot timed out after ${this.timeoutMs}ms  [${satellite.link.lost - previous} lost]`,
        );
      }
      this.lostSeen.set(satellite.id, satellite.link.lost);
    }
    this.paint();
  }

  /** Loss meter and counters, then the signal line for that satellite. */
  private satelliteRows(satellite: SatelliteSnapshot): string[] {
    const sent = satellite.link.received + satellite.link.lost;
    const lossRate = sent === 0 ? 0 : satellite.link.lost / sent;
    const lossTone = lossRate >= 0.2 ? "red" : lossRate >= 0.05 ? "yellow" : "green";
    const indent = " ".repeat(ID_WIDTH + 1);

    const rows = [
      this.row(
        `${idLabel(satellite.id)} ${bar(lossRate, 12)} ${this.tone(`${(lossRate * 100).toFixed(1)}%`, lossTone)} ` +
          `· ${satellite.link.received} rx · ${satellite.link.lost} lost · ` +
          `${satellite.link.duplicates} dup · seq ${satellite.link.lastSequence ?? "-"}`,
      ),
    ];

    if (satellite.signal === null) {
      rows.push(this.row(`${indent}no radio readings`));
    } else {
      const signal = satellite.signal;
      const ratingTone = signal.rating === "good" ? "green" : signal.rating === "fair" ? "yellow" : "red";
      rows.push(
        this.row(
          `${indent}${signal.avgRssiDbm.toFixed(1)} dBm avg · snr ${signal.avgSnrDb.toFixed(1)} dB ` +
            `· last ${signal.lastRssiDbm.toFixed(1)} · ${this.tone(signal.rating, ratingTone)}`,
        ),
      );
    }

    return rows;
  }

  private snapshotOf(id: string): SatelliteSnapshot | undefined {
    return this.station.satellites.find((satellite) => satellite.id === id);
  }

  private record(tone: Tone, satelliteId: string, time: string, text: string): void {
    this.events.push({ tone, satelliteId, time, text });
    if (this.events.length > EVENT_SLOTS) this.events.shift();
  }

  /** Redraw in place: back up over the previous panel, then write it again. */
  private paint(): void {
    const lines = this.render();
    if (this.drawn > 0) this.out.write(`\x1b[${this.drawn}A`);
    for (const line of lines) this.out.write(`\x1b[2K${line}\n`);
    // A panel that grew shorter must not leave old rows underneath it.
    if (lines.length < this.drawn) this.out.write("\x1b[0J");
    this.drawn = lines.length;
  }

  private erase(): void {
    if (this.drawn === 0) return;
    this.out.write(`\x1b[${this.drawn}A\x1b[0J`);
    this.drawn = 0;
  }

  private tone(text: string, color: keyof typeof ANSI): string {
    return this.color ? `${ANSI[color]}${text}${ANSI.reset}` : text;
  }

  private row(content: string): string {
    const limit = this.width - 4;
    const plain = stripAnsi(content);
    // Drop the colouring only when the text has to be cut, so no escape is split.
    const text = plain.length <= limit ? content : `${plain.slice(0, limit - 1)}…`;
    const padding = " ".repeat(Math.max(0, limit - stripAnsi(text).length));
    return `│ ${text}${padding} │`;
  }

  private eventRow(event: DashboardEvent): string {
    const tone = event.tone === "lost" ? "red" : event.tone === "dup" ? "yellow" : "dim";
    return this.row(
      `${this.tone(event.time, "dim")}  ${this.tone(idLabel(event.satelliteId), "dim")} ` +
        `${this.tone(event.text, tone)}`,
    );
  }

  private footer(): string {
    const hint = "ctrl+c ends ";
    const status = truncate(this.status, Math.max(0, this.width - 6 - hint.length));
    return this.row(
      status + " ".repeat(Math.max(1, this.width - 4 - status.length - hint.length)) + this.tone(hint, "dim"),
    );
  }

  private top(): string {
    const label = truncate(` ground station · ${this.sourceName} `, this.width - 2);
    return `┌${label}${"─".repeat(Math.max(0, this.width - 2 - label.length))}┐`;
  }

  private separator(): string {
    return `├${"─".repeat(this.width - 2)}┤`;
  }

  private bottom(): string {
    return `└${"─".repeat(this.width - 2)}┘`;
  }
}
