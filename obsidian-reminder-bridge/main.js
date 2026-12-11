'use strict';

/*
 * Obsidian Reminder  ->  Windows Task Scheduler Bridge
 * =====================================================
 * Design contract (the whole point of this plugin):
 *
 *   1. NO resident process.  There is no daemon, no tray app, no background
 *      service. Only Obsidian itself is running.
 *   2. NO polling / NO timers that wake up periodically. There is no
 *      setInterval, no fs.watchFile (which is stat polling), no "check every
 *      N seconds". We use fs.watch() which on Windows is backed by
 *      ReadDirectoryChangesW - an OS level, event driven notification.
 *   3. NO full vault rescan loop. In the default mode we watch exactly ONE
 *      file: the Reminder plugin's data.json. That file is written by the
 *      Reminder plugin ONLY when a reminder is actually added / changed /
 *      completed (its save() has an early `if (!force && !this.changed) return`).
 *      A content hash guard means even a redundant write costs zero work.
 *
 *   Flow:
 *     Reminder changed -> data.json written -> fs.watch event -> 700ms debounce
 *     -> hash compare -> diff -> one short-lived powershell.exe call
 *     -> Register/Update/Unregister Scheduled Tasks -> process exits
 *     -> Windows wakes up a short-lived powershell.exe at the due time
 *     -> native Toast (+ Bark push to the phone) -> process exits
 *
 *   No build step. Pure CommonJS. Drop the folder into .obsidian/plugins/.
 */

const { Plugin, PluginSettingTab, Setting, Notice, Platform } = require('obsidian');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');

const DEFAULT_SETTINGS = {
  dataSource: 'reminderData',          // reminderData | markdown | both
  reminderDataPath: '',                // empty = auto detect
  syncOnLoad: true,
  debug: false,

  defaultTime: '09:00',
  inheritReminderSettings: true,
  activeStatuses: ' /',
  noteProperties: 'reminder,follow-up',
  fmtTasks: true,
  fmtKanban: false,
  fmtDataview: false,
  excludeFolders: '.obsidian,.git,node_modules,.trash',

  graceMinutes: 2,
  pastRetentionDays: 30,
  taskPrefix: 'ObsRem_',
  powershellPath: '',
  notificationMode: 'toast',           // toast | popup | both
  popupTimeoutSec: 30,
  guardEmptyResult: true,              // refuse to wipe tasks on a sudden 0-result parse

  // Bark push (iPhone). The device_key is entered in the plugin settings
  // (install guide Step 3) and persisted to data.json -- no file editing.
  // Empty = local Windows notifications only; no phone push, no outgoing
  // request. title = due time (13:30), body = full reminder text.
  // `ttl` is deliberately NOT sent: Bark keeps the message until delivered.
  barkEnabled: true,
  barkServer: 'https://api.day.app/push',
  barkDeviceKey: '',
  barkGroup: 'Obsidian Reminder',
  barkBodyExtra: false
};

const AUMID = 'Obsidian.Reminder.Bridge';
const APP_NAME = 'Obsidian Reminder';
const PLUGIN_NAME = 'Obsidian-->Windows&iPhone';

/*
 * data.json is an INTERNAL implementation detail of the Reminder plugin, not a
 * public API. A future release may rename the cache file or split it. We probe
 * a few plausible names and watch the whole plugin folder for any *.json event
 * (which also means a Reminder upgrade, i.e. manifest.json changing, wakes us).
 */
const REMINDER_DATA_CANDIDATES = [
  'data.json', 'reminders.json', 'reminder-data.json', 'reminders-cache.json', 'cache.json'
];

/* ------------------------------ helpers ------------------------------ */

function sha1(s) { return crypto.createHash('sha1').update(s, 'utf8').digest('hex'); }
function sha256(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function pad2(n) { return String(n).padStart(2, '0'); }
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Parse 'YYYY-MM-DD HH:mm' as LOCAL time (never UTC). */
function parseLocal(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(String(s || '').trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const h = m[4] === undefined ? 0 : +m[4];
  const mi = m[5] === undefined ? 0 : +m[5];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

/** Normalize any supported date/time value into 'YYYY-MM-DD HH:mm'. */
function normalizeTime(raw, defaultTime) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().replace(/^["']|["']$/g, '');
  if (!s) return null;
  s = s.replace('T', ' ').trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?/.exec(s);
  if (!m) return null;
  let hh, mm;
  if (m[2] !== undefined) {
    hh = +m[2]; mm = +m[3];
  } else {
    const d = /^(\d{1,2}):(\d{2})$/.exec(String(defaultTime || '09:00'));
    hh = d ? +d[1] : 9; mm = d ? +d[2] : 0;
  }
  if (hh > 23 || mm > 59) return null;
  return `${m[1]} ${pad2(hh)}:${pad2(mm)}`;
}

/** Strip reminder markers / markdown noise, keep a human readable title. */
function cleanTitle(text, opts) {
  let s = String(text || '');
  // Reminder plugin primary format, incl. daily-note links and recurrence rules
  s = s.replace(/\(@(?:\[\[)?\d{4}-\d{2}-\d{2}(?:\]\])?[^)]*\)/g, ' ');
  // Kanban
  s = s.replace(/@\{\d{4}-\d{2}-\d{2}\}/g, ' ');
  s = s.replace(/@@\{\d{1,2}:\d{2}\}/g, ' ');
  s = s.replace(/@\[\[\d{4}-\d{2}-\d{2}\]\]/g, ' ');
  s = s.replace(/@@\[\[\d{1,2}:\d{2}\]\]/g, ' ');
  // Tasks plugin emoji fields
  s = s.replace(/(?:📅|⏰|✅|❌|⏳|🛫)\s*\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2})?/g, ' ');
  s = s.replace(/🔁\s*\S+(?:\s+\S+)*/g, ' ');
  s = s.replace(/[⏫🔼🔽➕⏸🛑]/g, ' ');
  // Dataview inline fields
  const fld = opts && opts.dataviewField ? escapeRe(opts.dataviewField) : 'reminder';
  s = s.replace(new RegExp('\\[(?:' + fld + '|due|start|scheduled|cancelled|done)::[^\\]]*\\]', 'gi'), ' ');
  // Wiki links / inline formatting
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
  s = s.replace(/\[\[([^\]]+)\]\]/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/==([^=]+)==/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  if (opts && opts.removeTags) s = s.replace(/(^|\s)#[^\s#]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  // A dangling trailing emoji / punctuation looks ugly in a notification
  s = s.replace(/^[\s\-–—:：,，、|]+/, '').trim();
  if (s.length > 200) s = s.slice(0, 200) + '…';
  return s;
}

/** Extract the due date/time from one task line. Returns 'YYYY-MM-DD HH:mm' or null. */
function findTimeInLine(rest, opts) {
  let m;
  const def = opts.defaultTime;

  // 1) Reminder plugin primary: (@2026-11-30 14:45) / (@[[2026-11-30]] 14:45)
  //    trailing 🔁 recurrence text inside the parens is swallowed by [^)]*
  if (opts.formats.reminder) {
    m = /\(@(?:\[\[)?(\d{4}-\d{2}-\d{2})(?:\]\])?(?:\s+(\d{1,2}:\d{2}))?[^)]*\)/.exec(rest);
    if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
  }

  // 2) Explicit reminder emoji (winner over due date)
  m = /⏰\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/.exec(rest);
  if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);

  // 3) Tasks plugin format
  if (opts.formats.tasks) {
    m = /📅\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/.exec(rest);
    if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
    if (opts.fallbackTasks) {
      m = /⏳\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/.exec(rest);
      if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
      m = /🛫\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/.exec(rest);
      if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
    }
  }

  // 4) Kanban plugin format
  if (opts.formats.kanban) {
    m = /@\{(\d{4}-\d{2}-\d{2})\}|@\[\[(\d{4}-\d{2}-\d{2})\]\]/.exec(rest);
    if (m) {
      const date = m[1] || m[2];
      const tm = /@@\{(\d{1,2}:\d{2})\}|@@\[\[(\d{1,2}:\d{2})\]\]/.exec(rest);
      return normalizeTime(date + ' ' + (tm ? (tm[1] || tm[2]) : def), def);
    }
  }

  // 5) Dataview inline fields
  if (opts.formats.dataview) {
    const fld = escapeRe(opts.dataviewField || 'reminder');
    m = new RegExp('\\[' + fld + '::\\s*(\\d{4}-\\d{2}-\\d{2})(?:\\s+(\\d{1,2}:\\d{2}))?\\]', 'i').exec(rest);
    if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
    m = /\[due::\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?\]/i.exec(rest);
    if (m) return normalizeTime(m[1] + ' ' + (m[2] || def), def);
  }
  return null;
}

/** Parse a single markdown file (task lines + note-level frontmatter reminders). */
function parseMarkdownReminders(text, relPath, opts) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  let fence = false;
  let fmEnd = 0;

  // --- frontmatter note reminders ---
  if (lines[0] && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { fmEnd = i; break; }
    }
    if (fmEnd) {
      const fm = Object.create(null);
      for (let i = 1; i < fmEnd; i++) {
        const mm = /^\s*([\w\-\u4e00-\u9fa5]+)\s*:\s*(.+?)\s*$/.exec(lines[i]);
        if (mm) fm[mm[1].toLowerCase()] = mm[2].replace(/^["']|["']$/g, '');
      }
      const noteName = String(relPath).split(/[\\/]/).pop().replace(/\.md$/i, '');
      for (const prop of (opts.noteProperties || [])) {
        const key = String(prop).toLowerCase();
        const val = fm[key];
        if (!val) continue;
        const done = fm[key + '-done'];
        // "done" means the handled date equals the reminder date
        if (done && done.split(/[T ]/)[0] === val.split(/[T ]/)[0]) continue;
        const time = normalizeTime(val, opts.defaultTime);
        if (!time) continue;
        const title = fm[key + '-title'] || noteName;
        out.push({ title: cleanTitle(title, opts) || noteName, time, file: relPath, kind: 'note' });
      }
    }
  }

  // --- task lines ---
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    if (fmEnd && i <= fmEnd) continue;

    // indentation, blockquotes/callouts, bullet or numbered list, checkbox
    const m = /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)\[([^\]])\]\s*(.*)$/.exec(line);
    if (!m) continue;
    if (!(opts.activeStatuses || ' ').includes(m[1])) continue;   // [x] / [-] / ...
    const rest = m[2];
    if (/✅|❌/.test(rest)) continue;                             // done / cancelled date
    const time = findTimeInLine(rest, opts);
    if (!time) continue;
    out.push({
      title: cleanTitle(rest, opts) || '(无标题提醒)',
      time,
      file: relPath,
      kind: 'line',
      row: i + 1
    });
  }
  return out;
}

/** Pick the first present field among a list of aliases. */
function pickField(o, names) {
  for (const n of names) {
    if (o && Object.prototype.hasOwnProperty.call(o, n) && o[n] !== undefined && o[n] !== null) return o[n];
  }
  return undefined;
}

/**
 * A cheap structural fingerprint of the Reminder data file. If it changes
 * between two syncs the Reminder plugin was probably upgraded.
 */
function schemaFingerprint(data) {
  const shape = (v, depth) => {
    if (depth > 2) return '…';
    if (Array.isArray(v)) {
      const first = v.length ? (v[0] && typeof v[0] === 'object' ? Object.keys(v[0]).sort().join(',') : typeof v[0]) : '';
      return 'array[' + first + ']';
    }
    if (v && typeof v === 'object') {
      return 'map{' + Object.keys(v).slice(0, 2).map((k) => k + ':' + shape(v[k], depth + 1)).join('|') + '}';
    }
    return typeof v;
  };
  if (!data || typeof data !== 'object') return 'none';
  const r = pickField(data, ['reminders', 'reminderList', 'tasks']);
  return sha1(JSON.stringify({
    top: Object.keys(data).sort(),
    reminders: shape(r, 0),
    notes: shape(data.noteReminders, 0)
  })).slice(0, 12);
}

/**
 * Distinguish "the user really has no reminders left" from "the data layout
 * broke and we failed to parse anything".
 *   explicit-empty -> the reminders container exists and is genuinely empty
 *   has-entries    -> entries exist but none parsed (a schema/parse break)
 *   missing        -> no reminders container at all (cache renamed/moved)
 */
function sourceEmptyState(data) {
  if (!data || typeof data !== 'object') return 'unrecognized';
  const r = pickField(data, ['reminders', 'reminderList', 'tasks']);
  const n = pickField(data, ['noteReminders', 'note_reminders']);
  const hasR = r !== undefined && r !== null;
  const hasN = n !== undefined && n !== null;
  if (!hasR && !hasN) return 'missing';
  const count = (v) => Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 0);
  if ((hasR ? count(r) : 0) + (hasN ? count(n) : 0) === 0) return 'explicit-empty';
  return 'has-entries';
}

/**
 * Parse the Reminder plugin's cached data.
 *
 * Deliberately defensive: this is an internal cache, not a public API. A new
 * Reminder version may rename fields or switch the container from a map to an
 * array. We accept several shapes and several field aliases so a small schema
 * change degrades gracefully instead of silently producing zero reminders.
 */
function parseReminderData(data, opts) {
  const out = [];
  if (!data || typeof data !== 'object') return out;

  const containers = [
    { v: pickField(data, ['reminders', 'reminderList', 'tasks']), kind: 'line' },
    { v: pickField(data, ['noteReminders', 'note_reminders']), kind: 'note' }
  ];

  const handleItems = (items, fileHint, kind) => {
    if (!Array.isArray(items)) return;
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const muted = pickField(it, ['muted', 'muteNotification', 'dismissed', 'isMuted']);
      if (muted === true || muted === 1 || muted === 'true') continue;
      const time = normalizeTime(
        pickField(it, ['time', 'date', 'due', 'when', 'reminderTime', 'scheduled', 'at']),
        opts.defaultTime
      );
      if (!time) continue;
      const titleRaw = pickField(it, ['title', 'text', 'name', 'label', 'content', 'task']);
      const file = pickField(it, ['file', 'path', 'filePath', 'source', 'note', 'fileName']) || fileHint || 'Reminder';
      const noteName = String(file).split(/[\\/]/).pop().replace(/\.md$/i, '');
      out.push({ title: cleanTitle(titleRaw, opts) || noteName || '(无标题提醒)', time, file, kind });
    }
  };

  for (const c of containers) {
    const v = c.v;
    if (!v) continue;
    if (Array.isArray(v)) handleItems(v, '', c.kind);
    else if (typeof v === 'object') for (const file of Object.keys(v)) handleItems(v[file], file, c.kind);
  }
  return out;
}

function isExcluded(relPath, excludes) {
  const p = String(relPath || '').replace(/\\/g, '/');
  if (!p) return false;
  return (excludes || []).some((e) => {
    const q = String(e).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!q) return false;
    return p === q || p.startsWith(q + '/') || p.includes('/' + q + '/');
  });
}

/* ------------------------------- plugin ------------------------------ */

module.exports = class ReminderTaskBridge extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    // v1.0.2: ntfy was replaced by Bark. Drop stale keys so they are never
    // persisted again and cannot silently re-enable the old push channel.
    for (const k of ['ntfyMode', 'ntfyServer', 'ntfyTopic', 'ntfyToken']) delete this.settings[k];

    this.basePath = this.getBasePath();
    this.pluginDir = this.basePath ? path.resolve(this.basePath, this.manifest.dir) : null;
    this.stateDir = this.pluginDir ? path.join(this.pluginDir, 'state') : null;
    this.psExe = this.resolvePowerShell();
    this.enabled = process.platform === 'win32' && !!(Platform && Platform.isDesktopApp) && !!this.basePath && !!this.pluginDir;

    this.dataWatcher = null;
    this.mdWatcher = null;
    this.pendingMd = new Set();
    this.fileIndex = new Map();
    this.reminderDataCache = null;
    this.lastSourceHash = '';
    this.syncing = false;
    this.syncPending = false;
    this.debounceTimer = null;
    this.reconfigTimer = null;
    this.scheduledCount = 0;
    this.reminderVersion = '';
    this.diagnostics = { version: '', schema: '', parsed: 0, lastGood: null, blocked: false, dataDir: '', note: '' };

    this.rotateLog();
    this.log('onload | platform=' + process.platform + ' desktop=' + !!(Platform && Platform.isDesktopApp) + ' base=' + this.basePath);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('reminder-task-bridge-status');
    this.statusEl.setText('⏰ –');
    this.statusEl.setAttribute('title', PLUGIN_NAME + '：点击立即同步');
    this.statusEl.addEventListener('click', () => this.runSync(true, 'status bar'));

    this.addCommand({
      id: 'sync-now',
      name: '立即同步到 Windows 任务计划',
      callback: () => this.runSync(true, 'command')
    });
    this.addCommand({
      id: 'reconcile-full',
      name: '强制校准（核对全部任务；允许同步到 0 条）',
      callback: () => this.runSync(true, 'full reconcile', ['-Full'], { allowEmpty: true })
    });
    this.addCommand({
      id: 'diagnose-source',
      name: '检查 Reminder 数据源兼容性',
      callback: () => this.showDiagnostics()
    });
    this.addCommand({
      id: 'bark-test',
      name: '发送 Bark 测试推送',
      callback: () => this.sendBarkTest()
    });
    this.addCommand({
      id: 'cleanup-all',
      name: '删除本插件创建的全部计划任务',
      callback: () => this.removeAllTasks()
    });
    this.addCommand({
      id: 'open-task-scheduler',
      name: '打开 Windows 任务计划程序',
      callback: () => {
        exec('mmc.exe taskschd.msc', { windowsHide: false }, () => {});
        new Notice('已打开任务计划程序，请查看以 ObsRem_ 开头的任务');
      }
    });
    this.addCommand({
      id: 'copy-state-dir',
      name: '复制运行状态目录路径',
      callback: async () => {
        try {
          await navigator.clipboard.writeText(this.stateDir || '');
          new Notice('路径已复制：' + this.stateDir);
        } catch (e) { new Notice('状态目录：' + this.stateDir); }
      }
    });

    this.addSettingTab(new BridgeSettingTab(this.app, this));

    if (!this.enabled) {
      this.statusEl.setText('⏰ 仅 Windows');
      new Notice(PLUGIN_NAME + '：仅支持 Windows 桌面端，当前环境已禁用同步。', 6000);
      return;
    }

    if (!fs.existsSync(path.join(this.pluginDir, 'windows', 'sync-tasks.ps1'))) {
      new Notice('插件文件不完整：缺少 windows/sync-tasks.ps1', 8000);
      return;
    }

    // One-time baseline. In the default mode this is a single small JSON read,
    // NOT a vault scan. In markdown mode it builds the initial in-memory index
    // once; everything after that is purely incremental.
    this.primeCache();
    if (this.settings.dataSource !== 'reminderData') this.buildMarkdownIndex();
    this.startWatchers();
    if (this.settings.syncOnLoad) this.runSync(true, 'onload');

    this.register(() => this.stopWatchers());
    this.register(() => { if (this.debounceTimer) clearTimeout(this.debounceTimer); });
    this.register(() => { if (this.reconfigTimer) clearTimeout(this.reconfigTimer); });
  }

  onunload() { this.stopWatchers(); }

  /* --------------------------- paths & logging --------------------------- */

  getBasePath() {
    try {
      const a = this.app.vault.adapter;
      if (a && typeof a.getBasePath === 'function') return a.getBasePath();
    } catch (e) { /* mobile / non-filesystem adapter */ }
    return null;
  }

  resolvePowerShell() {
    const custom = (this.settings.powershellPath || '').trim();
    if (custom && fs.existsSync(custom)) return custom;
    const sys = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const p = path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(p) ? p : 'powershell.exe';
  }

  /** Locate the Reminder plugin folder and every plausible cache file in it. */
  getReminderDataDir() {
    if (!this.basePath) return { dir: '', files: [] };
    const custom = (this.settings.reminderDataPath || '').trim();
    if (custom) {
      const p = path.isAbsolute(custom) ? custom : path.resolve(this.basePath, custom);
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        return { dir: p, files: REMINDER_DATA_CANDIDATES.map((n) => path.join(p, n)).filter((f) => fs.existsSync(f)) };
      }
      return { dir: path.dirname(p), files: [p] };
    }
    const cfg = this.app.vault.configDir || '.obsidian';
    const dirs = ['obsidian-reminder-plugin', 'reminder', 'obsidian-reminder']
      .map((id) => path.join(this.basePath, cfg, 'plugins', id));
    for (const d of dirs) {
      if (!fs.existsSync(d)) continue;
      const found = REMINDER_DATA_CANDIDATES.map((n) => path.join(d, n)).filter((f) => fs.existsSync(f));
      if (found.length) return { dir: d, files: found };
    }
    return { dir: dirs[0], files: [path.join(dirs[0], 'data.json')] };
  }

  /**
   * Read all candidate cache files. `parseOk` is false when a file exists but
   * is not valid JSON yet (a write in progress) - in that case runSync will
   * skip this round instead of treating it as "no reminders".
   */
  readReminderSource() {
    const loc = this.getReminderDataDir();
    const texts = [];
    let data = null;
    let parseOk = false;
    for (const f of loc.files) {
      try {
        const t = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
        texts.push(t);
        if (!t.trim()) continue;
        try {
          const o = JSON.parse(t);
          parseOk = true;
          if (!data && o && typeof o === 'object') {
            if (Array.isArray(o)) data = { reminders: o };
            else if (o.reminders || o.noteReminders || o.reminderList || o.tasks || o.settings) data = o;
          }
        } catch (e) { /* mid-write or not JSON */ }
      } catch (e) { this.log('read failed ' + f + ': ' + e.message); }
    }
    let version = '';
    try {
      const mf = path.join(loc.dir, 'manifest.json');
      if (fs.existsSync(mf)) {
        version = (JSON.parse(fs.readFileSync(mf, 'utf8').replace(/^\uFEFF/, '')) || {}).version || '';
      }
    } catch (e) { /* ignore */ }
    return {
      text: texts.join('\u0001'), data, parseOk, version,
      files: loc.files, dir: loc.dir
    };
  }

  readLastGood() {
    try { return JSON.parse(fs.readFileSync(path.join(this.stateDir, 'last-good.json'), 'utf8')); }
    catch (e) { return null; }
  }

  writeLastGood(desired, src) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(path.join(this.stateDir, 'last-good.json'), JSON.stringify({
        count: desired.length,
        at: new Date().toISOString(),
        reminderVersion: this.reminderVersion || '',
        schema: schemaFingerprint(src.data),
        dataSource: this.settings.dataSource
      }, null, 2), 'utf8');
    } catch (e) { /* diagnostics must never break sync */ }
  }

  showDiagnostics() {
    const d = this.diagnostics || {};
    const lg = d.lastGood;
    const lines = [
      'Reminder 插件版本：' + (d.version || '未知'),
      '数据目录：' + (d.dataDir || '未找到'),
      '结构指纹：' + (d.schema || '未知'),
      '本次解析：' + d.parsed + ' 条' + (d.emptyState ? '（数据形态：' + d.emptyState + '）' : ''),
      '上次成功同步：' + (lg ? lg.count + ' 条 @ ' + String(lg.at).slice(0, 16).replace('T', ' ') + '（v' + (lg.reminderVersion || '?') + '）' : '无'),
      '状态：' + (d.blocked ? '⚠ 已保护，未删除任务' : '正常')
    ];
    this.log('diagnostics: ' + lines.join(' | '));
    new Notice(lines.join('\n'), 12000);
  }

  log(msg) {
    if (!this.stateDir) return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.appendFileSync(
        path.join(this.stateDir, 'bridge.log'),
        '[' + new Date().toISOString() + '] [js] ' + String(msg).replace(/[\r\n]+/g, ' | ') + '\n',
        'utf8'
      );
    } catch (e) { /* logging must never break sync */ }
  }

  rotateLog() {
    if (!this.stateDir) return;
    try {
      const p = path.join(this.stateDir, 'bridge.log');
      if (fs.existsSync(p) && fs.statSync(p).size > 512 * 1024) {
        const t = fs.readFileSync(p, 'utf8');
        fs.writeFileSync(p, t.slice(-256 * 1024), 'utf8');
      }
    } catch (e) { /* ignore */ }
  }

  /* --------------------------- parse options ---------------------------- */

  /** Load Reminder's own settings ONCE so parsing matches its configuration. */
  primeCache() {
    const src = this.readReminderSource();
    if (src.data) this.reminderDataCache = src.data;
    this.reminderVersion = src.version || '';
    this.diagnostics.version = this.reminderVersion;
    this.diagnostics.dataDir = src.dir;
  }

  getParseOptions() {
    const s = this.settings;
    const rs = (this.reminderDataCache && this.reminderDataCache.settings) || {};
    const inherited = s.inheritReminderSettings && rs.reminderTime ? rs.reminderTime : s.defaultTime;
    const def = /^\d{1,2}:\d{2}$/.test(inherited) ? inherited : '09:00';

    const excludes = (s.excludeFolders || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (rs.excludedPaths) {
      String(rs.excludedPaths).split(/[\n,]/).map((x) => x.trim()).filter(Boolean).forEach((x) => excludes.push(x));
    }

    return {
      defaultTime: def,
      activeStatuses: s.activeStatuses || ' ',
      noteProperties: (s.noteProperties || '').split(',').map((x) => x.trim()).filter(Boolean),
      excludePaths: excludes,
      dataviewField: rs.dataviewReminderFieldName || 'reminder',
      removeTags: !!rs.removeTagsForTasksPlugin,
      fallbackTasks: !!rs.useReminderTimeFallbackForTasksPlugin,
      formats: {
        // Honour the Reminder plugin's own format switches when available.
        reminder: rs.enableReminderPluginReminderFormat !== false,
        tasks: !!s.fmtTasks && rs.enableTasksPluginReminderFormat !== false,
        kanban: !!s.fmtKanban && !!rs.enableKanbanPluginReminderFormat,
        dataview: !!s.fmtDataview && !!rs.enableDataviewReminderFormat
      }
    };
  }

  /** Build the in-memory markdown index ONCE (only for markdown / both modes). */
  buildMarkdownIndex() {
    this.fileIndex.clear();
    if (!this.basePath) return;
    const opts = this.getParseOptions();
    const walk = (dir, rel) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (isExcluded(r, opts.excludePaths)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full, r); continue; }
        if (e.isFile() && /\.md$/i.test(e.name)) {
          try {
            this.fileIndex.set(r, parseMarkdownReminders(fs.readFileSync(full, 'utf8'), r, opts));
          } catch (err) { this.log('parse failed: ' + r + ' ' + err.message); }
        }
      }
    };
    walk(this.basePath, '');
    this.log('markdown baseline index built: ' + this.fileIndex.size + ' files');
  }

  /* ----------------------------- watchers ------------------------------- */

  stopWatchers() {
    for (const w of [this.dataWatcher, this.mdWatcher]) {
      if (w) { try { w.close(); } catch (e) { /* ignore */ } }
    }
    this.dataWatcher = null;
    this.mdWatcher = null;
  }

  startWatchers() {
    this.stopWatchers();
    const s = this.settings;
    const opts = this.getParseOptions();

    // OS-level file change notification. NOT a poll. NOT a scan.
    // Any *.json in the Reminder plugin folder wakes us - that also covers a
    // version upgrade (manifest.json) or a renamed cache file. The content
    // hash guard still makes redundant writes cost zero work.
    if (s.dataSource === 'reminderData' || s.dataSource === 'both') {
      const loc = this.getReminderDataDir();
      if (loc.dir && fs.existsSync(loc.dir)) {
        try {
          this.dataWatcher = fs.watch(loc.dir, { persistent: false }, (evt, name) => {
            const n = name ? String(name).toLowerCase() : '';
            if (n && !/\.json$/i.test(n)) return;
            this.requestSync('reminder data');
          });
          this.log('watching ' + loc.dir + ' (*.json) -> ' + loc.files.map((f) => path.basename(f)).join(', '));
        } catch (e) {
          this.log('fs.watch(reminder folder) failed: ' + e.message);
          new Notice('无法监听 Reminder 数据目录：' + e.message, 6000);
        }
      } else {
        this.log('reminder data folder not found: ' + loc.dir);
      }
    }

    if (s.dataSource === 'markdown' || s.dataSource === 'both') {
      try {
        this.mdWatcher = fs.watch(this.basePath, { persistent: false, recursive: true }, (evt, name) => {
          const n = name ? String(name).replace(/\\/g, '/') : '';
          if (!n || !/\.md$/i.test(n)) return;
          if (isExcluded(n, opts.excludePaths)) return;
          this.pendingMd.add(n);
          this.requestSync('markdown');
        });
        this.log('watching markdown tree (incremental only)');
      } catch (e) {
        this.log('fs.watch(vault) failed: ' + e.message);
      }
    }
  }

  /** One-shot debounce timer. Fired by an event, never a recurring interval. */
  requestSync(reason) {
    if (!this.enabled) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.runSync(false, reason);
    }, 700);
  }

  flushMdChanges() {
    if (!this.pendingMd.size) return;
    const opts = this.getParseOptions();
    for (const rel of this.pendingMd) {
      const full = path.join(this.basePath, rel);
      if (fs.existsSync(full)) {
        try {
          this.fileIndex.set(rel, parseMarkdownReminders(fs.readFileSync(full, 'utf8'), rel, opts));
        } catch (e) { this.log('reparse failed: ' + rel + ' ' + e.message); }
      } else {
        this.fileIndex.delete(rel);                 // note deleted
      }
    }
    this.pendingMd.clear();
  }

  /* ------------------------------ sync --------------------------------- */

  resolveBark() {
    const s = this.settings;
    // Step 3 of the install guide writes this via the settings tab;
    // reconfigureSoon() saves data.json and re-syncs with the new key.
    return {
      enabled: s.barkEnabled !== false,
      server: (s.barkServer || '').trim() || 'https://api.day.app/push',
      deviceKey: (s.barkDeviceKey || '').trim(),
      group: (s.barkGroup || '').trim()
    };
  }

  buildDesired() {
    const s = this.settings;
    const opts = this.getParseOptions();
    const bark = this.resolveBark();

    let raw = [];
    if (s.dataSource !== 'markdown') raw = raw.concat(parseReminderData(this.reminderDataCache || {}, opts));
    if (s.dataSource !== 'reminderData') {
      for (const arr of this.fileIndex.values()) raw = raw.concat(arr);
    }

    const seen = new Set();
    const now = Date.now();
    const grace = (Number(s.graceMinutes) || 0) * 60000;
    const retention = (Number(s.pastRetentionDays) || 0) * 86400000;
    const prefix = (s.taskPrefix || 'ObsRem_').replace(/[\\/:*?"<>|]/g, '_');
    const out = [];

    for (const r of raw) {
      if (isExcluded(r.file, opts.excludePaths)) continue;
      const key = r.file + '\n' + r.time + '\n' + r.title;
      if (seen.has(key)) continue;                 // dedupe across data sources
      seen.add(key);
      const due = parseLocal(r.time);
      if (!due) continue;
      const t = due.getTime();
      const past = t < now - grace;
      if (past && retention > 0 && (now - t) > retention) continue;  // stale -> drop

      const note = String(r.file).split(/[\\/]/).pop().replace(/\.md$/i, '') || r.file;
      const title = String(r.title).replace(/[\r\n]+/g, ' ').slice(0, 180) || '(无标题提醒)';
      const body = `来自笔记：${note}　·　${r.time}`;
      const id = sha1(key).slice(0, 12);
      const parts = r.time.split(' ');
      const stamp = parts[0].replace(/-/g, '') + '_' + (parts[1] || '0000').replace(/:/g, '');
      const taskName = prefix + stamp + '_' + id;

      out.push({
        id,
        taskName,
        title,
        body,
        time: r.time,
        file: r.file,
        past,
        notificationMode: s.notificationMode,
        popupTimeoutSec: Number(s.popupTimeoutSec) || 30,
        aumid: AUMID,
        appName: APP_NAME,
        barkEnabled: !!bark.enabled,
        barkServer: bark.server,
        barkDeviceKey: bark.deviceKey,
        barkGroup: bark.group,
        barkBodyExtra: !!s.barkBodyExtra
      });
    }
    out.sort((a, b) => a.time.localeCompare(b.time) || a.taskName.localeCompare(b.taskName));
    return out;
  }

  writeRuntime(desired) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const desiredPath = path.join(this.stateDir, 'desired.json');
    const configPath = path.join(this.stateDir, 'config.json');
    fs.writeFileSync(desiredPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      vault: this.basePath,
      count: desired.length,
      reminders: desired
    }, null, 2), 'utf8');
    fs.writeFileSync(configPath, JSON.stringify({
      prefix: (this.settings.taskPrefix || 'ObsRem_').replace(/[\\/:*?"<>|]/g, '_'),
      notifyScript: path.join(this.pluginDir, 'windows', 'notify.ps1'),
      powershellExe: this.psExe,
      stateDir: this.stateDir,
      vaultPath: this.basePath,
      logPath: path.join(this.stateDir, 'bridge.log'),
      notificationMode: this.settings.notificationMode,
      popupTimeoutSec: Number(this.settings.popupTimeoutSec) || 30,
      aumid: AUMID,
      appName: APP_NAME
    }, null, 2), 'utf8');
    return { desiredPath, configPath };
  }

  callPowerShell(script, args) {
    return new Promise((resolve, reject) => {
      const argv = [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden', '-File', script
      ].concat(args);
      execFile(this.psExe, argv, {
        windowsHide: true,
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024
      }, (err, stdout, stderr) => {
        const so = String(stdout || '');
        const se = String(stderr || '');
        if (se.trim()) this.log('ps stderr: ' + se.trim().slice(0, 500));
        if (err && !so.trim()) { reject(new Error((se || err.message).slice(0, 800))); return; }
        if (err) this.log('ps exit non-zero: ' + err.message);
        const line = so.split(/\r?\n/).filter((l) => l.trim().startsWith('RESULT ')).pop();
        const result = { created: 0, updated: 0, deleted: 0, kept: 0, errors: [] };
        if (line) {
          try { Object.assign(result, JSON.parse(line.trim().slice(7))); } catch (e) { this.log('bad RESULT: ' + line); }
        }
        resolve(result);
      });
    });
  }

  async runSync(force, reason, extraArgs, opts) {
    const o = opts || {};
    if (!this.enabled) return;
    if (this.syncing) { this.syncPending = true; return; }
    this.syncing = true;
    try {
      this.flushMdChanges();

      const src = this.readReminderSource();
      this.reminderVersion = src.version || this.reminderVersion || '';
      const dataText = src.text;

      // Cheap in-memory content hash. If nothing actually changed we stop here:
      // no PowerShell process, no task scheduler call, zero work.
      const idxDump = this.fileIndex.size
        ? JSON.stringify(Array.from(this.fileIndex.entries()).sort((a, b) => a[0].localeCompare(b[0])))
        : '';
      const srcHash = sha256(dataText + '\u0000' + this.reminderVersion + '\u0000' + idxDump);
      if (!force && srcHash === this.lastSourceHash) {
        if (this.settings.debug) this.log('skip: source unchanged (' + reason + ')');
        return;
      }

      // A file caught mid-write is not "zero reminders". Never let a partial
      // JSON turn into a mass deletion; leave the hash unchanged so the next
      // event retries.
      if (dataText && !src.parseOk) {
        this.log('source is not valid JSON yet (mid-write) - skipping this round');
        return;
      }

      this.lastSourceHash = srcHash;
      this.reminderDataCache = src.data || {};

      const schema = schemaFingerprint(this.reminderDataCache);
      const lastGood = this.readLastGood();
      const desired = this.buildDesired();
      this.diagnostics = {
        version: this.reminderVersion,
        schema,
        parsed: desired.length,
        lastGood,
        blocked: (this.diagnostics && this.diagnostics.blocked) || false,
        dataDir: src.dir,
        note: ''
      };

      // ---- Reminder was probably upgraded: tell the user, but keep working ----
      if (lastGood && lastGood.schema && schema !== lastGood.schema && desired.length > 0) {
        this.log('schema changed: ' + lastGood.schema + ' -> ' + schema + ' (reminder v' + this.reminderVersion + ')');
        new Notice('检测到 Reminder 数据结构变化（可能是版本升级）。已按新结构同步 ' +
          desired.length + ' 条提醒，建议核对一下任务计划程序。', 8000);
      }

      // ---- CRITICAL GUARD -------------------------------------------------
      // If a Reminder upgrade breaks the cache layout, the old code would parse
      // 0 reminders and the sync script would faithfully DELETE EVERY task.
      // Refuse to do that - but do NOT block a legitimate "user completed every
      // reminder": in that case the container still exists and is genuinely
      // empty (explicit-empty), so deletion is correct.
      const usesData = this.settings.dataSource !== 'markdown';
      const emptyState = usesData ? sourceEmptyState(this.reminderDataCache) : 'explicit-empty';
      this.diagnostics.emptyState = emptyState;
      const suspiciousEmpty = desired.length === 0 &&
        (emptyState === 'missing' || emptyState === 'unrecognized' || emptyState === 'has-entries');
      const blockedByGuard = this.settings.guardEmptyResult && !o.allowEmpty &&
        lastGood && lastGood.count > 0 && suspiciousEmpty;
      if (blockedByGuard) {
        this.diagnostics.blocked = true;
        this.diagnostics.emptyState = emptyState;
        this.statusEl.setText('⏰ !');
        this.statusEl.setAttribute('title', '数据源疑似失效，已保留全部现有任务');
        this.log('BLOCKED: parsed 0 reminders but last good sync had ' + lastGood.count +
          ' (emptyState=' + emptyState + ', schema ' + lastGood.schema + ' -> ' + schema +
          ', reminder v' + this.reminderVersion + '). No scheduled tasks were deleted.');
        new Notice('⚠ Reminder 数据源疑似不兼容：解析到 0 条提醒，上次为 ' + lastGood.count +
          ' 条。已保留全部现有 Windows 任务，未删除任何任务。\n' +
          '若是版本升级导致，请在设置里切到「Markdown 增量解析」；若确实已清空所有提醒，请执行「强制校准」。', 12000);
        return;
      }
      if (this.diagnostics.blocked && desired.length > 0) {
        this.diagnostics.blocked = false;
        this.log('source recovered: ' + desired.length + ' reminders');
        new Notice('Reminder 数据源已恢复，重新同步 ' + desired.length + ' 条提醒', 5000);
      }

      // A steep but non-zero drop is suspicious too - warn, but still sync.
      if (lastGood && lastGood.count >= 4 && desired.length > 0 &&
          desired.length <= Math.floor(lastGood.count * 0.4)) {
        this.log('WARN large drop: ' + lastGood.count + ' -> ' + desired.length);
        new Notice('提醒数量从 ' + lastGood.count + ' 骤降到 ' + desired.length +
          '，如非预期请检查 Reminder 版本或运行「检查 Reminder 数据源兼容性」。', 8000);
      }

      const { desiredPath, configPath } = this.writeRuntime(desired);
      const args = ['-Payload', desiredPath, '-Config', configPath].concat(extraArgs || []);
      const result = await this.callPowerShell(path.join(this.pluginDir, 'windows', 'sync-tasks.ps1'), args);

      const future = desired.filter((d) => !d.past).length;
      this.scheduledCount = future;
      this.statusEl.setText('⏰ ' + future);
      this.statusEl.setAttribute('title',
        `已注册 ${future} 个未来提醒任务（共 ${desired.length} 条记录）。点击立即同步。`);
      this.log(`sync ok (${reason}): desired=${desired.length} future=${future} ` +
        `created=${result.created} updated=${result.updated} deleted=${result.deleted} kept=${result.kept}`);

      this.writeLastGood(desired, src);
      this.diagnostics.lastGood = this.readLastGood();

      if (result.errors && result.errors.length) {
        new Notice('任务计划同步有 ' + result.errors.length + ' 项错误，请查看 state/bridge.log', 8000);
      }
      const changed = (result.created || 0) + (result.updated || 0) + (result.deleted || 0);
      if (changed > 0) {
        new Notice(`Windows 任务计划：新增 ${result.created} / 更新 ${result.updated} / 删除 ${result.deleted}`, 4000);
      }
    } catch (e) {
      this.log('sync FAILED: ' + (e && e.message ? e.message : String(e)));
      new Notice('同步到 Windows 任务计划失败：' + (e && e.message ? e.message : e), 8000);
    } finally {
      this.syncing = false;
      if (this.syncPending) {
        this.syncPending = false;
        this.requestSync('queued change');
      }
    }
  }

  /** Fire a single Bark test push WITHOUT showing a Windows notification. */
  async sendBarkTest() {
    if (!this.enabled || !this.stateDir) {
      new Notice('当前环境不可用（仅 Windows 桌面端）', 6000);
      return;
    }
    const bark = this.resolveBark();
    if (!bark.enabled || !bark.deviceKey) {
      new Notice('请先启用 Bark 推送并填写 Device Key', 6000);
      return;
    }
    const d = new Date();
    const hhmm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    const stamp = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hhmm;
    const tmp = path.join(this.stateDir, 'bark-test.json');
    const payload = {
      id: 'barktest', taskName: 'ObsRem_BarkTest',
      title: 'Bark 推送测试：配置成功',
      body: '来自 ' + PLUGIN_NAME,
      time: stamp, file: 'bark-test.md', vault: this.basePath,
      notificationMode: 'toast', popupTimeoutSec: 5,
      aumid: AUMID, appName: APP_NAME,
      logPath: path.join(this.stateDir, 'bridge.log'),
      barkBodyExtra: !!this.settings.barkBodyExtra,
      bark: { enabled: true, server: bark.server, deviceKey: bark.deviceKey, group: bark.group }
    };
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      const out = await new Promise((resolve, reject) => {
        execFile(this.psExe, [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-WindowStyle', 'Hidden', '-File', path.join(this.pluginDir, 'windows', 'notify.ps1'),
          '-Payload', tmp, '-BarkOnly'
        ], { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          const so = String(stdout || '');
          if (err && !so.trim()) { reject(new Error(String(stderr || err.message).slice(0, 500))); return; }
          resolve(so);
        });
      });
      if (/^BARK_OK/m.test(out)) {
        new Notice('Bark 测试推送已发送，请查看手机', 6000);
      } else {
        this.log('bark test: ' + out.trim().slice(0, 400));
        new Notice('Bark 推送未成功，详情见 state/bridge.log', 8000);
      }
    } catch (e) {
      this.log('bark test failed: ' + (e && e.message ? e.message : String(e)));
      new Notice('Bark 测试推送失败：' + (e && e.message ? e.message : e), 8000);
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }
  }

  async removeAllTasks() {
    if (!this.enabled) return;
    try {
      const { desiredPath, configPath } = this.writeRuntime([]);
      const res = await this.callPowerShell(
        path.join(this.pluginDir, 'windows', 'sync-tasks.ps1'),
        ['-Payload', desiredPath, '-Config', configPath, '-RemoveAll']
      );
      this.statusEl.setText('⏰ 0');
      this.scheduledCount = 0;
      this.diagnostics.blocked = false;
      try { fs.unlinkSync(path.join(this.stateDir, 'last-good.json')); } catch (e) { /* ignore */ }
      new Notice('已删除 ' + res.deleted + ' 个由本插件创建的计划任务', 5000);
      this.lastSourceHash = '';
    } catch (e) {
      new Notice('清理失败：' + e.message, 6000);
    }
  }

  async saveSettings() { await this.saveData(this.settings); }

  /** Re-wire watchers after a settings change (debounced, no repeated scans). */
  reconfigureSoon() {
    if (this.reconfigTimer) clearTimeout(this.reconfigTimer);
    this.reconfigTimer = setTimeout(async () => {
      this.reconfigTimer = null;
      await this.saveSettings();
      this.psExe = this.resolvePowerShell();
      if (this.settings.dataSource !== 'reminderData') this.buildMarkdownIndex();
      else this.fileIndex.clear();
      this.stopWatchers();
      this.startWatchers();
      this.lastSourceHash = '';
      if (this.enabled) this.runSync(true, 'settings changed');
    }, 500);
  }
};

/* ---------------------------- settings tab ----------------------------- */

class BridgeSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    containerEl.empty();
    containerEl.addClass('reminder-task-bridge-settings');

    containerEl.createEl('h2', { text: PLUGIN_NAME });
    const intro = containerEl.createDiv({ cls: 'rtb-intro' });
    intro.createEl('p', {
      text: '把 Reminder 的提醒注册成 Windows「一次性」计划任务，到点由系统唤醒一个短命令发通知。'
    });
    intro.createEl('p', {
      text: '无额外常驻进程 · 无定时轮询 · 无全量循环扫描。插件只在提醒数据真正变化时工作一次。'
    });

    new Setting(containerEl)
      .setName('当前状态')
      .setDesc(`状态目录：${p.stateDir || '（未初始化）'}　｜　已注册未来提醒：${p.scheduledCount} 个`)
      .addButton((b) => b.setButtonText('立即同步').onClick(() => p.runSync(true, 'settings')))
      .addButton((b) => b.setButtonText('强制校准').onClick(() => p.runSync(true, 'settings', ['-Full'], { allowEmpty: true })))
      .addButton((b) => b.setButtonText('数据源自检').onClick(() => p.showDiagnostics()))
      .addButton((b) => b.setButtonText('清空全部任务').setWarning().onClick(() => p.removeAllTasks()))
      .addButton((b) => b.setButtonText('日志目录').onClick(() => new Notice(p.stateDir || '', 8000)));

    const d = p.diagnostics || {};
    const lg = d.lastGood;
    const diag = containerEl.createDiv({ cls: d.blocked ? 'rtb-diag rtb-blocked' : 'rtb-diag' });
    diag.createEl('p', { text: '数据源诊断 · Reminder 版本 ' + (d.version || '未知') + ' · 结构指纹 ' + (d.schema || '未知') });
    diag.createEl('p', {
      text: '数据目录：' + (d.dataDir || '未找到') + '　｜　本次解析 ' + (d.parsed || 0) + ' 条' +
        '　｜　上次成功同步：' + (lg ? lg.count + ' 条 @ ' + String(lg.at).slice(0, 16).replace('T', ' ') : '无')
    });
    if (d.blocked) {
      diag.createEl('p', { text: '⚠ 数据源疑似失效：已保留全部现有任务，未删除任何任务。请检查 Reminder 版本，或点下方按钮切换到 Markdown 兼容模式。' });
    }
    new Setting(containerEl)
      .setName('切换到 Markdown 兼容模式')
      .setDesc('完全不依赖 Reminder 内部缓存：直接解析 .md 里的提醒语法。Reminder 升级后若数据文件结构变化，用这个最稳。')
      .addButton((b) => b.setButtonText('切换并重新同步').onClick(async () => {
        s.dataSource = 'markdown';
        await p.saveSettings();
        p.buildMarkdownIndex();
        p.stopWatchers();
        p.startWatchers();
        p.lastSourceHash = '';
        p.runSync(true, 'switch to markdown');
        this.display();
      }));

    /* ---------------------------- 数据源 ---------------------------- */
    containerEl.createEl('h3', { text: '数据源' });

    new Setting(containerEl)
      .setName('监听方式')
      .setDesc('推荐：Reminder 数据文件。它只在新增/修改/完成提醒时被写入，是最精确的事件源。')
      .addDropdown((d) => d
        .addOption('reminderData', 'Reminder 数据文件（推荐，零扫描）')
        .addOption('markdown', 'Markdown 增量解析（兼容模式）')
        .addOption('both', '两者并用（自动去重）')
        .setValue(s.dataSource)
        .onChange((v) => { s.dataSource = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('Reminder 数据文件路径')
      .setDesc('留空自动探测 .obsidian/plugins/obsidian-reminder-plugin/ 下的 data.json 等候选文件。也可填绝对路径、相对路径或目录。')
      .addText((t) => t.setPlaceholder('留空 = 自动探测')
        .setValue(s.reminderDataPath)
        .onChange((v) => { s.reminderDataPath = v.trim(); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('防误删保护（强烈建议开启）')
      .setDesc('当 Reminder 升级导致数据文件结构不兼容时，若解析结果从「有」突然变「0 条」，保留全部现有任务并告警，绝不静默清空。真的清空了所有提醒时，用「强制校准」放行。')
      .addToggle((t) => t.setValue(s.guardEmptyResult).onChange((v) => { s.guardEmptyResult = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('启动时同步一次')
      .setDesc('开启后，Obsidian 启动时做一次校准（只此一次，之后完全事件驱动）。')
      .addToggle((t) => t.setValue(s.syncOnLoad).onChange((v) => { s.syncOnLoad = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('排除的文件夹 / 路径')
      .setDesc('逗号分隔。Markdown 模式下跳过这些目录，也会继承 Reminder 插件的 Excluded files/folders。')
      .addText((t) => t.setValue(s.excludeFolders)
        .onChange((v) => { s.excludeFolders = v; p.reconfigureSoon(); }));

    /* --------------------------- 提醒解析 --------------------------- */
    containerEl.createEl('h3', { text: '提醒解析' });

    new Setting(containerEl)
      .setName('继承 Reminder 插件设置')
      .setDesc('自动读取 Reminder 的默认提醒时间、日期格式开关、排除路径等，避免两边配置不一致。')
      .addToggle((t) => t.setValue(s.inheritReminderSettings)
        .onChange((v) => { s.inheritReminderSettings = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('无时间提醒的默认时间')
      .setDesc('如 (@2026-11-30) 或 📅 2026-11-30 未写时间时使用。Reminder 插件默认 09:00。')
      .addText((t) => t.setPlaceholder('09:00').setValue(s.defaultTime)
        .onChange((v) => { s.defaultTime = v.trim(); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('视为「未完成」的复选框字符')
      .setDesc('只有这些字符的任务行会注册提醒。默认空格和 /（进行中）；x、X、- 视为已完成或取消。')
      .addText((t) => t.setValue(s.activeStatuses)
        .onChange((v) => { s.activeStatuses = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('笔记级提醒属性（frontmatter）')
      .setDesc('逗号分隔的属性名，如 reminder,follow-up。会检查 <属性>-done 判断已完成，读取 <属性>-title 作为标题。')
      .addText((t) => t.setValue(s.noteProperties)
        .onChange((v) => { s.noteProperties = v; p.reconfigureSoon(); }));

    containerEl.createDiv({ cls: 'rtb-note' }).createEl('p', {
      text: '额外语法（仅 Markdown 模式）：Reminder 原生 (@…) 始终支持；下面这些按 Reminder 插件自身的开关决定是否生效。'
    });

    new Setting(containerEl)
      .setName('Tasks 插件格式（📅 / ⏰）')
      .addToggle((t) => t.setValue(s.fmtTasks).onChange((v) => { s.fmtTasks = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('Kanban 格式（@{…}）')
      .addToggle((t) => t.setValue(s.fmtKanban).onChange((v) => { s.fmtKanban = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('Dataview 格式（[reminder:: …]）')
      .addToggle((t) => t.setValue(s.fmtDataview).onChange((v) => { s.fmtDataview = v; p.reconfigureSoon(); }));

    /* -------------------------- 计划任务 --------------------------- */
    containerEl.createEl('h3', { text: 'Windows 计划任务' });

    new Setting(containerEl)
      .setName('任务名前缀')
      .setDesc('用于识别和管理本插件创建的任务。修改前缀后建议执行一次「强制校准」清理旧任务。')
      .addText((t) => t.setValue(s.taskPrefix)
        .onChange((v) => { s.taskPrefix = v.trim() || 'ObsRem_'; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('通知方式')
      .setDesc('Toast = Windows 原生通知中心卡片；弹窗 = 最稳妥的 MessageBox（超时自动关闭）。')
      .addDropdown((d) => d
        .addOption('toast', 'Windows 原生 Toast（推荐）')
        .addOption('popup', '弹窗 MessageBox（最稳）')
        .addOption('both', '两者都发')
        .setValue(s.notificationMode)
        .onChange((v) => { s.notificationMode = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('弹窗自动关闭（秒）')
      .setDesc('仅在弹窗模式下生效，避免无人点击时一直挂着进程。')
      .addText((t) => t.setValue(String(s.popupTimeoutSec))
        .onChange((v) => { s.popupTimeoutSec = Math.max(5, Number(v) || 30); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('PowerShell 路径')
      .setDesc('留空自动使用 System32\\WindowsPowerShell\\v1.0\\powershell.exe。')
      .addText((t) => t.setPlaceholder('留空 = 自动').setValue(s.powershellPath)
        .onChange((v) => { s.powershellPath = v.trim(); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('过期宽限（分钟）')
      .setDesc('到期时间已过但在宽限内的提醒仍会注册（会立即触发）。超出则不再新建任务，避免启动时补发一堆旧通知。')
      .addText((t) => t.setValue(String(s.graceMinutes))
        .onChange((v) => { s.graceMinutes = Math.max(0, Number(v) || 0); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('过期任务保留天数')
      .setDesc('已过期的提醒若在 N 天内，其任务保留（可能刚被系统补发）；超过 N 天自动清理。0 = 永不清理。')
      .addText((t) => t.setValue(String(s.pastRetentionDays))
        .onChange((v) => { s.pastRetentionDays = Math.max(0, Number(v) || 0); p.reconfigureSoon(); }));

    /* ----------------------------- Bark ----------------------------- */
    containerEl.createEl('h3', { text: 'Bark 推送（手机通知）' });
    containerEl.createDiv({ cls: 'rtb-note' }).createEl('p', {
      text: '安装教程 Step 3：把 Bark App 首页 JSON 里复制的 device_key 填到下面「Device Key」一栏即可，' +
            '不需要修改任何插件文件。到点时除了 Windows 原生通知，还会由任务计划直接向 Bark 推一条：' +
            '标题是提醒时间（如 13:30），正文是完整提醒内容。关掉 Obsidian 也能收到。请求格式：' +
            '{ device_key, title, body, group }；不发送 ttl（省略即长期保留直到送达）。'
    });

    new Setting(containerEl)
      .setName('启用 Bark 推送')
      .setDesc('关闭后只弹 Windows 本地通知，完全不联网。')
      .addToggle((t) => t.setValue(!!s.barkEnabled).onChange((v) => { s.barkEnabled = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('Device Key')
      .setDesc('安装教程 Step 3 就是填这一栏。填入后会自动保存并重新同步，无需改 main.js。仅保存在本机插件配置中，请勿公开分享本插件的 data.json 或 state/ 目录。')
      .addText((t) => t.setPlaceholder('粘贴 Bark App 首页 JSON 里的 device_key')
        .setValue(s.barkDeviceKey)
        .onChange((v) => { s.barkDeviceKey = v.trim(); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('推送地址')
      .setDesc('官方 https://api.day.app/push；自建 Bark 服务可填自己的 /push 地址。')
      .addText((t) => t.setValue(s.barkServer)
        .onChange((v) => { s.barkServer = v.trim() || 'https://api.day.app/push'; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('通知分组（group）')
      .setDesc('Bark 通知中心里的分组名，留空则不分组。')
      .addText((t) => t.setValue(s.barkGroup)
        .onChange((v) => { s.barkGroup = v.trim(); p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('正文附加笔记名与日期')
      .setDesc('默认正文只发提醒内容本身；开启后在第二行追加笔记路径与提醒时间。')
      .addToggle((t) => t.setValue(!!s.barkBodyExtra).onChange((v) => { s.barkBodyExtra = v; p.reconfigureSoon(); }));

    new Setting(containerEl)
      .setName('测试推送')
      .setDesc('立即向手机发一条测试通知，确认 Device Key 与网络是否正常。')
      .addButton((b) => b.setButtonText('发送测试推送').onClick(() => p.sendBarkTest()));

    /* ----------------------------- 调试 ----------------------------- */
    containerEl.createEl('h3', { text: '调试' });
    new Setting(containerEl)
      .setName('记录详细日志')
      .setDesc('日志写入插件目录 state/bridge.log。')
      .addToggle((t) => t.setValue(s.debug).onChange((v) => { s.debug = v; p.reconfigureSoon(); }));

    containerEl.createDiv({ cls: 'rtb-foot' }).createEl('p', {
      text: '验证：Win + R 输入 taskschd.msc，可看到以 ObsRem_ 开头的一次性任务；' +
            '也可运行 windows/self-test.ps1 做一次完整自检。'
    });
  }
}
