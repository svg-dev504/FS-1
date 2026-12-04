// Stand-in for web/js/sb.js on the dashboard test page: the reader test's
// stand-in plus what only the dashboard uses.
export * from '/tests/reader/mock_sb.js';
export const newPassword = () => 'test-password';
export async function signOut() { location.reload(); }
