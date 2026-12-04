import type { Metadata, Viewport } from "next";
import "./globals.css";
import PwaSetup from "@/components/pwa/PwaSetup";

export const metadata: Metadata = {
  title: "PETROS",
  description: "PETROS — Canada to Ghana money transfer management",
  applicationName: "PETROS",
  appleWebApp: {
    capable: true,
    title: "PETROS",
    statusBarStyle: "black-translucent",
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  themeColor: "#0f172a",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">
        {children}
        <PwaSetup />
      </body>
    </html>
  );
}
