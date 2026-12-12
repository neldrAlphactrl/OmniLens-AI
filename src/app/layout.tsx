import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "OmniLens AI",
  description:
    "Privacy-first AI companion with user-owned memory, explicit consent, retention controls, and verifiable deletion.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
