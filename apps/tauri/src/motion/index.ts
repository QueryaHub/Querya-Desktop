// #2731 (dead cold paths): the barrel carries only the two symbols the
// outside world imports (provideQueryaMotion / useQueryaMotion); tokens
// and types are reached via their deep paths (../motion/tokens,
// ../motion/types) where they are actually used.
export { provideQueryaMotion, useQueryaMotion } from "./useQueryaMotion";
