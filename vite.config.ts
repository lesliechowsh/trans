import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { networkInterfaces } from "node:os";

/** Names/IPs the dev certificate must cover so LAN devices see a matching host. */
function certificateDomains(): string[] {
  const domains = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === "IPv4") domains.add(address.address);
    }
  }
  return [...domains];
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    ...(process.env.HTTPS ? [basicSsl({ domains: certificateDomains() })] : []),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["icons/*.png", "apple-touch-icon.png", "pcm-tap.worklet.js"],
      manifest: {
        name: "声传 SonicDrop",
        short_name: "声传",
        description: "用声音在手机和电脑之间传剪贴板、文件与图片",
        lang: "zh-CN",
        theme_color: "#07111f",
        background_color: "#07111f",
        display: "standalone",
        orientation: "any",
        start_url: "/",
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,png,svg,woff2,wasm}"],
        // The raptorq wasm is fetched by URL at runtime, so it must be in the
        // precache: without it the first reload while offline cannot decode.
        globIgnores: ["**/workbox-*.js", "**/sw.js"],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallback: "/index.html",
      },
      devOptions: { enabled: false },
    }),
  ],
  worker: { format: "es" },
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
  build: { target: "es2022" },
});
