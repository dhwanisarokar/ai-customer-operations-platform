import { ImageResponse } from "next/og";
import { BrandMark } from "@/components/shared/brand-mark";

export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        background: "#153e39",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <BrandMark size={144} />
    </div>,
    size,
  );
}
