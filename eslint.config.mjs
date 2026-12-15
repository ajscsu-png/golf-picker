import nextVitals from "eslint-config-next/core-web-vitals";

const config = [
  ...nextVitals,
  {
    // New with Next 16's React Compiler rules. The existing fetch-on-mount effects and
    // the per-request Date.now() in a server component predate them; keep them visible
    // as warnings and fix them in a UI change that can be tested end to end.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/purity": "warn",
    },
  },
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts"] },
];

export default config;
