import { ImageResponse } from "next/og";
import { BrandMark } from "@/components/shared/brand-mark";
import { site } from "@/lib/site";

export const alt = "Customer Ops — AI assistance, shared inbox, and support automation";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        background: "#f7f8f2",
        color: "#103835",
        padding: "68px 76px",
        borderTop: "16px solid #103835",
      }}
    >
      <div
        style={{ display: "flex", alignItems: "center", gap: 18, fontSize: 28, fontWeight: 700 }}
      >
        <BrandMark size={56} />
        Customer Ops
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            fontSize: 70,
            fontWeight: 700,
            lineHeight: 1.08,
          }}
        >
          <span>Customer support,</span>
          <span>with context.</span>
        </div>
        <div style={{ display: "flex", fontSize: 27, color: "#48635e" }}>
          Shared inbox. Knowledge-grounded AI. Team automation.
        </div>
      </div>
      <div style={{ display: "flex", fontSize: 20, color: "#48635e" }}>{site.name}</div>
    </div>,
    size,
  );
}
