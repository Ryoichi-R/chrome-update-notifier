import { runCheck } from './checker.mjs';
import {
    decideDisplay,
    notificationKey,
    STALE_OUTDATED_MS,
} from './display-state.mjs';
import {
    CHANNEL_SETTINGS,
    getLocalChromeVersion,
    normalizeChannel,
    resolvePlatform,
} from './environment.mjs';
import { compareVersions, parseVersion } from './version-compare.mjs';

export const ALARM_NAME = 'check';
export const CHECK_PERIOD_MINUTES = 360;
export const STARTUP_STALE_MS = 24 * 60 * 60 * 1000;
export const UPDATE_PAGE_URL = 'chrome://settings/help';
// A failed check (offline after sleep, a timeout) is retried by a one-shot
// alarm instead of keeping the gray badge until the next 6-hour check. The
// delay grows with consecutive failures and stays at the last value.
export const RETRY_ALARM_NAME = 'retry';
export const RETRY_DELAYS_MINUTES = Object.freeze([5, 15, 30, 60]);
const STORAGE_KEYS = [
    'lastAttempt',
    'lastSuccess',
    'notifiedKey',
    'autoOpenedKey',
];

// Connects the pure check and display logic to the Chrome APIs. Every trigger
// (startup, alarm, "check now") shares the in-flight check, and one check runs
// fetch -> store -> badge -> notification -> update page in order, so a late
// result can never overwrite a newer one.
export function createNotifier({
    chrome,
    fetchFn,
    nav,
    clock = () => new Date(),
    timeoutMs,
}) {
    let inFlight = null;
    let operationTail = Promise.resolve();

    // Restoration and checks both write the badge. Queue the entire operation,
    // including its storage read, so restoration cannot paint an old snapshot
    // after a newer check. A failure must not prevent later operations.
    function serialize(operation) {
        const result = operationTail.then(operation);
        operationTail = result.catch(() => {});
        return result;
    }

    async function applyDisplay(decision) {
        await chrome.action.setBadgeText({ text: decision.badge.text });
        if (decision.badge.color) {
            await chrome.action.setBadgeBackgroundColor({
                color: decision.badge.color,
            });
        }
        await chrome.action.setTitle({
            title: `更新チェッカー\n${decision.title}`,
        });
    }

    // Notification promises are unavailable on Chrome 106. Read lastError
    // inside the callback for each operation, including cleanup.
    function notificationCall(invoke) {
        return new Promise((resolve, reject) => {
            invoke((value) => {
                const error = chrome.runtime.lastError;
                if (error) reject(new Error(error.message));
                else resolve(value);
            });
        });
    }

    function activeNotificationId({ lastAttempt, lastSuccess, badge }) {
        if (
            lastSuccess?.status !== 'OUTDATED' ||
            lastSuccess.referenceUnavailable
        )
            return null;
        if (badge.text !== '!') {
            // Failure to read the local version cannot resolve a recent alert.
            // Keep it until a check establishes the version or it expires.
            const age = clock().getTime() - Date.parse(lastSuccess.at);
            const unknownLocal =
                lastAttempt.status === 'ERROR' &&
                !lastAttempt.local &&
                (!lastAttempt.platform ||
                    lastAttempt.platform === lastSuccess.platform);
            if (!unknownLocal || !(age >= 0 && age <= STALE_OUTDATED_MS))
                return null;
        }
        return notificationKey(lastSuccess.platform, lastSuccess.reference);
    }

    function clearNotification(id) {
        return notificationCall((done) => chrome.notifications.clear(id, done));
    }

    async function clearObsoleteNotifications(decision) {
        try {
            const keep = activeNotificationId(decision);
            const active = await notificationCall((done) =>
                chrome.notifications.getAll(done),
            );
            const obsolete = Object.keys(active).filter(
                (id) => id.startsWith('outdated:') && id !== keep,
            );
            await Promise.all(obsolete.map(clearNotification));
        } catch {
            console.warn('clearing obsolete notifications failed');
        }
    }

    async function notify(notification) {
        try {
            const options = {
                type: 'basic',
                iconUrl: 'icon.png',
                title: notification.title,
                message: notification.message,
                priority: 0,
            };
            const id = await notificationCall((done) =>
                chrome.notifications.create(notification.id, options, done),
            );
            if (!id) throw new Error('notification id missing');
        } catch (error) {
            // Not stored as notified, so the next check tries again.
            console.warn('notification failed', error);
            return false;
        }
        try {
            await chrome.storage.local.set({ notifiedKey: notification.key });
        } catch {
            console.warn('saving the notification key failed');
            return false;
        }
        return true;
    }

    // Opens the update page once per reference version. Loading the page
    // makes Chrome check for an update and download it if available. Update
    // availability is decided by Chrome; relaunch remains a user action.
    async function autoOpenUpdatePage(autoOpen) {
        try {
            await openUpdatePage({ background: true });
        } catch (error) {
            // Not stored as opened, so the next check tries again.
            console.warn('opening the update page failed', error);
            return false;
        }
        try {
            await chrome.storage.local.set({ autoOpenedKey: autoOpen.key });
        } catch {
            console.warn('saving the update page key failed');
            return false;
        }
        return true;
    }

    async function getPlatformInfo() {
        try {
            return await chrome.runtime.getPlatformInfo();
        } catch {
            return null;
        }
    }

    async function performCheck() {
        try {
            await ensureAlarm();
        } catch {
            console.warn('preparing the alarm before checking failed');
        }
        const { channelConfirmation } = await chrome.storage.local.get(
            'channelConfirmation',
        );
        const attempt = await runCheck({
            fetchFn,
            nav,
            platformInfo: await getPlatformInfo(),
            channelConfirmation,
            now: clock(),
            timeoutMs,
        });
        const stored = await chrome.storage.local.get(STORAGE_KEYS);
        const decision = decideDisplay({
            attempt,
            lastSuccess: stored.lastSuccess ?? null,
            notifiedKey: stored.notifiedKey ?? null,
            autoOpenedKey: stored.autoOpenedKey ?? null,
            now: clock(),
        });
        await chrome.storage.local.set({
            lastAttempt: decision.lastAttempt,
            lastSuccess: decision.lastSuccess,
        });
        await scheduleRetry(attempt.status === 'ERROR');
        await clearObsoleteNotifications(decision);
        await applyDisplay(decision);
        if (decision.notification) await notify(decision.notification);
        if (decision.autoOpen) await autoOpenUpdatePage(decision.autoOpen);
        return decision.lastAttempt;
    }

    // After a failure, sets a one-shot retry; after any other result, removes
    // a pending retry and resets the count. Best effort: the 6-hour alarm and
    // the startup check still recover if this fails.
    async function scheduleRetry(failed) {
        try {
            const { retryCount } = await chrome.storage.local.get('retryCount');
            const count = Number.isInteger(retryCount) ? retryCount : 0;
            if (failed) {
                const delayInMinutes =
                    RETRY_DELAYS_MINUTES[
                        Math.min(count, RETRY_DELAYS_MINUTES.length - 1)
                    ];
                await chrome.alarms.create(RETRY_ALARM_NAME, {
                    delayInMinutes,
                });
                await chrome.storage.local.set({ retryCount: count + 1 });
            } else if (
                count !== 0 ||
                (await chrome.alarms.get(RETRY_ALARM_NAME))
            ) {
                await chrome.alarms.clear(RETRY_ALARM_NAME);
                await chrome.storage.local.set({ retryCount: 0 });
            }
        } catch {
            console.warn('scheduling the retry failed');
        }
    }

    function enqueueCheck(operation) {
        const result = serialize(operation).finally(() => {
            // A later settings change may already have reserved the next check.
            if (inFlight === result) inFlight = null;
        });
        inFlight = result;
        return result;
    }

    function check() {
        return inFlight ?? enqueueCheck(performCheck);
    }

    // Shows the stored state again after the worker or the browser restarted.
    async function performRestore() {
        const stored = await chrome.storage.local.get(STORAGE_KEYS);
        if (!stored.lastAttempt) return;
        const decision = decideDisplay({
            attempt: stored.lastAttempt,
            lastSuccess: stored.lastSuccess ?? null,
            now: clock(),
        });
        await clearObsoleteNotifications(decision);
        await applyDisplay(decision);
    }

    function restoreDisplay() {
        return serialize(performRestore);
    }

    function setChannelConfirmation(confirmation) {
        if (!CHANNEL_SETTINGS.includes(confirmation)) {
            return Promise.reject(
                new TypeError('INVALID_CHANNEL_CONFIRMATION'),
            );
        }
        const pending = inFlight;
        return enqueueCheck(async () => {
            await chrome.storage.local.set({
                channelConfirmation: confirmation,
            });
            const previous = pending && (await pending.catch(() => null));
            if (previous?.channelConfirmation === confirmation) return previous;
            return performCheck();
        });
    }

    // Recreating an existing alarm would push its next run back, so an alarm
    // is created only when it is missing (alarms can be lost on restart).
    async function ensureAlarm() {
        const existing = await chrome.alarms.get(ALARM_NAME);
        if (existing) return false;
        await chrome.alarms.create(ALARM_NAME, {
            periodInMinutes: CHECK_PERIOD_MINUTES,
        });
        return true;
    }

    // Checks at once when the last success is missing or 24 hours old, when
    // the last attempt failed, when the channel setting differs from the one
    // of the last attempt, or when the local version differs from the stored
    // one (Chrome was updated and relaunched), so a stale badge is not
    // restored for hours.
    async function needsCheck() {
        const { lastAttempt, lastSuccess, channelConfirmation } =
            await chrome.storage.local.get([
                'lastAttempt',
                'lastSuccess',
                'channelConfirmation',
            ]);
        const at = Date.parse(
            lastAttempt?.status === 'NO_REFERENCE'
                ? lastAttempt.at
                : lastSuccess?.at,
        );
        const fresh =
            Number.isFinite(at) && clock().getTime() - at < STARTUP_STALE_MS;
        const sameChannel =
            lastAttempt?.channelConfirmation ===
            normalizeChannel(channelConfirmation);
        const failed = lastAttempt?.status === 'ERROR';
        if (!sameChannel || failed) return true;
        const channelExcluded =
            lastAttempt.reason === 'CHANNEL' ||
            lastAttempt.reason === 'CHANNEL_INVALID';
        if (!channelExcluded && !fresh) return true;
        const platform = resolvePlatform(await getPlatformInfo());
        if (platform.status !== 'OK')
            return !channelExcluded || lastAttempt.platform !== null;
        if (platform.platform !== lastAttempt.platform) return true;
        const local = await getLocalChromeVersion(nav);
        if (local.status !== 'OK')
            return !channelExcluded || lastAttempt.local !== null;
        return local.version !== lastAttempt.local;
    }

    // Decide inside the same queue as restoration and settings. A check queued
    // during preparation is still pending when the decision becomes available.
    function checkIfNeeded(prepare = needsCheck) {
        const pending = inFlight;
        return serialize(prepare).then(
            (needed) => inFlight ?? pending ?? (needed ? check() : null),
        );
    }

    async function prepareStartup() {
        try {
            await ensureAlarm();
        } catch {
            console.warn('preparing the startup alarm failed');
        }
        try {
            await performRestore();
        } catch {
            console.warn('restoring the startup display failed');
        }
        return needsCheck();
    }

    async function startup() {
        try {
            return await checkIfNeeded(prepareStartup);
        } catch {
            console.warn('checking at startup failed');
            return null;
        }
    }

    // The automatic open stays in the background: a page that takes the focus
    // can be replaced by a bookmark click before Chrome starts the download.
    function openUpdatePage({ background = false } = {}) {
        return chrome.tabs.create({
            url: UPDATE_PAGE_URL,
            active: !background,
        });
    }

    // True only when the running Chrome is known to be at or above the
    // reference; an unreadable version keeps the alert actionable.
    async function reachedReference(reference) {
        const parsedReference = parseVersion(reference);
        const local = await getLocalChromeVersion(nav);
        const parsedLocal =
            local.status === 'OK' && parseVersion(local.version);
        return Boolean(
            parsedReference &&
                parsedLocal &&
                compareVersions(parsedLocal, parsedReference) >= 0,
        );
    }

    // Decided from the stored result and the local version, without waiting
    // for a network check: a click that wakes the worker must not wait for
    // the startup fetch (up to its timeout) before the page opens.
    function handleNotificationClick(id) {
        return serialize(async () => {
            const { lastAttempt, lastSuccess, channelConfirmation } =
                await chrome.storage.local.get([
                    'lastAttempt',
                    'lastSuccess',
                    'channelConfirmation',
                ]);
            if (
                lastAttempt &&
                normalizeChannel(channelConfirmation) === 'stable'
            ) {
                const decision = decideDisplay({
                    attempt: lastAttempt,
                    lastSuccess,
                    now: clock(),
                });
                if (
                    id === activeNotificationId(decision) &&
                    !(await reachedReference(decision.lastSuccess.reference))
                )
                    await openUpdatePage();
            }
            await clearNotification(id);
        });
    }

    return {
        check,
        restoreDisplay,
        ensureAlarm,
        checkIfNeeded,
        startup,
        openUpdatePage,
        handleNotificationClick,
        setChannelConfirmation,
    };
}

// Registers the listeners synchronously, as a service worker requires, and
// runs the startup routine once per worker instance.
export function installNotifier(deps) {
    const { chrome } = deps;
    const notifier = createNotifier(deps);
    let started = null;
    const startOnce = () => {
        started ??= notifier
            .startup()
            .catch((error) => console.error('startup failed', error));
        return started;
    };

    chrome.runtime.onInstalled.addListener(startOnce);
    chrome.runtime.onStartup.addListener(startOnce);
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === ALARM_NAME || alarm.name === RETRY_ALARM_NAME)
            notifier
                .check()
                .catch((error) => console.error('check failed', error));
    });
    chrome.notifications.onClicked.addListener((notificationId) => {
        if (!notificationId.startsWith('outdated:')) return;
        // Startup has already queued its restoration and decision, so the
        // click runs after them but before any startup network check.
        startOnce();
        notifier
            .handleNotificationClick(notificationId)
            .catch(() => console.warn('handling notification click failed'));
    });
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (sender?.id !== chrome.runtime.id) return false;
        let operation;
        if (message?.type === 'CHECK_NOW') operation = notifier.check();
        else if (message?.type === 'SET_CHANNEL_CONFIRMATION')
            operation = notifier.setChannelConfirmation(message.confirmation);
        else return false;
        operation.then(
            (attempt) => sendResponse({ ok: true, attempt }),
            () => sendResponse({ ok: false }),
        );
        return true;
    });

    return { notifier, ready: startOnce() };
}
