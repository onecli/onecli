/**
 * The page an OAuth callback answers with for a provider that returns its
 * token in the URL fragment (`#token=...`, as Trello does) instead of in a
 * query parameter. A fragment never reaches a server, so the page sends the
 * browser back to the same callback with what it holds: the token, or an
 * `error`. A provider that names an error there (Trello:
 * `#token=&error=Token request rejected`) says the person refused, which is
 * `access_denied` on every other callback.
 */
export const buildFragmentBridgeHtml = (
  paramName: string,
): string => `<!DOCTYPE html>
<html>
<head><title>Connecting...</title></head>
<body>
<script>
(function() {
  var fragment = new URLSearchParams(window.location.hash.substring(1));
  var token = fragment.get("${paramName}");
  var answer = token
    ? { "${paramName}": token }
    : { error: fragment.has("error") ? "access_denied" : "no_token" };
  window.location.replace(
    window.location.pathname + "?" + new URLSearchParams(answer)
  );
})();
</script>
</body>
</html>`;
