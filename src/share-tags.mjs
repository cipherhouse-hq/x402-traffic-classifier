// /lookup/index.html carries share tags for /lookup/ itself; pages built from it drop them first.
export function stripShareTags(html) {
  return html.replace(/\s*<meta (?:property="og:|name="twitter:)[^>]*\/>|\s*<link rel="canonical"[^>]*\/>/g, "");
}
