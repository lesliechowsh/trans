import { defineConfig, type Plugin } from "vite";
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

/**
 * Strip the unused default jsDelivr / unpkg fallback URL strings baked into
 * `zxing-wasm` so our self-hosted WASM bundle satisfies the strict offline
 * zero-CDN artifact gate (`scripts/check-artifacts.mjs`) without relaxing it.
 */
function stripZxingCdnPlugin(): Plugin {
  const hasCdnPattern = /(?:cdn|fastly)\.jsdelivr\.net|unpkg\.com/i;
  const cdnUrlPattern = /https?:\/\/(?:fastly\.|cdn\.)?jsdelivr\.net\/npm\/|https?:\/\/unpkg\.com\//gi;
  const bareCdnPattern = /cdn\.jsdelivr\.net|fastly\.jsdelivr\.net|unpkg\.com/gi;
  return {
    name: "strip-zxing-cdn",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("zxing-wasm")) return null;
      if (!hasCdnPattern.test(code)) return null;
      const replaced = code
        .replace(cdnUrlPattern, "__SELF_HOSTED_WASM__/")
        .replace(bareCdnPattern, "__SELF_HOSTED_WASM__");
      if (replaced === code) return null;
      return { code: replaced, map: null };
    },
  };
}

function normalizeBasePath(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "" || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

const basePath = normalizeBasePath(process.env.VITE_BASE_PATH);

export default defineConfig({
  base: basePath,
  plugins: [
    stripZxingCdnPlugin(),
    react(),
    tailwindcss(),
    ...(process.env.HTTPS ? [basicSsl({ domains: certificateDomains() })] : []),
    VitePWA({
      registerType: "autoUpdate",
      includeManifestIcons: false,
      manifest: {
        id: basePath,
        name: "光传 Trans",
        short_name: "光传",
        description: "用高速离线光码在手机和电脑之间免网传剪贴板、图片与文件",
        dir: "ltr",
        lang: "zh-CN",
        categories: ["utilities", "productivity"],
        theme_color: "#07111f",
        background_color: "#07111f",
        display: "standalone",
        display_override: ["standalone", "minimal-ui"],
        orientation: "any",
        scope: basePath,
        start_url: basePath,
        icons: [
          { src: "icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "icons/icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
          { src: "icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
        ],
        shortcuts: [
          {
            name: "扫码接收",
            short_name: "接收",
            description: "打开摄像头扫码接收内容",
            url: `${basePath}?tab=receive`,
            icons: [{ src: "icons/icon-192.png", sizes: "192x192", type: "image/png" }],
          },
          {
            name: "发送内容",
            short_name: "发送",
            description: "输入文字或选择图片/文件生成光码",
            url: `${basePath}?tab=send`,
            icons: [{ src: "icons/icon-192.png", sizes: "192x192", type: "image/png" }],
          },
        ],
        share_target: {
          action: basePath,
          method: "GET",
          params: {
            title: "title",
            text: "text",
            url: "url",
          },
        },
      },
      workbox: {
        globPatterns: ["**/*.{js,mjs,css,html,png,svg,ico,woff2,wasm}"],
        // Self-hosted WASM modules (raptorq, zxing-wasm, brotli-wasm, jpegxl)
        // must be precached so offline reloads decode immediately.
        globIgnores: ["**/workbox-*.js", "**/sw.js"],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallback: `${basePath}index.html`,
      },
      devOptions: { enabled: false },
    }),
  ],
  optimizeDeps: {
    exclude: ["zxing-wasm", "raptorq", "brotli-wasm", "jpegxl"],
  },
  worker: {
    format: "es",
    plugins: () => [stripZxingCdnPlugin()],
  },
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
  build: { target: "es2022" },
});
