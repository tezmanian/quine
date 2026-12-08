import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Der Upload der Importdatei (bis 200 MB gepackt, Entscheidung 0024) läuft durch `proxy.ts`; Next puffert dort Bodies nur bis zu dieser Grenze.
  experimental: { proxyClientMaxBodySize: "210mb" },
};

export default config;
