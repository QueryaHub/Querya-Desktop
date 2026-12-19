// ESLint 10 flat config (#2664) — a second guard of the house rules on top of
// vue-tsc + vitest + the policy-gate tests. House rules (tokens-only /
// kit-class) stay with the policy-gate vitest tests on purpose: eslint does
// not duplicate them.
import js from "@eslint/js";
import globals from "globals";
import pluginVue from "eslint-plugin-vue";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "src-tauri/**",
      "extensions/**",
      "fixtures/**",
      "public/**",
    ],
  },

  js.configs.recommended,
  tseslint.configs.recommended,
  // eslint-plugin-vue 10: `flat/recommended` is the Vue 3 recommended preset
  // (the vue3- prefixed keys were dropped in v10).
  pluginVue.configs["flat/recommended"],

  {
    files: ["**/*.vue"],
    languageOptions: {
      // <script> blocks of SFCs go through the TypeScript parser.
      parserOptions: { parser: tseslint.parser },
    },
    rules: {
      // The base rule does not understand TS syntax; the vue3-recommended
      // preset ships no unused-vars rule, so wire the TS one for SFCs
      // (ts-recommended's copy only covers *.ts/tsx files).
      "@typescript-eslint/no-unused-vars": "error",
      // TS itself reports undefined identifiers in the SFC script — the
      // base rule only adds noise there (e.g. DOM types like EventListener).
      "no-undef": "off",
      // Pure-formatting rules of the recommended tier fight the codebase's
      // established template style (2-space indent, multi-attribute lines,
      // `<hr/>`) and there is no prettier here — off, see #2664 triage.
      "vue/html-indent": "off",
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/multiline-html-element-content-newline": "off",
      "vue/html-self-closing": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/html-quotes": "off",
      // #2664 checklist: every SFC style block is scoped today (77/77) —
      // keep it that way. (vue/scoped-styles → enforce-style-attribute in v10.)
      "vue/enforce-style-attribute": ["error", { allow: ["scoped"] }],
    },
  },
  {
    // The standard vue SFC shim; `{}`/`any` are the conventional slot types.
    files: ["src/vite-env.d.ts"],
    rules: {
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },

  {
    languageOptions: { globals: globals.browser },
    rules: {
      // smart: `== null` / `!= null` stay legal (the codebase's idiom for
      // "nullish"), everything else must be strict.
      eqeqeq: ["error", "smart"],
      // The `_` prefix is this codebase's "intentionally unused" marker
      // (mock signatures, interface implementations); don't flag it.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // script.ts documents `/* … */` inside a block comment with a ZWSP so
      // the inner `*/` does not close it — invisible-character noise there.
      "no-irregular-whitespace": ["error", { skipComments: true }],
    },
  },
  {
    files: ["**/*.js"],
    rules: {
      // The base rule for plain JS only — *.ts is covered by the TS rule
      // from ts-recommended, *.vue by the SFC block above.
      "no-unused-vars": "error",
    },
  },
  {
    // Node runs the build/test tooling; the tests read process.cwd() too;
    // probe/ is the #2667 dogfood rig — node CLI scripts.
    files: [
      "vite.config.ts",
      "vitest.config.ts",
      "src/vitest.setup.ts",
      "src/**/*.test.ts",
      "probe/**",
    ],
    languageOptions: { globals: globals.node },
  },
);