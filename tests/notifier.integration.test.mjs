import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    ALARM_NAME,
    CHECK_PERIOD_MINUTES,
    createNotifier,
    installNotifier,
    RETRY_ALARM_NAME,
    RETRY_DELAYS_MINUTES,
} from '../extension/notifier.mjs';
import {
    chromeNavigator,
    createBrowserState,
    createFakeChrome,
    createFakeFetch,
    jsonResponse,
    releases,
} from './support/fake-chrome.mjs';

const measured = JSON.parse(
    readFileSync(
        new URL('./fixtures/stable-mac_arm64-20261008.json', import.meta.url),
        'utf8',
    ),
);
const start = new Date('2026-10-08T14:00:00.000Z');
const HOUR = 3600000;
// The expected tabs.create calls: the automatic open must not take the focus
// from the tab in use, while an open requested by the user is selected.
const UPDATE_PAGE_URL = 'chrome://settings/help';
const BACKGROUND = { url: UPDATE_PAGE_URL, active: false };
const FOREGROUND = { url: UPDATE_PAGE_URL, active: true };

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function setup({
    browser = createBrowserState(),
    local = '154.0.8037.98',
    respond = jsonResponse(measured),
    failNotifications = false,
    clockAt = start,
} = {}) {
    const chrome = createFakeChrome({ browser, failNotifications });
    const fetchFn = createFakeFetch(respond);
    const clock = { now: clockAt };
    const nav = { version: local };
    const navProxy = {
        get userAgentData() {
            return chromeNavigator(nav.version).userAgentData;
        },
    };
    const deps = {
        chrome,
        fetchFn,
        nav: navProxy,
        clock: () => clock.now,
        timeoutMs: 50,
    };
    return { chrome, browser, fetchFn, clock, nav, deps };
}

test('simultaneous startup, alarm and check-now share one fetch and one notification', async () => {
    const { chrome, browser, fetchFn, deps } = setup();
    let release;
    fetchFn.gate = new Promise((resolve) => {
        release = resolve;
    });
    const { ready } = installNotifier(deps);
    chrome.runtime.onStartup.fire();
    chrome.alarms.onAlarm.fire({ name: ALARM_NAME });
    const responses = [];
    const handled = chrome.runtime.onMessage.fire(
        { type: 'CHECK_NOW' },
        { id: chrome.runtime.id },
        (r) => responses.push(r),
    );
    assert.deepEqual(handled, [true]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await ready;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(browser.calls.notificationsCreate, 1);
    assert.equal(
        browser.notifications[0].id,
        'outdated:mac_arm64:155.0.8059.40',
    );
    assert.equal(
        browser.storage.notifiedKey,
        'outdated:mac_arm64:155.0.8059.40',
    );
    assert.deepEqual(browser.badge.text, '!');
    assert.equal(responses.length, 1);
    assert.equal(responses[0].ok, true);
    assert.equal(responses[0].attempt.status, 'OUTDATED');
});

test('a later check for the same reference does not notify again', async () => {
    const { browser, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    await notifier.check();
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('a failed notification is not stored as notified and is retried', async () => {
    const { chrome, browser, deps } = setup({ failNotifications: true });
    const notifier = createNotifier(deps);
    await notifier.check();
    assert.equal(browser.calls.notificationsCreate, 1);
    assert.equal(browser.storage.notifiedKey, undefined);
    assert.equal(browser.badge.text, '!');
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    chrome.failNotifications = false;
    await notifier.check();
    assert.equal(browser.calls.notificationsCreate, 2);
    assert.equal(
        browser.storage.notifiedKey,
        'outdated:mac_arm64:155.0.8059.40',
    );
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
});

for (const existingAlarm of [false, true]) {
    test(`restoration failure still checks with existing alarm=${existingAlarm}`, async (t) => {
        t.mock.method(console, 'warn', () => {});
        const { chrome, browser, fetchFn, deps } = setup();
        const alarm = {
            name: ALARM_NAME,
            periodInMinutes: CHECK_PERIOD_MINUTES,
            scheduledTime: start.getTime() + 6 * HOUR,
        };
        if (existingAlarm) browser.alarms.set(ALARM_NAME, alarm);
        const get = chrome.storage.local.get;
        const restorationKeys = [
            'lastAttempt',
            'lastSuccess',
            'notifiedKey',
            'autoOpenedKey',
        ];
        let failed = false;
        chrome.storage.local.get = async (keys) => {
            if (
                !failed &&
                JSON.stringify(keys) === JSON.stringify(restorationKeys)
            ) {
                failed = true;
                throw new Error('restoration read failed');
            }
            return get(keys);
        };
        await installNotifier(deps).ready;
        assert.equal(failed, true);
        assert.equal(browser.alarms.has(ALARM_NAME), true);
        assert.equal(browser.calls.alarmsCreate, existingAlarm ? 0 : 1);
        if (existingAlarm)
            assert.deepEqual(browser.alarms.get(ALARM_NAME), alarm);
        assert.equal(fetchFn.calls.length, 1);
        assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
    });
}

for (const route of ['check', 'settings']) {
    test(`failed startup alarm is repaired by ${route} after recovery`, async (t) => {
        t.mock.method(console, 'warn', () => {});
        const { chrome, browser, fetchFn, deps } = setup();
        const create = chrome.alarms.create;
        chrome.alarms.create = async () => {
            throw new Error('alarm unavailable');
        };
        const { notifier, ready } = installNotifier(deps);
        await ready;
        assert.equal(browser.alarms.size, 0);
        assert.equal(fetchFn.calls.length, 1);
        assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
        chrome.alarms.create = create;
        const attempt = await (route === 'check'
            ? notifier.check()
            : notifier.setChannelConfirmation('stable'));
        assert.equal(attempt.status, 'OUTDATED');
        assert.equal(fetchFn.calls.length, 2);
        assert.equal(browser.calls.alarmsCreate, 1);
        assert.equal(
            browser.alarms.get(ALARM_NAME).periodInMinutes,
            CHECK_PERIOD_MINUTES,
        );
    });
}

test('manual, alarm and settings checks preserve the existing alarm schedule', async () => {
    const { chrome, browser, fetchFn, deps } = setup();
    const { notifier, ready } = installNotifier(deps);
    await ready;
    const alarm = browser.alarms.get(ALARM_NAME);
    alarm.scheduledTime = start.getTime() + 6 * HOUR;
    const expected = structuredClone(alarm);
    const creations = browser.calls.alarmsCreate;
    for (const route of ['manual', 'alarm', 'settings']) {
        const fetches = fetchFn.calls.length;
        if (route === 'alarm') {
            chrome.alarms.onAlarm.fire({ name: ALARM_NAME });
            // Let the listener's check finish; do not trigger a manual check.
            await new Promise((resolve) => setImmediate(resolve));
        } else if (route === 'settings') {
            await notifier.setChannelConfirmation('stable');
        } else {
            await notifier.check();
        }
        assert.equal(fetchFn.calls.length, fetches + 1, route);
        assert.equal(browser.calls.alarmsCreate, creations, route);
        assert.deepEqual(browser.alarms.get(ALARM_NAME), expected, route);
    }
});

for (const key of ['notifiedKey', 'autoOpenedKey']) {
    test(`${key} save failure preserves the result and retries only that action`, async (t) => {
        const warn = t.mock.method(console, 'warn', () => {});
        const { chrome, browser, deps } = setup();
        const set = chrome.storage.local.set;
        chrome.storage.local.set = async (values) => {
            if (Object.hasOwn(values, key)) throw new Error('key save failed');
            return set(values);
        };
        const notifier = createNotifier(deps);
        assert.equal((await notifier.check()).status, 'OUTDATED');
        const otherKey =
            key === 'notifiedKey' ? 'autoOpenedKey' : 'notifiedKey';
        const id = 'outdated:mac_arm64:155.0.8059.40';
        assert.equal(browser.storage[key], undefined);
        assert.equal(browser.storage[otherKey], id);
        assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
        assert.equal(browser.badge.text, '!');
        assert.equal(browser.notifications.length, 1);
        assert.equal(browser.notifications[0].id, id);
        assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
        // Diagnostics must not include an error object or storage contents.
        assert.equal(warn.mock.callCount(), 1);
        assert.equal(warn.mock.calls[0].arguments.length, 1);
        assert.equal(typeof warn.mock.calls[0].arguments[0], 'string');
        chrome.storage.local.set = set;
        assert.equal((await notifier.check()).status, 'OUTDATED');
        assert.equal(browser.storage[key], id);
        assert.equal(browser.storage[otherKey], id);
        assert.equal(browser.notifications.length, 1);
        assert.equal(browser.notifications[0].id, id);
        assert.equal(
            browser.calls.notificationsCreate,
            key === 'notifiedKey' ? 2 : 1,
        );
        assert.deepEqual(
            browser.tabs,
            key === 'notifiedKey'
                ? [UPDATE_PAGE_URL]
                : [UPDATE_PAGE_URL, UPDATE_PAGE_URL],
        );
        assert.deepEqual(
            browser.tabCreateCalls,
            key === 'notifiedKey' ? [BACKGROUND] : [BACKGROUND, BACKGROUND],
        );
    });

    test(`CHECK_NOW responds ok when ${key} cannot be saved`, async (t) => {
        t.mock.method(console, 'warn', () => {});
        const { chrome, browser, nav, deps } = setup({
            local: '155.0.8059.40',
        });
        await installNotifier(deps).ready;
        nav.version = '154.0.8037.98';
        const set = chrome.storage.local.set;
        chrome.storage.local.set = async (values) => {
            if (Object.hasOwn(values, key)) throw new Error('key save failed');
            return set(values);
        };
        const response = await new Promise((resolve) => {
            assert.deepEqual(
                chrome.runtime.onMessage.fire(
                    { type: 'CHECK_NOW' },
                    { id: chrome.runtime.id },
                    resolve,
                ),
                [true],
            );
        });
        assert.equal(response.ok, true);
        assert.equal(response.attempt.status, 'OUTDATED');
        assert.equal(browser.storage[key], undefined);
        assert.equal(browser.notifications.length, 1);
        assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
        assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    });
}

for (const existingDisplay of [false, true]) {
    test(`all storage writes failing preserves display=${existingDisplay} and stops side effects`, async () => {
        const { chrome, browser, fetchFn, deps } = setup();
        const notifier = createNotifier(deps);
        if (existingDisplay) {
            await notifier.check();
            fetchFn.respond = jsonResponse(releases(['156.0.8078.12', 1]));
        }
        const before = structuredClone({
            badge: browser.badge,
            storage: browser.storage,
            notifications: browser.notifications,
            tabs: browser.tabs,
        });
        chrome.storage.local.set = async () => {
            throw new Error('all writes failed');
        };
        await assert.rejects(notifier.check(), /all writes failed/);
        assert.deepEqual(
            {
                badge: browser.badge,
                storage: browser.storage,
                notifications: browser.notifications,
                tabs: browser.tabs,
            },
            before,
        );
    });
}

test('messages from other senders or of other types are ignored', () => {
    const { chrome, fetchFn, deps } = setup({ browser: createBrowserState() });
    deps.chrome.storage.local.set({
        lastSuccess: { status: 'UP_TO_DATE', at: start.toISOString() },
    });
    installNotifier(deps);
    assert.deepEqual(
        chrome.runtime.onMessage.fire(
            { type: 'CHECK_NOW' },
            { id: 'other' },
            () => {},
        ),
        [false],
    );
    assert.deepEqual(
        chrome.runtime.onMessage.fire(
            { type: 'OTHER' },
            { id: chrome.runtime.id },
            () => {},
        ),
        [false],
    );
    assert.equal(fetchFn.calls.length, 0);
});

test('the alarm is created only when missing', async () => {
    const { browser, deps } = setup();
    const notifier = createNotifier(deps);
    assert.equal(await notifier.ensureAlarm(), true);
    assert.deepEqual(browser.alarms.get(ALARM_NAME), {
        name: ALARM_NAME,
        periodInMinutes: CHECK_PERIOD_MINUTES,
    });
    assert.equal(await notifier.ensureAlarm(), false);
    assert.equal(browser.calls.alarmsCreate, 1);
    browser.alarms.clear();
    assert.equal(await notifier.ensureAlarm(), true);
    assert.equal(browser.calls.alarmsCreate, 2);
});

test('startup checks only when the last success is missing or 24 hours old', async () => {
    const { browser, fetchFn, clock, deps } = setup();
    await createNotifier(deps).startup();
    assert.equal(fetchFn.calls.length, 1);
    clock.now = new Date(start.getTime() + 24 * HOUR - 1);
    await createNotifier(deps).startup();
    assert.equal(fetchFn.calls.length, 1);
    clock.now = new Date(start.getTime() + 24 * HOUR);
    await createNotifier(deps).startup();
    assert.equal(fetchFn.calls.length, 2);
    assert.equal(browser.calls.alarmsCreate, 1);
});

test('a relaunch with a new local version checks at once even within 24 hours', async () => {
    const first = setup();
    await createNotifier(first.deps).check();
    assert.equal(first.browser.badge.text, '!');

    // Updated and relaunched one hour later while offline.
    const browser = first.browser;
    browser.badge = { text: '', color: null, title: '' };
    const second = setup({
        browser,
        local: '155.0.8059.40',
        respond: new TypeError('offline'),
        clockAt: new Date(start.getTime() + HOUR),
    });
    await installNotifier(second.deps).ready;
    assert.equal(second.fetchFn.calls.length, 1);
    assert.equal(browser.badge.text, '');
    assert.equal(browser.storage.lastAttempt.local, '155.0.8059.40');

    // The last attempt failed, so the next relaunch checks again.
    const third = setup({
        browser,
        local: '155.0.8059.40',
        clockAt: new Date(start.getTime() + 2 * HOUR),
    });
    await installNotifier(third.deps).ready;
    assert.equal(third.fetchFn.calls.length, 1);
    assert.equal(browser.badge.text, '');
    assert.equal(browser.storage.lastAttempt.status, 'UP_TO_DATE');

    // After that success, a relaunch with the same version does not fetch.
    const fourth = setup({
        browser,
        local: '155.0.8059.40',
        clockAt: new Date(start.getTime() + 3 * HOUR),
    });
    await installNotifier(fourth.deps).ready;
    assert.equal(fourth.fetchFn.calls.length, 0);
    assert.equal(browser.badge.text, '');
});

test('a failure after an up-to-date result is retried by a growing one-shot alarm', async () => {
    const { chrome, browser, fetchFn, clock, deps } = setup({
        local: '155.0.8059.40',
    });
    const { ready } = installNotifier(deps);
    await ready;
    assert.equal(browser.badge.text, '');
    assert.equal(browser.alarms.has(RETRY_ALARM_NAME), false);

    // Offline after sleep: gray badge and a retry instead of waiting 6 hours.
    fetchFn.respond = new TypeError('offline');
    const delays = [];
    for (let i = 0; i < RETRY_DELAYS_MINUTES.length + 1; i++) {
        clock.now = new Date(start.getTime() + (i + 1) * HOUR);
        await createNotifier(deps).check();
        assert.equal(browser.badge.text, '?');
        delays.push(browser.alarms.get(RETRY_ALARM_NAME).delayInMinutes);
    }
    assert.deepEqual(delays, [...RETRY_DELAYS_MINUTES, 60]);
    // The periodic alarm is kept.
    assert.equal(browser.alarms.get(ALARM_NAME).periodInMinutes, 360);

    // The retry alarm runs a check; success clears the retry and the count.
    fetchFn.respond = jsonResponse(measured);
    const before = fetchFn.calls.length;
    chrome.alarms.onAlarm.fire({ name: RETRY_ALARM_NAME });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchFn.calls.length, before + 1);
    assert.equal(browser.badge.text, '');
    assert.equal(browser.alarms.has(RETRY_ALARM_NAME), false);
    assert.equal(browser.storage.retryCount, 0);
    assert.equal(browser.alarms.has(ALARM_NAME), true);
});

test('a stored failure is checked again at startup within 24 hours', async () => {
    const { browser, fetchFn, clock, deps } = setup({ local: '155.0.8059.40' });
    await createNotifier(deps).check();
    fetchFn.respond = new TypeError('offline');
    clock.now = new Date(start.getTime() + HOUR);
    await createNotifier(deps).check();
    assert.equal(browser.badge.text, '?');

    // Browser restart within 24 hours of the last success, network back.
    fetchFn.respond = jsonResponse(measured);
    clock.now = new Date(start.getTime() + 2 * HOUR);
    const calls = fetchFn.calls.length;
    await createNotifier(deps).startup();
    assert.equal(fetchFn.calls.length, calls + 1);
    assert.equal(browser.badge.text, '');
    assert.equal(browser.storage.lastAttempt.status, 'UP_TO_DATE');
});

test('a failing retry schedule does not break the check', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { chrome, browser, deps } = setup({
        respond: new TypeError('offline'),
    });
    chrome.alarms.create = async (name, info) => {
        if (name === RETRY_ALARM_NAME) throw new Error('alarm failure');
        browser.alarms.set(name, { name, ...info });
    };
    const attempt = await createNotifier(deps).check();
    assert.equal(attempt.status, 'ERROR');
    assert.equal(browser.badge.text, '?');
    assert.equal(browser.alarms.has(RETRY_ALARM_NAME), false);
});

test('outdated -> offline keeps red -> recovered -> updated and relaunched clears the badge', async () => {
    const { browser, fetchFn, clock, nav, deps } = setup();
    const notifier = createNotifier(deps);

    await notifier.check();
    assert.equal(browser.badge.text, '!');
    assert.equal(browser.storage.lastSuccess.status, 'OUTDATED');

    fetchFn.respond = new TypeError('offline');
    clock.now = new Date(start.getTime() + 6 * HOUR);
    await notifier.check();
    assert.equal(browser.badge.text, '!');
    assert.match(
        browser.badge.title,
        /前回の確認では更新対象（今回は確認失敗）/,
    );
    assert.equal(browser.storage.lastAttempt.status, 'ERROR');
    assert.equal(browser.storage.lastSuccess.status, 'OUTDATED');

    fetchFn.respond = jsonResponse(measured);
    clock.now = new Date(start.getTime() + 12 * HOUR);
    await notifier.check();
    assert.equal(browser.badge.text, '!');
    assert.equal(browser.calls.notificationsCreate, 1);

    // After updating, the relaunch happens while offline: the new local
    // version is compared with the last reference.
    nav.version = '155.0.8059.40';
    fetchFn.respond = new TypeError('offline');
    clock.now = new Date(start.getTime() + 13 * HOUR);
    await notifier.check();
    assert.equal(browser.badge.text, '');

    fetchFn.respond = jsonResponse(measured);
    await notifier.check();
    assert.equal(browser.badge.text, '');
    assert.equal(browser.storage.lastSuccess.status, 'UP_TO_DATE');
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('the red badge after a failure expires after seven days', async () => {
    const { browser, fetchFn, clock, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    fetchFn.respond = jsonResponse('unavailable', 503);
    clock.now = new Date(start.getTime() + 7 * 24 * HOUR + 1);
    await notifier.check();
    assert.equal(browser.badge.text, '?');
    assert.equal(browser.storage.lastAttempt.errorKind, 'HTTP');
});

test('a restarted worker restores the same display from storage without fetching', async () => {
    const first = setup();
    await createNotifier(first.deps).check();
    const shown = structuredClone(first.browser.badge);

    // A new worker on the same browser state, with the badge reset as after a
    // browser restart.
    const browser = first.browser;
    browser.badge = { text: '', color: null, title: '' };
    const second = setup({
        browser,
        clockAt: new Date(start.getTime() + HOUR),
    });
    const { ready } = installNotifier(second.deps);
    await ready;
    assert.deepEqual(browser.badge, shown);
    assert.equal(second.fetchFn.calls.length, 0);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('clicking the notification opens the update page and clears it', async () => {
    const { chrome, browser, deps } = setup();
    const { ready } = installNotifier(deps);
    await ready;
    const id = browser.notifications[0].id;
    // The first OUTDATED result has already opened the page once.
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    chrome.notifications.onClicked.fire('unrelated');
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    chrome.notifications.onClicked.fire(id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL, UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
    assert.deepEqual(browser.notifications, []);
});

test('a click that wakes the worker opens the page before the startup fetch finishes', async (t) => {
    const first = setup();
    await installNotifier(first.deps).ready;
    const id = first.browser.notifications[0].id;
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL]);

    // A day later the last success is stale, so startup fetches again; the
    // request is held open to stand for a slow network.
    const second = setup({
        browser: first.browser,
        clockAt: new Date(start.getTime() + 25 * HOUR),
    });
    let release;
    second.fetchFn.gate = new Promise((resolve) => {
        release = resolve;
    });
    const { ready } = installNotifier({
        ...second.deps,
        timeoutMs: 60000,
    });
    // Unblock the fetch even if an assertion fails before release().
    t.after(async () => {
        release();
        await ready;
    });
    second.chrome.notifications.onClicked.fire(id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(second.fetchFn.calls.length, 1);
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL, UPDATE_PAGE_URL]);
    assert.deepEqual(first.browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
    assert.deepEqual(first.browser.notifications, []);

    release();
    await ready;
    // The same reference was already opened and notified: nothing repeats.
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL, UPDATE_PAGE_URL]);
    assert.deepEqual(first.browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
    assert.equal(first.browser.calls.notificationsCreate, 1);
});

test('a click during a running check opens the page without waiting for the fetch', async (t) => {
    const { chrome, browser, fetchFn, deps } = setup();
    const { notifier, ready } = installNotifier({ ...deps, timeoutMs: 60000 });
    await ready;
    const id = browser.notifications[0].id;
    let release;
    fetchFn.gate = new Promise((resolve) => {
        release = resolve;
    });
    const running = notifier.check();
    t.after(async () => {
        release();
        await running;
    });
    await settle();
    assert.equal(fetchFn.calls.length, 2);
    chrome.notifications.onClicked.fire(id);
    await settle();
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
    assert.deepEqual(browser.notifications, []);

    release();
    await running;
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('only a click focuses the window, and a failed focus still counts as opened', async (t) => {
    const { chrome, browser, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    assert.deepEqual(browser.focusCalls, []);
    const id = browser.notifications[0].id;
    await notifier.handleNotificationClick(id);
    assert.deepEqual(browser.focusCalls, [{ windowId: 1, focused: true }]);

    t.mock.method(console, 'warn', () => {});
    chrome.failWindows = true;
    browser.notifications.push({ id });
    await notifier.handleNotificationClick(id);
    assert.deepEqual(browser.tabCreateCalls, [
        BACKGROUND,
        FOREGROUND,
        FOREGROUND,
    ]);
    assert.deepEqual(browser.windowCreateCalls, []);
    assert.deepEqual(browser.notifications, []);
});

test('a click without a window opens one window and no second page', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { chrome, browser, deps } = setup();
    browser.hasWindow = false;
    await installNotifier(deps).ready;
    assert.deepEqual(browser.tabs, []);
    const id = browser.notifications[0].id;
    chrome.notifications.onClicked.fire(id);
    await settle();
    assert.deepEqual(browser.windowCreateCalls, [
        { url: UPDATE_PAGE_URL, focused: true },
    ]);
    // The new window raises onCreated; the page is already open there.
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.equal(browser.storage.autoOpenedKey, id);
    assert.deepEqual(browser.notifications, []);
});

test('a click that can open neither a tab nor a window keeps the notification', async () => {
    const { chrome, browser, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    const id = browser.notifications[0].id;
    browser.hasWindow = false;
    chrome.failWindows = true;
    await assert.rejects(
        notifier.handleNotificationClick(id),
        /window creation failed/,
    );
    assert.equal(browser.notifications[0].id, id);
});

for (const worker of ['running', 'restarted']) {
    test(`a page that had no window opens once with the next window (${worker} worker)`, async (t) => {
        t.mock.method(console, 'warn', () => {});
        const first = setup();
        const { browser } = first;
        browser.hasWindow = false;
        await installNotifier(first.deps).ready;
        assert.deepEqual(browser.tabs, []);
        assert.equal(browser.storage.autoOpenedKey, undefined);

        let { chrome } = first;
        if (worker === 'restarted') {
            const second = setup({ browser });
            installNotifier(second.deps);
            chrome = second.chrome;
        }
        browser.hasWindow = true;
        chrome.windows.onCreated.fire({ id: 1, incognito: true });
        await settle();
        assert.deepEqual(browser.tabs, []);
        chrome.windows.onCreated.fire({ id: 2, incognito: false });
        chrome.windows.onCreated.fire({ id: 3, incognito: false });
        await settle();
        assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
        assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, BACKGROUND]);
        assert.deepEqual(browser.focusCalls, []);
        assert.equal(browser.calls.notificationsCreate, 1);
    });
}

for (const state of ['updated', 'opt-out', 'failed check', 'already opened']) {
    test(`a new window does not open the page after ${state}`, async (t) => {
        t.mock.method(console, 'warn', () => {});
        const { chrome, browser, nav, fetchFn, deps } = setup();
        browser.hasWindow = state === 'already opened';
        const { notifier, ready } = installNotifier(deps);
        await ready;
        const before = browser.tabCreateCalls.length;
        // The running version can be newer than the stored result.
        if (state === 'updated') nav.version = '155.0.8059.40';
        if (state === 'opt-out')
            await notifier.setChannelConfirmation('unsupported');
        if (state === 'failed check') {
            fetchFn.respond = new TypeError('offline');
            await notifier.check();
        }
        browser.hasWindow = true;
        chrome.windows.onCreated.fire({ id: 2, incognito: false });
        await settle();
        assert.equal(browser.tabCreateCalls.length, before);
    });
}

test('a click after Chrome reached the reference clears without opening the page', async () => {
    const first = setup();
    await installNotifier(first.deps).ready;
    const id = first.browser.notifications[0].id;

    // Updated and relaunched; the startup check cannot reach the network.
    const second = setup({
        browser: first.browser,
        local: '155.0.8059.40',
        respond: new TypeError('offline'),
        clockAt: new Date(start.getTime() + HOUR),
    });
    const { ready } = installNotifier(second.deps);
    second.chrome.notifications.onClicked.fire(id);
    await ready;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(first.browser.tabCreateCalls, [BACKGROUND]);
    assert.deepEqual(first.browser.notifications, []);
});

test('an offline relaunch still below the reference keeps the red badge and notification', async () => {
    const { browser, fetchFn, clock, nav, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    const id = browser.notifications[0].id;

    nav.version = '154.0.8037.100';
    fetchFn.respond = new TypeError('offline');
    clock.now = new Date(start.getTime() + HOUR);
    await notifier.check();
    assert.equal(browser.badge.text, '!');
    assert.ok(
        browser.badge.title.includes('より古いままです（今回は確認失敗）'),
    );
    assert.equal(browser.notifications[0]?.id, id);
    assert.equal(browser.calls.notificationsCreate, 1);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);

    // The notification still opens the update page.
    await notifier.handleNotificationClick(id);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL, UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, FOREGROUND]);
});

test('an unsupported platform shows no badge and does not fetch', async () => {
    const browser = createBrowserState();
    const chrome = createFakeChrome({
        browser,
        platformInfo: { os: 'linux', arch: 'x86-64' },
    });
    const fetchFn = createFakeFetch(jsonResponse(measured));
    await createNotifier({
        chrome,
        fetchFn,
        nav: chromeNavigator('154.0.8037.98'),
    }).check();
    assert.equal(fetchFn.calls.length, 0);
    assert.equal(browser.badge.text, '');
    assert.equal(browser.storage.lastAttempt.status, 'UNSUPPORTED');
    assert.equal(browser.storage.lastSuccess, null);
});

test('opting out keeps the last comparison as the last success', async () => {
    const { chrome, browser, fetchFn, deps } = setup();
    await installNotifier(deps).ready;
    const compared = browser.storage.lastSuccess;
    assert.equal(compared.status, 'OUTDATED');
    const send = (confirmation) =>
        new Promise((resolve) => {
            chrome.runtime.onMessage.fire(
                { type: 'SET_CHANNEL_CONFIRMATION', confirmation },
                { id: chrome.runtime.id },
                resolve,
            );
        });
    const response = await send('unsupported');
    assert.equal(response.attempt.status, 'UNSUPPORTED');
    assert.equal(browser.storage.lastAttempt.reason, 'CHANNEL');
    assert.deepEqual(browser.storage.lastSuccess, compared);
    assert.equal(browser.badge.text, '');
    assert.equal(fetchFn.calls.length, 1);
    await send('stable');
    assert.equal(browser.storage.lastSuccess.status, 'OUTDATED');
    assert.equal(fetchFn.calls.length, 2);
    assert.equal(browser.notifications.length, 0);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('the manifest keeps the planned permissions', () => {
    const manifest = JSON.parse(
        readFileSync(
            new URL('../extension/manifest.json', import.meta.url),
            'utf8',
        ),
    );
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.minimum_chrome_version, '106');
    assert.deepEqual(manifest.permissions, [
        'alarms',
        'notifications',
        'storage',
    ]);
    assert.deepEqual(manifest.host_permissions, [
        'https://versionhistory.googleapis.com/*',
    ]);
    assert.deepEqual(manifest.background, {
        service_worker: 'background.js',
        type: 'module',
    });
});

test('a delayed startup restoration cannot overwrite an updated check', async () => {
    const first = setup();
    await createNotifier(first.deps).check();
    const second = setup({ browser: first.browser, local: '155.0.8059.40' });
    const get = second.chrome.storage.local.get;
    let releaseRestore;
    let readStarted;
    const gate = new Promise((resolve) => {
        releaseRestore = resolve;
    });
    const read = new Promise((resolve) => {
        readStarted = resolve;
    });
    let firstRead = true;
    second.chrome.storage.local.get = async (keys) => {
        const snapshot = await get(keys);
        if (firstRead) {
            firstRead = false;
            readStarted();
            await gate;
        }
        return snapshot;
    };
    const { notifier, ready } = installNotifier(second.deps);
    await read;
    const check = notifier.check();
    assert.equal(second.fetchFn.calls.length, 0);
    releaseRestore();
    await Promise.all([ready, check]);
    assert.equal(second.browser.storage.lastAttempt.status, 'UP_TO_DATE');
    assert.equal(second.browser.badge.text, '');
    assert.match(second.browser.badge.title, /155\.0\.8059\.40 以上/);
    assert.equal(second.fetchFn.calls.length, 1);
});

test('restoration requested during a check reads the new saved result', async () => {
    const { browser, fetchFn, nav, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    nav.version = '155.0.8059.40';
    let release;
    fetchFn.gate = new Promise((resolve) => {
        release = resolve;
    });
    const check = notifier.check();
    const restore = notifier.restoreDisplay();
    release();
    await Promise.all([check, restore]);
    assert.equal(browser.storage.lastAttempt.status, 'UP_TO_DATE');
    assert.equal(browser.badge.text, '');
});

test('a failed restoration does not poison the operation queue', async () => {
    const { chrome, browser, deps } = setup();
    const get = chrome.storage.local.get;
    chrome.storage.local.get = async () => {
        throw new Error('temporary storage failure');
    };
    const notifier = createNotifier(deps);
    await assert.rejects(
        notifier.restoreDisplay(),
        /temporary storage failure/,
    );
    chrome.storage.local.get = get;
    await notifier.check();
    assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
});

test('callback-only notifications are stored only after successful completion', async () => {
    const { chrome, browser, deps } = setup();
    let complete;
    chrome.notifications.create = (id, options, callback) => {
        assert.equal(typeof callback, 'function');
        complete = () => callback(id);
        return undefined;
    };
    const checking = createNotifier(deps).check();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(browser.storage.notifiedKey, undefined);
    complete();
    await checking;
    assert.equal(
        browser.storage.notifiedKey,
        'outdated:mac_arm64:155.0.8059.40',
    );
});

test('a synchronous notification failure or missing callback id remains retryable', async () => {
    for (const create of [
        () => {
            throw new Error('API failure');
        },
        (id, options, callback) => queueMicrotask(() => callback(undefined)),
    ]) {
        const { chrome, browser, deps } = setup();
        const workingCreate = chrome.notifications.create;
        chrome.notifications.create = create;
        const notifier = createNotifier(deps);
        await notifier.check();
        assert.equal(browser.storage.notifiedKey, undefined);
        chrome.notifications.create = workingCreate;
        await notifier.check();
        assert.equal(browser.notifications.length, 1);
    }
});

test('first startup checks and notifies without any channel setting', async () => {
    const { browser, fetchFn, deps } = setup();
    assert.equal('channelConfirmation' in browser.storage, false);
    await installNotifier(deps).ready;
    assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
    assert.equal(browser.storage.lastAttempt.channelConfirmation, 'stable');
    assert.equal(browser.badge.text, '!');
    assert.equal(browser.notifications.length, 1);
    assert.equal(fetchFn.calls.length, 1);
});

test("the confirm-first version's unconfirmed state is checked again at once", async () => {
    const legacy = {
        status: 'UNSUPPORTED',
        reason: 'CHANNEL_UNCONFIRMED',
        platform: 'mac_arm64',
        local: '154.0.8037.98',
        reference: null,
        errorKind: null,
        at: start.toISOString(),
        channelConfirmation: 'unknown',
    };
    const browser = createBrowserState({ channelConfirmation: 'unknown' });
    Object.assign(browser.storage, {
        lastAttempt: legacy,
        lastSuccess: legacy,
    });
    const { fetchFn, deps } = setup({ browser });
    await installNotifier(deps).ready;
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
    assert.equal(browser.badge.text, '!');
});

test('a state stored before channel settings existed is checked again at once', async () => {
    const { browser, fetchFn, deps } = setup();
    await createNotifier(deps).check();
    delete browser.storage.lastAttempt.channelConfirmation;
    delete browser.storage.lastSuccess.channelConfirmation;
    await installNotifier(deps).ready;
    assert.equal(fetchFn.calls.length, 2);
    assert.equal(browser.storage.lastAttempt.channelConfirmation, 'stable');
    assert.equal(browser.badge.text, '!');
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('opting out as non-stable stops checks and returning to stable resumes them', async () => {
    const { browser, fetchFn, deps } = setup();
    const { notifier, ready } = installNotifier(deps);
    await ready;
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(browser.calls.notificationsCreate, 1);
    await notifier.setChannelConfirmation('unsupported');
    await notifier.check();
    await notifier.startup();
    assert.equal(browser.storage.channelConfirmation, 'unsupported');
    assert.equal(browser.storage.lastAttempt.reason, 'CHANNEL');
    assert.equal(browser.badge.text, '');
    assert.equal(fetchFn.calls.length, 1);
    await notifier.setChannelConfirmation('stable');
    assert.equal(fetchFn.calls.length, 2);
    assert.equal(browser.badge.text, '!');
    // The same reference was already notified.
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('an invalid stored channel setting shows a gray badge and does not fetch', async () => {
    // "extended" was saved only by the unreleased 0.2.0.
    for (const channelConfirmation of ['beta', 'extended']) {
        const { browser, fetchFn, deps } = setup({
            browser: createBrowserState({ channelConfirmation }),
        });
        await installNotifier(deps).ready;
        assert.equal(browser.storage.lastAttempt.reason, 'CHANNEL_INVALID');
        assert.equal(browser.badge.text, '?');
        assert.match(browser.badge.title, /チャンネル設定が不正/);
        assert.equal(fetchFn.calls.length, 0);
    }
});

test('channel messages validate values and sender and persist through restart', async () => {
    const { chrome, browser, fetchFn, deps } = setup();
    const { ready } = installNotifier(deps);
    await ready;
    assert.equal(fetchFn.calls.length, 1);
    assert.deepEqual(
        chrome.runtime.onMessage.fire(
            { type: 'SET_CHANNEL_CONFIRMATION', confirmation: 'unsupported' },
            { id: 'other' },
            () => {},
        ),
        [false],
    );
    const send = (confirmation) =>
        new Promise((resolve) => {
            assert.deepEqual(
                chrome.runtime.onMessage.fire(
                    { type: 'SET_CHANNEL_CONFIRMATION', confirmation },
                    { id: chrome.runtime.id },
                    resolve,
                ),
                [true],
            );
        });
    assert.deepEqual(await send('invalid'), { ok: false });
    assert.deepEqual(await send('unknown'), { ok: false });
    assert.deepEqual(await send('extended'), { ok: false });
    assert.equal('channelConfirmation' in browser.storage, false);
    const response = await send('unsupported');
    assert.equal(response.ok, true);
    assert.equal(response.attempt.status, 'UNSUPPORTED');
    assert.equal(response.attempt.reason, 'CHANNEL');
    await installNotifier(deps).ready;
    assert.equal(browser.storage.channelConfirmation, 'unsupported');
    assert.equal(browser.badge.text, '');
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('an OUTDATED result opens the update page once per reference version', async () => {
    const { browser, fetchFn, deps } = setup();
    const notifier = createNotifier(deps);
    await notifier.check();
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.equal(
        browser.storage.autoOpenedKey,
        'outdated:mac_arm64:155.0.8059.40',
    );
    await notifier.check();
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    fetchFn.respond = jsonResponse(releases(['156.0.8078.12', 1]));
    await notifier.check();
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL, UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, BACKGROUND]);
    assert.equal(
        browser.storage.autoOpenedKey,
        'outdated:mac_arm64:156.0.8078.12',
    );
});

test('the automatic open at startup stays in the background', async () => {
    const { browser, deps } = setup();
    await installNotifier(deps).ready;
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
});

for (const route of ['alarm', 'check now', 'settings']) {
    test(`the automatic open after ${route} stays in the background`, async () => {
        const { chrome, browser, nav, deps } = setup({
            local: '155.0.8059.40',
        });
        await installNotifier(deps).ready;
        assert.deepEqual(browser.tabCreateCalls, []);
        nav.version = '154.0.8037.98';
        if (route === 'alarm') {
            chrome.alarms.onAlarm.fire({ name: ALARM_NAME });
            await new Promise((resolve) => setTimeout(resolve, 10));
        } else {
            const message =
                route === 'settings'
                    ? {
                          type: 'SET_CHANNEL_CONFIRMATION',
                          confirmation: 'stable',
                      }
                    : { type: 'CHECK_NOW' };
            const response = await new Promise((resolve) => {
                chrome.runtime.onMessage.fire(
                    message,
                    { id: chrome.runtime.id },
                    resolve,
                );
            });
            assert.equal(response.attempt.status, 'OUTDATED');
        }
        assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
        assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    });
}

test('a retry alarm that finds an update opens the page in the background', async () => {
    const { chrome, browser, fetchFn, deps } = setup({
        respond: new TypeError('offline'),
    });
    await installNotifier(deps).ready;
    assert.equal(browser.storage.lastAttempt.status, 'ERROR');
    assert.deepEqual(browser.tabCreateCalls, []);
    fetchFn.respond = jsonResponse(measured);
    chrome.alarms.onAlarm.fire({ name: RETRY_ALARM_NAME });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
});

test('a failed update page is not stored as opened and is retried without notifying again', async () => {
    const { chrome, browser, deps } = setup();
    chrome.failTabs = true;
    const notifier = createNotifier(deps);
    await notifier.check();
    assert.deepEqual(browser.tabs, []);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    assert.equal(browser.storage.autoOpenedKey, undefined);
    assert.equal(
        browser.storage.notifiedKey,
        'outdated:mac_arm64:155.0.8059.40',
    );
    chrome.failTabs = false;
    await notifier.check();
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND, BACKGROUND]);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('a version notified before this feature still opens the page once', async () => {
    const browser = createBrowserState();
    browser.storage.notifiedKey = 'outdated:mac_arm64:155.0.8059.40';
    const { deps } = setup({ browser });
    await createNotifier(deps).check();
    assert.equal(browser.calls.notificationsCreate, 0);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
});

test('up-to-date, failed and unsupported checks never open the update page', async () => {
    const upToDate = setup({ local: '155.0.8059.40' });
    await createNotifier(upToDate.deps).check();
    const failed = setup({ respond: new TypeError('offline') });
    await createNotifier(failed.deps).check();
    const optedOut = setup({
        browser: createBrowserState({ channelConfirmation: 'unsupported' }),
    });
    await createNotifier(optedOut.deps).check();
    for (const { browser } of [upToDate, failed, optedOut]) {
        assert.deepEqual(browser.tabs, []);
        assert.deepEqual(browser.tabCreateCalls, []);
        assert.equal(browser.storage.autoOpenedKey, undefined);
    }
});

test('restoring the display after a restart does not open the update page again', async () => {
    const first = setup();
    await installNotifier(first.deps).ready;
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL]);
    const second = setup({
        browser: first.browser,
        clockAt: new Date(start.getTime() + HOUR),
    });
    await installNotifier(second.deps).ready;
    assert.deepEqual(first.browser.tabs, [UPDATE_PAGE_URL]);
    assert.equal(first.browser.tabCreateCalls.length, 1);
});

test('restoring an outdated display without a saved open key never creates a tab', async (t) => {
    const first = setup();
    first.chrome.failTabs = true;
    t.mock.method(console, 'warn', () => {});
    await installNotifier(first.deps).ready;
    const { browser } = first;
    assert.equal(browser.storage.lastAttempt.status, 'OUTDATED');
    assert.equal(browser.storage.autoOpenedKey, undefined);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);

    const second = setup({
        browser,
        clockAt: new Date(start.getTime() + HOUR),
    });
    await installNotifier(second.deps).ready;
    assert.equal(second.fetchFn.calls.length, 0);
    assert.deepEqual(browser.tabCreateCalls, [BACKGROUND]);
    assert.deepEqual(browser.tabs, []);
    assert.equal(browser.storage.autoOpenedKey, undefined);
});

test('cold alarm wakes advance the retry schedule once per failure', async () => {
    const { browser, deps, fetchFn } = setup();
    await createNotifier(deps).check();
    for (const [index, delay] of RETRY_DELAYS_MINUTES.entries()) {
        const wake = setup({ browser, respond: new TypeError('offline') });
        const name = index === 0 ? ALARM_NAME : RETRY_ALARM_NAME;
        if (name === RETRY_ALARM_NAME) browser.alarms.delete(name);
        const { ready } = installNotifier(wake.deps);
        wake.chrome.alarms.onAlarm.fire({ name });
        await ready;
        assert.equal(wake.fetchFn.calls.length, 1);
        assert.equal(browser.storage.retryCount, index + 1);
        assert.equal(
            browser.alarms.get(RETRY_ALARM_NAME).delayInMinutes,
            delay,
        );
    }
    assert.equal(fetchFn.calls.length, 1);
});

for (const first of ['save', 'check']) {
    test(`concurrent settings and manual checks share a result (${first} first)`, async () => {
        const { deps, fetchFn, browser } = setup();
        const notifier = createNotifier(deps);
        const save = () => notifier.setChannelConfirmation('stable');
        const results = await Promise.all(
            first === 'save'
                ? [save(), notifier.check()]
                : [notifier.check(), save()],
        );
        assert.deepEqual(results[0], results[1]);
        assert.equal(browser.storage.channelConfirmation, 'stable');
        assert.equal(fetchFn.calls.length, 1);
    });
}

test('checks following different queued settings use the latest requested channel', async () => {
    const { deps, fetchFn, browser } = setup();
    const notifier = createNotifier(deps);
    const results = await Promise.all([
        notifier.check(),
        notifier.setChannelConfirmation('unsupported'),
        notifier.check(),
        notifier.setChannelConfirmation('stable'),
        notifier.check(),
    ]);
    assert.deepEqual(
        results.map((a) => a.status),
        ['OUTDATED', 'UNSUPPORTED', 'UNSUPPORTED', 'OUTDATED', 'OUTDATED'],
    );
    assert.equal(fetchFn.calls.length, 2);
    assert.equal(browser.storage.channelConfirmation, 'stable');
});

test('startup rechecks the same Chrome version on a different architecture', async () => {
    const intel = setup();
    intel.chrome.runtime.getPlatformInfo = async () => ({
        os: 'mac',
        arch: 'x86-64',
    });
    await createNotifier(intel.deps).check();
    assert.equal(intel.browser.badge.text, '!');
    const arm = setup({
        browser: intel.browser,
        respond: new TypeError('offline'),
    });
    await installNotifier(arm.deps).ready;
    assert.equal(arm.fetchFn.calls.length, 1);
    assert.equal(arm.browser.badge.text, '?');
    assert.equal(arm.browser.storage.lastAttempt.platform, 'mac_arm64');
    arm.fetchFn.respond = jsonResponse(releases([arm.nav.version, 1]));
    await createNotifier(arm.deps).startup();
    assert.equal(arm.browser.storage.lastSuccess.platform, 'mac_arm64');
    assert.equal(arm.browser.badge.text, '');
});

test('opting out clears pending retries even if the local version or platform is unavailable', async () => {
    const { chrome, browser, deps, fetchFn } = setup({
        respond: new Error('offline'),
    });
    for (const platformAvailable of [true, false]) {
        const notifier = createNotifier({ ...deps, nav: {} });
        chrome.runtime.getPlatformInfo = async () =>
            platformAvailable ? { os: 'mac', arch: 'arm64' } : null;
        await notifier.setChannelConfirmation('stable');
        assert.equal(browser.alarms.has(RETRY_ALARM_NAME), true);
        await notifier.setChannelConfirmation('unsupported');
        await notifier.startup();
        assert.equal(browser.storage.lastAttempt.reason, 'CHANNEL');
        assert.equal(browser.badge.text, '');
        assert.equal(browser.alarms.has(RETRY_ALARM_NAME), false);
        assert.equal(browser.storage.retryCount, 0);
    }
    assert.equal(fetchFn.calls.length, 0);
});

test('retry scheduling and cancellation survive a failing toolbar update', async () => {
    const { chrome, browser, deps, fetchFn } = setup({
        respond: new Error('offline'),
    });
    chrome.action.setTitle = async () => {
        throw new Error('toolbar unavailable');
    };
    const notifier = createNotifier(deps);
    await assert.rejects(notifier.check(), /toolbar unavailable/);
    assert.equal(browser.storage.lastAttempt.status, 'ERROR');
    assert.equal(browser.alarms.get(RETRY_ALARM_NAME)?.delayInMinutes, 5);
    fetchFn.respond = jsonResponse(measured);
    await assert.rejects(notifier.check(), /toolbar unavailable/);
    assert.equal(browser.alarms.has(RETRY_ALARM_NAME), false);
    assert.equal(browser.storage.retryCount, 0);
});

for (const outcome of ['updated', 'opt-out', 'no reference', 'new reference']) {
    test(`obsolete notifications and delayed clicks are discarded after ${outcome}`, async () => {
        const { chrome, browser, deps, nav, fetchFn } = setup();
        const { notifier, ready } = installNotifier(deps);
        await ready;
        const oldId = browser.notifications[0].id;
        browser.notifications.push({ id: 'unrelated' });
        if (outcome === 'opt-out')
            await notifier.setChannelConfirmation('unsupported');
        else {
            if (outcome === 'updated') nav.version = '155.0.8059.40';
            if (outcome === 'no reference')
                fetchFn.respond = jsonResponse(releases());
            if (outcome === 'new reference')
                fetchFn.respond = jsonResponse(releases(['156.0.0.1', 1]));
            await notifier.check();
        }
        const remaining = browser.notifications.map(({ id }) => id).sort();
        const expected =
            outcome === 'new reference'
                ? ['outdated:mac_arm64:156.0.0.1', 'unrelated']
                : ['unrelated'];
        assert.deepEqual(remaining, expected);
        const before = browser.tabCreateCalls.length;
        chrome.notifications.onClicked.fire(oldId);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(browser.tabCreateCalls.length, before);
    });
}

test('an opted-out relaunch refreshes the installed version without a fetch or notification', async () => {
    const { browser, deps, fetchFn, nav } = setup();
    await createNotifier(deps).setChannelConfirmation('unsupported');
    nav.version = '156.0.0.1';
    await installNotifier(deps).ready;
    assert.equal(browser.storage.lastAttempt.local, nav.version);
    assert.equal(browser.storage.lastAttempt.status, 'UNSUPPORTED');
    assert.equal(fetchFn.calls.length, 0);
    assert.equal(browser.notifications.length, 0);
    assert.deepEqual(browser.tabCreateCalls, []);
});

test('a first check with no reference is fresh at startup but records no successful comparison', async () => {
    const { browser, deps, fetchFn } = setup({
        respond: jsonResponse(releases()),
    });
    await createNotifier(deps).check();
    assert.equal(browser.storage.lastAttempt.status, 'NO_REFERENCE');
    assert.deepEqual(browser.tabCreateCalls, []);
    await createNotifier(deps).startup();
    assert.deepEqual(browser.tabCreateCalls, []);
    assert.deepEqual(browser.tabs, []);
    assert.equal(browser.storage.autoOpenedKey, undefined);
    assert.equal(browser.storage.lastSuccess, null);
    assert.equal(fetchFn.calls.length, 1);
});

test('an unreadable local version does not dismiss a still relevant notification', async () => {
    const { browser, deps } = setup();
    await createNotifier(deps).check();
    const id = browser.notifications[0].id;
    await createNotifier({ ...deps, nav: {} }).check();
    assert.equal(browser.badge.text, '?');
    assert.equal(browser.notifications[0]?.id, id);
    await createNotifier(deps).check();
    assert.equal(browser.notifications[0]?.id, id);
    assert.equal(browser.calls.notificationsCreate, 1);
});

test('startup clears obsolete notifications left by older builds without fetching', async () => {
    const { browser, deps, fetchFn } = setup({ local: '155.0.8059.40' });
    await createNotifier(deps).check();
    browser.notifications.push({ id: 'outdated:mac_arm64:155.0.8059.40' });
    await installNotifier(deps).ready;
    assert.deepEqual(browser.notifications, []);
    assert.equal(fetchFn.calls.length, 1);
});

test('notification cleanup errors do not block a new alert or the retry alarm', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { chrome, browser, deps, fetchFn } = setup();
    chrome.notifications.getAll = (done) => {
        chrome.runtime.lastError = { message: 'notifications unavailable' };
        try {
            done();
        } finally {
            delete chrome.runtime.lastError;
        }
    };
    const notifier = createNotifier(deps);
    await notifier.check();
    assert.equal(browser.notifications.length, 1);
    assert.deepEqual(browser.tabs, [UPDATE_PAGE_URL]);
    fetchFn.respond = new Error('offline');
    await notifier.check();
    assert.equal(browser.alarms.get(RETRY_ALARM_NAME).delayInMinutes, 5);
});
