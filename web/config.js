// Fill in from Supabase: Project Settings > API.
// The anon key is meant to be public; the database's row-level security is
// what protects the data. Never put the service_role key here.
export const CONFIG = {
  supabaseUrl: 'https://ebddemuzjepgrqiecshp.supabase.co',
  supabaseAnonKey: 'sb_publishable_uOMs-AMOZX2S6pF_tw8WwA_JoUrESTH',

  // Participants sign in with a login ID (P01, ...); behind it is a made-up
  // address on this domain. Nothing is ever sent to it (keep "Confirm email" off).
  participantEmailDomain: 'participants.reading-study.test',

  // Reader behaviour (recorded with every session). The paper is one scrolling
  // page with its sections listed beside it, as on arXiv. Each participant
  // chooses one column (like arXiv's web page) or two columns on pages (like
  // the PDF) when they first sign in; you can change it on their page.
  //   column_px: width of the text in one column, in CSS pixels.
  //   two_column: the page in two columns (US Letter at 96 px per inch), its
  //         white border, the gap between the columns, the text size, and how
  //         far the page may be enlarged to fill a wide window.
  //   reading_line: the passage under this line (0 = top of the window,
  //         1 = bottom) is in focus and has the card around it.
  //   ref_links: false = in-text links ("Figure 2", "Section 3") are plain text,
  //         so readers scroll or use the list of sections to get there.
  //   idle_seconds: no mouse/keyboard input for this long counts as idle (not
  //         as reading time).
  reader: {
    column_px: 860,
    two_column: { w: 816, h: 1056, margin: 60, gap: 26, font_px: 12, max_scale: 1.7 },
    reading_line: 0.4,
    headings_visible: true,
    ref_links: false,
    idle_seconds: 180,
    heartbeat_seconds: 15,
  },


  // Dashboard: a participant reading or idle who sends nothing for this long is
  // shown as "silent" (their heartbeat arrives every 15 s while the tab is visible).
  stallSeconds: 45,
};
