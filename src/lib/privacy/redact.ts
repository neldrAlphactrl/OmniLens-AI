/**
 * On-device redaction. Detected face/PII regions are blurred in a new buffer.
 * If detection throws, times out, returns an error, or is unavailable, the
 * entire frame is blurred. The caller's buffer is never returned or modified.
 */

export type Region = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Frame = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

export type DetectionResult =
  | { ok: true; regions: Region[] }
  | { ok: false; error: string };

export type FaceDetector = {
  detect(frame: Frame, signal?: AbortSignal): DetectionResult | Promise<DetectionResult>;
};

export type FailClosedReason =
  | "detector-unavailable"
  | "detector-error"
  | "detector-threw"
  | "timeout"
  | "invalid-result";

export type RedactedFrame = Frame & {
  redacted: true;
  coverage: "regions" | "full-frame";
  failClosed: boolean;
  reason: "ok" | FailClosedReason;
};

export type RedactOptions = {
  detector?: FaceDetector | null;
  /** Milliseconds to wait for detection before blurring the whole frame. Default 250. */
  timeoutMs?: number;
};

const BLUR_RADIUS = 4;
const DEFAULT_TIMEOUT_MS = 250;

export function assertSafeToTransmit(frame: {
  redacted?: boolean;
  coverage?: string;
  failClosed?: boolean;
  data?: Uint8ClampedArray;
}): asserts frame is RedactedFrame {
  if (!frame || frame.redacted !== true || !(frame.data instanceof Uint8ClampedArray)) {
    throw new Error("Refusing to transmit a frame that was not redacted on-device.");
  }
  if (frame.failClosed === true && frame.coverage !== "full-frame") {
    throw new Error("Refusing to transmit a fail-closed frame that is not fully blurred.");
  }
}

export async function redactFrame(frame: Frame, options?: RedactOptions): Promise<RedactedFrame> {
  assertValidFrame(frame);
  const source = copyFrame(frame);
  try {
    const detection = await detectFaces(copyFrame(frame), options);
    if (!detection.ok) return blurEntireFrame(source, detection.reason);
    const redacted = blurDetectedRegions(source, detection.regions);
    if (redacted.data === frame.data || redacted.data === source.data) {
      return blurEntireFrame(source, "invalid-result");
    }
    return redacted;
  } catch {
    return blurEntireFrame(source, "detector-threw");
  }
}

function assertValidFrame(frame: Frame): void {
  if (!frame || !Number.isInteger(frame.width) || !Number.isInteger(frame.height)) {
    throw new Error("Frame dimensions must be positive integers.");
  }
  if (frame.width <= 0 || frame.height <= 0) {
    throw new Error("Frame dimensions must be positive integers.");
  }
  if (!(frame.data instanceof Uint8ClampedArray) || frame.data.length !== frame.width * frame.height * 4) {
    throw new Error("Frame data length does not match dimensions.");
  }
}

function copyFrame(frame: Frame): Frame {
  return {
    width: frame.width,
    height: frame.height,
    data: new Uint8ClampedArray(frame.data),
  };
}

class DetectorTimeout extends Error {
  constructor() {
    super("Face detection timed out");
    this.name = "DetectorTimeout";
  }
}

async function detectFaces(
  frame: Frame,
  options?: RedactOptions,
): Promise<{ ok: true; regions: Region[] } | { ok: false; reason: FailClosedReason }> {
  const detector = options?.detector;
  if (!detector || typeof detector.detect !== "function") {
    return { ok: false, reason: "detector-unavailable" };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { ok: false, reason: "timeout" };
  }

  const abort = new AbortController();
  let timedOut = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settleTimeout: (() => void) | undefined;

  const guarded = new Promise<unknown>((resolve, reject) => {
    Promise.resolve()
      .then(() => detector.detect(frame, abort.signal))
      .then(
        (value) => {
          if (settled) resolve(null);
          else resolve(value);
        },
        (error: unknown) => {
          if (settled) resolve(null);
          else reject(error);
        },
      );
  });
  void guarded.catch(() => {});

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
      reject(new DetectorTimeout());
    }, timeoutMs);
    settleTimeout = () => {
      if (!timedOut) reject(new DetectorTimeout());
    };
  });
  // Promise.race only consumes the first settlement. Keep the loser from
  // surfacing as an unhandled rejection, including a late detector failure.
  void timeout.catch(() => {});

  try {
    const result = await Promise.race([guarded, timeout]);
    settled = true;
    if (timedOut) return { ok: false, reason: "timeout" };
    return classifyDetection(result);
  } catch (error) {
    settled = true;
    if (timedOut || error instanceof DetectorTimeout) return { ok: false, reason: "timeout" };
    return { ok: false, reason: "detector-threw" };
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    settleTimeout?.();
  }
}

function classifyDetection(
  result: unknown,
): { ok: true; regions: Region[] } | { ok: false; reason: FailClosedReason } {
  if (result instanceof Error) return { ok: false, reason: "detector-error" };
  if (!result || typeof result !== "object") return { ok: false, reason: "invalid-result" };
  const record = result as { ok?: unknown; error?: unknown; regions?: unknown };
  // An error wins over any regions shipped alongside it. Partial hits must
  // not leave the rest of the frame sharp.
  if (record.ok === false) return { ok: false, reason: "detector-error" };
  if (typeof record.error === "string" && record.error.length > 0 && record.ok !== true) {
    return { ok: false, reason: "detector-error" };
  }
  if (record.ok !== true) return { ok: false, reason: "invalid-result" };
  const regions = parseRegions(record.regions);
  if (regions === null) return { ok: false, reason: "invalid-result" };
  return { ok: true, regions };
}

function parseRegions(regions: unknown): Region[] | null {
  if (!Array.isArray(regions)) return null;
  const parsed: Region[] = [];
  for (const region of regions) {
    if (!region || typeof region !== "object") return null;
    const candidate = region as Record<string, unknown>;
    const values = [candidate.x, candidate.y, candidate.width, candidate.height];
    if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
    parsed.push({
      x: candidate.x as number,
      y: candidate.y as number,
      width: candidate.width as number,
      height: candidate.height as number,
    });
  }
  return parsed;
}

function blurEntireFrame(source: Frame, reason: FailClosedReason): RedactedFrame {
  const data = new Uint8ClampedArray(source.data);
  boxBlur(data, source.width, source.height, { x: 0, y: 0, width: source.width, height: source.height }, BLUR_RADIUS);
  return {
    width: source.width,
    height: source.height,
    data,
    redacted: true,
    coverage: "full-frame",
    failClosed: true,
    reason,
  };
}

function blurDetectedRegions(source: Frame, regions: Region[]): RedactedFrame {
  const data = new Uint8ClampedArray(source.data);
  for (const region of regions) {
    boxBlur(data, source.width, source.height, region, BLUR_RADIUS);
  }
  return {
    width: source.width,
    height: source.height,
    data,
    redacted: true,
    coverage: "regions",
    failClosed: false,
    reason: "ok",
  };
}

function boxBlur(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  region: Region,
  radius: number,
): void {
  const x0 = clamp(Math.floor(region.x), 0, width);
  const y0 = clamp(Math.floor(region.y), 0, height);
  const x1 = clamp(Math.ceil(region.x + region.width), 0, width);
  const y1 = clamp(Math.ceil(region.y + region.height), 0, height);
  if (x1 <= x0 || y1 <= y0) return;

  const src = new Uint8ClampedArray(data);
  const r = Math.max(1, Math.floor(radius));

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      let count = 0;
      const yStart = Math.max(y0, y - r);
      const yEnd = Math.min(y1 - 1, y + r);
      const xStart = Math.max(x0, x - r);
      const xEnd = Math.min(x1 - 1, x + r);
      for (let yy = yStart; yy <= yEnd; yy += 1) {
        for (let xx = xStart; xx <= xEnd; xx += 1) {
          const index = (yy * width + xx) * 4;
          red += src[index] ?? 0;
          green += src[index + 1] ?? 0;
          blue += src[index + 2] ?? 0;
          alpha += src[index + 3] ?? 0;
          count += 1;
        }
      }
      const offset = (y * width + x) * 4;
      data[offset] = Math.round(red / count);
      data[offset + 1] = Math.round(green / count);
      data[offset + 2] = Math.round(blue / count);
      data[offset + 3] = Math.round(alpha / count);
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
