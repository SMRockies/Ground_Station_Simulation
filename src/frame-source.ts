import { createSocket, type Socket } from "node:dgram";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { SATELLITE_ID_PATTERN, type DownlinkMessage, type SignalSample, type TelemetryFrame } from "./telemetry.js";

/**
 * Where frames come from: a simulated pass, a serial link or the ESP32-S sending
 * telemetry over WiFi as UDP datagrams. The receiver does not care which one it is.
 */
export interface FrameSource {
  /** Name for startup and error logs. */
  readonly name: string;
  /**
   * Messages as they arrive. Iteration ends when the source ends on its own or when
   * `close()` is called, which is what lets a shutdown drain the pass. Call once.
   */
  frames(): AsyncIterable<DownlinkMessage>;
  /** Stop iterating and release the socket, stream or timer it holds. Idempotent. */
  close(): void;
}

/** Raised when a line or datagram is not a telemetry message. */
export class FrameFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameFormatError";
  }
}

/** Wire order of the bare comma-separated payload the ESP32-S sends. */
const PAYLOAD_FIELDS = ["sequence", "uptimeMs", "batteryV", "temperatureC"] as const;

/** Optional trailing fields, added by a ground radio that can measure them. */
const SIGNAL_FIELDS = ["rssiDbm", "snrDb"] as const;

/**
 * CSV shapes accepted: payload, payload plus readings, and either of those behind a
 * leading satellite id. The field count decides which one a line is.
 */
const PAYLOAD_COUNT = PAYLOAD_FIELDS.length;
const SIGNAL_COUNT = SIGNAL_FIELDS.length;
const CSV_COUNTS = [PAYLOAD_COUNT, PAYLOAD_COUNT + SIGNAL_COUNT, PAYLOAD_COUNT + 1, PAYLOAD_COUNT + SIGNAL_COUNT + 1];

function toSatelliteId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!SATELLITE_ID_PATTERN.test(id)) {
    throw new FrameFormatError(`satellite id is not a short ASCII token: ${JSON.stringify(value)}`);
  }
  return id;
}

type Logger = (message: string) => void;

function toNumber(value: unknown, field: string): number {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;

  if (!Number.isFinite(number)) {
    throw new FrameFormatError(`${field} is not a number: ${String(value)}`);
  }
  return number;
}

/** A fractional sequence would silently break the gap arithmetic, so refuse it. */
function toSequence(value: unknown): number {
  const sequence = toNumber(value, "sequence");
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new FrameFormatError(`sequence is not a whole number: ${String(value)}`);
  }
  return sequence;
}

function decodePayload(fields: Record<string, unknown>): TelemetryFrame {
  return {
    sequence: toSequence(fields["sequence"]),
    uptimeMs: toNumber(fields["uptimeMs"], "uptimeMs"),
    batteryV: toNumber(fields["batteryV"], "batteryV"),
    temperatureC: toNumber(fields["temperatureC"], "temperatureC"),
  };
}

/**
 * Radio metrics are ground-side, so they are optional: a link that cannot measure
 * them leaves them out and the station reports no signal quality instead of a
 * fabricated one.
 */
function decodeSignal(fields: Record<string, unknown>): SignalSample | null {
  if (fields["rssiDbm"] === undefined && fields["snrDb"] === undefined) return null;
  return {
    rssiDbm: toNumber(fields["rssiDbm"], "rssiDbm"),
    snrDb: toNumber(fields["snrDb"], "snrDb"),
  };
}

/**
 * Decode one line or datagram into a message.
 *
 * Accepts a JSON object (`{"sequence":1,...}`) or the bare CSV line the payload
 * sends, one value per field. The payload is `sequence,uptimeMs,batteryV,temperatureC`;
 * a ground radio may append `rssiDbm,snrDb`, and a satellite sharing the link may
 * prefix its id: `A,sequence,uptimeMs,batteryV,temperatureC[,...]`. JSON carries the
 * id as `"satellite": "A"`. Without an id the frame belongs to the unnamed satellite.
 */
export function parseMessage(raw: string): DownlinkMessage {
  const text = raw.trim();
  if (text === "") {
    throw new FrameFormatError("empty frame");
  }

  let fields: Record<string, unknown>;
  let satelliteId: string | undefined;

  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FrameFormatError("invalid JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new FrameFormatError("JSON message is not an object");
    }
    fields = parsed as Record<string, unknown>;
    if (fields["satellite"] !== undefined) satelliteId = toSatelliteId(fields["satellite"]);
  } else {
    const values = text.split(",").map((value) => value.trim());
    if (!CSV_COUNTS.includes(values.length)) {
      throw new FrameFormatError(
        `expected ${PAYLOAD_COUNT} payload values, optionally behind a satellite id and ` +
          `followed by ${SIGNAL_COUNT} signal values, got ${values.length}`,
      );
    }

    if (values.length === PAYLOAD_COUNT + 1 || values.length === PAYLOAD_COUNT + SIGNAL_COUNT + 1) {
      const idField = values.shift()!;
      // A numeric first field is a malformed payload line, not a satellite called "1".
      if (Number.isFinite(Number(idField))) {
        throw new FrameFormatError(`satellite id must not be numeric: ${idField}`);
      }
      satelliteId = toSatelliteId(idField);
    }

    fields = {};
    [...PAYLOAD_FIELDS, ...SIGNAL_FIELDS].forEach((field, index) => {
      if (index < values.length) fields[field] = values[index];
    });
  }

  const message: DownlinkMessage = { frame: decodePayload(fields), signal: decodeSignal(fields) };
  if (satelliteId !== undefined) message.satelliteId = satelliteId;
  return message;
}

/** Parse a line, reporting malformed ones instead of ending the pass. */
function decodeLine(line: string, source: string, log: Logger): DownlinkMessage | null {
  if (line.trim() === "") return null;
  try {
    return parseMessage(line);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`${source}: dropped frame (${reason})`);
    return null;
  }
}

/** Frames from any newline-delimited stream, e.g. stdin from a serial bridge. */
export class LineFrameSource implements FrameSource {
  readonly name: string;
  private readonly stream: Readable;
  private readonly log: Logger;
  private closed = false;

  constructor(stream: Readable, options: { name?: string; log?: Logger } = {}) {
    this.stream = stream;
    this.name = options.name ?? "stdin";
    this.log = options.log ?? ((message) => console.warn(message));
  }

  frames(): AsyncIterable<DownlinkMessage> {
    return this.readLines();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Destroying the stream is what unblocks a read waiting on the next line.
    this.stream.destroy();
  }

  private async *readLines(): AsyncIterable<DownlinkMessage> {
    this.stream.setEncoding("utf8");
    let buffer = "";

    try {
      for await (const chunk of this.stream) {
        if (this.closed) return;
        buffer += chunk as string;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const message = decodeLine(line, this.name, this.log);
          if (message !== null) yield message;
          newline = buffer.indexOf("\n");
        }
      }
    } catch (error) {
      // Close destroys the stream under the iterator; that is a shutdown, not a fault.
      if (!this.closed) throw error;
      return;
    }

    if (this.closed) return;
    const tail = decodeLine(buffer, this.name, this.log);
    if (tail !== null) yield tail;
  }
}

/**
 * Newline-delimited frames from a serial device path, or from stdin when no path
 * is given. A path is opened at whatever line settings the OS already has, so
 * configure the port first (`stty -F /dev/ttyUSB0 115200 raw`, or `mode COM5
 * BAUD=115200 PARITY=N DATA=8 STOP=1` on Windows). Piping a serial bridge into
 * stdin avoids that entirely.
 */
export function serialSource(options: { path?: string } = {}): FrameSource {
  const { path } = options;
  if (path === undefined) {
    return new LineFrameSource(process.stdin, { name: "serial stdin" });
  }
  return new LineFrameSource(createReadStream(path), { name: `serial ${path}` });
}

/** Frames as UDP datagrams, one per datagram (or newline-delimited within one). */
export class UdpFrameSource implements FrameSource {
  readonly name: string;
  private readonly socket: Socket;
  private readonly bound: Promise<number>;
  private readonly log: Logger;
  private readonly queue: DownlinkMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  constructor(options: { port: number; bindAddress?: string; log?: Logger }) {
    const bindAddress = options.bindAddress ?? "0.0.0.0";
    this.name = `udp ${bindAddress}:${options.port}`;
    this.log = options.log ?? ((message) => console.warn(message));

    const socket = createSocket({ type: "udp4" });
    this.socket = socket;
    socket.on("message", (message) => {
      for (const line of message.toString("utf8").split("\n")) {
        const decoded = decodeLine(line, this.name, this.log);
        if (decoded !== null) this.queue.push(decoded);
      }
      this.release();
    });

    this.bound = new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(options.port, bindAddress, () => {
        socket.off("error", reject);
        socket.on("error", (error) => this.log(`${this.name}: ${error.message}`));
        resolve(socket.address().port);
      });
    });
    // Nobody may be awaiting `ready` yet; frames() still surfaces a bind failure.
    this.bound.catch(() => {});
  }

  /** Resolves to the bound port once listening; useful with `port: 0` in tests. */
  get ready(): Promise<number> {
    return this.bound;
  }

  frames(): AsyncIterable<DownlinkMessage> {
    return this.iterate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.bound.then(
      () => this.socket.close(),
      () => {}, // bind never completed, so there is nothing to close
    );
    this.release();
  }

  /** Wake the consumer that is waiting for the next datagram. */
  private release(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private async *iterate(): AsyncIterable<DownlinkMessage> {
    await this.bound;
    while (true) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

function round(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

/**
 * One frame of a scripted pass, rounded to the precision the logs print. The
 * simulated source replays these and `pnpm send` puts the same ones on the wire.
 */
export function scriptedMessage(sequence: number, stepMs: number, satelliteId?: string): DownlinkMessage {
  return {
    ...(satelliteId === undefined ? {} : { satelliteId }),
    frame: {
      sequence,
      uptimeMs: sequence * stepMs,
      batteryV: round(4.05 - sequence * 0.004, 2),
      temperatureC: round(21.5 + Math.sin(sequence / 3), 1),
    },
    signal: {
      rssiDbm: round(-88 - (sequence % 5) * 1.5, 1),
      snrDb: round(9 - (sequence % 4) * 0.8, 1),
    },
  };
}

/**
 * Replays a scripted pass, dropping frames the way a real downlink loses them. It
 * also plays the ground radio, producing the signal readings a real receiver
 * would measure.
 */
export class SimulatedFrameSource implements FrameSource {
  readonly name = "simulated pass";
  private readonly intervalMs: number;
  private readonly totalFrames: number;
  private readonly dropped: ReadonlySet<number>;
  private readonly satelliteId: string;
  private closed = false;

  constructor(
    options: {
      intervalMs?: number;
      totalFrames?: number;
      droppedSequences?: number[];
      satelliteId?: string;
    } = {},
  ) {
    this.intervalMs = options.intervalMs ?? 150;
    this.totalFrames = options.totalFrames ?? 14;
    this.dropped = new Set(options.droppedSequences ?? [4, 9]);
    this.satelliteId = options.satelliteId ?? "SIM";
  }

  async *frames(): AsyncIterable<DownlinkMessage> {
    for (let sequence = 1; sequence <= this.totalFrames; sequence++) {
      if (this.closed) return;
      if (this.dropped.has(sequence)) continue;
      await new Promise((resolve) => setTimeout(resolve, this.intervalMs));
      if (this.closed) return;
      yield scriptedMessage(sequence, this.intervalMs, this.satelliteId);
    }
  }

  close(): void {
    this.closed = true;
  }
}
