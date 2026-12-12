import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertSafeToTransmit,
  redactFrame,
  type FaceDetector,
  type Frame,
  type RedactedFrame,
} from "@/lib/privacy/redact";

function checkerboard(width: number, height: number): Frame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const on = ((x ^ y) & 1) === 1;
      data[index] = on ? 255 : 0;
      data[index + 1] = on ? 0 : 255;
      data[index + 2] = on ? 128 : 32;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

function snapshot(frame: Frame): Uint8ClampedArray {
  return new Uint8ClampedArray(frame.data);
}

function sameBytes(left: Uint8ClampedArray, right: Uint8ClampedArray): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function rgbChanged(input: Frame, output: Frame, x: number, y: number): boolean {
  const index = (y * input.width + x) * 4;
  return (
    input.data[index] !== output.data[index] ||
    input.data[index + 1] !== output.data[index + 1] ||
    input.data[index + 2] !== output.data[index + 2]
  );
}

function assertFullyBlurred(input: Frame, output: RedactedFrame): void {
  assert.notEqual(output.data, input.data);
  assert.equal(output.redacted, true);
  assert.equal(output.failClosed, true);
  assert.equal(output.coverage, "full-frame");
  for (let y = 0; y < input.height; y += 1) {
    for (let x = 0; x < input.width; x += 1) {
      assert.equal(rgbChanged(input, output, x, y), true, `pixel ${x},${y} still matches the raw frame`);
      assert.equal(output.data[(y * input.width + x) * 4 + 3], 255);
    }
  }
  assert.doesNotThrow(() => assertSafeToTransmit(output));
}

function assertInputUntouched(frame: Frame, before: Uint8ClampedArray): void {
  assert.equal(sameBytes(frame.data, before), true);
}

describe("on-device redaction", () => {
  it("blurs detected regions and leaves the rest of the frame intact", async () => {
    const frame = checkerboard(32, 32);
    const before = snapshot(frame);
    const region = { x: 8, y: 8, width: 16, height: 16 };
    const output = await redactFrame(frame, {
      detector: {
        detect: () => ({ ok: true, regions: [region] }),
      },
    });

    assert.equal(output.failClosed, false);
    assert.equal(output.coverage, "regions");
    assert.equal(output.reason, "ok");
    assert.notEqual(output.data, frame.data);
    for (let y = 0; y < frame.height; y += 1) {
      for (let x = 0; x < frame.width; x += 1) {
        const inside = x >= 8 && x < 24 && y >= 8 && y < 24;
        assert.equal(rgbChanged(frame, output, x, y), inside, `pixel ${x},${y}`);
      }
    }
    assert.doesNotThrow(() => assertSafeToTransmit(output));
    assert.throws(() => assertSafeToTransmit(frame), /not redacted/);
    assertInputUntouched(frame, before);
  });

  it("keeps a copy when detection succeeds and finds no faces", async () => {
    const frame = checkerboard(16, 16);
    const output = await redactFrame(frame, {
      detector: { detect: () => ({ ok: true, regions: [] }) },
    });
    assert.equal(output.failClosed, false);
    assert.equal(output.coverage, "regions");
    assert.notEqual(output.data, frame.data);
    assert.equal(sameBytes(output.data, frame.data), true);
    assert.doesNotThrow(() => assertSafeToTransmit(output));
  });
});

describe("integration: no raw frame can leave the device", () => {
  async function egress(frame: Frame, detector: FaceDetector | null, timeoutMs?: number): Promise<RedactedFrame> {
    const redacted = await redactFrame(frame, { detector, timeoutMs });
    assertSafeToTransmit(redacted);
    return redacted;
  }

  it("blurs the entire frame when no detector is available", async () => {
    const frame = checkerboard(24, 24);
    const before = snapshot(frame);
    for (const detector of [undefined, null, {} as FaceDetector]) {
      const output = await egress(frame, detector ?? null);
      assert.equal(output.reason, "detector-unavailable");
      assertFullyBlurred(frame, output);
    }
    assertInputUntouched(frame, before);
  });

  it("blurs the entire frame when detection throws", async () => {
    const frame = checkerboard(24, 24);
    const output = await egress(frame, {
      detect() {
        throw new Error("detector crashed");
      },
    });
    assert.equal(output.reason, "detector-threw");
    assertFullyBlurred(frame, output);
  });

  it("blurs the entire frame when detection rejects", async () => {
    const frame = checkerboard(24, 24);
    const output = await egress(frame, {
      detect() {
        return Promise.reject(new Error("detector rejected"));
      },
    });
    assert.equal(output.reason, "detector-threw");
    assertFullyBlurred(frame, output);
  });

  it("blurs the entire frame when detection returns an error, even if regions are attached", async () => {
    const frame = checkerboard(32, 32);
    const output = await egress(frame, {
      detect: () =>
        ({
          ok: false,
          error: "model unavailable",
          regions: [{ x: 0, y: 0, width: 4, height: 4 }],
        }) as never,
    });
    assert.equal(output.reason, "detector-error");
    assertFullyBlurred(frame, output);
    assert.equal(rgbChanged(frame, output, 31, 31), true);
  });

  it("blurs the entire frame when the detector returns an Error instance", async () => {
    const frame = checkerboard(16, 16);
    const output = await egress(frame, {
      detect: () => new Error("failed") as never,
    });
    assert.equal(output.reason, "detector-error");
    assertFullyBlurred(frame, output);
  });

  it("blurs the entire frame when detection times out", async () => {
    const frame = checkerboard(24, 24);
    let aborted = false;
    const started = Date.now();
    const output = await egress(
      frame,
      {
        detect(_frame, signal) {
          return new Promise((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("too slow")), 5_000);
            signal?.addEventListener("abort", () => {
              aborted = true;
              clearTimeout(timer);
              reject(new Error("aborted"));
            });
          });
        },
      },
      40,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `timeout took ${elapsed}ms`);
    assert.equal(aborted, true);
    assert.equal(output.reason, "timeout");
    assertFullyBlurred(frame, output);
  });

  it("blurs the entire frame when the detector payload is invalid", async () => {
    const frame = checkerboard(16, 16);
    const output = await egress(frame, {
      detect: () => ({ ok: true, regions: [{ x: "nope" }] }) as never,
    });
    assert.equal(output.reason, "invalid-result");
    assertFullyBlurred(frame, output);
  });

  it("does not let a late detector result replace a fail-closed frame", async () => {
    const frame = checkerboard(16, 16);
    let release: ((value: { ok: true; regions: [] }) => void) | undefined;
    const pending = redactFrame(frame, {
      timeoutMs: 30,
      detector: {
        detect: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      },
    });
    const output = await pending;
    assert.equal(output.reason, "timeout");
    assertFullyBlurred(frame, output);
    release?.({ ok: true, regions: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(output.coverage, "full-frame");
    assert.equal(output.failClosed, true);
    assert.throws(() => assertSafeToTransmit(frame), /not redacted/);
  });
});
