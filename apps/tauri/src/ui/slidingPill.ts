/**
 * The sliding tab indicator behind a selected tab (#2072): spring when the
 * motion level is Full (QueryaSpring.snappy — the Flutter indicator's
 * spring), a duration-token cubic under Reduced, a snap under Off
 * (querya_tab_strip.dart docstring). Writes transform-only onto the pill
 * (translateX + scaleX against a box width set once per gesture —
 * #2288 H6: width-per-frame was a layout pass); the tab row itself never
 * re-renders for the animation.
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
  /** #2288 H6: the box width the current gesture scales against —
   * written once per glide (a single layout pass), the per-frame delta
   * is pure transform. */
  let baseWidth = 1;

  function setBoxWidth(w: number) {
    const el = pill.value;
    baseWidth = Math.max(w, 1); // scaleX denominator guard
    if (el) el.style.width = `${baseWidth}px`;
  }

  function apply() {
    const el = pill.value;
    if (!el) return;
    el.style.transform = `translateX(${state.left}px) scaleX(${
      state.width / baseWidth
    })`;
  }

  function springTick(target: PillRect) {
    const { mass, stiffness, damping } = QueryaSpring.snappy;
    const stepAxis = (key: "left" | "width") => {
      const force =
        -stiffness * (state[key] - target[key]) - damping * vel[key];
      vel[key] += (force / mass) * dt;
      state[key] += vel[key] * dt;
    };
    // #2288 H6: real-time dt from the rAF timestamp — a fixed 1/60
    // integrated twice as fast on 120 Hz displays. The clamp guards the
    // first frame and tab-return spikes; the floor keeps a stalled frame
    // from freezing the spring.
    let last = 0;
    let dt = 1 / 60;
    const frame = (now: DOMHighResTimeStamp) => {
      if (last !== 0) {
        dt = Math.min(Math.max((now - last) / 1000, 1 / 240), 1 / 30);
      }
      last = now;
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
    // #2288 H6: the box takes max(start, target) ONCE; the animation
    // itself is transform-only (scaleX bridges start → target).
    setBoxWidth(Math.max(state.width, to.width));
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
          `transform ${ms}ms var(--q-motion-ease-standard, ease)`;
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