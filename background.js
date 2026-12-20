'use strict';
const MENU_ID = 'open-link-below';
chrome.runtime.onInstalled.addListener(() => {
  // Remove old local diagnostics left by development builds.
  chrome.storage.local.remove('diagnosticRows').catch(() => {});
  chrome.action.setBadgeText({text: ''}).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) return;
    chrome.contextMenus.create({
      id: MENU_ID,
      title: chrome.i18n.getMessage('menuTitle'),
      contexts: ['link'],
      targetUrlPatterns: ['http://*/*', 'https://*/*']
    }, () => {
      if (chrome.runtime.lastError) console.warn(chrome.i18n.getMessage('menuError'));
    });
  });
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !Number.isInteger(tab?.id)) return;
  let url;
  try { url = new URL(info.linkUrl); } catch (_) { return; }
  if (!['http:', 'https:'].includes(url.protocol)) return;
  try {
    const source = await chrome.tabs.get(tab.id);
    if (!Number.isInteger(source.index) || !Number.isInteger(source.windowId)) return;
    // 固定タブの間には通常タブを置けないため、固定領域の直後を指定する。
    const index = source.pinned
      ? (await chrome.tabs.query({windowId: source.windowId, pinned: true})).length
      : source.index + 1;
    // 最初から開く位置を指定する。作成後の移動やタブ切り替えは行わない。
    await chrome.tabs.create({
      url: url.href,
      windowId: source.windowId,
      index,
      openerTabId: source.id,
      active: false
    });
  } catch (_) {
    console.warn(chrome.i18n.getMessage('openError'));
  }
});

// Edge 本体が末尾に作成するタブのための補助機能。
// タブIDだけをセッションメモリに保存する。URL・タイトル・本文は保存しない。
const PREFIX = 'activeWindow:';
const remembered = new Map();
const pending = new Map();
let startupUntil = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const validId = id => Number.isInteger(id) && id >= 0;
const key = id => PREFIX + id;
function remember(windowId, tabId) {
  const old = remembered.get(windowId);
  if (old?.current === tabId) return;
  const value = { current: tabId, previous: old?.current ?? null };
  remembered.set(windowId, value);
  chrome.storage.session.set({ [key(windowId)]: value }).catch(() => {});
}
const ready = (async () => {
  try {
    const stored = await chrome.storage.session.get(null);
    for (const [k, value] of Object.entries(stored)) {
      if (k.startsWith(PREFIX) && validId(Number(k.slice(PREFIX.length))) && validId(value?.current)) {
        remembered.set(Number(k.slice(PREFIX.length)), value);
      }
    }
    const activeTabs = await chrome.tabs.query({active: true});
    for (const tab of activeTabs) {
      if (validId(tab.id) && !remembered.has(tab.windowId)) remember(tab.windowId, tab.id);
    }
  } catch (_) {}
})();
chrome.tabs.onActivated.addListener(async ({windowId, tabId}) => {
  const job = pending.get(windowId);
  if (job?.temporaryTab !== undefined && tabId !== job.temporaryTab) job.interrupted = true;
  await ready;
  remember(windowId, tabId);
});
chrome.windows.onRemoved.addListener(async windowId => {
  await ready;
  remembered.delete(windowId);
  chrome.storage.session.remove(key(windowId)).catch(() => {});
  pending.delete(windowId);
});
chrome.runtime.onStartup.addListener(() => { startupUntil = Date.now() + 3000; });
async function activeIn(windowId) {
  return (await chrome.tabs.query({windowId, active: true}))[0];
}
function special(tab) {
  return !!tab.pinned || (Number.isInteger(tab.groupId) && tab.groupId >= 0);
}
chrome.tabs.onCreated.addListener(async created => {
  const id = created.id, w = created.windowId;

  if (!validId(id) || !validId(w)) { return; }
  if (special(created)) { return; }
  if (Date.now() < startupUntil) { return; }
  const oldJob = pending.get(w);
  // セッション復元や複数リンクの一括展開で連続作成された場合は順序を変えない。
  const job = { cancelled: !!oldJob };
  if (oldJob) oldJob.cancelled = true;
  pending.set(w, job);
  try {
    await ready;
    const memory = remembered.get(w);
    const initial = await activeIn(w);
    if (!initial) { return; }
    const anchorId = initial.id !== id ? initial.id :
      (memory?.current !== id && validId(memory?.current) ? memory.current :
        (validId(memory?.previous) && memory.previous !== id ? memory.previous : created.openerTabId));

    if (!validId(anchorId) || anchorId === id) { return; }
    // 今の選択位置を保護し、Edge が初期配置を終えるのを少し待つ。
    await sleep(150);
    if (job.cancelled || Date.now() < startupUntil) { return; }

    const [source, target, list, focused, active] = await Promise.all([
      chrome.tabs.get(anchorId), chrome.tabs.get(id), chrome.tabs.query({windowId: w}),
      chrome.windows.get(w), activeIn(w)
    ]);
    if (!active) { return; }
    if (source.windowId !== w || target.windowId !== w) { return; }
    if (!focused.focused) { return; }
    if (focused.type !== 'normal') { return; }
    // 新規タブが既にグループ化済みの場合は他の操作を尊重する。
    // 元タブがグループ内で、新規タブが未分類なら、そのグループへ安全に追加できる。
    if (special(target)) { return; }
    if (active.id !== initial.id && active.id !== id) { return; }
    // 最初から直下に開いた専用右クリック、既に隣接している新規タブ、末尾以外は触らない。
    if (target.index !== list.length - 1) { return; }
    const pinnedBoundary = source.pinned ? list.filter(tab => tab.pinned).length : null;
    const desiredIndex = pinnedBoundary ?? (source.index + 1);

    if (target.index <= desiredIndex) { return; }

    const intended = active.id; // 前景なら新規タブ、背景なら元タブ
    const other = intended === id ? anchorId : id;
    let from = source, to = target;
    if (!source.pinned && Number.isInteger(source.groupId) && source.groupId >= 0) {
      // 既存グループへ追加するだけ。既存メンバーを移動・解除せず、新規タブのみに操作する。
      await chrome.tabs.group({groupId: source.groupId, tabIds: id});
      [from, to] = await Promise.all([chrome.tabs.get(anchorId), chrome.tabs.get(id)]);
      const joinedSourceGroup = to.groupId === from.groupId && from.groupId === source.groupId;

      if (job.cancelled || !joinedSourceGroup || from.windowId !== w || to.windowId !== w || (await activeIn(w))?.id !== intended) {
        return;
      }
    }

    // グループ追加時点で直下なら追加移動は不要。
    // 移動対象が元タブの前にある場合は、取り除くことで元タブが1つ前にずれる。
    let moved = to;
    const moveIndex = pinnedBoundary ?? (to.index < from.index ? from.index : from.index + 1);
    if (to.index !== moveIndex) {
      moved = await chrome.tabs.move(id, {index: moveIndex});
    }
    if (!moved || job.cancelled) { return; }
    const [finalSource, finalTarget] = await Promise.all([chrome.tabs.get(anchorId), chrome.tabs.get(id)]);

    const adjacent = finalTarget.index === finalSource.index + 1;
    const placed = finalSource.pinned
      ? !special(finalTarget) && finalTarget.index === (await chrome.tabs.query({windowId: w, pinned: true})).length
      : adjacent && (!(Number.isInteger(source.groupId) && source.groupId >= 0) || finalTarget.groupId === finalSource.groupId);
    if (!placed) {
      return;
    }

    // 移動後に一度隣のタブへ切り替え、元の選択へ戻して一覧の表示位置を復元する。
    // 別ウィンドウに移動したり、ユーザーが自分で選択を変えた場合は中断する。
    await sleep(100);
    if (job.cancelled || !(await chrome.windows.get(w)).focused || (await activeIn(w))?.id !== intended) { return; }
    job.temporaryTab = other;
    await chrome.tabs.update(other, {active: true});
    await sleep(220);
    if (!job.interrupted && (await chrome.windows.get(w)).focused && (await activeIn(w))?.id === other) {
      // この操作が開始した一時的な切替の復帰だけは、新規作成が重なっても行う。
      await chrome.tabs.update(intended, {active: true});
    }
  } catch (_) {
    // タブが閉じられた、またはドラッグ中等で移動できない場合は操作しない。
  } finally {
    if (pending.get(w) === job) pending.delete(w);
  }
});
