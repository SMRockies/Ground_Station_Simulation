import { createSocket } from "node:dgram";
import { scriptedMessage } from "./frame-source.js";
import { SATELLITE_ID_PATTERN, type DownlinkMessage } from "./telemetry.js";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 5001;
const DEFAULT_COUNT = 6;
const DEFAULT_CADENCE_MS = 150;

const USAGE =
  "usage: pnpm send [--port 5001] [--sat A] [--count 6] [--gap 4] [--cadence 150] " +
  "[--format csv|json] [--no-signal]";

interface SenderOptions {
  port: number;
  /** Highest sequence to send, starting at 1. */
  count: number;
  /** Sequences left out, to exercise the receiver's gap arithmetic. */
  gaps: Set<number>;
  cadenceMs: number;
  format: "csv" | "json";
  /** Off with `--no-signal`, for a link that reports no RSSI/SNR. */
  signal: boolean;
  /** Sent in every frame with `--sat`, so one station can tell two payloads apart. */
  satelliteId?: string;
}

function parseArgs(argv: string[]): SenderOptions {
  const options: SenderOptions = {
    port: DEFAULT_PORT,
    count: DEFAULT_COUNT,
    gaps: new Set(),
    cadenceMs: DEFAULT_CADENCE_MS,
    format: "csv",
    signal: true,
  };

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
      index += 1;
      return next;
    };

    switch (flag) {
      case "--port": {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`bad --port\n${USAGE}`);
        }
        options.port = port;
        break;
      }
      case "--count": {
        const count = Number(value());
        if (!Number.isInteger(count) || count < 1) {
          throw new Error(`bad --count\n${USAGE}`);
        }
        options.count = count;
        break;
      }
      case "--gap": {
        for (const part of value().split(",")) {
          const sequence = Number(part.trim());
          if (!Number.isInteger(sequence) || sequence < 1) {
            throw new Error(`bad --gap "${part.trim()}"\n${USAGE}`);
          }
          options.gaps.add(sequence);
        }
        break;
      }
      case "--cadence": {
        const cadenceMs = Number(value());
        if (!Number.isFinite(cadenceMs) || cadenceMs < 0) {
          throw new Error(`bad --cadence\n${USAGE}`);
        }
        options.cadenceMs = cadenceMs;
        break;
      }
      case "--format": {
        const format = value();
        if (format !== "csv" && format !== "json") {
          throw new Error(`unknown --format "${format}"\n${USAGE}`);
        }
        options.format = format;
        break;
      }
      case "--sat": {
        const satelliteId = value().trim();
        if (!SATELLITE_ID_PATTERN.test(satelliteId)) {
          throw new Error(`bad --sat "${satelliteId}" (1-16 letters, digits, _ or -)\n${USAGE}`);
        }
        options.satelliteId = satelliteId;
        break;
      }
      case "--no-signal":
        options.signal = false;
        break;
      case "--help":
      case "-h":
        console.log(USAGE);
        process.exit(0);
      default:
        throw new Error(`unknown option ${flag}\n${USAGE}`);
    }
  }

  return options;
}

/** Encode exactly what `parseMessage` accepts: CSV values or a JSON object. */
function encode(message: DownlinkMessage, format: "csv" | "json"): string {
  const { satelliteId, frame, signal } = message;

  if (format === "json") {
    const json: Record<string, number | string> =
      satelliteId === undefined ? { ...frame } : { satellite: satelliteId, ...frame };
    if (signal !== null) {
      json["rssiDbm"] = signal.rssiDbm;
      json["snrDb"] = signal.snrDb;
    }
    return JSON.stringify(json);
  }

  const values: (number | string)[] = [frame.sequence, frame.uptimeMs, frame.batteryV, frame.temperatureC];
  if (signal !== null) values.push(signal.rssiDbm, signal.snrDb);
  // The id leads the line, which is the shape the decoder expects.
  if (satelliteId !== undefined) values.unshift(satelliteId);
  return values.join(",");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const sequences = Array.from({ length: options.count }, (_, index) => index + 1).filter(
    (sequence) => !options.gaps.has(sequence),
  );
  if (sequences.length === 0) {
    throw new Error(`--gap skips every one of the ${options.count} frames\n${USAGE}`);
  }

  const socket = createSocket("udp4");
  try {
    for (const [index, sequence] of sequences.entries()) {
      const message = scriptedMessage(sequence, options.cadenceMs, options.satelliteId);
      const payload = encode(options.signal ? message : { ...message, signal: null }, options.format);

      await new Promise<void>((resolve, reject) =>
        socket.send(Buffer.from(payload, "utf8"), options.port, HOST, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      console.log(`sent seq=${sequence} ${payload}`);

      // No wait after the last frame, so the pass ends as soon as it is sent.
      if (index < sequences.length - 1) await wait(options.cadenceMs);
    }
  } finally {
    socket.close();
  }

  console.log(
    `Done: ${sequences.length} of ${options.count} frames to ${HOST}:${options.port}, ` +
      `skipped ${options.count - sequences.length}.`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
