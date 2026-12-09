/**
 * The sliding tab indicator behind a selected tab (#2072): spring when the
 * motion level is Full (QueryaSpring.snappy — the Flutter indicator's
 * spring), a duration-token cubic under Reduced, a snap under Off
 * (querya_tab_strip.dart docstring). Writes translateX/width onto the pill;
 * the tab row itself never re-renders for the animation.
 */
import { onBeforeUnmount, type Ref } from "vue";
import { QueryaSpring, springsEnabled } from "../motion/tokens";
import type { QueryaMotionLevel } from "../motion/types";

export type PillRect = { left: number; width: number };

export function useSlidingPill(
  pill: Ref<HTMLElement | null>,
  level: () => QueryaMotionLevel,
  reducedCubicMs: () => number,
) {
  const state = { left: 0, width: 0 };
  const vel = { left: 0, width: 0 };
  let raf = 0;
  let timer = 0;

  function apply() {
    const el = pill.value;
    if (!el) return;
    el.style.transform = `translateX(${state.left}px)`;
    el.style.width = `${state.width}px`;
  }

  function springTick(target: PillRect) {
    const { mass, stiffness, damping } = QueryaSpring.snappy;
    const dt = 1 / 60;
    const stepAxis = (key: "left" | "width") => {
      const force =
        -stiffness * (state[key] - target[key]) - damping * vel[key];
      vel[key] += (force / mass) * dt;
      state[key] += vel[key] * dt;
    };
    const frame = () => {
      stepAxis("left");
      stepAxis("width");
      apply();
      const settled =
        Math.abs(state.left - target.left) < 0.4 &&
        Math.abs(state.width - target.width) < 0.4 &&
        Math.abs(vel.left) < 4 &&
        Math.abs(vel.width) < 4;
      if (settled) {
        state.left = target.left;
        state.width = target.width;
        vel.left = 0;
        vel.width = 0;
        apply();
        raf = 0;
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(frame);
  }

  function glide(to: PillRect | null) {
    cancelAnimationFrame(raf);
    raf = 0;
    window.clearTimeout(timer);
    if (!to) return;
    const el = pill.value;
    const lvl = level();
    if (!springsEnabled(lvl)) {
      if (lvl === "off") {
        state.left = to.left;
        state.width = to.width;
        vel.left = 0;
        vel.width = 0;
        apply();
        return;
      }
      const ms = reducedCubicMs();
      if (el) {
        el.style.transition =
          `transform ${ms}ms var(--q-motion-ease-standard, ease), ` +
          `width ${ms}ms var(--q-motion-ease-standard, ease)`;
      }
      state.left = to.left;
      state.width = to.width;
      apply();
      timer = window.setTimeout(() => {
        if (el) el.style.transition = "";
      }, ms + 80);
      return;
    }
    if (el) el.style.transition = "";
    springTick(to);
  }

  onBeforeUnmount(() => {
    cancelAnimationFrame(raf);
    window.clearTimeout(timer);
  });

  return { glide };
}