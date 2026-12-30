// Agent presence UI: tray icon + consent banner — prefs, banner text model and the Windows helper scripts.
// Pure module (no Node imports) so the agent, the console and tests share one source of truth.

export const DEFAULT_UI_PREFS = Object.freeze({ tray: true, banner: true });

// Accepts { tray, banner } as booleans or 'on'/'off' strings; anything else falls back to base.
export function normalizeUiPrefs(raw, base = DEFAULT_UI_PREFS) {
  const out = { tray: base.tray !== false, banner: base.banner !== false };
  if (raw && typeof raw === 'object') {
    for (const key of ['tray', 'banner']) {
      if (typeof raw[key] === 'boolean') out[key] = raw[key];
      else if (raw[key] === 'on' || raw[key] === 'off') out[key] = raw[key] === 'on';
    }
  }
  return out;
}

// CLI: --tray on|off, --no-tray, --banner on|off, --no-banner. Returns only the keys actually given.
export function parseUiFlags(argv) {
  const out = {};
  const list = Array.isArray(argv) ? argv : [];
  const truthy = ['on', 'true', '1', 'show'];
  const falsy = ['off', 'false', '0', 'hide'];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--no-tray') { out.tray = false; continue; }
    if (a === '--no-banner') { out.banner = false; continue; }
    if (a !== '--tray' && a !== '--banner') continue;
    const key = a === '--tray' ? 'tray' : 'banner';
    const v = String(list[i + 1] ?? '').toLowerCase();
    if (truthy.includes(v)) { out[key] = true; i++; }
    else if (falsy.includes(v)) { out[key] = false; i++; }
    else out[key] = true; // bare --tray / --banner means on
  }
  return out;
}

// Tray-menu / console commands -> next prefs. Console can also send explicit booleans.
export function applyUiCommand(prefs, cmd = {}) {
  const next = normalizeUiPrefs({}, prefs);
  const c = String(cmd.cmd || cmd.name || '').toLowerCase();
  if (c === 'tray-on') next.tray = true;
  else if (c === 'tray-off') next.tray = false;
  else if (c === 'banner-on') next.banner = true;
  else if (c === 'banner-off') next.banner = false;
  if (typeof cmd.tray === 'boolean') next.tray = cmd.tray;
  if (typeof cmd.banner === 'boolean') next.banner = cmd.banner;
  return next;
}

// Short label for console buttons: "tray on · banner on".
export function uiSummary(prefs) {
  const p = normalizeUiPrefs(prefs);
  return 'tray ' + (p.tray ? 'on' : 'off') + ' · banner ' + (p.banner ? 'on' : 'off');
}

function clip(s, n) { return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, n); }

// What the consent banner and tray tooltip show for the current agent state.
// controlling outranks watching; paused (person at the PC hit Pause) outranks both.
export function bannerModel({ connected = false, watching = false, controlling = false, paused = false, nodeName = '', version = '' } = {}) {
  const name = clip(nodeName || 'this PC', 40);
  const ver = version ? ' · v' + clip(version, 12) : '';
  let tone = 'idle';
  let state = 'Idle';
  let title;
  let detail;
  if (paused) {
    tone = 'paused'; state = 'Paused';
    title = 'Swift RMM — streaming paused';
    detail = name + ' · you paused sharing — Resume in the tray menu';
  } else if (!connected) {
    tone = 'idle'; state = 'Idle';
    title = 'Swift RMM agent — waiting for console';
    detail = name + ver + ' · not connected — nothing is being shared';
  } else if (controlling) {
    tone = 'control'; state = 'IN CONTROL';
    title = 'Swift RMM — operator controls this PC';
    detail = name + ' · mouse + keyboard are being driven remotely';
  } else if (watching) {
    tone = 'watch'; state = 'Viewing';
    title = 'Swift RMM — operator is viewing';
    detail = name + ' · camera / screen visible to an operator';
  } else {
    tone = 'idle'; state = 'Connected';
    title = 'Swift RMM agent — connected';
    detail = name + ver + ' · nobody is watching';
  }
  const tooltip = clip('Swift RMM · ' + state + ' · ' + name, 63);
  const stateText = clip('Swift RMM — ' + state + ' · ' + name, 60);
  return { tone, state, title, detail, tooltip, stateText };
}

// Windows tray helper (PowerShell WinForms NotifyIcon). Reads status.json, writes clicks to cmd.json.
export function trayPs1() {
  return [
    'param([string]$StatusFile, [string]$CmdFile, [string]$StopFile)',
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$ErrorActionPreference = 'SilentlyContinue'",
    'function Send-RmmCmd([string]$name) {',
    '  try {',
    '    $seq = [DateTime]::UtcNow.Ticks',
    "    $json = '{\"cmd\":\"' + $name + '\",\"seq\":' + $seq + '}'",
    '    [IO.File]::WriteAllText($CmdFile, $json)',
    '  } catch { }',
    '}',
    '$notify = New-Object System.Windows.Forms.NotifyIcon',
    '$notify.Icon = [System.Drawing.SystemIcons]::Shield',
    "$notify.Text = 'Swift RMM'",
    '$menu = New-Object System.Windows.Forms.ContextMenuStrip',
    '$itemHead = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemHead.Text = 'Swift RMM'",
    '$itemHead.Enabled = $false',
    '$itemBanner = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemBanner.Text = 'Hide consent banner'",
    '$itemPause = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemPause.Text = 'Pause streaming'",
    '$itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemOpen.Text = 'Open console'",
    '$itemHide = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemHide.Text = 'Hide tray icon'",
    '$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem',
    "$itemExit.Text = 'Exit Swift RMM agent'",
    "$itemBanner.Add_Click({ if ($script:bannerOn) { Send-RmmCmd 'banner-off' } else { Send-RmmCmd 'banner-on' } })",
    "$itemPause.Add_Click({ if ($script:paused) { Send-RmmCmd 'resume' } else { Send-RmmCmd 'pause' } })",
    "$itemOpen.Add_Click({ Send-RmmCmd 'open-console' })",
    "$itemHide.Add_Click({ $notify.Visible = $false; Send-RmmCmd 'tray-off'; [System.Windows.Forms.Application]::Exit() })",
    "$itemExit.Add_Click({ Send-RmmCmd 'quit'; $notify.Visible = $false; [System.Windows.Forms.Application]::Exit() })",
    '$sep = New-Object System.Windows.Forms.ToolStripSeparator',
    '[void]$menu.Items.Add($itemHead)',
    '[void]$menu.Items.Add($itemBanner)',
    '[void]$menu.Items.Add($itemPause)',
    '[void]$menu.Items.Add($itemOpen)',
    '[void]$menu.Items.Add($sep)',
    '[void]$menu.Items.Add($itemHide)',
    '[void]$menu.Items.Add($itemExit)',
    '$notify.ContextMenuStrip = $menu',
    "$notify.Add_DoubleClick({ Send-RmmCmd 'open-console' })",
    '$script:bannerOn = $true',
    '$script:paused = $false',
    '$timer = New-Object System.Windows.Forms.Timer',
    '$timer.Interval = 800',
    '$timer.Add_Tick({',
    '  if (Test-Path $StopFile) { $notify.Visible = $false; $timer.Stop(); [System.Windows.Forms.Application]::Exit(); return }',
    '  try {',
    '    $s = [IO.File]::ReadAllText($StatusFile) | ConvertFrom-Json',
    '    if ($s.tooltip) { $t = [string]$s.tooltip; if ($t.Length -gt 63) { $t = $t.Substring(0, 63) }; $notify.Text = $t }',
    '    if ($null -ne $s.banner) { $script:bannerOn = [bool]$s.banner }',
    '    if ($null -ne $s.paused) { $script:paused = [bool]$s.paused }',
    "    if ($script:bannerOn) { $itemBanner.Text = 'Hide consent banner' } else { $itemBanner.Text = 'Show consent banner' }",
    "    if ($script:paused) { $itemPause.Text = 'Resume streaming' } else { $itemPause.Text = 'Pause streaming' }",
    '    if ($s.stateText) { $itemHead.Text = [string]$s.stateText }',
    '  } catch { }',
    '})',
    '$notify.Visible = $true',
    '$timer.Start()',
    '[System.Windows.Forms.Application]::Run()',
    '',
  ].join('\n');
}

// Windows consent banner (always-on-top borderless card, top-right). Click Hide -> banner-off.
export function bannerPs1() {
  return [
    'param([string]$StatusFile, [string]$CmdFile, [string]$StopFile)',
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$ErrorActionPreference = 'SilentlyContinue'",
    'function Send-RmmCmd([string]$name) {',
    '  try {',
    '    $seq = [DateTime]::UtcNow.Ticks',
    "    $json = '{\"cmd\":\"' + $name + '\",\"seq\":' + $seq + '}'",
    '    [IO.File]::WriteAllText($CmdFile, $json)',
    '  } catch { }',
    '}',
    '$form = New-Object System.Windows.Forms.Form',
    "$form.Text = 'Swift RMM'",
    '$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$form.ShowInTaskbar = $false',
    '$form.TopMost = $true',
    '$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    '$form.Size = New-Object System.Drawing.Size(372, 74)',
    '$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
    '$form.Location = New-Object System.Drawing.Point(($area.Right - 384), ($area.Top + 10))',
    '$form.BackColor = [System.Drawing.Color]::FromArgb(11, 26, 41)',
    '$form.Opacity = 0.95',
    '$title = New-Object System.Windows.Forms.Label',
    '$title.AutoSize = $false',
    '$title.Location = New-Object System.Drawing.Point(14, 10)',
    '$title.Size = New-Object System.Drawing.Size(296, 22)',
    "$title.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)",
    '$title.ForeColor = [System.Drawing.Color]::FromArgb(232, 240, 248)',
    "$title.Text = 'Swift RMM'",
    '$detail = New-Object System.Windows.Forms.Label',
    '$detail.AutoSize = $false',
    '$detail.Location = New-Object System.Drawing.Point(14, 34)',
    '$detail.Size = New-Object System.Drawing.Size(344, 32)',
    "$detail.Font = New-Object System.Drawing.Font('Segoe UI', 8)",
    '$detail.ForeColor = [System.Drawing.Color]::FromArgb(160, 185, 205)',
    "$detail.Text = 'starting...'",
    '$hide = New-Object System.Windows.Forms.LinkLabel',
    '$hide.AutoSize = $false',
    '$hide.TextAlign = [System.Drawing.ContentAlignment]::MiddleRight',
    '$hide.Location = New-Object System.Drawing.Point(316, 8)',
    '$hide.Size = New-Object System.Drawing.Size(48, 20)',
    "$hide.Font = New-Object System.Drawing.Font('Segoe UI', 8)",
    '$hide.LinkColor = [System.Drawing.Color]::FromArgb(66, 211, 230)',
    "$hide.Text = 'Hide'",
    "$hide.Add_Click({ Send-RmmCmd 'banner-off'; $form.Hide() })",
    '$form.Controls.Add($title)',
    '$form.Controls.Add($detail)',
    '$form.Controls.Add($hide)',
    '$timer = New-Object System.Windows.Forms.Timer',
    '$timer.Interval = 700',
    '$timer.Add_Tick({',
    '  if (Test-Path $StopFile) { $form.Close(); return }',
    '  try {',
    '    $s = [IO.File]::ReadAllText($StatusFile) | ConvertFrom-Json',
    '    if ($s.title) { $title.Text = [string]$s.title }',
    '    if ($s.detail) { $detail.Text = [string]$s.detail }',
    '    switch ([string]$s.tone) {',
    "      'control' { $form.BackColor = [System.Drawing.Color]::FromArgb(74, 20, 26); $title.ForeColor = [System.Drawing.Color]::FromArgb(255, 209, 170) }",
    "      'watch'   { $form.BackColor = [System.Drawing.Color]::FromArgb(11, 34, 52); $title.ForeColor = [System.Drawing.Color]::FromArgb(190, 240, 255) }",
    "      'paused'  { $form.BackColor = [System.Drawing.Color]::FromArgb(58, 42, 10); $title.ForeColor = [System.Drawing.Color]::FromArgb(255, 224, 150) }",
    "      default   { $form.BackColor = [System.Drawing.Color]::FromArgb(20, 24, 30); $title.ForeColor = [System.Drawing.Color]::FromArgb(210, 220, 230) }",
    '    }',
    '  } catch { }',
    '})',
    '$timer.Start()',
    '[System.Windows.Forms.Application]::Run($form)',
    '',
  ].join('\n');
}
