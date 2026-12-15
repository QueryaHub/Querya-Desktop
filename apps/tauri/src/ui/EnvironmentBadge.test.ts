//! #2105: the environment pill — the Flutter badge parity
//! (connection_environment_badge.dart): the DEV / STAGING / PROD tag
//! renders for the three tags, an untagged or unknown value renders
//! nothing, and the compact variant carries the status-bar shrink class.
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import EnvironmentBadge from "./EnvironmentBadge.vue";

function badge(environment: string | null | undefined, compact = false) {
  return mount(EnvironmentBadge, { props: { environment, compact } });
}

describe("EnvironmentBadge (#2105)", () => {
  it("renders the badge tag for every environment", () => {
    for (const [env, tag] of [
      ["development", "DEV"],
      ["staging", "STAGING"],
      ["production", "PROD"],
    ] as const) {
      const wrapper = badge(env);
      const pill = wrapper.get("[data-testid='environment-badge']");
      expect(pill.text()).toBe(tag);
      expect(pill.classes()).toContain(`env-badge--${env}`);
      // The Flutter tooltip parity: «<Label> environment».
      expect(pill.attributes("title")).toBe(
        `${env[0]!.toUpperCase()}${env.slice(1)} environment`,
      );
    }
  });

  it("an untagged or unknown value renders nothing", () => {
    for (const env of [null, undefined, "", "sandbox"]) {
      expect(
        badge(env).find("[data-testid='environment-badge']").exists(),
      ).toBe(false);
    }
  });

  it("the compact variant shrinks (the status-bar pill)", () => {
    const wrapper = badge("production", true);
    expect(wrapper.get("[data-testid='environment-badge']").classes()).toContain(
      "env-badge--compact",
    );
  });
});