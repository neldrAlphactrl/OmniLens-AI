"use client";

// OwnSight live camera demo — privacy pipeline proof.
// Rules (non-negotiable):
// 1. Raw video never leaves this device. No upload, no recording.
// 2. Fail-closed: if face detection is unavailable or errors,
//    the whole frame is blurred instead of shown raw.
// 3. Every detected face is blurred by default.

import { useEffect, useRef, useState } from "react";

type FaceBox = { x: number; y: number; width: number; height: number };

export default function CameraPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState("Camera off");
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!running) return;
    let stream: MediaStream | null = null;
    let raf = 0;
    let stopped = false;

    async function start() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } catch {
        setStatus("Camera blocked — allow camera access and try again.");
        return;
      }
      const video = videoRef.current!;
      video.srcObject = stream;
      await video.play();

      // FaceDetector is built into Chrome/Edge. If missing -> fail closed.
      const Detector = (window as any).FaceDetector;
      const detector = Detector ? new Detector({ fastMode: true }) : null;
      setStatus(detector ? "Live — blurring every face on-device" : "No face detector in this browser — fail-closed full blur");

      const canvas = canvasRef.current!;
      const ctx = canvas.getContext("2d")!;

      const loop = async () => {
        if (stopped) return;
        const w = video.videoWidth || 640;
        const h = video.videoHeight || 480;
        if (canvas.width !== w) { canvas.width = w; canvas.height = h; }

        let faces: FaceBox[] | null = null;
        if (detector) {
          try {
            const found = await detector.detect(video);
            faces = found.map((f: any) => f.boundingBox);
          } catch { faces = null; }
        }

        if (faces === null) {
          // FAIL-CLOSED: blur everything rather than show raw video.
          ctx.filter = "blur(40px)";
          ctx.drawImage(video, 0, 0, w, h);
          ctx.filter = "none";
        } else {
          ctx.drawImage(video, 0, 0, w, h);
          for (const b of faces) {
            const pad = b.width * 0.35;
            const x = Math.max(0, b.x - pad), y = Math.max(0, b.y - pad);
            const bw = Math.min(w - x, b.width + pad * 2);
            const bh = Math.min(h - y, b.height + pad * 2);
            ctx.save();
            ctx.beginPath(); ctx.rect(x, y, bw, bh); ctx.clip();
            ctx.filter = "blur(28px)";
            ctx.drawImage(video, 0, 0, w, h);
            ctx.restore();
          }
        }
        raf = requestAnimationFrame(loop);
      };
      loop();
    }
    start();
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach(t => t.stop()); };
  }, [running]);

  return (
    <main>
      <h1>OwnSight Live Camera</h1>
      <p className="sub">On-device face blur · fail-closed · raw video never leaves this device</p>
      <section className="card">
        <video ref={videoRef} playsInline muted style={{ display: "none" }} />
        <canvas ref={canvasRef} style={{ width: "100%", borderRadius: 12, background: "#000" }} />
        <p className="meta">{status}</p>
        <button onClick={() => setRunning(r => !r)}>{running ? "Stop camera" : "Start camera"}</button>
      </section>
    </main>
  );
}
