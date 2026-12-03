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
  //   page: the fixed page size in CSS pixels (the same on every screen, so page
  //         numbers mean the same for everyone); margin is the white border.
  //   ref_links: false = in-text links ("Figure 2", "Section 3") are plain text,
  //         so readers turn pages to get there (every turn is counted).
  //   idle_seconds: no mouse/keyboard input for this long counts as idle (not
  //         as reading time); reading one page can easily take a minute or two.
  reader: {
    page: { w: 720, h: 940, margin: 56 },
    min_scale: 0.85,   // the page fits the window unless that makes the text smaller than this
    max_scale: 1.15,
    turn_ms: 520,
    blur_px: 4,          // reading phase: how strongly the passages not in focus are blurred
    reading_line: 0.4,   // reading phase: the passage under this line (0 = top of the window, 1 = bottom) is in focus
    headings_visible: true,  // show section headings (blurred until the reader reaches them)
    ref_links: false,
    idle_seconds: 180,
    heartbeat_seconds: 15,
  },

  // Screenshots of the reader page (only the study page, never the rest of the
  // screen): one after each notable interaction (figure link, figure opened,
  // zoom, jump of 2+ pages, turning back 2+ pages or to re-read a passage, mark, return from a break) and
  // one at a random moment every random_s seconds, never closer than min_gap_s.
  // Page recordings: how many per sitting, how long, when the first starts and the gap between them.
  recordings: { enabled: true, count: 3, seconds: 50, first_after_s: [15, 40], gap_s: [180, 360], min_seconds: 12 },
  screenshots: {
    enabled: true,
    min_gap_s: 10,
    random_s: [40, 100],
    max_per_session: 300,
    max_width: 1280,
    quality: 0.6,
  },

  // Dashboard: a participant reading or idle who sends nothing for this long is
  // shown as "silent" (their heartbeat arrives every 15 s while the tab is visible).
  stallSeconds: 45,
};
