import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AlertSort } from './alerts/api';
import {
  FilterParseError,
  formatFilter,
  parseFilter,
  serializeMatcher,
  upsertMatcher,
} from './alerts/filter';
import type { LabelMatcher } from './alerts/filter';
import type { AlertStreamEvent } from './alerts/stream';
import type { AlertSummary } from './alerts/types';
import type { AlertGroupSummary } from './alerts/api';
import { OIDC_LOGIN_URL, canAdminister, canOperate } from './auth/session';
import { apiUrl } from './config/apiBase';
import type { AuthMode } from './config/runtimeConfig';
import { getHostSignIn } from './config/hostSession';
import type { NavigateTo } from './auth/session';
import { AlertDetailDrawer } from './components/AlertDetailDrawer';
import { AlertTable } from './components/AlertTable';
import { AlertGroupTable } from './components/AlertGroupTable';
import { SilenceDialog } from './components/SilenceDialog';
import {
  previewGroupSilence,
  removeAlertSilence,
  silenceAlert,
  silenceGroup,
} from './alerts/silence';
import type { SilencePreview, SilenceResponse } from './alerts/silence';
import { ViewMenu } from './components/ViewMenu';
import { useViewGroups } from './hooks/useViewGroups';
import { ViewBanner } from './components/ViewBanner';
import { resolveViewRequest, toggledOverride, viewKeyOf } from './alerts/view';
import type { ViewMode } from './alerts/view';
import { resolveColumns } from './alerts/columns';
import { FilterBar } from './components/FilterBar';
import { SeverityStrip } from './components/SeverityStrip';
import { StatusFooter } from './components/StatusFooter';
import { AccessPanel } from './components/AccessPanel';
import { SignInForm } from './components/SignInForm';
import { TopBar } from './components/TopBar';
import type { ConnectionState } from './components/TopBar';
import { OpenModeBanner } from './components/OpenModeBanner';
import { PulseMark } from './components/icons';
import { useAlertDetail } from './hooks/useAlertDetail';
import { useAlertNotifications } from './hooks/useAlertNotifications';
import { useAlertRoute } from './hooks/useAlertRoute';
import { useAlerts } from './hooks/useAlerts';
import { usePreferences } from './hooks/usePreferences';
import { useResolvedDensity } from './hooks/useResolvedDensity';
import { closedFilter, suppressedFilter } from './preferences/store';
import type { ClosedVisibility, SilencedVisibility } from './preferences/store';
import { applyTheme } from './preferences/theme';
import type { Theme } from './preferences/theme';
import { useAlertGroups } from './hooks/useAlertGroups';
import { useGroupChildren } from './hooks/useGroupChildren';
import { useAlertSelection } from './hooks/useAlertSelection';
import { useAlertStream } from './hooks/useAlertStream';
import { BulkActionBar } from './components/BulkActionBar';
import { bulkAcknowledge, bulkAssign, bulkClose, bulkNote } from './alerts/bulk';
import { useColumnWidths } from './hooks/useColumnWidths';
import { useRuntimeConfig } from './hooks/useRuntimeConfig';
import { useSession } from './hooks/useSession';

const DEFAULT_PRODUCT_NAME = 'Promview';

/**
 * Modes that sign in with a username and password posted to
 * `/api/v1/auth/login`. Where the password is checked differs — local against
 * its own accounts, ldap against a directory — but the console's side of both
 * is the same form, so the gate asks what a mode needs rather than naming the
 * one mode it happened to be written for.
 */
const CREDENTIAL_AUTH_MODES: readonly AuthMode[] = ['local', 'ldap'];

const NO_ALERTS: readonly AlertSummary[] = [];

export interface AppProps {
  /**
   * Full-page navigation seam for the OIDC login/logout round-trips. Defaults
   * to `window.location.assign`; tests and the desktop client inject their own.
   */
  navigate?: NavigateTo;
}

/**
 * Console shell for the Alerts route. Boots by fetching the runtime
 * configuration, then asks `GET /api/v1/me` who it is — in every mode, since
 * open mode answers with the anonymous principal rather than refusing. Where
 * the deployment requires a sign-in, that answer gates: no alert fetch or
 * stream starts until it is a session, a 401 shows the sign-in gate for the
 * deployment's mode and a 403 an access-denied panel. A 401 from any alert
 * request after boot (session expired) drops back to that same sign-in gate
 * and stops alert/SSE activity. Once unlocked, it pages in firing alerts from
 * `GET /api/v1/alerts`, keeping the alerts loading and error states inside
 * the console area so the configured shell stays put. After the first ready
 * snapshot it opens the live event stream; stream events coalesce into quiet
 * first-page refreshes, and the top bar mirrors the live connection.
 *
 * Row selection is deep-linkable via `/alerts/{id}`: the selected alert loads
 * in a detail drawer, and stream events targeting it quietly refresh both the
 * list and the open detail.
 */
export default function App({ navigate }: AppProps = {}) {
  const { state: configState, retry: retryConfig } = useRuntimeConfig();
  // The gate follows what the deployment says it needs, not which mode it
  // happens to run: every mode but open issues sessions, and the next one the
  // server grows should gate here without this line being touched again.
  const requiresSignIn =
    configState.status === 'ready' ? configState.config.requiresSignIn : undefined;
  const {
    state: sessionState,
    gated: sessionGated,
    retry: retrySession,
    signOut,
    signOutState,
    expire: expireSession,
  } = useSession(requiresSignIn, { navigate });
  // Alert fetches and the live stream stay paused until the deployment's auth
  // requirements are satisfied: config loaded, and — where a sign-in is
  // required — a verified session. Gating the detail drawer on the same flag
  // keeps deep links from firing unauthenticated requests. A 401 from any
  // alert request after boot means the session expired: expire() drops the
  // console back to the sign-in gate, which pauses fetches and closes the
  // stream again.
  const consoleUnlocked = configState.status === 'ready' && !sessionGated;
  // Whatever the server says the principal is, anonymous or not. Every
  // permission question below asks this rather than testing for anonymity,
  // because an open-mode deployment can elevate its anonymous principal and the
  // server honours the roles it gave it.
  const readySession = sessionState.status === 'ready' ? sessionState.session : undefined;
  // Sign-out is the one thing anonymity still decides: that principal was never
  // signed into, so the control could only ever revoke a session that was never
  // issued.
  const revocableSession = readySession !== undefined && !readySession.anonymous;

  // Under a host shell, sign-in goes through the host to the system browser
  // instead of navigating the webview to the identity provider. Pending means
  // the browser is open and the host is waiting for the operator to finish.
  const hostSignIn = getHostSignIn();
  const [hostSignInPending, setHostSignInPending] = useState(false);
  const [hostSignInError, setHostSignInError] = useState<string | null>(null);
  const startHostSignIn = useCallback(() => {
    if (hostSignIn === undefined) {
      return;
    }
    setHostSignInPending(true);
    setHostSignInError(null);
    hostSignIn()
      .then(() => {
        setHostSignInPending(false);
        // The host also announces the change; retrying here as well costs one
        // request and covers a shell too old to announce.
        retrySession();
      })
      .catch((error: unknown) => {
        setHostSignInPending(false);
        setHostSignInError(error instanceof Error ? error.message : String(error));
      });
  }, [hostSignIn, retrySession]);
  // Whether the gate is offering the host's sign-in button right now: an OIDC
  // deployment with no session, under a host shell. Credential modes sign in
  // through their own form and open mode has nothing to sign into.
  const hostSignInOffered =
    hostSignIn !== undefined &&
    configState.status === 'ready' &&
    configState.config.authMode === 'oidc' &&
    requiresSignIn === true &&
    sessionState.status === 'unauthenticated';
  // Ctrl+L starts the host sign-in from whichever window has focus. It is
  // window-local, not a global shortcut, and registered only under a host: in a
  // browser Ctrl+L belongs to the address bar and must keep doing that.
  useEffect(() => {
    if (hostSignIn === undefined) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
        return;
      }
      // `code` keeps the shortcut on the same physical key under layouts
      // whose L key does not type a Latin "l".
      if (event.key.toLowerCase() !== 'l' && event.code !== 'KeyL') {
        return;
      }
      if (event.repeat || !hostSignInOffered || hostSignInPending) {
        return;
      }
      event.preventDefault();
      startHostSignIn();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [hostSignIn, hostSignInOffered, hostSignInPending, startHostSignIn]);
  // Server-side filter/sort state. The filter input holds a draft; only a
  // draft that parses into label matchers is applied, and applying restarts
  // the alert query from the first page with repeated `match` params.
  const [filterDraft, setFilterDraft] = useState('');
  const [appliedMatchers, setAppliedMatchers] = useState<readonly LabelMatcher[]>([]);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [sort, setSort] = useState<AlertSort | null>(null);

  const applyFilter = useCallback((raw: string) => {
    try {
      setAppliedMatchers(parseFilter(raw));
      setFilterError(null);
    } catch (error) {
      // The invalid draft stays in the input; the previous filter remains
      // applied and no request goes out with broken syntax.
      setFilterError(
        error instanceof FilterParseError ? error.message : 'Invalid filter expression',
      );
    }
  }, []);

  const changeFilter = useCallback((value: string) => {
    setFilterDraft(value);
    // Editing the draft retires the last apply attempt's error.
    setFilterError(null);
  }, []);

  // What the silence dialog is confirming, or null when it is closed. The
  // resolved subject, matchers and submit function live here so the dialog
  // itself needs no knowledge of alerts or groups.
  const [silenceTarget, setSilenceTarget] = useState<{
    subject: string;
    matchers: Record<string, string>;
    memberCount?: number;
    resolve?: () => Promise<SilencePreview>;
    scopeUnconfirmed?: boolean;
    submit: (
      durationSeconds: number,
      comment: string,
      expectedMatchers: Record<string, string> | undefined,
    ) => Promise<SilenceResponse>;
  } | null>(null);
  const closeSilence = useCallback(() => setSilenceTarget(null), []);

  // The dialog shows the exact labels before confirming, so both entry points
  // resolve them here rather than describing the target in prose.
  const openAlertSilence = useCallback((alert: { id: string; labels: Record<string, string> }) => {
    setSilenceTarget({
      subject: alert.labels.alertname ?? `alert ${alert.id}`,
      matchers: alert.labels,
      memberCount: 1,
      // No resolve step: one alert's labels are already the exact match.
      submit: (durationSeconds, comment) => silenceAlert(alert.id, { durationSeconds, comment }),
    });
  }, []);

  const openGroupSilence = useCallback(
    (group: AlertGroupSummary, groupBy: readonly string[], previewSupported: boolean) => {
      // `source` names a promview source rather than an alert label, so the
      // server drops it from the matchers; showing it here would promise a
      // constraint the silence does not carry.
      const matchers: Record<string, string> = {};
      for (const [name, value] of Object.entries(group.key)) {
        if (name !== 'source') {
          matchers[name] = value;
        }
      }
      setSilenceTarget({
        subject: Object.values(group.key).join(' · '),
        matchers,
        memberCount: group.total,
        // The key is the coarsest thing the silence could match on, not what it
        // will: the server widens it back out to every label the firing members
        // agree on. Only the server can know that, so the dialog asks before it
        // shows the operator anything to confirm.
        // Only where the server can answer. An older one has no such endpoint and
        // rejects the whole request rather than ignoring a field it does not
        // know, so asking would break silencing outright instead of degrading.
        resolve: previewSupported ? () => previewGroupSilence(groupBy, group.key) : undefined,
        scopeUnconfirmed: !previewSupported,
        submit: (durationSeconds, comment, expectedMatchers) =>
          silenceGroup(groupBy, group.key, { durationSeconds, comment }, expectedMatchers),
      });
    },
    [],
  );

  const clearFilter = useCallback(() => {
    setFilterDraft('');
    setAppliedMatchers([]);
    setFilterError(null);
  }, []);

  // Include/exclude buttons in the detail drawer upsert one matcher and
  // apply immediately; the canonical expression is reflected into the input.
  const applyLabelMatcher = (matcher: LabelMatcher) => {
    const next = upsertMatcher(appliedMatchers, matcher);
    setAppliedMatchers(next);
    setFilterDraft(formatFilter(next));
    setFilterError(null);
  };

  // Layout preferences follow the operator; they are only fetched once the
  // console is unlocked, since an unauthenticated request would just 401.
  const {
    preferences,
    update: updatePreferences,
    saving: savingPreferences,
  } = usePreferences(
    consoleUnlocked,
    // Server-backed wherever there is a signed-in operator to key a layout
    // against, which is every mode that asks for a sign-in — not OIDC alone.
    requiresSignIn === true,
  );

  // The moment's choice from the banner. Never saved: the saved switch lives
  // in the view menu, and flipping it here is for as long as the operator wants
  // to look at everything, not a change of what their console is.
  const [viewOverride, setViewOverride] = useState<ViewMode | null>(null);
  // The server applies the saved view preference itself, so a request made
  // while the save that changed it is still in flight would read the old one.
  // The view the query is built from therefore only follows the preference once
  // nothing is being saved.
  const [settledView, setSettledView] = useState(preferences.view);
  if (!savingPreferences && settledView !== preferences.view) {
    setSettledView(preferences.view);
  }
  // Joining or leaving a view group changes what the server derives the view
  // from, with nothing in the request changing. Counting those changes makes
  // them a different request, which refetches the list and reopens the stream
  // from the new snapshot.
  const [viewRevision, setViewRevision] = useState(0);
  const viewRequest = useMemo(
    () => resolveViewRequest(settledView, viewOverride, viewRevision),
    [settledView, viewOverride, viewRevision],
  );
  const viewGroups = useViewGroups(
    consoleUnlocked && revocableSession,
    useCallback(() => setViewRevision((value) => value + 1), []),
  );

  const alertsQuery = useMemo(
    () => ({
      match: appliedMatchers.map(serializeMatcher),
      sort: sort?.field,
      order: sort?.order,
      // Applied server-side rather than by filtering the loaded rows: the
      // counts, the severity strip and the group aggregates all have to agree
      // with what is on screen, and only the server can make them.
      suppressed: suppressedFilter(preferences.silencedVisibility),
      closed: closedFilter(preferences.closedVisibility),
      // Read through the view like everything else on screen, so the counts,
      // the groups and the list cannot disagree about what is in it.
      view: viewRequest,
    }),
    [
      appliedMatchers,
      sort,
      preferences.silencedVisibility,
      preferences.closedVisibility,
      viewRequest,
    ],
  );

  const {
    state: alertsState,
    retry: retryAlerts,
    loadMore,
    scheduleLiveRefresh,
  } = useAlerts(consoleUnlocked, alertsQuery, { onUnauthorized: expireSession });

  const columns = resolveColumns(preferences.columns.map((column) => column.id));
  // Resized widths live in the browser and follow the column, not the view:
  // the flat and grouped tables share them by column id.
  const { widths: columnWidths, setColumnWidth, resetColumnWidth } = useColumnWidths();
  // `auto` resolves against the area the console has, so the same stored
  // preference lands differently on a laptop and a wall display.
  const density = useResolvedDensity(preferences.density);
  const grouped = preferences.grouping.enabled;

  // The palette is a document-level attribute rather than a prop: the tokens it
  // sets are read by the whole stylesheet, including the body background and
  // the browser's own chrome, which sit outside the app root.
  const theme = preferences.theme;
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  useEffect(() => {
    // Under `system` the stylesheet follows the OS on its own; the only thing
    // left to refresh when the OS flips is the browser chrome colour.
    if (theme !== 'system' || typeof window === 'undefined' || !window.matchMedia) {
      return;
    }
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => applyTheme('system');
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [theme]);
  const handleThemeChange = useCallback(
    (next: Theme) => updatePreferences({ ...preferences, theme: next }),
    [preferences, updatePreferences],
  );

  // The grouped and flat views are the same query in two shapes; only one is
  // enabled at a time so the console never pays for both.
  const groupsQuery = useMemo(
    () => ({ ...alertsQuery, groupBy: preferences.grouping.keys }),
    [alertsQuery, preferences.grouping.keys],
  );
  const {
    state: groupsState,
    loadMore: loadMoreGroups,
    refresh: refreshGroups,
  } = useAlertGroups(consoleUnlocked && grouped, groupsQuery, { onUnauthorized: expireSession });
  const {
    children: groupChildren,
    expand: expandGroup,
    collapse: collapseGroup,
    loadMore: loadMoreChildren,
    refresh: refreshGroupChildren,
  } = useGroupChildren(alertsQuery, {
    groupBy: preferences.grouping.keys,
    onUnauthorized: expireSession,
  });

  const { selectedAlertId, openAlert, closeAlert } = useAlertRoute();
  const effectiveSelectedAlertId = consoleUnlocked ? selectedAlertId : null;
  const {
    state: detailState,
    retry: retryDetail,
    refreshIfSelected: refreshDetailIfSelected,
    acknowledge: acknowledgeDetail,
    assign: assignDetail,
    close: closeDetail,
    addNote: addDetailNote,
  } = useAlertDetail(effectiveSelectedAlertId, { onUnauthorized: expireSession });
  // Browser notifications for new critical alerts while the tab is hidden;
  // a click focuses the window and deep-links to the alert.
  const {
    optInState: notificationOptInState,
    toggleOptIn: toggleNotificationOptIn,
    handleEvent: handleNotificationEvent,
  } = useAlertNotifications({
    navigateToAlert: openAlert,
    enabled: preferences.notifications.enabled,
    matchers: preferences.notifications.matchers,
    followView: preferences.notifications.followView,
    onEnabledChange: (enabled) =>
      updatePreferences({
        ...preferences,
        notifications: { ...preferences.notifications, enabled },
      }),
  });
  // Every stream event — including redacted removals — refreshes the list;
  // when it targets the open alert, the detail drawer quietly refreshes
  // alongside it. The same event also feeds the notification check (opted
  // in + hidden tab + new critical alert; removals never qualify).
  const handleAlertEvent = useCallback(
    (event: AlertStreamEvent) => {
      scheduleLiveRefresh();
      if (grouped) {
        // Group counts are computed server-side, so a change inside a group is
        // invisible until the groups are re-read. Both re-reads are quiet: the
        // refreshed rows swap in place and expanded groups stay open with
        // their members refreshed, rather than collapsing to a loading panel.
        refreshGroups();
        refreshGroupChildren();
      }
      refreshDetailIfSelected(event.alertId);
      handleNotificationEvent(event);
    },
    [
      scheduleLiveRefresh,
      grouped,
      refreshGroups,
      refreshGroupChildren,
      refreshDetailIfSelected,
      handleNotificationEvent,
    ],
  );
  // The server deleted the events this console was going to resume through, so
  // nothing can replay what was missed. A debounced live refresh is not enough:
  // it merges into what is already held, and what is already held is exactly
  // what is no longer trustworthy. Retrying reloads the snapshot from scratch
  // and resets pagination with it, which is the only honest recovery.
  const handleStreamGap = useCallback(() => {
    retryAlerts();
    if (grouped) {
      refreshGroups();
      refreshGroupChildren();
    }
  }, [retryAlerts, grouped, refreshGroups, refreshGroupChildren]);
  // A stream resumes from a snapshot's cursor, and must be opened under the
  // view that snapshot was read through. While a new snapshot is on its way after
  // a change of view, the cursor held is for the old one: withholding it closes
  // the stream, and it reopens against the new snapshot's cursor.
  const snapshotMatchesView =
    alertsState.status === 'ready' && alertsState.data.viewKey === viewKeyOf(viewRequest);
  const streamStatus = useAlertStream({
    cursor:
      consoleUnlocked && alertsState.status === 'ready' && snapshotMatchesView
        ? alertsState.data.streamCursor
        : null,
    // A user who asked notifications not to follow the view still has to be told
    // about alerts the list is narrowed away from, and only a stream that is not
    // narrowed carries them. The list reads its own snapshot, so extra events
    // only cost it a refresh.
    view:
      !preferences.notifications.followView && preferences.notifications.enabled
        ? 'all'
        : (viewRequest.override ?? undefined),
    onAlertEvent: handleAlertEvent,
    onStreamGap: handleStreamGap,
  });

  const loadedAlerts = alertsState.status === 'ready' ? alertsState.data.alerts : NO_ALERTS;
  // The flat list and the grouped view read the same query, so a one-member
  // group's only alert is usually already loaded here; the group table fills
  // that row's columns from it instead of showing a one-sample aggregate.
  const alertsById = useMemo(() => {
    const byId = new Map<string, AlertSummary>();
    for (const alert of loadedAlerts) {
      byId.set(alert.id, alert);
    }
    return byId;
  }, [loadedAlerts]);
  const loadedAlertById = useCallback((id: string) => alertsById.get(id), [alertsById]);
  // Selection is offered on the flat list only. Whether ticking a collapsed
  // group means its members or the group itself is a real question, and
  // answering it badly is worse than not offering it there yet.
  // What the operator can actually see and tick right now. In the grouped view
  // that is the members of expanded groups, which are not always in the flat
  // page: pruning against the flat list alone would silently drop a selection
  // made inside a group whose members sit past the first page.
  const selectableAlerts = useMemo(() => {
    if (!grouped) {
      return loadedAlerts;
    }
    const members: AlertSummary[] = [];
    for (const loaded of Object.values(groupChildren)) {
      members.push(...loaded.alerts);
    }
    return members;
  }, [grouped, loadedAlerts, groupChildren]);
  const { selection, selectedIds, clear: clearSelection } = useAlertSelection(selectableAlerts);
  // A bulk action changes rows the list is showing, so the page is re-read the
  // way a stream event re-reads it.
  const afterBulk = useCallback(
    <T,>(outcome: T): T => {
      scheduleLiveRefresh();
      return outcome;
    },
    [scheduleLiveRefresh],
  );
  // Label keys seen in the loaded alerts, offered when adding a label column so
  // an operator does not have to remember exact spellings.
  const labelSuggestions = useMemo(() => {
    const names = new Set<string>();
    for (const alert of loadedAlerts) {
      for (const name of Object.keys(alert.labels)) {
        names.add(name);
      }
    }
    return [...names].sort();
  }, [loadedAlerts]);

  const config = configState.status === 'ready' ? configState.config : undefined;

  // Group rows carry no per-alert permission of their own, unlike the detail
  // drawer, which reads actions.canSilence from the server. This is the group
  // equivalent: the deployment can write silences, and this session may.
  // Binding administration is its own view rather than a drawer: it is a table
  // with a form, and it has nothing to do with the alert the drawer would be
  // covering. Held in state rather than the URL, so it is not deep-linkable —
  // the one thing here that is a convenience rather than a decision.
  const [showAccess, setShowAccess] = useState(false);
  const administrator = canAdminister(readySession);
  const silenceAvailable = config?.silenceEnabled === true && canOperate(readySession);
  // Lifting a silence is offered only where all three hold: the deployment can
  // write to an Alertmanager, the server is new enough to have the endpoint,
  // and the server says this operator may act on this alert. The last is the
  // same per-alert permission the silence button reads — creating and lifting
  // a silence are one right — and the server answers it for the open-mode
  // principal the same way it answers it for anyone else.
  const removeSilenceReady =
    config?.silenceEnabled === true &&
    config?.silenceRemoveSupported === true &&
    detailState.status === 'ready' &&
    detailState.detail.alert.actions.canSilence;
  const removableAlertId =
    removeSilenceReady && detailState.status === 'ready' ? detailState.detail.alert.id : null;
  const removeSilence = useMemo(() => {
    if (removableAlertId === null) {
      return undefined;
    }
    return async (silenceId: string) => {
      await removeAlertSilence(removableAlertId, silenceId);
      // The alert is no longer hidden, so both views of it are now stale: the
      // drawer still names the silence and the list still dims the row. The
      // server releases the suppression within seconds and streams an update
      // of its own, but re-reading here means the operator sees the result of
      // their own click rather than waiting on a background pass.
      refreshDetailIfSelected(removableAlertId);
      scheduleLiveRefresh();
    };
  }, [removableAlertId, refreshDetailIfSelected, scheduleLiveRefresh]);

  const filterActive = appliedMatchers.length > 0;
  const appliedFilterText = formatFilter(appliedMatchers);

  // The indicator follows the live path end to end: shell sync, session
  // verification, hard request failures, then the stream itself. The session
  // is on that path only where it gates: elsewhere the identity request is
  // informational, and reporting Offline because it failed would be a lie
  // about the alert path, which is working.
  const sessionOnLivePath = requiresSignIn === true;
  let connection: ConnectionState;
  if (
    configState.status === 'loading' ||
    (sessionOnLivePath && sessionState.status === 'loading') ||
    alertsState.status === 'loading'
  ) {
    connection = 'loading';
  } else if (
    configState.status === 'error' ||
    (sessionOnLivePath && sessionState.status === 'error') ||
    alertsState.status === 'error'
  ) {
    connection = 'error';
  } else if (streamStatus === 'connected') {
    connection = 'ready';
  } else if (streamStatus === 'reconnecting') {
    connection = 'reconnecting';
  } else {
    connection = 'loading';
  }

  return (
    <div className="app-shell" data-density={density}>
      <a className="skip-link" href="#main">
        Skip to alerts
      </a>
      <TopBar
        productName={config?.productName ?? DEFAULT_PRODUCT_NAME}
        connection={connection}
        authMode={config?.authMode}
        session={readySession}
        onSignOut={revocableSession ? signOut : undefined}
        signOutPending={signOutState === 'pending'}
        notificationOptIn={{
          state: notificationOptInState,
          onToggle: toggleNotificationOptIn,
        }}
        onOpenAccess={administrator ? () => setShowAccess(true) : undefined}
      />
      <main id="main" className="console">
        {/* Outside the boot/console branch below, because an elevated open mode
            is a property of the deployment rather than of whatever the console
            happens to be showing: it has to be on screen next to the alert list
            an operator is acting on, not only on the screen they passed
            through on the way there. */}
        {config !== undefined ? (
          <OpenModeBanner role={config.openModeRole} author={config.openModeAuthor} />
        ) : null}
        {administrator && showAccess ? (
          <AccessPanel onClose={() => setShowAccess(false)} />
        ) : configState.status === 'loading' ? (
          <section className="boot boot-loading" aria-label="Loading">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title">Connecting to the Promview API</h1>
            <p className="boot-copy" role="status">
              Fetching runtime configuration from /api/v1/config…
            </p>
          </section>
        ) : configState.status === 'error' ? (
          <section className="boot boot-error" role="alert" aria-label="Connection error">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title boot-error-title">Cannot reach the Promview API</h1>
            <p className="boot-copy">{configState.error.message}</p>
            <button type="button" className="button" onClick={retryConfig}>
              Retry connection
            </button>
          </section>
        ) : requiresSignIn === true && sessionState.status === 'unauthenticated' ? (
          <section className="boot" aria-label="Sign in required">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title">Sign in required</h1>
            <p className="boot-copy">Alerts and the live stream stay paused until you sign in.</p>
            {CREDENTIAL_AUTH_MODES.includes(configState.config.authMode) ? (
              <>
                <p className="boot-copy">
                  {configState.config.authMode === 'ldap'
                    ? 'This deployment checks your credentials against its directory. Sign in with your directory username and password.'
                    : 'This deployment keeps its own accounts. Sign in with the username and password an administrator gave you.'}
                </p>
                <SignInForm onSignedIn={retrySession} />
              </>
            ) : null}
            {configState.config.authMode !== 'oidc' ? null : (
              <>
                <p className="boot-copy">
                  This deployment uses OIDC sign-in, so your identity provider does the asking.
                </p>
                {hostSignIn !== undefined ? (
                  <>
                    <button
                      type="button"
                      className="button"
                      onClick={startHostSignIn}
                      disabled={hostSignInPending}
                      aria-keyshortcuts="Control+L"
                    >
                      {hostSignInPending ? (
                        'Waiting for the browser…'
                      ) : (
                        <>
                          Sign in with your identity provider <kbd aria-hidden="true">Ctrl+L</kbd>
                        </>
                      )}
                    </button>
                    {hostSignInPending ? (
                      <p className="boot-copy" role="status">
                        Finish signing in in the browser window that just opened.
                      </p>
                    ) : null}
                    {hostSignInError !== null ? (
                      <p className="boot-copy" role="alert">
                        Sign-in failed: {hostSignInError}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <a className="button" href={apiUrl(OIDC_LOGIN_URL)}>
                    Sign in with your identity provider
                  </a>
                )}
              </>
            )}
          </section>
        ) : requiresSignIn === true && sessionState.status === 'forbidden' ? (
          <section className="boot boot-error" role="alert" aria-label="Access denied">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title boot-error-title">This account has no read access</h1>
            <p className="boot-copy">
              You are signed in, but your account has no viewer, operator, or administrator role for
              this console. Ask an administrator to grant access, or sign out and switch accounts.
            </p>
            <button
              type="button"
              className="button"
              onClick={signOut}
              disabled={signOutState === 'pending'}
            >
              {signOutState === 'pending' ? 'Signing out…' : 'Sign out'}
            </button>
          </section>
        ) : requiresSignIn === true && sessionState.status === 'error' ? (
          <section className="boot boot-error" role="alert" aria-label="Session error">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title boot-error-title">Cannot verify your session</h1>
            <p className="boot-copy">{sessionState.error.message}</p>
            <button type="button" className="button" onClick={retrySession}>
              Retry session check
            </button>
          </section>
        ) : requiresSignIn === true && sessionState.status !== 'ready' ? (
          <section className="boot boot-loading" aria-label="Loading">
            <PulseMark className="boot-mark" />
            <h1 className="boot-title">Verifying your session</h1>
            <p className="boot-copy" role="status">
              Checking your session with /api/v1/me before loading alerts…
            </p>
          </section>
        ) : (
          <>
            <div className="console-head">
              <h1 className="console-title">Alerts</h1>
              <p className="console-meta">live view · all sources</p>
            </div>
            {signOutState === 'error' ? (
              <div className="notice" role="alert">
                Sign-out failed. Check the connection to the Promview API and try again.
              </div>
            ) : null}
            {alertsState.status === 'loading' ? (
              <section className="alerts-panel alerts-panel-loading" aria-label="Loading alerts">
                <PulseMark className="alerts-panel-mark" />
                <p className="alerts-panel-copy" role="status">
                  Loading firing alerts from /api/v1/alerts…
                </p>
              </section>
            ) : alertsState.status === 'error' ? (
              <section
                className="alerts-panel alerts-panel-error"
                role="alert"
                aria-label="Alerts error"
              >
                <h2 className="alerts-panel-title">Cannot load alerts</h2>
                <p className="alerts-panel-copy">{alertsState.error.message}</p>
                <button type="button" className="button" onClick={retryAlerts}>
                  Retry alerts request
                </button>
              </section>
            ) : (
              <>
                <div className="console-controls">
                  <FilterBar
                    value={filterDraft}
                    shown={loadedAlerts.length}
                    total={alertsState.data.total}
                    error={filterError}
                    onChange={changeFilter}
                    onApply={applyFilter}
                  />
                  <SilenceFilter
                    value={preferences.silencedVisibility}
                    onChange={(next) =>
                      updatePreferences({ ...preferences, silencedVisibility: next })
                    }
                  />
                  <ClosedFilter
                    value={preferences.closedVisibility}
                    onChange={(next) =>
                      updatePreferences({ ...preferences, closedVisibility: next })
                    }
                  />
                  <ViewMenu
                    preferences={preferences}
                    onChange={updatePreferences}
                    labelSuggestions={labelSuggestions}
                    resolvedDensity={density}
                    viewActive={alertsState.data.view?.active === true}
                    viewGroups={viewGroups}
                  />
                </div>
                <ViewBanner
                  summary={alertsState.data.view}
                  mode={alertsState.data.view?.showingAll === true ? 'all' : 'mine'}
                  onToggle={() =>
                    setViewOverride(
                      toggledOverride(
                        preferences.view,
                        alertsState.data.view?.showingAll === true ? 'all' : 'mine',
                      ),
                    )
                  }
                />
                <SeverityStrip
                  counts={alertsState.data.severityCounts}
                  total={alertsState.data.total}
                />
                {grouped && groupsState.status === 'ready' ? (
                  <>
                    <BulkActionBar
                      count={selectedIds.length}
                      canOperate={canOperate(readySession)}
                      onAcknowledge={() => bulkAcknowledge(selectedIds, true).then(afterBulk)}
                      onClose={() => bulkClose(selectedIds, true).then(afterBulk)}
                      onAssign={(assignee) => bulkAssign(selectedIds, assignee).then(afterBulk)}
                      onNote={(body) => bulkNote(selectedIds, body).then(afterBulk)}
                      onClear={clearSelection}
                    />
                    <AlertGroupTable
                      groups={groupsState.data.groups}
                      selection={selection}
                      children={groupChildren}
                      columns={columns}
                      columnWidths={columnWidths}
                      onColumnResize={setColumnWidth}
                      onColumnResizeReset={resetColumnWidth}
                      filterActive={filterActive}
                      filterQuery={appliedFilterText}
                      selectedId={effectiveSelectedAlertId}
                      sort={sort}
                      onSortChange={setSort}
                      memberFor={loadedAlertById}
                      onClearFilter={clearFilter}
                      onExpand={expandGroup}
                      onCollapse={collapseGroup}
                      onLoadMoreChildren={loadMoreChildren}
                      onSelect={(alert) => openAlert(alert.id)}
                      onOpenAlert={openAlert}
                      onSilenceGroup={
                        // Both halves matter: the deployment has to be able to
                        // write a silence at all, and this principal has to be
                        // allowed to — which an elevated open mode's anonymous
                        // principal is, so this asks its roles rather than
                        // whether anybody signed in.
                        silenceAvailable
                          ? (group) =>
                              openGroupSilence(
                                group,
                                preferences.grouping.keys,
                                config?.silencePreviewSupported === true,
                              )
                          : undefined
                      }
                      pagination={{
                        loaded: groupsState.data.groups.length,
                        total: groupsState.data.totalGroups,
                        hasMore: groupsState.data.nextCursor !== '',
                        loadingMore: groupsState.loadingMore,
                        error: groupsState.moreError,
                        onLoadMore: loadMoreGroups,
                      }}
                    />
                  </>
                ) : grouped ? (
                  <p className="alerts-panel-copy">Loading groups…</p>
                ) : (
                  <>
                    <BulkActionBar
                      count={selectedIds.length}
                      canOperate={canOperate(readySession)}
                      onAcknowledge={() => bulkAcknowledge(selectedIds, true).then(afterBulk)}
                      onClose={() => bulkClose(selectedIds, true).then(afterBulk)}
                      onAssign={(assignee) => bulkAssign(selectedIds, assignee).then(afterBulk)}
                      onNote={(body) => bulkNote(selectedIds, body).then(afterBulk)}
                      onClear={clearSelection}
                    />
                    <AlertTable
                      alerts={loadedAlerts}
                      selection={selection}
                      columns={columns}
                      columnWidths={columnWidths}
                      onColumnResize={setColumnWidth}
                      onColumnResizeReset={resetColumnWidth}
                      filterActive={filterActive}
                      filterQuery={appliedFilterText}
                      selectedId={effectiveSelectedAlertId}
                      onSelect={(alert) => openAlert(alert.id)}
                      onClearFilter={clearFilter}
                      sort={sort}
                      onSortChange={setSort}
                      pagination={{
                        loaded: alertsState.data.alerts.length,
                        total: alertsState.data.total,
                        hasMore: alertsState.data.nextCursor !== '',
                        loadingMore: alertsState.loadingMore,
                        error: alertsState.moreError,
                        onLoadMore: loadMore,
                      }}
                    />
                  </>
                )}
              </>
            )}
          </>
        )}
      </main>
      {effectiveSelectedAlertId !== null ? (
        <AlertDetailDrawer
          key={effectiveSelectedAlertId}
          alertId={effectiveSelectedAlertId}
          state={detailState}
          onClose={closeAlert}
          onRetry={retryDetail}
          onAcknowledge={acknowledgeDetail}
          onAssign={assignDetail}
          onCloseAlert={closeDetail}
          onAddNote={addDetailNote}
          onFilterLabel={applyLabelMatcher}
          onSilence={
            detailState.status === 'ready'
              ? () =>
                  openAlertSilence({
                    id: detailState.detail.alert.id,
                    labels: detailState.detail.alert.labels,
                  })
              : undefined
          }
          onRemoveSilence={removeSilence}
        />
      ) : null}
      {silenceTarget !== null && config !== undefined ? (
        <SilenceDialog
          subject={silenceTarget.subject}
          matchers={silenceTarget.matchers}
          memberCount={silenceTarget.memberCount}
          resolve={silenceTarget.resolve}
          scopeUnconfirmed={silenceTarget.scopeUnconfirmed}
          defaultSeconds={config.silenceDefaultSeconds}
          maxSeconds={config.silenceMaxSeconds}
          onConfirm={silenceTarget.submit}
          onClose={closeSilence}
        />
      ) : null}
      <StatusFooter
        authMode={config?.authMode}
        stream={alertsState.status === 'ready' ? streamStatus : undefined}
        theme={theme}
        onThemeChange={handleThemeChange}
      />
    </div>
  );
}

/**
 * What the list does with alerts a silence or inhibition is holding back.
 *
 * A segmented control rather than a checkbox because there are three useful
 * answers, not two: keep them (the default, dimmed and chipped), get them out
 * of the way while working an incident, and review only what is currently
 * being held back. The middle one is the dangerous one, so it is never where
 * the console starts.
 */
/**
 * What the list does with alerts an operator has closed.
 *
 * A pair rather than a trio, unlike the silence filter beside it: the server
 * answers either with open alerts or with closed ones and has no way to return
 * both, so an "All" here would be a control that quietly showed half of what it
 * promised.
 *
 * It exists because closing an alert takes it out of the list, and without this
 * there is no route back to one. That makes it recovery, not a refinement.
 */
function ClosedFilter({
  value,
  onChange,
}: {
  value: ClosedVisibility;
  onChange: (next: ClosedVisibility) => void;
}) {
  const options: { id: ClosedVisibility; label: string; title: string }[] = [
    { id: 'open', label: 'Open', title: 'Alerts nobody has filed as handled' },
    { id: 'closed', label: 'Closed', title: 'Alerts an operator filed as handled' },
  ];
  return (
    <div className="silence-filter" role="group" aria-label="Closed alerts">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className={`silence-filter-option${value === option.id ? ' is-active' : ''}`}
          aria-pressed={value === option.id}
          title={option.title}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function SilenceFilter({
  value,
  onChange,
}: {
  value: SilencedVisibility;
  onChange: (next: SilencedVisibility) => void;
}) {
  const options: { id: SilencedVisibility; label: string; title: string }[] = [
    { id: 'show', label: 'All', title: 'Show silenced alerts alongside the rest' },
    {
      id: 'hide',
      label: 'Unsilenced',
      title: 'Hide alerts a silence or inhibition is holding back',
    },
    { id: 'only', label: 'Silenced', title: 'Show only alerts being held back right now' },
  ];
  return (
    <div className="silence-filter" role="group" aria-label="Silenced alerts">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className={`silence-filter-option${value === option.id ? ' is-active' : ''}`}
          aria-pressed={value === option.id}
          title={option.title}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
