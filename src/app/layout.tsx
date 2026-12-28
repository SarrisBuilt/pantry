import type { Metadata } from "next";
import "./globals.css";
import { GlobalBotStatus } from "./BotProgress";

export const metadata: Metadata = {
  title: "Pantry — Smart Grocery, Inventory & Recipes",
  description: "Grocery list, home inventory, recipes and Instacart cart filling for one household.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div style={{ maxWidth: 880, margin: "0 auto", padding: "2rem 1.25rem 7rem" }}>{children}</div>
        <GlobalBotStatus />
      </body>
    </html>
  );
}
