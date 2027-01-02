import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { ThemeProvider } from "@/components/theme-provider";
import { StoreHydrator } from "@/components/providers/store-hydrator";

const inter = Inter({ subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Purrfect Download Manager",
  description: "A modern, cross-platform desktop download manager.",
  icons: {
    icon: "/pdm.png",
    apple: "/pdm.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body className={`${inter.className} antialiased bg-background text-foreground h-screen w-screen overflow-hidden flex flex-col selection:bg-primary/30`}>
        <StoreHydrator>
          <ThemeProvider />
          {children}
        </StoreHydrator>
      </body>
    </html>
  );
}
