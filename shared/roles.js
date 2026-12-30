// Access roles and capabilities shared by server, console bundle and tests.
// No Node-only imports here so the browser (standalone) build can include it.

export const ROLES = ['viewer', 'operator', 'admin'];

export const ROLE_LABEL = { viewer: 'Viewer', operator: 'Operator', admin: 'Admin' };

// Capability map:
//   view    watch streams, read roster/audit
//   pair    claim pending nodes with a pairing code
//   control remote mouse/keyboard input, wake
//   cmd     remote commands (shell, files, lock, reboot, update)
//   meta    rename/tag/note nodes
//   chat    send chat to nodes
//   admin   manage operator access tokens, full-scope bundles
export const CAPABILITIES = {
  viewer: ['view'],
  operator: ['view', 'pair', 'control', 'cmd', 'meta', 'chat'],
  admin: ['view', 'pair', 'control', 'cmd', 'meta', 'chat', 'admin'],
};

export function isRole(role) {
  return ROLES.includes(role);
}

export function can(role, capability) {
  const caps = CAPABILITIES[role];
  return Array.isArray(caps) && caps.includes(capability);
}

// Is a connection's captured auth still valid against the current operator list?
// Operator tokens die the moment they are revoked; open-mode access dies once any token exists.
export function isAuthCurrent(auth, operators) {
  if (!auth) return true;
  if (auth.kind === 'operator') {
    const op = (operators || []).find((o) => o.id === auth.id);
    return Boolean(op && !op.revokedAt);
  }
  if (auth.kind === 'open') return !(operators || []).some((o) => !o.revokedAt);
  return true;
}

// Shareable console link for an operator token, rooted at the server's public origin.
export function operatorLink(base, token) {
  const origin = String(base || '').replace(/\/+$/, '');
  return origin + '/?token=' + encodeURIComponent(String(token || ''));
}
