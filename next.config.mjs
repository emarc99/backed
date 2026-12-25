const nextConfig = {
  serverExternalPackages: ["@stellar/stellar-sdk", "@axis-markets/client"],
  outputFileTracingIncludes: {
    "/**": [
      "./web/**/*",
      "./deployments.json",
      "./server/**/*",
      "./node_modules/@stellar/freighter-api/build/index.min.js",
    ],
  },
};

export default nextConfig;
