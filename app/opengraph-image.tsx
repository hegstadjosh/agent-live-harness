import { ImageResponse } from "next/og";

export const alt =
  "Agent Harness: Semantic Telemetry for Live Coding Agents";
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          backgroundColor: "#090c12",
          padding: "32px",
          fontFamily: "sans-serif",
        }}
      >
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            backgroundColor: "#10151f",
            border: "1px solid rgba(255,255,255,0.12)",
            borderRadius: "16px",
            padding: "48px 54px",
            boxShadow: "0 20px 50px rgba(0,0,0,0.6)",
          }}
        >
          {/* Top Status Strip */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "12px",
                color: "#38bdf8",
                fontSize: "18px",
                fontWeight: 700,
                letterSpacing: "0.08em",
                fontFamily: "monospace",
              }}
            >
              <div
                style={{
                  width: "12px",
                  height: "12px",
                  display: "flex",
                  backgroundColor: "#10b981",
                  borderRadius: "9999px",
                }}
              />
              <span>4-STAGE SEMANTIC TELEMETRY</span>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                padding: "8px 16px",
                backgroundColor: "#070a0f",
                border: "1px solid rgba(255,255,255,0.1)",
                borderRadius: "8px",
                color: "#cbd5e1",
                fontSize: "16px",
                fontWeight: 600,
                fontFamily: "monospace",
              }}
            >
              CLAUDE CODE / CODEX / ANTIGRAVITY
            </div>
          </div>

          {/* Center Headline Lockup */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "18px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "baseline",
                gap: "16px",
                fontSize: "56px",
                fontWeight: 800,
                letterSpacing: "-0.02em",
                lineHeight: 1.08,
                color: "#f8fafc",
              }}
            >
              <span>Semantic telemetry for</span>
              <span style={{ color: "#f59e0b" }}>live coding agents</span>
            </div>

            <div
              style={{
                display: "flex",
                fontSize: "25px",
                fontWeight: 400,
                color: "#94a3b8",
                lineHeight: 1.4,
              }}
            >
              Local redaction, 28-head Jev scoring, thread collision radar, and quote-verified fleet briefings.
            </div>
          </div>

          {/* Bottom 4 Stage Chips */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "16px",
            }}
          >
            {[
              { label: "STAGE 1: LOCAL REDACTION", dot: "#10b981" },
              { label: "STAGE 2: LUNA + JEV-1.13.0", dot: "#38bdf8" },
              { label: "STAGE 3: COLLISION + HAZARD", dot: "#f59e0b" },
              { label: "STAGE 4: VERIFIED BRIEFING", dot: "#a78bfa" },
            ].map((chip) => (
              <div
                key={chip.label}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  padding: "12px 16px",
                  backgroundColor: "#070a0f",
                  border: "1px solid rgba(255,255,255,0.08)",
                  borderRadius: "8px",
                  color: "#e2e8f0",
                  fontSize: "14px",
                  fontWeight: 700,
                  fontFamily: "monospace",
                }}
              >
                <div
                  style={{
                    width: "9px",
                    height: "9px",
                    display: "flex",
                    backgroundColor: chip.dot,
                    borderRadius: "9999px",
                  }}
                />
                <span>{chip.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    ),
    {
      ...size,
    },
  );
}
