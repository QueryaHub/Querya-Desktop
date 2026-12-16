//! #2704 m11: the rig's ONE enc_segment — the Rust grammar of
//! object_tree.rs (%' → %25, :' → %3A) that both the probe backend and
//! dump_fixtures.mjs used to carry as separate copies. Importers keep the
//! name `enc`; the two can no longer drift apart.

export const enc = (s: string) =>
  s.replaceAll("%", "%25").replaceAll(":", "%3A");