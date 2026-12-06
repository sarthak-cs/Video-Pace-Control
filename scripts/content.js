
/*
 * Video Pace Control - Universal Video Speed Controller
 * Supports Light DOM and Open Shadow DOM
 */

/*
 * Speed preferences.
 *
 *   tabSpeed  - last speed explicitly chosen through the extension in this
 *               tab. undefined = not loaded yet, null = none. Persisted by the
 *               background (chrome.storage.session) so reloads keep it.
 *   siteSpeed - speed the user saved for this website (chrome.storage.local).
 */
let tabSpeed;
let siteSpeed = null;
let tabSpeedPromise = null;

// Bumped by forgetTabSpeed() so a read that was already in flight cannot
// store its (now outdated) answer afterwards.
let tabSpeedGeneration = 0;

// Per-video bookkeeping:
//   nativeRate - the rate the page/browser last set. Captured before the
//                extension's first write; used when a tab speed is cleared.
//   ourRate    - the rate the extension last wrote. Lets "ratechange" tell the
//                extension's own change apart from a native one (null = none).
//                Attribution is best effort: a page that writes the same value
//                we wrote cannot be told apart.
const videoState = new WeakMap();

const SPEED_MIN = 0.1;
const SPEED_MAX = 16;
const RATE_EPSILON = 0.001;

const observedRoots = new WeakSet();
const videoOverlays = new WeakMap();

// Videos this script has applied a speed to. Lets the observer re-apply speeds
// without re-scanning the whole document. Pruned when videos leave the DOM.
const trackedVideos = new Set();

// Recent overlay rebuilds per video: { count, since }.
const overlayRebuilds = new WeakMap();

const videoSelector = "video";
const OVERLAY_HOST_CLASS = "video-pace-control-overlay-host";
const MAX_OVERLAY_REBUILDS = 5;
const OVERLAY_REBUILD_WINDOW_MS = 10000;

// Safety-net full scan (e.g. Shadow DOM attached after insertion) runs at most
// once per interval, and only after the page has changed.
const FALLBACK_SCAN_INTERVAL_MS = 1000;
let fallbackScanTimer = null;
let floatingOverlayEnabled = true;

function getPrimaryVideo() {
    const videos = getAllVideos();

    const activeVideos = videos.filter(
        video => !video.paused && !video.ended
    );

    return {
        videos,
        activeVideos,
        referenceVideo: activeVideos[0] || videos[0] || null
    };
}

function isOverlayHost(element) {
    return element.classList?.contains(OVERLAY_HOST_CLASS) === true;
}

/**
 * Find videos under `root` (the document, a Shadow DOM root or a single
 * element), recursively through open Shadow DOM roots.
 * `onShadowRoot`, when given, is called for every open shadow root found.
 */
function getAllVideos(root = document, onShadowRoot = null) {
    const videos = new Set();

    function visitShadowRoot(host) {
        const shadowRoot = host.shadowRoot;

        // The extension's own overlays never contain videos.
        if (!shadowRoot || isOverlayHost(host)) return;

        onShadowRoot?.(shadowRoot);
        traverse(shadowRoot);
    }

    function traverse(node) {
        if (node instanceof HTMLVideoElement) {
            videos.add(node);
        }

        if (!node.querySelectorAll) return;

        node.querySelectorAll(videoSelector).forEach(video => {
            videos.add(video);
        });

        node.querySelectorAll("*").forEach(visitShadowRoot);
    }

    // When `root` is an element, include its own shadow root.
    if (root instanceof Element) {
        visitShadowRoot(root);
    }

    traverse(root);

    return [...videos];
}

/**
 * Validate a speed. Returns it rounded to 0.01, or null if invalid.
 */
function normalizeSpeed(value) {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < SPEED_MIN ||
        value > SPEED_MAX
    ) {
        return null;
    }

    return Math.round(value * 100) / 100;
}

/**
 * Website key: lowercase hostname without a leading "www." (subdomains stay
 * separate). Frames use the top-level page's site, not their own.
 */
function normalizeHostname(hostname) {
    let host = String(hostname || "").toLowerCase();

    if (host.endsWith(".")) host = host.slice(0, -1);

    if (host.startsWith("www.") && host.indexOf(".", 4) !== -1) {
        host = host.slice(4);
    }

    return host;
}

function getTopSiteKey() {
    let hostname = location.hostname;
    let protocol = location.protocol;

    if (window !== window.top) {
        const ancestors = location.ancestorOrigins;

        if (ancestors && ancestors.length > 0) {
            try {
                const top = new URL(ancestors[ancestors.length - 1]);
                hostname = top.hostname;
                protocol = top.protocol;
            } catch (error) {
                // Opaque origin: fall back to this frame's own site.
            }
        }
    }

    return normalizeHostname(hostname) || protocol;
}

const SITE_KEY = getTopSiteKey();
const SITE_PREF_KEY = `sitePref:${SITE_KEY}`;

/**
 * If the current rate is not the one we last wrote, someone else set it (its
 * "ratechange" may still be pending), so it is the latest native rate.
 */
function syncNativeRate(video, state) {
    const isOurs =
        state.ourRate !== null &&
        Math.abs(video.playbackRate - state.ourRate) < RATE_EPSILON;

    if (!isOurs) state.nativeRate = video.playbackRate;
}

/**
 * Write a playback rate on behalf of the extension.
 */
function writeRate(video, speed) {
    const state = videoState.get(video);

    if (state) {
        // Never overwrite a native rate without recording it first.
        syncNativeRate(video, state);
        state.ourRate = speed;
    }

    if (Math.abs(video.playbackRate - speed) < RATE_EPSILON) return;

    try {
        video.playbackRate = speed;
    } catch (error) {
        if (state) state.ourRate = null;
        return;
    }

    // Remember the value the browser actually accepted.
    if (state) state.ourRate = video.playbackRate;
}

/**
 * "ratechange" is delivered asynchronously and carries no source. A rate that
 * matches our last write is our own echo; anything else is a native change,
 * which is respected: it only updates this video's bookkeeping.
 */
function onRateChange(event) {
    const video = event.currentTarget;
    const state = videoState.get(video);

    if (!state) return;

    const rate = video.playbackRate;
    const isOwnEcho =
        state.ourRate !== null &&
        Math.abs(rate - state.ourRate) < RATE_EPSILON;

    if (!isOwnEcho) {
        state.nativeRate = rate;
        state.ourRate = null;
    }

    videoOverlays.get(video)?.refresh();
}

/**
 * Load this tab's stored speed once (lazily, at the first video or status
 * request, so pages without videos never contact the background).
 */
function loadTabSpeed() {
    tabSpeedPromise ??= (async () => {
        const generation = tabSpeedGeneration;
        let stored = null;

        try {
            const response = await chrome.runtime.sendMessage({
                action: "GET_TAB_SPEED",
                site: SITE_KEY
            });

            stored = normalizeSpeed(response?.speed);
        } catch (error) {
            // Background unavailable: continue without a stored tab speed.
        }

        // A speed chosen while this was in flight wins, and so does a newer
        // generation: forgetTabSpeed() ran, so this answer is out of date.
        if (generation === tabSpeedGeneration && tabSpeed === undefined) {
            tabSpeed = stored;
        }
    })();

    return tabSpeedPromise;
}

// Resolves once tabSpeed is known. A read made stale by forgetTabSpeed() is
// discarded and leaves it unset, so read again.
function ensureTabSpeed() {
    return tabSpeed !== undefined
        ? Promise.resolve()
        : loadTabSpeed().then(ensureTabSpeed);
}

// A frame that has no video cannot know the speed a shortcut just produced
// elsewhere. Drop its cached tab speed so it is re-read from the background
// the next time it is needed (new video, status request).
function forgetTabSpeed() {
    tabSpeedGeneration++;
    tabSpeed = undefined;
    tabSpeedPromise = null;
}

function whenPreferencesReady(callback) {
    if (tabSpeed !== undefined) {
        callback();
    } else {
        ensureTabSpeed().then(callback);
    }
}

/**
 * Apply the preferred speed (tab, then website) to a video.
 * With no preference the video keeps its native rate.
 */
function applyPreferredSpeed(video) {
    const target = tabSpeed ?? siteSpeed;

    if (target === null || target === undefined) return;

    writeRate(video, target);
    videoOverlays.get(video)?.refresh();
}

function onSourceLoaded(event) {
    const video = event.currentTarget;

    whenPreferencesReady(() => applyPreferredSpeed(video));
}

/**
 * Start tracking a video. The first time a video is seen its native rate is
 * recorded and the preferred speed (if any) is applied; later calls only keep
 * the overlay in place and never touch the rate.
 */
function registerVideo(video) {
    if (!(video instanceof HTMLVideoElement)) return;

    trackedVideos.add(video);

    if (!videoState.has(video)) {
        videoState.set(video, {
            nativeRate: video.playbackRate,
            ourRate: null
        });

        video.addEventListener("ratechange", onRateChange);

        // A new source on a reused element (SPA "next video") is a new video.
        video.addEventListener("loadedmetadata", onSourceLoaded);

        whenPreferencesReady(() => applyPreferredSpeed(video));
    }

    createVideoOverlay(video);
}

/**
 * Scan all accessible videos.
 */
function scanVideos() {
    const videos = getAllVideos();

    videos.forEach(registerVideo);

    return videos;
}

/**
 * The user explicitly chose a speed (popup, shortcut or overlay): apply it to
 * every video in this frame and remember it as this tab's speed.
 * Returns the speed applied, or null if it was invalid.
 */
function applyExplicitSpeed(value) {
    const speed = normalizeSpeed(value);

    if (speed === null) return null;

    tabSpeed = speed;

    getAllVideos().forEach(video => {
        // Register first so the native rate is captured before our write.
        registerVideo(video);
        writeRate(video, speed);
        videoOverlays.get(video)?.refresh();
    });

    // Only the top frame stores the tab speed (it knows the real site).
    if (window === window.top) saveTabSpeed(speed);

    return speed;
}

/**
 * Remove this tab's speed. Videos return to the website speed if one is
 * saved, otherwise to their latest native rate; nothing is enforced afterwards.
 */
function clearTabSpeed() {
    tabSpeed = null;

    getAllVideos().forEach(video => {
        registerVideo(video);

        const state = videoState.get(video);

        if (siteSpeed !== null) {
            writeRate(video, siteSpeed);
        } else {
            syncNativeRate(video, state);
            writeRate(video, state.nativeRate);
            state.ourRate = null;
        }

        videoOverlays.get(video)?.refresh();
    });

    if (window === window.top) saveTabSpeed(null);
}

// speed === null clears the stored tab speed.
function saveTabSpeed(speed) {
    try {
        chrome.runtime.sendMessage({
            action: "SAVE_TAB_SPEED",
            speed,
            site: SITE_KEY
        }).catch(() => {});
    } catch (error) {
        // Extension context invalidated (e.g. the extension was reloaded).
    }
}

// A sub-frame cannot save the tab speed itself (only the top frame knows the
// real site). Ask the background to pass it to the top frame, and only to it.
function requestTopFrameSave(speed) {
    try {
        chrome.runtime.sendMessage({
            action: "RELAY_TAB_SPEED_SAVE",
            speed
        }).catch(() => {});
    } catch (error) {
        // Extension context invalidated.
    }
}

/**
 * Overlay speed change: apply it here right away, then ask the background to
 * relay it so the other frames of the tab follow.
 */
function requestTabSpeed(value) {
    const speed = applyExplicitSpeed(value);

    if (speed === null) return;

    try {
        chrome.runtime.sendMessage({
            action: "BROADCAST_TAB_SPEED",
            speed
        }).catch(() => {});
    } catch (error) {
        // Extension context invalidated.
    }
}


function formatVideoTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
        return "--:--";
    }

    seconds = Math.floor(seconds);

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;

    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }

    return `${minutes}:${String(secs).padStart(2, "0")}`;
}

function getVideoTimeInfo(video) {
    const { duration, currentTime, playbackRate } = video;

    if (!Number.isFinite(duration)) {
        return {
            remaining: duration === Infinity ? "LIVE" : "--:--"
        };
    }

    if (
        !Number.isFinite(currentTime) ||
        !Number.isFinite(playbackRate) ||
        playbackRate <= 0
    ) {
        return {
            remaining: "--:--"
        };
    }

    const remainingSeconds =
        Math.max(0, duration - currentTime) / playbackRate;

    return {
        remaining: formatVideoTime(remainingSeconds)
    };
}


/**
 * Create a floating controller for an individual video.
 */
function createVideoOverlay(video) {
    if (!floatingOverlayEnabled) return;

    const existing = videoOverlays.get(video);

    if (existing) {
        // The overlay is still in the page: nothing to do.
        if (existing.host.isConnected) return;

        // The page removed the overlay. Rebuild it, but rate-limit rebuilds
        // (MAX per window) so a page that keeps removing it cannot cause a
        // loop, while occasional removals over a long session still recover.
        const now = Date.now();
        let rebuilds = overlayRebuilds.get(video);

        if (!rebuilds || now - rebuilds.since > OVERLAY_REBUILD_WINDOW_MS) {
            rebuilds = { count: 0, since: now };
            overlayRebuilds.set(video, rebuilds);
        }

        if (rebuilds.count >= MAX_OVERLAY_REBUILDS) return;

        rebuilds.count++;
        teardownOverlay(video);
    }

    // The overlay is attached to the video's parent element. Without one
    // there is nothing to attach to, so do not build anything.
    const parent = video.parentElement;

    if (!parent) return;

    const host = document.createElement("div");
    host.className = OVERLAY_HOST_CLASS;

    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
        <style>
            :host {
                all: initial;
                position: absolute;
                top: 40px;
                right: 12px;
                z-index: 2147483647;
                display: none;
                font-family: Arial, sans-serif;
            }

            .controller {
                display: flex;
                align-items: center;
                gap: 5px;
                padding: 6px;
                background: rgba(0, 0, 0, 0.16);
                border: 1px solid rgba(0, 0, 0, 0.12);
                border-radius: 9px;
                color: white;
                box-shadow: 0 3px 12px rgba(0, 0, 0, 0.25);
                backdrop-filter: blur(8px);
                transition: background 0.15s ease;
            }

            .controller:hover {
                background: rgba(16, 17, 20, 0.92);
            }

            button {
                border: none;
                background: transparent;
                color: white;
                cursor: pointer;
                font-size: 14px;
                font-weight: 600;
                min-width: 25px;
                height: 25px;
                border-radius: 5px;
            }

            button:hover {
                background: rgba(255, 255, 255, 0.14);
            }

            .speed {
                min-width: 44px;
                font-size: 12px;
                text-align: center;
            }

            .menu {
                display: none;
                position: absolute;
                top: 39px;
                right: 0;
                width: 115px;
                padding: 5px;
                background: #17181e;
                border: 1px solid #383943;
                border-radius: 8px;
                box-shadow: 0 5px 18px rgba(0, 0, 0, 0.4);
            }

            .menu.open {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 3px;
            }

            .preset {
                font-size: 11px;
            }

            .preset.active {
                background: #B7F34A;
                color: #17181e;
            }
        </style>

        <div class="controller">
            <button class="decrease" title="Decrease speed">-</button>
            <button class="speed" title="Choose speed">1.00x</button>
            <button class="increase" title="Increase speed">+</button>
        </div>

        <div class="menu">
            ${[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4].map(speed =>
        `<button class="preset" data-speed="${speed}">${speed}x</button>`
    ).join("")}
        </div>
    `;

    // Add the overlay to the video's parent.
    parent.appendChild(host);


    // added this to prevent the overlay from blocking clicks on the video itself
    host.addEventListener("click", event => event.stopPropagation());

    const menu = shadow.querySelector(".menu");
    const speedButton = shadow.querySelector(".speed");

    function refreshOverlay() {
        const speed = video.playbackRate;

        speedButton.textContent = `${speed.toFixed(2)}x`;

        shadow.querySelectorAll(".preset").forEach(button => {
            button.classList.toggle(
                "active",
                Math.abs(Number(button.dataset.speed) - speed) < 0.001
            );
        });
    }

    function changeSpeed(amount) {
        requestTabSpeed(
            Math.max(SPEED_MIN, Math.min(SPEED_MAX, video.playbackRate + amount))
        );

        refreshOverlay();
    }

    shadow.querySelector(".decrease").addEventListener("click", () => {
        changeSpeed(-0.25);
    });

    shadow.querySelector(".increase").addEventListener("click", () => {
        changeSpeed(0.25);
    });

    speedButton.addEventListener("click", () => {
        menu.classList.toggle("open");
    });

    shadow.querySelectorAll(".preset").forEach(button => {
        button.addEventListener("click", () => {
            requestTabSpeed(Number(button.dataset.speed));
            refreshOverlay();
            menu.classList.remove("open");
        });
    });

    const onPlay = () => {
        host.style.display = "block";
    };

    const onPause = () => {
        host.style.display = "none";
        menu.classList.remove("open");
    };

    const onEnded = () => {
        host.style.display = "none";
    };

    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("ended", onEnded);

    videoOverlays.set(video, {
        host,
        refresh: refreshOverlay,
        destroy() {
            video.removeEventListener("play", onPlay);
            video.removeEventListener("pause", onPause);
            video.removeEventListener("ended", onEnded);
            host.remove();
        }
    });

    refreshOverlay();

    // Handle videos that are already playing when discovered.
    if (!video.paused && !video.ended) {
        host.style.display = "block";
    }
}

/**
 * Remove a video's overlay (host element and listeners).
 */
function teardownOverlay(video) {
    const overlay = videoOverlays.get(video);

    if (!overlay) return;

    overlay.destroy();
    videoOverlays.delete(video);
}

function removeVideoOverlays() {
    trackedVideos.forEach(video => {
        teardownOverlay(video);
        overlayRebuilds.delete(video);
    });
}

/**
 * Stop tracking a video that has left the DOM.
 */
function untrackVideo(video) {
    teardownOverlay(video);
    overlayRebuilds.delete(video);
    trackedVideos.delete(video);
}

/**
 * Drop videos that left the DOM and restore missing overlays, without
 * traversing the DOM. Never writes a playback rate.
 */
function reconcileTrackedVideos() {
    trackedVideos.forEach(video => {
        if (!video.isConnected) {
            untrackVideo(video);
            return;
        }

        registerVideo(video);
    });
}

/**
 * Throttled full scan. Catches videos the incremental observers cannot see,
 * such as Shadow DOM attached to an element after it was inserted.
 */
function scheduleFallbackScan() {
    if (fallbackScanTimer !== null) return;

    fallbackScanTimer = setTimeout(() => {
        fallbackScanTimer = null;

        getAllVideos(document, observeRoot).forEach(registerVideo);
    }, FALLBACK_SCAN_INTERVAL_MS);
}

/**
 * Observe a DOM root for dynamically added videos
 * and newly attached Shadow DOM hosts.
 */
function observeRoot(root) {
    if (observedRoots.has(root)) return;

    observedRoots.add(root);

    const observer = new MutationObserver(mutations => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;

                // Our own overlays can never contain videos.
                if (isOverlayHost(node)) continue;

                // Inspect only the added subtree, including any Shadow DOM in it.
                getAllVideos(node, observeRoot).forEach(registerVideo);
            }
        }

        reconcileTrackedVideos();
        scheduleFallbackScan();
    });

    observer.observe(root, {
        childList: true,
        subtree: true
    });

    // Discover videos and nested Shadow DOM roots already present.
    getAllVideos(root, observeRoot).forEach(registerVideo);
}

/**
 * Receive commands from popup and background.
 */

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;

    // A changed website speed only affects videos that appear afterwards.
    if (changes[SITE_PREF_KEY]) {
        siteSpeed = normalizeSpeed(changes[SITE_PREF_KEY].newValue);
    }

    if (!changes.floatingOverlayEnabled) return;

    floatingOverlayEnabled = changes.floatingOverlayEnabled.newValue;

    if (floatingOverlayEnabled) {
        scanVideos();
    } else {
        removeVideoOverlays();
    }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Only accept well-formed messages from this extension.
    if (
        sender.id !== chrome.runtime.id ||
        !message ||
        typeof message.action !== "string"
    ) {
        return false;
    }

    switch (message.action) {

        case "SET_SPEED": {
            const speed = applyExplicitSpeed(message.speed);

            sendResponse({
                success: speed !== null,
                speed,
                videoCount: scanVideos().length
            });

            break;
        }

        case "ADJUST_SPEED": {
            const amount = message.amount;
            const { referenceVideo } = getPrimaryVideo();

            if (typeof amount !== "number" || !Number.isFinite(amount)) {
                sendResponse({ success: false });
                break;
            }

            // Adjust from the speed the user actually sees. A frame without
            // a video has nothing to adjust.
            if (!referenceVideo) {
                forgetTabSpeed();
                sendResponse({ success: false });
                break;
            }

            const speed = normalizeSpeed(Math.max(
                SPEED_MIN,
                Math.min(SPEED_MAX, referenceVideo.playbackRate + amount)
            ));

            // The shortcut already reached every frame, and each frame with a
            // video adjusts its own videos here, so no tab-wide broadcast is
            // needed. Persisting is the only cross-frame step.
            applyExplicitSpeed(speed);

            if (speed !== null && window !== window.top) {
                requestTopFrameSave(speed);
            }

            sendResponse({
                success: speed !== null,
                speed,
                videoCount: scanVideos().length
            });

            break;
        }

        // Reset is an explicit 1x selection, not the same as clearing.
        case "RESET_SPEED": {
            const speed = applyExplicitSpeed(1);

            sendResponse({
                success: true,
                speed,
                videoCount: scanVideos().length
            });

            break;
        }

        // Sent (to the top frame only) by a sub-frame that adjusted its video.
        // A top frame with a video of its own keeps its own result.
        case "PERSIST_TAB_SPEED": {
            if (window !== window.top) return false;

            const speed = normalizeSpeed(message.speed);

            if (speed !== null && !getPrimaryVideo().referenceVideo) {
                tabSpeed = speed;
                saveTabSpeed(speed);
            }

            sendResponse({ success: speed !== null });

            break;
        }

        case "CLEAR_TAB_SPEED": {
            clearTabSpeed();

            sendResponse({
                success: true,
                videoCount: scanVideos().length
            });

            break;
        }

        // The website speed is saved only on an explicit request, and only
        // by the top frame (all frames share the top-level site's key).
        case "SAVE_SITE_SPEED": {
            if (window !== window.top) return false;

            const speed = normalizeSpeed(message.speed);

            if (speed === null) {
                sendResponse({ success: false });
                break;
            }

            chrome.storage.local.set({ [SITE_PREF_KEY]: speed }).then(
                () => sendResponse({ success: true, speed }),
                () => sendResponse({ success: false })
            );

            return true;
        }

        case "CLEAR_SITE_SPEED": {
            if (window !== window.top) return false;

            chrome.storage.local.remove(SITE_PREF_KEY).then(
                () => sendResponse({ success: true }),
                () => sendResponse({ success: false })
            );

            return true;
        }

        case "GET_STATUS": {
            const { videos, activeVideos, referenceVideo } = getPrimaryVideo();

            // Only a frame that has a video answers. tabs.sendMessage hands
            // the popup the FIRST reply from any frame, so a video-less frame
            // must never pre-empt one that has a video. If no frame answers,
            // the popup asks the top frame (GET_TAB_INFO).
            if (!referenceVideo) return false;

            // Make sure the stored tab speed is known before reporting it.
            ensureTabSpeed().then(() => {
                const actualSpeed = referenceVideo.playbackRate;

                const mixedSpeeds = videos.some(
                    video => Math.abs(video.playbackRate - actualSpeed) > 0.01
                );

                sendResponse({
                    success: true,
                    speed: actualSpeed,
                    videoCount: videos.length,
                    activeVideos: activeVideos.length,
                    mixedSpeeds,
                    tabSpeed: tabSpeed ?? null,
                    siteSpeed
                });
            });

            break;
        }

        // Only the top frame answers. Used by the popup when no frame has a
        // video, so it can still show the stored tab and website speeds.
        case "GET_TAB_INFO": {
            if (window !== window.top) return false;

            ensureTabSpeed().then(() => {
                sendResponse({
                    success: true,
                    speed: tabSpeed ?? siteSpeed ?? 1,
                    tabSpeed: tabSpeed ?? null,
                    siteSpeed
                });
            });

            break;
        }

        case "GET_TIME_INFO": {
            const { referenceVideo } = getPrimaryVideo();

            // Same rule as GET_STATUS: a frame without a video stays silent
            // so it cannot pre-empt one that has useful time information.
            if (!referenceVideo) return false;

            sendResponse({
                success: true,
                ...getVideoTimeInfo(referenceVideo)
            });

            break;
        }
    }

    return true;
});

// Initialize observation and existing videos.
async function initializeVideo_Pace_Control() {
    try {
        const settings = await chrome.storage.local.get({
            floatingOverlayEnabled: true,
            [SITE_PREF_KEY]: null
        });

        floatingOverlayEnabled = settings.floatingOverlayEnabled;
        siteSpeed = normalizeSpeed(settings[SITE_PREF_KEY]);
    } catch (error) {
        // Storage unavailable: keep the defaults so video handling still starts.
        console.debug("Video Pace Control: could not read settings.", error?.message);
    }

    observeRoot(document);
    scanVideos();

    console.log("Video Pace Control initialized.");
}

initializeVideo_Pace_Control().catch(error => {
    console.error("Video Pace Control: initialization failed.", error);
});

console.log("Video Pace Control: Light DOM and Shadow DOM support initialized.");
