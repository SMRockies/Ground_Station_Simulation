# Ground Station Simulation

Simulates a ground station receiving downlink telemetry from an ESP32-S based satellite.

## Requirements

- Node.js 20 or newer
- pnpm (this project uses pnpm, not npm)

## Setup

```bash
pnpm install
```

## Commands

```bash
pnpm start       # run the simulator once
pnpm send        # feed a running UDP listener some frames
pnpm dev         # run with watch/reload
pnpm test        # run the receiver tests
pnpm typecheck   # type check without emitting
```

## Layout

```
src/
  index.ts         entry point; picks a frame source and drives the station
  send.ts          local UDP sender for testing a running listener
  ui.ts            live terminal dashboard for an interactive run
  station.ts       one receiver per satellite, routed by id
  receiver.ts      receiver loop: per-frame logging, rolling signal quality, frame-loss accounting
  frame-source.ts  frame sources (simulated, serial, UDP) and the wire decoder
  telemetry.ts     payload frame, ground-side signal reading and message types
  station.test.ts      per-satellite isolation of sequences, loss, duplicates and signal
  receiver.test.ts     gap/duplicate loss arithmetic, signal window, timeout detection
  frame-source.test.ts wire format, stream reassembly, UDP and simulated sources
```

## Frame sources

A source yields `TelemetryFrame`s; the receiver never knows which kind it is.

```bash
pnpm start                                  # simulated pass (default)
pnpm start --source udp --port 5001         # listen for WiFi datagrams from the payload
pnpm start --source serial                  # read newline-delimited frames from stdin
pnpm start --serial /dev/ttyUSB0            # open a serial device directly
pnpm start --source udp --timeout 5000      # per-source override for the loss deadline
```

Each line or datagram is one frame: either CSV or a JSON object. The payload is
`sequence,uptimeMs,batteryV,temperatureC` (or `{"sequence":1,...}`). A ground radio
that can measure the link may append `rssiDbm,snrDb` (or include those keys); when
it cannot, the fields are simply left out and the station reports no signal quality
rather than a fabricated one. Malformed input is dropped with a warning instead of
ending the pass.

A satellite may name itself by prefixing its id: `A,sequence,uptimeMs,batteryV,temperatureC[,...]`
(or `{"satellite":"A",...}`). Without an id the frame belongs to the unnamed
satellite, so a single-payload setup needs no change. The id is a short ASCII token
(letters, digits, `_` or `-`, up to 16 characters).

- **UDP** binds `0.0.0.0:<port>` and takes one frame per datagram, so the ESP32-S can
  send with `sendto()` on the ground station's address. Message the port and IP back
  with `--port`.
- **Serial** reads newline-delimited frames. With no path it reads stdin, which is the
  portable option: configure the port (`stty -F /dev/ttyUSB0 115200 raw`, or
  `mode COM5 BAUD=115200 PARITY=N DATA=8 STOP=1` on Windows) and pipe it in, or hand
  the device path to `--serial`. A directly opened path keeps whatever line settings
  the OS already has, so configure it first.
- **Simulated** replays a scripted 14-frame pass at 150 ms, dropping sequences 4 and 9, and
  stands in for the ground radio by giving every frame a plausible RSSI/SNR reading.

Live sources default to a 2000 ms frame timeout, the simulated one to 400 ms to match
its 150 ms cadence.

## Feeding the UDP listener

`pnpm send` sends CSV (or JSON) frames to a listener in another terminal, so the live
path can be exercised without a radio or a throwaway script:

```bash
pnpm start --source udp --port 5001            # terminal 1
pnpm send --port 5001 --gap 4 --count 6        # terminal 2
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `5001` | listener port on `127.0.0.1` |
| `--count` | `6` | highest sequence to send, starting at 1 |
| `--gap` | none | sequences to leave out; comma-separated, e.g. `--gap 4,9` |
| `--cadence` | `150` | milliseconds between frames |
| `--format` | `csv` | `csv` or `json` |
| `--no-signal` | off | omit RSSI/SNR, as a link that cannot measure them would |
| `--sat` | none | satellite id carried in every frame, so one station can tell several payloads apart |

A skipped sequence is not sent at all, so the receiver sees the gap on the next frame
that does arrive (`[LOST 1 frame before this one]`). Idling longer than the frame
timeout instead makes the watchdog count the expected sequence as lost. The sender
prints each datagram it sends, then a summary line.

## Two satellites

One process now tracks several payloads at once, each with its own sequence space,
loss count, timeout deadline and signal window. Add the id to the wire format and
everything else follows:

```bash
# terminal 1: one station, both payloads on the same port
pnpm start --source udp --port 5001
# terminal 2
pnpm send --sat A --port 5001 --gap 4 --count 6
# terminal 3
pnpm send --sat B --port 5001 --count 4
```

The panel paints one block of meters per satellite, events are tagged with the
satellite that sent them, and the summary prints a section per satellite. Two
satellites sharing a port without ids would collide (both start at sequence 1), so
the id is what makes the accounting meaningful.

For the local sender, `--sat` is optional; without it the frames carry no id and
land on the unnamed satellite, which is the right default for a single payload.

## Live dashboard

On a terminal, `pnpm start` paints a panel instead of scrolling a line per frame: a
loss meter and counters, an RSSI meter with the window's last/min/max and a quality
rating, then the most recent frames with gaps, duplicates and timed-out slots marked.
It redraws in place on a 100 ms timer, so a slot that expires appears as `slot timed
out` even though no frame arrived to trigger the redraw.

Ctrl+C (or SIGTERM) closes the source, which ends the frame loop. The station then
still waits out the tail slots, so the frames missing at the end of the pass are
counted, and prints the same link and signal summary before exiting. A second Ctrl+C
exits immediately, without that tail wait or the summary.

## Live dashboard

On a terminal, `pnpm start` paints a panel instead of scrolling a line per frame: a
loss meter and counters, an RSSI meter with the window's last/min/max and a quality
rating, then the most recent frames with gaps, duplicates and timed-out slots marked.
It redraws in place on a 100 ms timer, so a slot that expires appears as `slot timed
out` even though no frame arrived to trigger the redraw.

Ctrl+C (or SIGTERM) keeps the panel while the tail slots expire, then clears it and
prints the usual summary. Width is clamped to 72 columns.

When stdout is not a terminal — piped, redirected, or on CI — it falls back to the
one-line-per-frame log and the plain start message, since cursor movement would
corrupt that output. `NO_COLOR=1` keeps the panel but drops the colours.

## How it works

`GroundStation` keeps one `GroundStationReceiver` per satellite id and routes each
frame to the one for its id, so two payloads sharing a port never collide in
sequence space. Each receiver does the per-frame accounting independently:

`GroundStationReceiver.receive()` takes one decoded frame and:

- logs it with a timestamp, its RSSI/SNR/battery/temperature, and the running link state
- flags gaps: a jump in `sequence` counts the missing frames as lost, a repeat counts as duplicate/out-of-order
- keeps the last `windowSize` signal readings (default 20) for average/min/max RSSI and average SNR, and derives a `good`/`fair`/`poor` rating from those averages; frames from a link that reports no reading still count for loss, but are not averaged

A gap is only visible when a later frame arrives, so the receiver also watches a deadline (`frameTimeoutMs`, default 2000 ms, `0` disables it): once no new frame has arrived for that long, `checkTimeouts()` declares the expected sequence lost and advances to the next one. Each further elapsed slot counts another frame, which is how frames dropped at the very end of a pass get counted. Only new data restarts the deadline — a duplicate or out-of-order frame is not evidence that the expected sequence is still coming, so it cannot postpone a real loss. The watch runs on a timer started by the first frame; call `receiver.stop()` when the pass is over.

`pnpm start` drives a receiver through the selected source, waits for the slots after the last arrival to expire, then prints the link and signal summary.

## Notes

- `packageManager` in `package.json` pins the pnpm version, so Corepack activates the same pnpm for anyone on the project. If `pnpm` is not on your PATH yet, run `corepack enable` once.
- `pnpm-workspace.yaml` holds `allowBuilds: esbuild: true`. pnpm 12 refuses to finish an install while a dependency's build script is undecided, so add an entry there for any new native dependency.
- Commit `pnpm-lock.yaml`; do not commit `node_modules`.
