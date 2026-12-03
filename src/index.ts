import { serialSource, SimulatedFrameSource, UdpFrameSource, type FrameSource } from "./frame-source.js";
import { GroundStation } from "./station.js";
import { TerminalDashboard } from "./ui.js";

const SIMULATED_TIMEOUT_MS = 400;
const LIVE_TIMEOUT_MS = 2000;
/** Tail slots to wait out once the loop ends: the pass's last frames plus a margin. */
const SIMULATED_TAIL_SLOTS = 2.5;
const LIVE_TAIL_SLOTS = 1.5;
const DEFAULT_UDP_PORT = 5001;

const USAGE =
  "usage: pnpm start [--source sim|udp|serial] [--port 5001] [--serial /dev/ttyUSB0] [--timeout 2000]";

interface CliOptions {
  source: "sim" | "udp" | "serial";
  port: number;
  serialPath?: string;
  timeoutMs?: number;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { source: "sim", port: DEFAULT_UDP_PORT };

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
      index += 1;
      return next;
    };

    switch (flag) {
      case "--source": {
        const source = value();
        if (source !== "sim" && source !== "udp" && source !== "serial") {
          throw new Error(`unknown source "${source}"\n${USAGE}`);
        }
        options.source = source;
        break;
      }
      case "--port": {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error(`bad --port\n${USAGE}`);
        }
        options.port = port;
        break;
      }
      case "--serial":
        options.serialPath = value();
        options.source = "serial";
        break;
      case "--timeout": {
        const timeoutMs = Number(value());
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
          throw new Error(`bad --timeout\n${USAGE}`);
        }
        options.timeoutMs = timeoutMs;
        break;
      }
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

function parseOptions(argv: string[]): CliOptions {
  try {
    return parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function createSource(options: CliOptions): FrameSource {
  if (options.source === "udp") return new UdpFrameSource({ port: options.port });
  if (options.source === "serial") return serialSource({ path: options.serialPath });
  return new SimulatedFrameSource();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printSummary(station: GroundStation): void {
  const satellites = station.satellites;

  if (satellites.length === 0) {
    console.log("\nLink: no frames received from any satellite");
    return;
  }

  for (const { id, link, signal } of satellites) {
    console.log(`\nSatellite ${id}`);
    console.log(
      `  Link: ${link.received} received, ${link.lost} lost, ${link.duplicates} duplicate/out-of-order ` +
        `— loss rate ${(link.lossRate * 100).toFixed(1)}%`,
    );

    if (signal) {
      console.log(
        `  Signal: last ${signal.lastRssiDbm.toFixed(1)}dBm, avg ${signal.avgRssiDbm.toFixed(1)}dBm ` +
          `(${signal.minRssiDbm.toFixed(1)}..${signal.maxRssiDbm.toFixed(1)}), ` +
          `avg snr ${signal.avgSnrDb.toFixed(1)}dB — quality ${signal.rating}`,
      );
    } else {
      console.log("  Signal: no radio readings; this link does not report RSSI/SNR");
    }
  }
}

const options = parseOptions(process.argv.slice(2));
const simulated = options.source === "sim";
// A scripted pass sends every 150 ms; a real downlink may be far slower.
const timeoutMs = options.timeoutMs ?? (simulated ? SIMULATED_TIMEOUT_MS : LIVE_TIMEOUT_MS);
const source = createSource(options);
// Resolved up front so the panel can show the port actually bound, not just the ask.
const udpPort = source instanceof UdpFrameSource ? await source.ready : null;
const sourceName = udpPort === null ? source.name : `udp port ${udpPort}`;

// The panel reads the station's state, and the station feeds the panel, so the
// logger closes over a variable that is assigned just below.
let dashboard: TerminalDashboard | null = null;
const interactive = process.stdout.isTTY === true;
const station = new GroundStation({
  windowSize: 10,
  frameTimeoutMs: timeoutMs,
  log: interactive ? (received, _receiver, sequence) => dashboard?.frame(received, sequence) : undefined,
});

if (interactive) {
  dashboard = new TerminalDashboard({
    sourceName,
    station,
    timeoutMs,
    initialStatus: `waiting for frames, timeout ${timeoutMs}ms`,
  });
  dashboard.start();
} else {
  // Cursor control would corrupt a file or a pipe, so those get one line per frame.
  console.log(
    udpPort === null
      ? `Receiving from ${source.name} (frame timeout ${timeoutMs}ms)`
      : `Listening for ${source.name} frames on UDP port ${udpPort}`,
  );
}

// The first interrupt closes the source, which ends the frame loop so the pass
// still gets its tail slots and summary. The handler stays attached, so a second
// interrupt exits immediately instead of waiting those slots out.
let interrupted = false;
function shutdown(): void {
  if (interrupted) {
    console.log("\nInterrupted again; exiting.");
    process.exit(130); // 128 + SIGINT, the code a shell reports for Ctrl+C
  }
  interrupted = true;
  if (dashboard) {
    dashboard.setStatus("interrupted; closing the source");
  } else {
    console.log(`\nInterrupted; closing ${source.name}...`);
  }
  source.close();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  for await (const message of source.frames()) {
    station.receive(message);
  }

  // Whatever stopped the source, the next slots still expire with nothing to
  // expose the gap (a pass ending, a dropped tail frame), so wait them out.
  const tail = `Waiting for the next slots (${timeoutMs}ms each) to time out...`;
  if (dashboard) {
    dashboard.setStatus(`waiting out the last slots, ${timeoutMs}ms each`);
  } else {
    console.log(`\n${tail}`);
  }
  await wait(timeoutMs * (simulated ? SIMULATED_TAIL_SLOTS : LIVE_TAIL_SLOTS));
} catch (error) {
  console.error(`\nReceive loop failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  station.stop();
  source.close();
  // Erase the panel so the closing summary prints at a clean spot.
  dashboard?.stop();
}

printSummary(station);
