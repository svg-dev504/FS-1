// Fill in from Supabase: Project Settings > API.
// The anon key is meant to be public; the database's row-level security is
// what protects the data. Never put the service_role key here.
export const CONFIG = {
  supabaseUrl: 'https://ebddemuzjepgrqiecshp.supabase.co',
  supabaseAnonKey: 'sb_publishable_uOMs-AMOZX2S6pF_tw8WwA_JoUrESTH',

  // Participants sign in with a login ID (P01, ...); behind it is a made-up
  // address on this domain. Nothing is ever sent to it (keep "Confirm email" off).
  participantEmailDomain: 'participants.reading-study.test',

  // Reader behaviour (recorded with every session).
  reader: {
    blur_px: 4,
    headings_visible: true,
    ref_links: true,
    back_key: true,
    annotate_in_reading: false,
    idle_seconds: 60,
    heartbeat_seconds: 15,
  },

  // Dashboard: a participant reading or idle who sends nothing for this long is
  // shown as "silent" (their heartbeat arrives every 15 s while the tab is visible).
  stallSeconds: 45,
};
