/**
 * What the ESP32-S payload reports. Signal strength is deliberately absent: the
 * satellite cannot measure how well the ground station heard it.
 */
export interface TelemetryFrame {
  /** Monotonic frame counter incremented on the satellite. */
  sequence: number;
  /** Satellite uptime in milliseconds at the moment of transmission. */
  uptimeMs: number;
  /** Payload battery voltage in volts. */
  batteryV: number;
  /** On-board temperature in degrees Celsius. */
  temperatureC: number;
}

/** Radio metrics the ground station measured for one received frame. */
export interface SignalSample {
  /** Received signal strength at the ground station radio, in dBm. */
  rssiDbm: number;
  /** Signal-to-noise ratio at the ground station radio, in dB. */
  snrDb: number;
}

/** Identity used for a frame whose wire format carried no satellite id. */
export const DEFAULT_SATELLITE_ID = "default";

/**
 * Short ASCII ids only: the id reaches a log line and a panel row, so whitespace,
 * colons and newlines would let a frame garble the display.
 */
export const SATELLITE_ID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;

/**
 * One decoded downlink message: the payload, the satellite that sent it, plus the
 * ground radio's reading when the transport (a radio modem, or the simulator) can
 * supply one. A plain UDP or serial link often cannot, so the reading is optional.
 */
export interface DownlinkMessage {
  /**
   * Which payload sent this frame, when the wire format carries one. The station
   * treats a missing id as `DEFAULT_SATELLITE_ID`, i.e. one unnamed satellite.
   */
  satelliteId?: string;
  frame: TelemetryFrame;
  signal: SignalSample | null;
}

/** A message together with the time the ground station received it. */
export interface ReceivedFrame extends DownlinkMessage {
  receivedAt: Date;
}
