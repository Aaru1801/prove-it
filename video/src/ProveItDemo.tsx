import type { CSSProperties, ReactNode } from "react";
import { AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from "remotion";
import { loadFont } from "@remotion/google-fonts/SchibstedGrotesk";

// Prove It demo video: a screen recording of the real app running a real exam (recorder/record.ts,
// copied to public/app.mp4), cut to the narration (public/audio/narration.wav, see audio/README.md).
// Times below are in seconds. "n" is narration time (0 = the first word); "r" is time in app.mp4.

const { fontFamily: FONT } = loadFont("normal", { weights: ["500", "600", "700", "800"], subsets: ["latin"] });

const FPS = 30;
const LEAD = 0.5; // picture before the first word
const END = 44.5; // narration time when the video ends
export const DURATION = Math.round((END + LEAD) * FPS);
const frameOf = (n: number) => Math.round((n + LEAD) * FPS);

const DESK = "#161513";
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const ease = Easing.inOut(Easing.cubic);

// ---- The cut list --------------------------------------------------------------------------------
// Each cut plays app.mp4 from r0 to r1 over narration n0..n1 (so the playback rate is implied).
// Moments in the recording that the narration lands on: the examiner's reading sweep 14.9-16.3,
// claims highlighted 16.4, first question 17.7, green check drawn 24.1-24.5, red cross 28.6-29.2,
// the vague answer sent 31.6, the probe line 33.0, the last check 45.9, the report 47.5.
type Cut = { n0: number; n1: number; r0: number; r1: number };
const CUTS: Cut[] = [
  { n0: -0.5, n1: 5.3, r0: 4.33, r1: 8.53 }, // landing, slowed: "This is Prove It..."
  { n0: 5.3, n1: 7.2, r0: 8.53, r1: 10.55 }, // the dive into the valley: "A student hands in their essay,"
  { n0: 7.2, n1: 8.0, r0: 12.55, r1: 13.45 }, // name and the sample essay go in
  { n0: 8.0, n1: 10.45, r0: 14.75, r1: 17.15 }, // reads it, highlights land on "actually matter"
  { n0: 10.45, n1: 14.3, r0: 17.15, r1: 21.0 }, // "Then it asks why..."
  { n0: 14.3, n1: 18.95, r0: 21.0, r1: 25.65 }, // the answer goes in, the check draws before "Green"
  { n0: 18.95, n1: 21.15, r0: 28.25, r1: 30.45 }, // "I don't know." and the cross on "Red"
  { n0: 21.15, n1: 22.85, r0: 30.45, r1: 33.0 }, // the vague answer, the probe on "pushes back"
  { n0: 22.85, n1: 25.75, r0: 33.0, r1: 35.9 }, // "Once. No hints." while the real answer is typed
  { n0: 25.75, n1: 26.85, r0: 45.75, r1: 47.4 }, // the last check and "That's the exam"
  { n0: 26.85, n1: 31.65, r0: 47.4, r1: 49.5 }, // the report (slowed: it is still)
];
const VOICEOS = { n0: 31.45, n1: 37.95 };
const CLOSE = { n0: 37.75, n1: END };

// ---- The camera ----------------------------------------------------------------------------------
// The recording sits in a browser window at scale B. A camera key puts footage point (x, y) at the
// centre of the frame, zoomed z times. Keys 0.01 s apart are a cut. When zoomed past the window's
// own size, keys stay inside x in [960/(zB), 1920-960/(zB)] and y in [540/(zB), 1080-540/(zB)]
// so the footage always covers the frame (z 1.75: x 638..1282, y 359..721; z 1.9: x 587..1333, y 330..750).
const B = 0.86;
const BAR = 44;
type Cam = { n: number; z: number; x: number; y: number };
const REST = { z: 1, x: 960, y: 540 - BAR / (2 * B) };
const CAMERA: Cam[] = [
  { n: -0.5, ...REST },
  { n: 5.3, z: 1.05, x: 960, y: REST.y }, // slow push on the landing
  { n: 7.2, ...REST },
  { n: 8.0, ...REST },
  { n: 10.44, z: 1.14, x: 760, y: 560 }, // drift into the paper while the examiner reads
  { n: 10.45, z: 1.75, x: 1282, y: 359 }, // punch in on the first question
  { n: 12.8, z: 1.75, x: 1282, y: 359 },
  { n: 13.8, z: 1.75, x: 638, y: 400 }, // "about their own sentences": over to the highlighted claim
  { n: 14.3, z: 1.75, x: 638, y: 400 },
  { n: 15.1, z: 1.2, x: 980, y: 560 }, // pull back while the answer goes in
  { n: 16.4, z: 1.2, x: 980, y: 560 },
  { n: 17.15, z: 1.75, x: 638, y: 470 }, // "right on the paper": the margin, for the check
  { n: 18.95, z: 1.75, x: 638, y: 470 },
  { n: 18.96, z: 1.75, x: 638, y: 500 },
  { n: 21.0, z: 1.75, x: 638, y: 500 },
  { n: 21.6, z: 1.75, x: 1282, y: 640 }, // over to the examiner for the probe
  { n: 25.75, z: 1.75, x: 1282, y: 640 },
  { n: 25.76, ...REST }, // cut wide for the end of the exam
  { n: 27.6, ...REST },
  { n: 28.9, z: 1.9, x: 1333, y: 470 }, // into "You wrote these but couldn't explain them"
  { n: 31.65, z: 1.9, x: 1333, y: 470 },
];

function cameraAt(n: number): { z: number; x: number; y: number } {
  if (n <= CAMERA[0].n) return CAMERA[0];
  for (let i = 0; i < CAMERA.length - 1; i++) {
    const a = CAMERA[i];
    const b = CAMERA[i + 1];
    if (n >= b.n) continue;
    const k = ease((n - a.n) / (b.n - a.n));
    return { z: a.z + (b.z - a.z) * k, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  }
  return CAMERA[CAMERA.length - 1];
}

// ---- Subtitles -----------------------------------------------------------------------------------
// From the take's word timings (audio/raw/take1.words.json). None over the closing card, which says it.
const SUBS: { n0: number; n1: number; text: string }[] = [
  { n0: 0.0, n1: 1.5, text: "This is Prove It." },
  { n0: 1.8, n1: 3.2, text: "You can fake the essay." },
  { n0: 3.32, n1: 5.25, text: "You can't fake the conversation." },
  { n0: 5.66, n1: 7.2, text: "A student hands in their essay," },
  { n0: 7.34, n1: 10.4, text: "and an examiner picks out the claims that actually matter." },
  { n0: 10.56, n1: 12.85, text: "Then it asks why, out loud," },
  { n0: 12.92, n1: 14.6, text: "about their own sentences." },
  { n0: 14.84, n1: 16.42, text: "Every answer is marked live," },
  { n0: 16.5, n1: 17.75, text: "right on the paper." },
  { n0: 17.84, n1: 19.25, text: "Green when it's defended." },
  { n0: 19.38, n1: 21.1, text: "Red when they can't explain it." },
  { n0: 21.3, n1: 22.4, text: "Give a vague answer," },
  { n0: 22.46, n1: 23.95, text: "and it pushes back." },
  { n0: 24.02, n1: 25.7, text: "Once. No hints." },
  { n0: 25.92, n1: 27.42, text: "At the end, the report shows" },
  { n0: 27.48, n1: 30.05, text: "exactly what they wrote but couldn't explain," },
  { n0: 30.12, n1: 31.6, text: "and the idea they missed." },
  { n0: 31.82, n1: 33.72, text: "And it plugs into VoiceOS," },
  { n0: 33.78, n1: 36.3, text: "so the whole exam can run hands-free." },
  { n0: 36.44, n1: 37.75, text: "Just say: “prove it.”" },
];

function Subtitles() {
  const n = useCurrentFrame() / FPS - LEAD;
  const sub = SUBS.find((s) => n >= s.n0 && n < s.n1);
  if (!sub) return null;
  const opacity = interpolate(n, [sub.n0, sub.n0 + 0.08, sub.n1 - 0.08, sub.n1], [0, 1, 1, 0], clamp);
  return (
    <AbsoluteFill style={{ justifyContent: "flex-end", alignItems: "center", paddingBottom: 54, pointerEvents: "none" }}>
      <div
        style={{
          opacity,
          maxWidth: 1500,
          padding: "12px 26px 14px",
          borderRadius: 14,
          background: "rgba(20, 19, 17, 0.8)",
          boxShadow: "0 10px 40px rgba(0,0,0,.35), inset 0 0 0 1px rgba(255,255,255,.07)",
          color: "#f4f2ee",
          fontFamily: FONT,
          fontSize: 40,
          fontWeight: 600,
          letterSpacing: "-0.01em",
          lineHeight: 1.2,
          textAlign: "center",
        }}
      >
        {sub.text}
      </div>
    </AbsoluteFill>
  );
}

// ---- Scenes --------------------------------------------------------------------------------------
function Backdrop({ children }: { children?: ReactNode }) {
  return (
    <AbsoluteFill style={{ background: DESK }}>
      <Img src={staticFile("valley-blur.jpg")} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      <AbsoluteFill style={{ background: "radial-gradient(70% 60% at 50% 45%, rgba(14,13,11,.35), rgba(14,13,11,.78))" }} />
      {children}
    </AbsoluteFill>
  );
}

const W = 1920 * B;
const H = 1080 * B;
const X0 = 960 - W / 2; // the footage's top-left corner on the frame at rest
const Y0 = 540 + BAR / 2 - H / 2;

/** The recording in a browser window, framed by the camera. */
function App() {
  const n = useCurrentFrame() / FPS - LEAD;
  const cam = cameraAt(n);
  const px = X0 + cam.x * B; // the focus point's position at rest
  const py = Y0 + cam.y * B;
  const tx = 960 - cam.z * px;
  const ty = 540 - cam.z * py;
  return (
    <AbsoluteFill style={{ transformOrigin: "0 0", transform: `translate(${tx}px, ${ty}px) scale(${cam.z})` }}>
      <div
        style={{
          position: "absolute",
          left: X0,
          top: Y0 - BAR,
          width: W,
          borderRadius: 14,
          overflow: "hidden",
          background: "#0e0d0c",
          boxShadow: "0 40px 120px rgba(0,0,0,.6), 0 0 0 1px rgba(255,255,255,.09)",
        }}
      >
        <div style={{ height: BAR, display: "flex", alignItems: "center", position: "relative", background: "#242321", borderBottom: "1px solid rgba(255,255,255,.06)" }}>
          <div style={{ display: "flex", gap: 8, marginLeft: 18 }}>
            {["#ff5f57", "#febc2e", "#28c840"].map((c) => (
              <div key={c} style={{ width: 13, height: 13, borderRadius: 99, background: c }} />
            ))}
          </div>
          <div
            style={{
              position: "absolute",
              left: "50%",
              transform: "translateX(-50%)",
              padding: "6px 90px",
              borderRadius: 8,
              background: "rgba(255,255,255,.07)",
              color: "#bdb8ae",
              fontFamily: FONT,
              fontSize: 16,
              fontWeight: 500,
            }}
          >
            localhost:4747
          </div>
        </div>
        <div style={{ position: "relative", width: W, height: H }}>
          {CUTS.map((c) => (
            <Sequence key={c.n0} from={frameOf(c.n0)} durationInFrames={frameOf(c.n1) - frameOf(c.n0)}>
              <OffthreadVideo
                src={staticFile("app.mp4")}
                trimBefore={Math.round(c.r0 * FPS)}
                playbackRate={(c.r1 - c.r0) / (c.n1 - c.n0)}
                muted
                style={{ width: "100%", height: "100%" }}
              />
            </Sequence>
          ))}
        </div>
      </div>
    </AbsoluteFill>
  );
}

/** The real VoiceOS window (screen capture of Apps, with Prove It connected as "Localhost"). */
function VoiceOS() {
  const f = useCurrentFrame();
  const dur = frameOf(VOICEOS.n1) - frameOf(VOICEOS.n0);
  const n = f / FPS + VOICEOS.n0;
  const scale = interpolate(f, [0, dur], [1, 1.32], { ...clamp, easing: Easing.inOut(Easing.quad) });
  const keys = interpolate(n, [36.2, 36.5], [0, 1], clamp);
  const key: CSSProperties = {
    display: "inline-block",
    padding: "4px 12px",
    margin: "0 6px",
    borderRadius: 9,
    background: "rgba(255,255,255,.12)",
    boxShadow: "inset 0 -2px 0 rgba(0,0,0,.35), inset 0 0 0 1px rgba(255,255,255,.18)",
    fontWeight: 700,
  };
  return (
    <AbsoluteFill style={{ opacity: interpolate(f, [0, 6], [0, 1], clamp) }}>
      <Backdrop>
        <div style={{ position: "absolute", left: 960 - 650, top: 70, width: 1300, transformOrigin: "41.7% 52%", transform: `scale(${scale})` }}>
          <Img
            src={staticFile("voiceos-apps.png")}
            style={{
              width: "100%",
              display: "block",
              // fades out above the account row at the bottom of the window's sidebar
              maskImage: "linear-gradient(to bottom, #000 68%, transparent 84%)",
              WebkitMaskImage: "linear-gradient(to bottom, #000 68%, transparent 84%)",
            }}
          />
        </div>
        <AbsoluteFill style={{ alignItems: "center", paddingTop: 40, opacity: keys }}>
          <div
            style={{
              padding: "14px 28px",
              borderRadius: 16,
              background: "rgba(20, 19, 17, 0.86)",
              boxShadow: "0 10px 40px rgba(0,0,0,.4), inset 0 0 0 1px rgba(255,255,255,.08)",
              color: "#f4f2ee",
              fontFamily: FONT,
              fontSize: 30,
              fontWeight: 500,
            }}
          >
            Hold <span style={key}>⌥ Option</span>+<span style={key}>⌃ Control</span> and say “prove it”
          </div>
        </AbsoluteFill>
      </Backdrop>
    </AbsoluteFill>
  );
}

function Close() {
  const f = useCurrentFrame();
  const dur = frameOf(CLOSE.n1) - frameOf(CLOSE.n0);
  const n = f / FPS + CLOSE.n0;
  const show = (at: number) => ({
    opacity: interpolate(n, [at, at + 0.35], [0, 1], clamp),
    transform: `translateY(${interpolate(n, [at, at + 0.5], [18, 0], { ...clamp, easing: Easing.out(Easing.cubic) })}px)`,
  });
  return (
    <AbsoluteFill style={{ opacity: interpolate(f, [0, 6, dur - 18, dur], [0, 1, 1, 0], clamp), background: DESK }}>
      <Img
        src={staticFile("valley.webp")}
        style={{ width: "100%", height: "100%", objectFit: "cover", transform: `scale(${interpolate(f, [0, dur], [1.06, 1.12])})` }}
      />
      <AbsoluteFill style={{ background: "radial-gradient(60% 55% at 50% 48%, rgba(8,12,10,.6), rgba(8,12,10,.2) 75%), linear-gradient(180deg, rgba(8,12,10,.3), rgba(8,12,10,.6))" }} />
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", textAlign: "center", color: "#fff", fontFamily: FONT }}>
        <div style={{ display: "flex", alignItems: "center", gap: 30, ...show(38.05) }}>
          <svg width="128" height="128" viewBox="0 0 24 24" aria-hidden>
            <rect x="3.5" y="2.5" width="17" height="19" rx="2.5" fill="#fdfdfb" />
            <path d="M7 12.6c1.3 1 2.4 2.4 3.3 4.1 1.9-4.2 4.6-7.5 7.7-9.8" fill="none" stroke="#d42a3c" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <div style={{ fontSize: 168, fontWeight: 800, letterSpacing: "-0.055em", lineHeight: 1, textShadow: "0 4px 60px rgba(0,0,0,.35)" }}>Prove it.</div>
        </div>
        <div style={{ fontSize: 40, fontWeight: 500, marginTop: 34, ...show(38.9) }}>Built at Terminal X26 with ElevenLabs and VoiceOS</div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
}

export const ProveItDemo: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: DESK }}>
      <Sequence durationInFrames={frameOf(CUTS[CUTS.length - 1].n1)}>
        <Backdrop>
          <App />
        </Backdrop>
      </Sequence>
      <Sequence from={frameOf(VOICEOS.n0)} durationInFrames={frameOf(VOICEOS.n1) - frameOf(VOICEOS.n0)}>
        <VoiceOS />
      </Sequence>
      <Sequence from={frameOf(CLOSE.n0)} durationInFrames={frameOf(CLOSE.n1) - frameOf(CLOSE.n0)}>
        <Close />
      </Sequence>
      <Subtitles />
      <AbsoluteFill style={{ background: "#000", opacity: interpolate(f, [0, 10], [1, 0], clamp), pointerEvents: "none" }} />
      <Sequence from={frameOf(0)}>
        <Audio src={staticFile("audio/narration.wav")} />
      </Sequence>
    </AbsoluteFill>
  );
};
