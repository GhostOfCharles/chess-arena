import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Chess Bot Arena — Play Neural Chess Bots",
  description:
    "Play against neural chess bots trained on Chess.com games (800, 1300, and 1700 Elo) running directly in your browser with ONNX Runtime Web.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          rel="preconnect"
          href="https://fonts.gstatic.com"
          crossOrigin="anonymous"
        />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500;600&family=Unbounded:wght@600;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="bg-grid-pattern min-h-screen text-white antialiased selection:bg-white/20 selection:text-white">
        {children}
      </body>
    </html>
  );
}
