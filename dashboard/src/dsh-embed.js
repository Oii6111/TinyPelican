(() => {
  'use strict';

  const prefix = '/dsh/';
  const nativeFetch = window.fetch.bind(window);
  function localUrl(value) {
    const url = new URL(value, location.href);
    if (url.host === location.host && !url.pathname.startsWith(prefix)) {
      url.pathname = prefix.slice(0, -1) + url.pathname;
    }
    return url.href;
  }
  window.fetch = (input, options) => nativeFetch(input instanceof Request ? new Request(localUrl(input.url), input) : localUrl(input), options);
  for (const name of ['WebSocket', 'EventSource']) {
    const Native = window[name];
    if (Native) window[name] = class extends Native {
      constructor(url, options) { super(localUrl(url), options); }
    };
  }
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...options) { return nativeOpen.call(this, method, localUrl(url), ...options); };

  let host = null;
  try {
    if (window.parent !== window && window.parent.location.origin === location.origin) {
      host = window.parent.document.getElementById('dsh-sidebar-host');
    }
  } catch {}

  let mount = null;
  let overlay = null;
  let shadow = null;
  let settingsHost = null;
  let settingsMount = null;
  let settingsOverlay = null;
  let settingsShadow = null;
  let pluginsHost = null;
  let pluginsShadow = null;
  let pluginsMount = null;
  let overlayHost = null;
  let activeOverlay = null;
  let coachInput = null;
  const disposers = [];
  let coachNavigation;
  let coachWorkspaces;
  let coachSessions;
  let coachRevision = 0;
  let coachState = { contacts: [], contactName: '', workspaceId: '', busy: false, loading: true, error: '' };
  const coachListeners = new Set();
  const subscribeCoach = listener => { coachListeners.add(listener); return () => coachListeners.delete(listener); };
  const snapshotCoach = () => coachState;
  function updateCoach(patch) {
    coachState = { ...coachState, ...patch };
    for (const listener of coachListeners) listener();
  }
  async function coachRequest(url, options) {
    const response = await nativeFetch(url, options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '联系人加载失败，请重试。');
    return result;
  }
  async function loadCoachContacts() {
    updateCoach({ loading: true, error: '' });
    try {
      const result = await coachRequest('/api/agent/coach/contacts');
      updateCoach({ contacts: result.contacts, loading: false });
    } catch (error) { updateCoach({ loading: false, error: error.message }); }
  }
  async function ensureContactWorkspace(contactName) {
    const name = String(contactName || '').trim();
    if (!name || !coachWorkspaces) return null;
    const prepared = await coachRequest('/api/agent/coach/contact', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactName: name })
    });
    const workspace = await coachWorkspaces.create({ path: prepared.path });
    if (workspace.title !== prepared.title) await coachWorkspaces.rename(workspace.workspaceId, prepared.title);
    return workspace;
  }
  async function selectCoachContact(contactName, sessionId = '', workspaceId = '') {
    if (!coachNavigation || !contactName) return false;
    const revision = ++coachRevision;
    updateCoach({ busy: true, error: '' });
    try {
      const workspace = sessionId && workspaceId ? { workspaceId } : await ensureContactWorkspace(contactName);
      if (revision !== coachRevision) return false;
      if (sessionId) {
        await Promise.all([
          coachSessions.refresh(),
          typeof coachWorkspaces.refresh === 'function' ? coachWorkspaces.refresh() : Promise.resolve()
        ]);
        if (revision !== coachRevision) return false;
        const session = coachSessions.list.getSnapshot().byId[sessionId];
        if (!session) throw new Error('计划会话尚未同步，请重试打开详细计划。');
        const sessionWorkspaceId = session.workspaceId || session.workspace?.workspaceId || '';
        const listedWorkspace = coachWorkspaces.list?.getSnapshot?.().items?.find(item => item.workspaceId === workspace.workspaceId);
        const belongsToWorkspace = listedWorkspace?.sessionIds?.includes(sessionId);
        if (sessionWorkspaceId && sessionWorkspaceId !== workspace.workspaceId && !belongsToWorkspace) {
          throw new Error('计划会话与联系人工作区不匹配。');
        }
        await coachNavigation.openSession(sessionId);
      } else await coachNavigation.openWorkspace(workspace.workspaceId);
      if (revision !== coachRevision) return false;
      updateCoach({ contactName, workspaceId: workspace.workspaceId, busy: false });
      host?.dispatchEvent(new window.parent.CustomEvent('dsh-coach-contact-ready', { detail: contactName }));
      return true;
    } catch (error) {
      if (revision === coachRevision) {
        updateCoach({ busy: false, error: error.message || '切换失败，请重试。' });
        host?.dispatchEvent(new window.parent.CustomEvent('dsh-coach-contact-error', { detail: coachState.error }));
      }
      return false;
    }
  }
  function contactControl(React, state, onSelected) {
    return React.createElement('div', { className: 'tp-coach-contact' },
      React.createElement('div', { className: 'tp-coach-contact-heading' },
        React.createElement('strong', null, '联系人'),
        React.createElement('button', { type: 'button', className: 'tp-coach-refresh', disabled: state.busy, onClick: loadCoachContacts, 'aria-label': '刷新联系人' }, '刷新')),
      React.createElement('div', { className: 'tp-coach-contact-list', role: 'listbox', 'aria-label': '联系人' },
        state.loading
          ? React.createElement('p', { className: 'tp-coach-contact-placeholder' }, '正在加载联系人…')
          : state.contacts.map(contact => React.createElement('button', {
            key: contact.name, type: 'button', role: 'option',
            'aria-selected': state.contactName === contact.name,
            className: `tp-coach-contact-item${state.contactName === contact.name ? ' is-active' : ''}`,
            disabled: state.busy,
            onClick: async () => { if (await selectCoachContact(contact.name)) onSelected?.(); }
          }, React.createElement('span', { className: 'tp-coach-contact-name' }, contact.label === contact.name ? contact.name : contact.label),
          contact.label !== contact.name && React.createElement('small', null, contact.name)))),
      React.createElement('div', { className: 'tp-coach-contact-actions' },
        React.createElement('span', { role: 'status' }, state.busy ? '正在切换联系人…' : state.contactName ? '咨询记录按联系人保存' : '请选择联系人开始咨询')),
      !state.loading && !state.contacts.length && React.createElement('p', null, '暂无联系人，请先在「我的关系」添加或导入。'),
      state.error && React.createElement('p', { role: 'alert' }, state.error));
  }
  if (host) {
    shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    shadow.replaceChildren();
    mount = document.createElement('div');
    mount.className = 'tp-dsh-sidebar';
    overlay = document.createElement('div');
    overlay.className = 'tp-dsh-overlays';
    // React portals cross the iframe/document boundary here. Some menu nodes are
    // adopted by the parent document, so React's cached portal parent can differ
    // from child.parentNode during unmount. Remove from the actual parent instead
    // of throwing and leaving DSH's sidebar error boundary blank.
    const removeOverlayChild = overlay.removeChild;
    overlay.removeChild = function removeChild(child) {
      if (child && child.parentNode !== this) {
        if (child.parentNode) child.parentNode.removeChild(child);
        return child;
      }
      return removeOverlayChild.call(this, child);
    };
    overlayHost = window.parent.document.createElement('div');
    overlayHost.id = 'dsh-overlay-host';
    Object.assign(overlayHost.style, { position: 'fixed', inset: '0', zIndex: '1100', pointerEvents: 'none' });
    const overlayShadow = overlayHost.attachShadow({ mode: 'open' });
    overlayShadow.append(overlay);
    window.parent.document.body.append(overlayHost);
    shadow.append(mount);
    settingsHost = window.parent.document.getElementById('dsh-settings-host');
    if (settingsHost) {
      settingsShadow = settingsHost.shadowRoot || settingsHost.attachShadow({ mode: 'open' });
      settingsShadow.replaceChildren();
      settingsMount = document.createElement('div');
      settingsMount.className = 'tp-dsh-settings';
      settingsOverlay = overlay;
      settingsShadow.append(settingsMount);
    }

    pluginsHost = window.parent.document.getElementById('dsh-plugins-host');
    if (pluginsHost) {
      pluginsShadow = pluginsHost.shadowRoot || pluginsHost.attachShadow({ mode: 'open' });
      pluginsMount = document.createElement('div');
      pluginsMount.className = 'tp-dsh-plugins';
      pluginsShadow.replaceChildren(pluginsMount);
    }
    const surfaces = [{ root: shadow, element: host, content: mount, overlay, copies: new Map() }];
    if (settingsShadow) surfaces.push({ root: settingsShadow, element: settingsHost, content: settingsMount, overlay: settingsOverlay, copies: new Map() });
    if (pluginsShadow) surfaces.push({ root: pluginsShadow, element: pluginsHost, content: pluginsMount, overlay, copies: new Map() });
    surfaces.push({ root: overlayShadow, element: overlayHost, content: overlay, overlay, copies: new Map() });
    function syncStyles() {
      const originals = document.head.querySelectorAll('style, link[rel="stylesheet"]');
      const computed = document.body ? getComputedStyle(document.body) : null;
      const variables = computed ? Array.from(computed).filter(name => name.startsWith('--')).map(name => [name, computed.getPropertyValue(name)]) : [];
      for (const { root, element, content, copies } of surfaces) {
      for (const [original, copy] of copies) {
        if (!original.isConnected) { copy.remove(); copies.delete(original); }
      }
      for (const original of originals) {
        let copy = copies.get(original);
        if (!copy) {
          copy = original.cloneNode(true);
          if (original.tagName === 'LINK') copy.href = original.href;
          copies.set(original, copy);
          root.insertBefore(copy, content);
        } else if (original.tagName === 'STYLE' && copy.textContent !== original.textContent) copy.textContent = original.textContent;
      }
      if (document.body) {
        for (const [name, value] of variables) {
          if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
        }
        element.toggleAttribute('data-ds-dark-theme', document.body.hasAttribute('data-ds-dark-theme'));
      }
      }
    }
    let styleFrame = null;
    function scheduleStyles() {
      if (styleFrame !== null) return;
      styleFrame = window.requestAnimationFrame(() => {
        styleFrame = null;
        syncStyles();
      });
    }
    disposers.push(() => { if (styleFrame !== null) window.cancelAnimationFrame(styleFrame); });
    const styles = new MutationObserver(scheduleStyles);
    styles.observe(document.head, { subtree: true, childList: true, characterData: true });
    disposers.push(() => styles.disconnect());
    document.addEventListener('DOMContentLoaded', () => {
      syncStyles();
      const theme = new MutationObserver(scheduleStyles);
      theme.observe(document.body, { attributes: true, attributeFilter: ['style', 'data-ds-dark-theme'] });
      disposers.push(() => theme.disconnect());
    }, { once: true });
    syncStyles();

    const parentDocument = window.parent.document;
    const deactivate = (event) => { if (!event.tpForwarded) activeOverlay = null; };
    for (const surface of surfaces) {
      const activate = () => { activeOverlay = surface.overlay; };
      surface.root.addEventListener('pointerover', activate, true);
      surface.root.addEventListener('focusin', activate, true);
      disposers.push(() => {
        surface.root.removeEventListener('pointerover', activate, true);
        surface.root.removeEventListener('focusin', activate, true);
      });
    }
    document.addEventListener('pointerdown', deactivate, true);
    document.addEventListener('pointerover', deactivate, true);
    document.addEventListener('focusin', deactivate, true);
    for (const type of ['pointerdown', 'click', 'contextmenu', 'keydown']) {
      const forward = (event) => {
        const target = event.composedPath()[0];
        const surface = surfaces.find(surface => surface.root.contains(target));
        if (surface) activeOverlay = surface.overlay;
        const forwarded = type === 'keydown' ? new KeyboardEvent(type, event) : new MouseEvent(type, event);
        Object.defineProperty(forwarded, 'tpForwarded', { value: true });
        Object.defineProperty(forwarded, 'target', { value: target });
        Object.defineProperty(forwarded, 'composedPath', { value: () => event.composedPath() });
        document.dispatchEvent(forwarded);
      };
      parentDocument.addEventListener(type, forward, true);
      disposers.push(() => parentDocument.removeEventListener(type, forward, true));
    }
  }

  window.__TP_EMBED__ = {
    hasSidebar: () => Boolean(mount),
    selectCoachContact,
    openCoachSession(contactName, sessionId, workspaceId) {
      if (!sessionId) return Promise.resolve(false);
      return selectCoachContact(contactName, sessionId, workspaceId);
    },
    bindCoachWorkspace(navigation, workspaces, sessions) {
      coachSessions = sessions;
      coachNavigation = navigation;
      coachWorkspaces = workspaces;
      const startSession = navigation.startSession.bind(navigation);
      navigation.startSession = () => {
        if (coachState.workspaceId && !coachState.busy) startSession(coachState.workspaceId);
        else updateCoach({ error: '请先选择一位联系人。' });
      };
      loadCoachContacts();
      host?.dispatchEvent(new window.parent.CustomEvent('dsh-coach-workspace-ready'));
    },
    startCoachSession() { coachNavigation?.startSession(); },
    contactPicker(React) {
      return function ContactPicker(props) {
        const state = React.useSyncExternalStore(subscribeCoach, snapshotCoach);
        if (!props.open) return null;
        return React.createElement('div', { className: 'tp-coach-picker', role: 'dialog', 'aria-label': '选择咨询联系人' },
          contactControl(React, state, props.onClose),
          React.createElement('button', { type: 'button', onClick: props.onClose }, '关闭'));
      };
    },
    wrapContactBrowser(Browser, React) {
      return function ContactBrowser(props) {
        const state = React.useSyncExternalStore(subscribeCoach, snapshotCoach);
        const workspaces = props.useWorkspaces(value => value);
        const sessions = props.useSessions(value => value);
        const filteredWorkspaces = React.useMemo(() => ({ ...workspaces,
          items: workspaces.items.filter(item => item.workspaceId === state.workspaceId).map(item => ({ ...item, path: '' }))
        }), [workspaces, state.workspaceId]);
        const allowed = React.useMemo(() => new Set(filteredWorkspaces.items.flatMap(item => item.sessionIds)), [filteredWorkspaces]);
        const filteredSessions = React.useMemo(() => ({ ...sessions,
          ids: sessions.ids.filter(id => allowed.has(id)),
          byId: Object.fromEntries(Object.entries(sessions.byId).filter(([id]) => allowed.has(id)))
        }), [sessions, allowed]);
        const useWorkspaces = React.useCallback(selector => selector(filteredWorkspaces), [filteredWorkspaces]);
        const useSessions = React.useCallback(selector => selector(filteredSessions), [filteredSessions]);
        const searchSessions = React.useCallback(async (...args) => {
          const result = await props.searchSessions(...args);
          return { ...result, items: result.items.filter(item => allowed.has(item.sessionId)), hasMore: false };
        }, [props.searchSessions, allowed]);
        return React.createElement('div', { className: 'tp-coach-browser' }, contactControl(React, state),
          state.workspaceId && React.createElement(Browser, { ...props, useWorkspaces, useSessions, searchSessions,
            t: (key, ...args) => key === 'section.workspaces' ? '咨询记录' : props.t(key, ...args),
            useDirectoryFlow: selector => selector(false), requestAddWorkspace: () => {},
            startSession: () => coachNavigation.startSession(),
            open: id => { if (allowed.has(id) && !coachState.busy) props.open(id); }
          }));
      };
    },
    setCoachDraft(text) {
      if (!coachInput?.actions || !coachInput.keyboard || coachState.busy || !coachState.workspaceId
          || !coachWorkspaces?.list.getSnapshot().items.find(item => item.workspaceId === coachState.workspaceId)?.sessionIds.includes(coachInput.sessionId)) return 'unavailable';
      if (coachInput.draft?.trim()) return 'occupied';
      coachInput.actions.setDraft(text);
      coachInput.keyboard.editor.focus();
      return 'applied';
    },
    wrapComposer(InputBar, React) {
      return function EmbeddedComposer(props) {
        const input = props.useInput(state => state);
        const state = React.useSyncExternalStore(subscribeCoach, snapshotCoach);
        const active = !state.busy && coachWorkspaces?.list.getSnapshot().items
          .find(item => item.workspaceId === state.workspaceId)?.sessionIds.includes(props.sessionId);
        React.useEffect(() => {
          const binding = { actions: props.inputActions, keyboard: props.keyboard, draft: input?.draft, sessionId: props.sessionId };
          coachInput = binding;
          host?.dispatchEvent(new window.parent.CustomEvent('dsh-coach-input-ready'));
          return () => { if (coachInput === binding) coachInput = null; };
        }, [props.inputActions, props.keyboard, input?.draft, props.sessionId, active]);
        if (!active) return React.createElement('div', { className: 'tp-coach-empty', role: 'status' }, state.busy ? '正在切换联系人…' : '请从左侧选择联系人，开始专属咨询。');
        return React.createElement(InputBar, props);
      };
    },
    openSettings(id) {
      if (!settingsHost) return false;
      settingsHost.dispatchEvent(new window.parent.CustomEvent('dsh-settings-open', { bubbles: true, detail: id }));
      return true;
    },
    settingsError(id) {
      settingsHost?.dispatchEvent(new window.parent.CustomEvent('dsh-settings-error', { detail: id }));
    },
    wrapSettings(SettingsRoot, React, ReactDOM) {
      return function EmbeddedSettings(props) {
        const rows = props.useSections(state => state);
        const [activeId, setActiveId] = React.useState(null);
        const [visited, setVisited] = React.useState([]);
        const [failedSections, setFailedSections] = React.useState([]);
        React.useEffect(() => {
          if (!settingsHost) return;
          const select = event => {
            const id = event.detail;
            setActiveId(id);
            if (id) setVisited(previous => previous.includes(id) ? previous : [...previous, id]);
          };
          settingsHost.addEventListener('dsh-settings-select', select);
          const failed = event => setFailedSections(previous => previous.includes(event.detail) ? previous : [...previous, event.detail]);
          settingsHost.addEventListener('dsh-settings-error', failed);
          return () => {
            settingsHost.removeEventListener('dsh-settings-select', select);
            settingsHost.removeEventListener('dsh-settings-error', failed);
          };
        }, []);
        React.useEffect(() => {
          if (settingsHost) settingsHost.dispatchEvent(new window.parent.CustomEvent('dsh-settings-sections', { bubbles: true, detail: rows.map(row => ({ id: row.id, label: row.label })) }));
        }, [rows]);
        const close = () => settingsHost?.dispatchEvent(new window.parent.CustomEvent('dsh-settings-close', { bubbles: true }));
        return React.createElement(React.Fragment, null,
          React.createElement(SettingsRoot, props),
          settingsMount && ReactDOM.createPortal(visited.filter(id => rows.some(row => row.id === id)).map(id => React.createElement('div', { key: id, hidden: activeId !== id },
            failedSections.includes(id)
              ? React.createElement('div', { className: 'tp-settings-error', role: 'alert' }, '此扩展设置暂时无法加载，请在“Agent 插件”中检查扩展版本，或重新连接后重试。')
              : props.renderSlot('settings.section', { close }, { only: id }))), settingsMount));
      };
    },
    pluginOverlay() {
      return pluginsHost?.closest('[data-view]')?.style.display === '' ? overlay : null;
    },
    bindPluginPanel(layout) {
      if (!pluginsHost) return () => {};
      const select = () => {
        if (!layout.hasMainPanel('plugins')) return;
        if (layout.panelInfo.getSnapshot().activePanelId !== 'plugins') layout.selectPanel('plugins');
        pluginsHost.dispatchEvent(new window.parent.Event('dsh-plugins-opened'));
      };
      const deselect = () => {
        document.dispatchEvent(new Event('dsh-plugins-deselect'));
        if (layout.panelInfo.getSnapshot().activePanelId === 'plugins') layout.selectPanel(null);
      };
      pluginsHost.addEventListener('dsh-plugins-select', select);
      pluginsHost.addEventListener('dsh-plugins-deselect', deselect);
      // Let the native slot registration finish before selecting it.
      const ready = setTimeout(() => pluginsHost.dispatchEvent(new window.parent.Event('dsh-plugins-ready')), 0);
      const dispose = () => {
        clearTimeout(ready);
        pluginsHost.removeEventListener('dsh-plugins-select', select);
        pluginsHost.removeEventListener('dsh-plugins-deselect', deselect);
      };
      disposers.push(dispose);
      return dispose;
    },
    wrapLayout(AppFrame, React, ReactDOM) {
      return function EmbeddedLayout(props) {
        const [sidebarWidth, setSidebarWidth] = React.useState(() => host?.getBoundingClientRect().width || 280);
        React.useLayoutEffect(() => {
          if (!host) return;
          const observer = new window.parent.ResizeObserver(() => {
            const width = host.getBoundingClientRect().width;
            if (width > 0) setSidebarWidth(width);
          });
          observer.observe(host);
          return () => observer.disconnect();
        }, []);
        const renderSlot = React.useCallback((name, owner, options) => {
          if (name === 'main' && options?.entryKey === 'plugins' && pluginsMount) {
            return ReactDOM.createPortal(props.renderSlot(name, owner, options), pluginsMount);
          }
          if (name !== 'sidebar' || !mount) return props.renderSlot(name, owner, options);
          return ReactDOM.createPortal(props.renderSlot(name, { ...owner, collapsed: false, width: sidebarWidth }, options), mount);
        }, [props.renderSlot, sidebarWidth]);
        React.useEffect(() => {
          if (host) host.dispatchEvent(new window.parent.CustomEvent('dsh-sidebar-ready', { bubbles: true }));
          return () => { if (host) host.dispatchEvent(new window.parent.CustomEvent('dsh-sidebar-disconnected', { bubbles: true })); };
        }, []);
        return React.createElement(AppFrame, { ...props, renderSlot });
      };
    },
    portal(createPortal, children, container, key) {
      return createPortal(children, container === document.body && activeOverlay ? activeOverlay : container, key);
    }
  };

  window.addEventListener('pagehide', () => {
    for (const dispose of disposers) dispose();
    overlayHost?.remove();
    if (pluginsShadow) {
      pluginsShadow.replaceChildren();
      pluginsHost.dispatchEvent(new window.parent.Event('dsh-plugins-disconnected'));
    }
    if (host) {
      host.dispatchEvent(new window.parent.CustomEvent('dsh-sidebar-disconnected', { bubbles: true }));
      shadow.replaceChildren();
      if (settingsShadow) {
        settingsShadow.replaceChildren();
        settingsHost.dispatchEvent(new window.parent.CustomEvent('dsh-settings-sections', { bubbles: true, detail: [] }));
      }
    }
  }, { once: true });
})();
