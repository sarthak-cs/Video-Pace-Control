
/*
 * Video Pace Control - Background Service Worker
 */

// Speed adjustment interval
const SPEED_STEP = 0.25;

/*
 * Per-tab speed preference.
 *
 * Stored in chrome.storage.session (memory only, survives service-worker
 * restarts, cleared when the browser closes) under one key per tab, so tabs
 * never share state. Record: { speed, site }. A record is only used by pages
 * whose top-level site key equals `site`.
 */
const MIN_SPEED = 0.1;
const MAX_SPEED = 16;

const tabKey = tabId => `tab:${tabId}`;

function isValidSpeed(value) {
    return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= MIN_SPEED &&
        value <= MAX_SPEED;
}

function isValidSite(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 255;
}

async function readTabSpeed(tabId, site) {
    try {
        const key = tabKey(tabId);
        const record = (await chrome.storage.session.get(key))[key];

        if (record && record.site === site && isValidSpeed(record.speed)) {
            return record.speed;
        }
    } catch (error) {
        console.debug("Video Pace Control: could not read tab speed.", error?.message);
    }

    return null;
}

// speed === null removes the record.
async function writeTabSpeed(tabId, speed, site) {
    try {
        if (speed === null) {
            await chrome.storage.session.remove(tabKey(tabId));
        } else {
            await chrome.storage.session.set({ [tabKey(tabId)]: { speed, site } });
        }

        return true;
    } catch (error) {
        console.debug("Video Pace Control: could not save tab speed.", error?.message);
        return false;
    }
}

// Messages from content scripts. The tab id always comes from the sender,
// never from the message, so one tab cannot read or change another's speed.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const tabId = sender.tab?.id;

    if (
        sender.id !== chrome.runtime.id ||
        !message ||
        typeof message.action !== "string" ||
        !Number.isInteger(tabId) ||
        tabId < 0
    ) {
        return false;
    }

    switch (message.action) {

        case "GET_TAB_SPEED": {
            if (!isValidSite(message.site)) {
                sendResponse({ speed: null });
                return false;
            }

            readTabSpeed(tabId, message.site).then(speed => sendResponse({ speed }));
            return true;
        }

        // Only the top frame saves: it is the one that knows the real site.
        case "SAVE_TAB_SPEED": {
            const valid =
                sender.frameId === 0 &&
                isValidSite(message.site) &&
                (message.speed === null || isValidSpeed(message.speed));

            if (!valid) {
                sendResponse({ success: false });
                return false;
            }

            writeTabSpeed(tabId, message.speed, message.site)
                .then(success => sendResponse({ success }));
            return true;
        }

        // A sub-frame asks the top frame (and only it) to save a tab speed.
        case "RELAY_TAB_SPEED_SAVE": {
            if (!isValidSpeed(message.speed)) {
                sendResponse({ success: false });
                return false;
            }

            chrome.tabs.sendMessage(
                tabId,
                { action: "PERSIST_TAB_SPEED", speed: message.speed },
                { frameId: 0 }
            ).catch(() => {});

            sendResponse({ success: true });
            return false;
        }

        // Relay an overlay speed change to every frame of the sender's tab.
        case "BROADCAST_TAB_SPEED": {
            if (!isValidSpeed(message.speed)) {
                sendResponse({ success: false });
                return false;
            }

            chrome.tabs.sendMessage(tabId, { action: "SET_SPEED", speed: message.speed })
                .catch(() => {});

            sendResponse({ success: true });
            return false;
        }
    }

    return false;
});

// Clean up when a tab closes.
chrome.tabs.onRemoved.addListener(tabId => {
    chrome.storage.session.remove(tabKey(tabId)).catch(() => {});
});

async function sendToTab(tab, message) {
    // Use the tab Chrome supplies with the command event. Only if it is
    // missing, fall back to the active tab of the last focused window.
    let tabId = tab?.id;

    if (!tabId) {
        const [activeTab] = await chrome.tabs.query({
            active: true,
            lastFocusedWindow: true
        });

        tabId = activeTab?.id;
    }

    if (!tabId) return;

    try {
        await chrome.tabs.sendMessage(tabId, message);
    } catch (error) {
        console.debug("Video Pace Control: No responsive content script.", error.message);
    }
}

// Handle keyboard shortcuts
chrome.commands.onCommand.addListener(async (command, tab) => {

    switch (command) {

        case "increase-speed":
            await sendToTab(tab, {
                action: "ADJUST_SPEED",
                amount: SPEED_STEP
            });
            break;

        case "decrease-speed":
            await sendToTab(tab, {
                action: "ADJUST_SPEED",
                amount: -SPEED_STEP
            });
            break;

        case "reset-speed":
            await sendToTab(tab, {
                action: "RESET_SPEED"
            });
            break;
    }
});

console.log("Video Pace Control background service worker initialized.");
