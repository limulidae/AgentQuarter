/**
 * This office is served by Agent Quarter itself and opens with the
 * sign-in of the person: normally a cookie that no script can read. The
 * start file opens the page once with the key in the address; take it
 * out of there at once, and keep it for this tab in case the browser
 * refuses cookies.
 *
 * An office of your own does not need this. It gets a key from the
 * management page and sends it in `hello`.
 */
export function takeSessionKey(): string | undefined {
  const url = new URL(location.href);
  const fromUrl = url.searchParams.get('token');
  try {
    if (fromUrl) sessionStorage.setItem('aq-token', fromUrl);
    if (url.searchParams.has('token')) {
      url.searchParams.delete('token');
      history.replaceState(null, '', url);
    }
    return fromUrl ?? sessionStorage.getItem('aq-token') ?? undefined;
  } catch {
    return fromUrl ?? undefined;
  }
}
