// The Supabase client and the sign-in helpers every page uses.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.99.3/+esm';
import { CONFIG } from '../config.js';
export { currentTheme } from './theme.js';   // also applies the theme buttons on every page

// After an update, a browser may keep the previous copy of a page for a few
// minutes. The published site carries its build id in each page and in
// version.txt; when they differ, the page is loaded afresh so nobody runs a mix
// of old and new code. (Locally the build id is "dev" and nothing is checked.)
const build = document.querySelector('meta[name="build"]')?.content;
if (build && build !== 'dev') {
  try {
    const live = (await (await fetch('version.txt', { cache: 'no-store' })).text()).trim();
    const url = new URL(location.href);
    if (/^\w+$/.test(live) && live !== build && url.searchParams.get('v') !== live) {
      url.searchParams.set('v', live);
      location.replace(url.href);
      await new Promise(() => {}); // stop here while the fresh page loads
    }
  } catch (_) { /* offline or no version file: carry on */ }
}

export const configured =!CONFIG.supabaseUrl.includes('YOUR-') && !CONFIG.supabaseAnonKey.includes('YOUR-');
export const sb = createClient(configured ? CONFIG.supabaseUrl : 'https://example.invalid', configured ? CONFIG.supabaseAnonKey : 'none');
export { CONFIG };

// Errors from the database carry a "STUDY: " prefix when they are meant for people.
export function friendly(error) {
  const msg = (error && (error.message || error.error_description)) || String(error);
  const m = msg.match(/STUDY: ([^"\n]+)/);
  if (m) return new Error(m[1].charAt(0).toUpperCase() + m[1].slice(1) + '.');
  if (/JWT|token/i.test(msg)) return new Error('Your sign-in has expired. Please sign in again.');
  if (/Failed to fetch|NetworkError/i.test(msg)) return new Error('No connection to the study server. Check your internet connection.');
  return new Error(msg);
}

export async function q(promise) {
  const { data, error } = await promise;
  if (error) throw friendly(error);
  return data;
}
export const rpc = (name, args = {}) => q(sb.rpc(name, args));

// Keep the current access token at hand for keepalive requests on page exit.
export let accessToken = null;
sb.auth.onAuthStateChange((_event, session) => { accessToken = session ? session.access_token : null; });

export async function signIn(loginId, password) {
  loginId = loginId.trim();
  let email = loginId;
  if (!loginId.includes('@')) email = await rpc('login_email', { login_id: loginId });
  if (!email) throw new Error('Wrong login ID or password.');
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error('Wrong login ID or password.');
  const me = await whoAmI();
  if (me?.role === 'participant') await recordVisit('sign_in');
  return me;
}

export async function signOut() {
  const me = await whoAmI().catch(() => null);
  if (me?.role === 'participant') await recordVisit('sign_out');
  await sb.auth.signOut();
  location.href = 'index.html';
}

// Participants' sign-ins, paper-list visits and sign-outs, for the live dashboard.
export async function recordVisit(kind) {
  try { await sb.from('visits').insert({ kind, client: navigator.userAgent.slice(0, 300) }); } catch (_) {}
}

// {id, role: 'admin' | 'participant' | null, profile}
export async function whoAmI() {
  const { data } = await sb.auth.getSession();
  const session = data.session;
  if (!session) return null;
  accessToken = session.access_token;
  const uid = session.user.id;
  const admin = await q(sb.from('admins').select('user_id').eq('user_id', uid));
  if (admin.length) return { id: uid, role: 'admin', email: session.user.email };
  const profile = await q(sb.from('participants').select('*').eq('user_id', uid));
  if (profile.length) return { id: uid, role: 'participant', profile: profile[0] };
  return { id: uid, role: null };
}

// Send people who are not signed in (or not allowed here) to the sign-in page.
export async function requireRole(role) {
  if (!configured) { notConfigured(); throw new Error('not configured'); }
  const me = await whoAmI();
  if (!me || (role && me.role !== role && !(role === 'any' && me.role))) {
    location.href = 'index.html?next=' + encodeURIComponent(location.pathname.split('/').pop() + location.search);
    throw new Error('redirecting');
  }
  // A participant whose login the researcher made answers the questionnaire first.
  if (me.role === 'participant' && me.profile?.questionnaire_done === false && !/register\.html$/.test(location.pathname)) {
    location.href = 'register.html?first=1';
    throw new Error('redirecting');
  }
  return me;
}

export function notConfigured() {
  document.body.innerHTML = '<main class="page"><div class="card"><h1>Not set up yet</h1>' +
    '<p>The study website has no database connection. The researcher needs to fill in <code>config.js</code> ' +
    '(see SETUP.md).</p></div></main>';
}

export function newPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyz';
  const rnd = new Uint32Array(12);
  crypto.getRandomValues(rnd);
  return [0, 1, 2].map((g) => [...rnd.slice(g * 4, g * 4 + 4)].map((n) => letters[n % letters.length]).join('')).join('-');
}
