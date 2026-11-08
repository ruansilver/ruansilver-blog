export function readCmsUser() {
  try {
    return JSON.parse(localStorage.getItem('sveltia-cms.user') || 'null');
  } catch {
    return null;
  }
}

export function readGitHubToken() {
  const user = readCmsUser();
  return typeof user?.token === 'string' && user.token ? user.token : null;
}
